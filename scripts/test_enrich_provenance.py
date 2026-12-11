"""Provenance, selection and conditional writes in enrich_lottery_outcomes.py
and, in the "silent boom" section at the end, enrich_silent_boom_outcomes.py
(the same rules on silent_boom_alerts).

The live Vercel enrich cron writes the same lottery_finder_fires rows, so
every write the script makes is conditional and tagged with where it came from
(outcome_source / inversion_source plus a version), and the set of work must
shrink to zero: a fire the tape cannot price is examined once, a fire whose
net flow does not exist yet is left alone and not selected until it does.

The Full Tape has the final say over outcomes (owner, 2026-11-06): it replaces
every outcome it can price that it has not examined (outcome_tape_version IS
NULL), crons' and untagged history included, and keeps another writer's value
for a fire it cannot price. The Bot-EOD archive only fills: it never replaces
a value and never sets the marker.

Neon is faked at the psycopg2 boundary (connect_with_retry, execute_values,
the cursor), as in test_enrich_missing_archive.py. The two parquet layouts of
the Full Tape (the legacy 42-column files with decimal numerics and the new
52-column ones) are written for real and read by the real loader. Run:

    ml/.venv/Scripts/python -m pytest -q scripts/test_enrich_provenance.py
"""

from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import sys
import warnings
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import pandas as pd
import psycopg2
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import enrich_lottery_outcomes as lottery  # noqa: E402
import enrich_silent_boom_outcomes as sb  # noqa: E402
import enrich_silent_boom_outcomes_fulltape as sb_tape  # noqa: E402

DAY = '2026-07-22'
ENTRY = datetime(2026, 7, 22, 15, 0, tzinfo=timezone.utc)

TSLA = 'TSLA260722C00300000'  # priced; flow rises to minute 8 then falls
AAPL = 'AAPL260722C00200000'  # its only print is before the entry
NVDA = 'NVDA260722C00100000'  # not in the tape at all
QQQ = 'QQQ260722C00500000'  # priced; no net-flow rows exist for it

PENDING = 'enriched_at IS NULL'
EMPTY = 'enriched_at IS NOT NULL AND peak_ceiling_pct IS NULL AND outcome_source IS NULL'
ALL = 'peak_ceiling_pct IS NULL AND outcome_source IS NULL'  # bot_eod: fill only
# fulltape: not examined, or examined by an older pass (%s is OUTCOME_VERSION).
ALL_TAPE = '(outcome_tape_version IS NULL OR outcome_tape_version < %s)'
# The first session the version 2 rule prices (NEW_RULE_FROM, in the text, never
# a parameter) and the last one before it. By the owner's decision a fire dated
# before it keeps the value it holds, the old rule's or none, for good.
NEW_RULE_DAY = '2026-12-11'
OLD_RULE_DAY = '2026-12-10'
LATER_DAY = '2026-12-14'
# The inversion work, by source, written out: the tape redoes every fire of
# NEW_RULE_FROM or later that is below the current version (the 2 is
# INVERSION_VERSION, also in the text, never a parameter); bot_eod only fills a
# blank.
FLOW_WORK_BY_SOURCE = {
    'fulltape': (
        f"(date >= '{NEW_RULE_DAY}' AND (inversion_version IS NULL OR inversion_version < 2))"
    ),
    'bot_eod': 'realized_flow_inversion_pct IS NULL AND inversion_source IS NULL',
}
# The tape's stamp for a fire it cannot price: the value goes too, so no value
# of the old rule survives a tape pass over a fire it covers.
TAPE_INVERSION_STAMP = (
    'UPDATE lottery_finder_fires SET realized_flow_inversion_pct = NULL, '
    'inversion_source = %s, inversion_version = %s '
    'WHERE id = ANY(%s::bigint[]) '
    f"AND (date >= '{NEW_RULE_DAY}' AND (inversion_version IS NULL OR inversion_version < 2))"
)
# Bot-EOD's is the old one: tag a fire nobody has filled, nothing else.
FILL_INVERSION_STAMP = (
    'UPDATE lottery_finder_fires SET inversion_source = %s, inversion_version = %s '
    'WHERE id = ANY(%s::bigint[]) '
    'AND realized_flow_inversion_pct IS NULL AND inversion_source IS NULL'
)
# The count the guard reads for a day: the fires that hold a value.
VALUED_COUNT = (
    'SELECT count(*) FROM lottery_finder_fires '
    'WHERE date = %s AND realized_flow_inversion_pct IS NOT NULL'
)
# The module default source is bot_eod.
PREDICATES = {'pending': PENDING, 'empty': EMPTY, 'all': ALL}
PREDICATES_BY_SOURCE = {
    'bot_eod': PREDICATES,
    'fulltape': {**PREDICATES, 'all': ALL_TAPE},
}

# The priced UPDATE's VALUES row: the id, the six realized columns (each cast,
# see test_the_priced_template_casts_all_six_realized_columns), the tag and the
# version.
LOTTERY_UPDATE_TEMPLATE = (
    '(%s::bigint, '
    + ', '.join(['%s::numeric'] * 6)
    + ', %s::text, %s::smallint)'
)

# The fulltape stamp for fires the tape cannot price. It decides per row, from
# the row's current peak_ceiling_pct, so a value written after our SELECT is
# kept: the realized columns are never in the SET, and a row with an outcome
# keeps its values, tag and version and gets the marker (plus an enriched_at
# only if it had none). The version gate comes before the ids so the ids stay
# the last parameter.
TAPE_STAMP = (
    'UPDATE lottery_finder_fires AS f '
    'SET outcome_source = CASE WHEN f.peak_ceiling_pct IS NULL '
    'THEN %s::text ELSE f.outcome_source END, '
    'outcome_version = CASE WHEN f.peak_ceiling_pct IS NULL '
    'THEN %s::smallint ELSE f.outcome_version END, '
    'enriched_at = CASE WHEN f.peak_ceiling_pct IS NULL '
    'THEN NOW() ELSE COALESCE(f.enriched_at, NOW()) END, '
    'outcome_tape_version = %s::smallint '
    'WHERE (f.outcome_tape_version IS NULL OR f.outcome_tape_version < %s) '
    'AND f.id = ANY(%s::bigint[]) '
    'RETURNING f.peak_ceiling_pct IS NOT NULL AS had_outcome'
)
# The bot_eod stamp is Task 3's, unchanged.
FILL_STAMP = (
    'UPDATE lottery_finder_fires SET enriched_at = NOW(), '
    'outcome_source = %s, outcome_version = %s '
    'WHERE id = ANY(%s::bigint[]) '
    'AND peak_ceiling_pct IS NULL AND outcome_source IS NULL'
)


def minute(m: float) -> datetime:
    return ENTRY + timedelta(minutes=m)


def norm(sql: str) -> str:
    return ' '.join(sql.split())


# ── the day's tape, in both layouts ────────────────────────────


def _print(chain: str, at: datetime, price: Decimal, canceled: bool = False) -> dict:
    return {
        'executed_at': at,
        'option_chain_id': chain,
        'price': price,
        'canceled': canceled,
        'nbbo_bid': price - Decimal('0.05'),
        'nbbo_ask': price + Decimal('0.05'),
        'size': 1,
    }


def tape_prints() -> list[dict]:
    """One set of prints for both layouts. TSLA and QQQ trade up 0.05 a minute
    for 20 minutes from 1.05; AAPL prints once, before the entry. Two TSLA
    prints must be dropped by the loader: a canceled one at 9.00 and one at
    price 0."""
    prints = []
    for chain in (TSLA, QQQ):
        for m in range(1, 21):
            prints.append(_print(chain, minute(m), Decimal('1.00') + Decimal('0.05') * m))
    prints.append(_print(TSLA, minute(10) + timedelta(seconds=30), Decimal('9.00'), True))
    prints.append(_print(TSLA, minute(12) + timedelta(seconds=30), Decimal('0.00')))
    prints.append(_print(AAPL, minute(-5), Decimal('1.20')))
    return prints


def _legacy_table(prints: list[dict]) -> pa.Table:
    """Legacy file: core columns, decimal128 numerics, bool canceled, and
    executed_at stored naive (UTC)."""
    dec = pa.decimal128(18, 4)
    schema = pa.schema(
        [
            ('executed_at', pa.timestamp('us')),
            ('option_chain_id', pa.string()),
            ('price', dec),
            ('canceled', pa.bool_()),
            ('nbbo_bid', dec),
            ('nbbo_ask', dec),
            ('size', pa.int64()),
        ]
    )
    data = {name: [p[name] for p in prints] for name in schema.names}
    data['executed_at'] = [t.replace(tzinfo=None) for t in data['executed_at']]
    return pa.table(data, schema=schema)


def _new_table(prints: list[dict]) -> pa.Table:
    """New file: Float64 numerics, Boolean canceled, UTC timestamps and the
    columns the 52-column layout adds (the loader ignores them)."""
    schema = pa.schema(
        [
            ('executed_at', pa.timestamp('us', tz='UTC')),
            ('option_chain_id', pa.string()),
            ('price', pa.float64()),
            ('canceled', pa.bool_()),
            ('nbbo_bid', pa.float64()),
            ('nbbo_ask', pa.float64()),
            ('size', pa.int64()),
            ('trading_hours', pa.string()),
            ('exchange_id', pa.string()),
        ]
    )
    data = {name: [p.get(name) for p in prints] for name in schema.names}
    for name in ('price', 'nbbo_bid', 'nbbo_ask'):
        data[name] = [float(v) for v in data[name]]
    data['trading_hours'] = ['regular'] * len(prints)
    data['exchange_id'] = ['XCBO'] * len(prints)
    return pa.table(data, schema=schema)


def write_tape(directory: Path, parquet_format: str, layout: str = 'new') -> Path:
    path = directory / lottery.PARQUET_FORMATS[parquet_format].format(date=DAY)
    build = _legacy_table if layout == 'legacy' else _new_table
    pq.write_table(build(tape_prints()), path)
    return path


# ── fire rows and net flow, as the SELECTs return them ─────────


def fire_row(
    fire_id: int,
    chain: str,
    had_outcome: bool = False,
    entry_price: Decimal = Decimal('1.0000'),
    writable: bool = True,
) -> tuple:
    # entry_price is NUMERIC: psycopg2 hands back a Decimal (which can be NaN
    # or Infinity). The fifth column is the source's write guard evaluated on
    # the row (every source selects it); the sixth (peak_ceiling_pct IS NOT
    # NULL) is selected for the fulltape source only.
    return (fire_id, chain, ENTRY, entry_price, writable, had_outcome)


def flow_fire_row(
    fire_id: int,
    chain: str,
    entry_price: Decimal = Decimal('1.0000'),
    had_value: bool = False,
    trigger: datetime = ENTRY,
    entry: datetime = ENTRY,
    inserted_at: datetime | None = None,
) -> tuple:
    # fetch_flow_unfilled's columns, in order: the id, the chain, the ticker, the
    # side, the trigger, the entry price, the date, then what the rule needs
    # beside the trigger: the entry time, the insert time (43 s after the entry,
    # the alert's median lag, unless given) and whether the fire holds a value
    # now. The three times are all ENTRY unless a test separates them.
    symbol = chain.split('2607')[0]
    if inserted_at is None:
        inserted_at = entry + timedelta(seconds=43)
    return (
        fire_id, chain, symbol, 'C', trigger, entry_price, date(2026, 7, 22),
        entry, inserted_at, had_value,
    )


def rising_then_falling_flow() -> list[tuple[datetime, Decimal]]:
    """Cumulative call premium peaks at minute 8, then falls: the inversion is
    found at minute 15, where TSLA trades at 1.75 (+75% on a 1.00 entry)."""
    return [
        (minute(m), Decimal('100.00') if m <= 8 else Decimal('-100.00'))
        for m in range(1, 21)
    ]


def flat_flow() -> list[tuple[datetime, Decimal]]:
    return [(minute(m), Decimal('0.00')) for m in range(1, 11)]


# ── Neon at the psycopg2 boundary ──────────────────────────────


@dataclass
class ValuesWrite:
    sql: str
    rows: list
    template: str | None
    kwargs: dict


class FakeCursor:
    def __init__(self, db: FakeDb) -> None:
        self.db = db
        self.rows: list = []
        self.rowcount = 0

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def execute(self, sql: str, params: tuple | None = None) -> None:
        sql = norm(sql)
        self.db.executed.append((sql, params))
        self.db.maybe_fail(sql)
        self.rows = self.db.answer(sql, params)
        if sql.startswith('UPDATE') and 'RETURNING' in sql:
            self.rowcount = len(self.rows)
        else:
            self.rowcount = self.db.rowcount_for(sql, params)

    def fetchall(self) -> list:
        return self.rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def close(self) -> None:
        pass


class FakeDb:
    """Answers the script's SELECTs and records every write."""

    def __init__(
        self,
        fires: list[tuple] | None = None,
        flow_fires: list[tuple] | None = None,
        flow: dict[tuple[str, str], list] | None = None,
        work_dates: list[str] | None = None,
        refit_rows: list[tuple] | None = None,
        day_values: int = 0,
    ) -> None:
        self.fires = fires or []
        self.flow_fires = flow_fires or []
        self.flow = flow or {}
        self.work_dates = work_dates or []
        self.refit_rows = refit_rows or []
        # What the guard's count of the day's fires holding a value answers.
        self.day_values = day_values
        self.executed: list[tuple[str, tuple | None]] = []
        self.values_writes: list[ValuesWrite] = []
        # What an UPDATE ... RETURNING hands back, as a function of the rows
        # sent; None means every row. A cron that got there first shrinks it.
        self.returning = None
        # What a tag-only UPDATE ... RETURNING hands back, as a function of the
        # ids sent; None means one (had_outcome,) row per id, true for the
        # fires the SELECT served with an outcome.
        self.stamp_returning = None
        # What a plain UPDATE reports as rowcount; None means every id sent.
        self.stamp_rowcount: int | None = None
        # A statement (normalized text) this returns True for is recorded and
        # then rejected, as a dropped connection would.
        self.fail_when = None
        self.commits = 0

    # psycopg2 connection surface
    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        self.commits += 1

    def maybe_fail(self, sql: str) -> None:
        if self.fail_when is not None and self.fail_when(sql):
            raise psycopg2.OperationalError('server closed the connection unexpectedly')

    def close(self) -> None:
        pass

    def answer(self, sql: str, params: tuple | None) -> list:
        if sql.startswith('SELECT DISTINCT date::text'):
            return [(d,) for d in self.work_dates]
        if sql.startswith('SELECT ts, '):
            side = 'C' if 'net_call_prem' in sql.split(' FROM ')[0] else 'P'
            return self.flow.get((params[0], side), [])
        if sql == VALUED_COUNT:
            return [(self.day_values,)]
        if 'WHERE date = %s' in sql and (
            'entry_time_ct, entry_price' in sql or 'bucket_ct, entry_price' in sql
        ):
            # lottery_finder_fires or silent_boom_alerts: the same row shape.
            return self.fires
        if 'WHERE date = %s' in sql and 'trigger_time_ct' in sql:
            return self.flow_fires
        if 'GROUP BY underlying_symbol' in sql:
            return self.refit_rows
        if sql.startswith('UPDATE') and 'RETURNING' in sql:
            ids = params[-1]
            if self.stamp_returning is not None:
                return self.stamp_returning(ids)
            had = self.had_outcome_ids()
            refused = self.refused_ids()
            return [(i in had,) for i in ids if i not in refused]
        return []

    def had_outcome_ids(self) -> set[int]:
        return {r[0] for r in self.fires if len(r) > 5 and r[5]}

    def refused_ids(self) -> set[int]:
        """Served rows the source's write guard refuses (the fifth column): the
        database leaves them out of every UPDATE's WHERE, so RETURNING and the
        rowcount never include them. An id the fake never served passes."""
        return {r[0] for r in self.fires if not r[4]}

    def rowcount_for(self, sql: str, params: tuple | None) -> int:
        if sql.startswith('UPDATE') and params:
            if self.stamp_rowcount is not None:
                return self.stamp_rowcount
            refused = self.refused_ids()
            return len([i for i in params[-1] if i not in refused])
        return 0

    def execute_values(self, _cur, sql, rows, template=None, **kwargs):
        rows = list(rows)
        self.values_writes.append(ValuesWrite(norm(sql), rows, template, kwargs))
        self.maybe_fail(norm(sql))
        if not kwargs.get('fetch'):
            return None
        if self.returning is not None:
            return self.returning(rows)
        refused = self.refused_ids()
        written = [r for r in rows if r[0] not in refused]
        if 'prior.peak_ceiling_pct IS NOT NULL' in sql:
            # The tape's priced UPDATE also returns the row's prior outcome.
            had = self.had_outcome_ids()
            return [(r[0], r[0] in had) for r in written]
        return [(r[0],) for r in written]

    # what the tests ask of it
    def outcome_writes(self) -> list[ValuesWrite]:
        return [w for w in self.values_writes if 'SET realized_trail30_10_pct' in w.sql]

    def flow_writes(self) -> list[ValuesWrite]:
        return [w for w in self.values_writes if 'SET realized_flow_inversion_pct' in w.sql]

    def sb_outcome_writes(self) -> list[ValuesWrite]:
        """The silent-boom priced UPDATEs (their SET starts with peak_ceiling_pct)."""
        return [w for w in self.values_writes if 'UPDATE silent_boom_alerts' in w.sql]

    def stamps(self, column: str) -> list[tuple[str, tuple]]:
        """Plain UPDATEs (the tag-only stamps) whose SET touches `column`."""
        return [
            (sql, params)
            for sql, params in self.executed
            if sql.startswith('UPDATE') and f'{column} = %s' in sql
        ]

    def outcome_stamps(self) -> list[tuple[str, tuple]]:
        """The unpriced-fire stamps, whichever source wrote them: the UPDATEs
        that touch enriched_at through the cursor (priced rows go through
        execute_values)."""
        return [
            (sql, params)
            for sql, params in self.executed
            if sql.startswith('UPDATE') and 'enriched_at' in sql
        ]

    def updates_run(self) -> list[str]:
        return [sql for sql, _ in self.executed if sql.startswith('UPDATE')]

    def flow_reads(self) -> list[str]:
        """The flow pass's per-(ticker, side) net-flow SELECTs."""
        return [sql for sql, _ in self.executed if sql.startswith('SELECT ts, ')]

    def valued_count_reads(self) -> list[tuple | None]:
        """The parameters of each read of the day's count of fires holding a value."""
        return [params for sql, params in self.executed if sql == VALUED_COUNT]


@pytest.fixture
def archive(tmp_path: Path) -> Path:
    directory = tmp_path / 'archive'
    directory.mkdir()
    return directory


@pytest.fixture
def archive_globals(monkeypatch: pytest.MonkeyPatch) -> None:
    """configure_archive / main() rebind these; restore them after the test."""
    monkeypatch.setattr(lottery, 'PARQUET_DIR', None)
    monkeypatch.setattr(
        lottery, 'PARQUET_FILE_PATTERN', lottery.PARQUET_FORMATS['trades']
    )
    monkeypatch.setattr(lottery, 'SOURCE_TAG', lottery.ARCHIVE_SOURCES['trades'])


@pytest.fixture(autouse=True)
def default_exit_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    """The flow pass reads EXIT_SETTINGS when it runs. The tuned values block
    the first 30 minutes after the alert, which the 20 minutes of flow and
    prints these fixtures hold never reach, so the tests that price a fire pin
    the rule's own defaults (5 minute window, 3 minutes in a row, a 5% drop, no
    grace). test_the_pass_reads_exit_settings_when_it_runs patches them again."""
    monkeypatch.setattr(lottery, 'EXIT_SETTINGS', lottery.ExitSettings())


@pytest.fixture
def make_db(monkeypatch: pytest.MonkeyPatch):
    def make(**kwargs) -> FakeDb:
        db = FakeDb(**kwargs)
        monkeypatch.setattr(lottery, 'execute_values', db.execute_values)
        return db

    return make


@pytest.fixture
def fulltape(archive: Path, archive_globals: None) -> Path:
    """A Full Tape archive holding the day, configured as the source."""
    write_tape(archive, 'fulltape')
    lottery.configure_archive(archive, 'fulltape')
    return archive


# ── vocabulary ─────────────────────────────────────────────────


def test_archive_sources_follow_the_check_vocabulary() -> None:
    # Migration #201's CHECKs: inversion_source takes fulltape or bot_eod only.
    assert lottery.ARCHIVE_SOURCES == {'trades': 'bot_eod', 'fulltape': 'fulltape'}
    assert set(lottery.ARCHIVE_SOURCES) == set(lottery.PARQUET_FORMATS)
    assert lottery.OUTCOME_VERSION == 1
    assert lottery.INVERSION_VERSION == 2
    # The first session the version 2 rule prices: older fires are never redone.
    assert lottery.NEW_RULE_FROM == NEW_RULE_DAY == '2026-12-11'
    # The share of a day's values a recompute may blank before it is refused;
    # the exit study reads it from here (is_refused), so this is the one pin.
    assert lottery.MAX_LOST_VALUE_SHARE == 0.05


def test_configure_archive_sets_dir_pattern_and_tag(
    archive: Path, archive_globals: None
) -> None:
    lottery.configure_archive(archive, 'fulltape')
    assert lottery.PARQUET_DIR == archive
    assert lottery.PARQUET_FILE_PATTERN == '{date}-fulltape.parquet'
    assert lottery.SOURCE_TAG == 'fulltape'

    lottery.configure_archive(archive, 'trades')
    assert lottery.PARQUET_FILE_PATTERN == '{date}-trades.parquet'
    assert lottery.SOURCE_TAG == 'bot_eod'


# ── selection ──────────────────────────────────────────────────


@pytest.fixture
def as_source(archive_globals: None, monkeypatch: pytest.MonkeyPatch):
    """Switch the module's source tag for one test; archive_globals puts it back."""

    def switch(source: str) -> None:
        monkeypatch.setattr(lottery, 'SOURCE_TAG', source)

    return switch


@pytest.mark.parametrize('source', PREDICATES_BY_SOURCE)
@pytest.mark.parametrize('select', PREDICATES)
def test_select_predicates(select: str, source: str, as_source) -> None:
    as_source(source)
    expected = PREDICATES_BY_SOURCE[source][select]
    db = FakeDb(work_dates=[DAY])
    lottery.fetch_unenriched(db, DAY, select)
    fetch_sql = db.executed[-1][0]
    where = fetch_sql.split('WHERE date = %s AND ', 1)[1].split(' ORDER BY')[0]
    assert where == expected

    lottery.list_work_dates(db, select)
    dates_sql = db.executed[-1][0]
    assert f'WHERE {expected}' in dates_sql
    assert dates_sql.endswith('ORDER BY 1')
    # Only 'all' also looks for inversion work (and the flow that makes it doable).
    has_inversion = lottery.inversion_work_all(source) in dates_sql
    assert has_inversion is (select == 'all')
    assert ('net_flow_per_ticker_history' in dates_sql) is (select == 'all')


@pytest.mark.parametrize('source', PREDICATES_BY_SOURCE)
def test_all_work_follows_the_source(source: str, as_source) -> None:
    as_source(source)
    db = FakeDb()
    lottery.fetch_unenriched(db, DAY, 'all')
    fetch_sql = db.executed[-1][0]
    lottery.list_work_dates(db, 'all')
    dates_sql = db.executed[-1][0]
    # The outcome half of the date list: between the subquery's WHERE and its UNION.
    outcome_half = dates_sql.split(
        'SELECT date FROM lottery_finder_fires WHERE ', 1
    )[1].split(' UNION ALL')[0]

    if source == 'fulltape':
        # The marker alone: every row the tape has not examined, whatever
        # another writer left in it.
        assert outcome_half == ALL_TAPE
        for sql in (fetch_sql, dates_sql):
            assert 'peak_ceiling_pct IS NULL' not in sql
            assert 'outcome_source' not in sql
    else:
        assert outcome_half == ALL
        for sql in (fetch_sql, dates_sql):
            assert 'outcome_tape_version' not in sql

    # 'pending' and 'empty' do not depend on the source. (The fetch's select
    # list carries the source's write guard as `writable`, so only its WHERE is
    # the work.)
    for select in ('pending', 'empty'):
        lottery.fetch_unenriched(db, DAY, select)
        fetch_where = db.executed[-1][0].split('WHERE date = %s AND ', 1)[1].split(' ORDER BY')[0]
        assert fetch_where == PREDICATES[select]
        assert 'outcome_tape_version' not in fetch_where
        lottery.list_work_dates(db, select)
        assert f'WHERE {PREDICATES[select]}' in db.executed[-1][0]
        assert 'outcome_tape_version' not in db.executed[-1][0]


def test_work_predicates_cover_every_archive_source() -> None:
    # A source with no 'all' predicate would fail at the first run.
    assert set(lottery.OUTCOME_WORK_ALL) == set(lottery.ARCHIVE_SOURCES.values())


def test_fetch_unenriched_defaults_to_pending() -> None:
    db = FakeDb()
    lottery.fetch_unenriched(db, DAY)
    assert f'WHERE date = %s AND {PENDING} ORDER BY' in db.executed[-1][0]


@pytest.mark.parametrize('select', PREDICATES)
def test_enrich_one_date_selects_what_it_is_told(
    select: str, fulltape: Path, make_db
) -> None:
    db = make_db()

    lottery.enrich_one_date(db, DAY, select=select)

    expected = PREDICATES_BY_SOURCE['fulltape'][select]  # the fixture's source
    assert f'WHERE date = %s AND {expected} ORDER BY' in db.executed[0][0]


@pytest.mark.parametrize('source', FLOW_WORK_BY_SOURCE)
def test_the_flow_fetch_follows_the_sources_work_set(source: str, as_source) -> None:
    as_source(source)
    db = FakeDb()

    lottery.fetch_flow_unfilled(db, DAY)

    sql, params = db.executed[-1]
    assert f'WHERE date = %s AND {FLOW_WORK_BY_SOURCE[source]} ORDER BY id ASC' in sql
    assert lottery.inversion_work_all(source) == FLOW_WORK_BY_SOURCE[source]
    assert params == (DAY,)


def test_the_flow_fetch_reads_what_the_rule_needs() -> None:
    # The columns come in this order, and none of the fetch's text may contain
    # `entry_time_ct, entry_price`, which is how the fake tells the outcome fetch
    # from this one.
    db = FakeDb(flow_fires=[flow_fire_row(1, TSLA, had_value=True), flow_fire_row(2, QQQ)])

    held, blank = lottery.fetch_flow_unfilled(db, DAY)

    assert (
        'SELECT id, option_chain_id, underlying_symbol, option_type, trigger_time_ct, '
        'entry_price, date, entry_time_ct, inserted_at, '
        '(realized_flow_inversion_pct IS NOT NULL) FROM lottery_finder_fires'
    ) in db.executed[-1][0]
    assert 'entry_time_ct, entry_price' not in db.executed[-1][0]
    assert (held.id, held.option_chain_id, held.underlying_symbol, held.option_type) == (
        1, TSLA, 'TSLA', 'C'
    )
    assert held.trigger_time_ct == pd.Timestamp(ENTRY)
    assert held.entry_time_ct == pd.Timestamp(ENTRY)
    assert held.inserted_at == pd.Timestamp(ENTRY + timedelta(seconds=43))
    assert held.entry_price == 1.0
    assert held.fire_date == DAY
    assert held.had_value is True
    assert blank.had_value is False


def test_inversion_work_follows_the_source_and_the_version(monkeypatch) -> None:
    assert set(lottery.INVERSION_WORK_ALL) == set(lottery.ARCHIVE_SOURCES.values())
    assert lottery.inversion_work_all('fulltape') == FLOW_WORK_BY_SOURCE['fulltape']
    assert lottery.inversion_work_all('bot_eod') == FLOW_WORK_BY_SOURCE['bot_eod']
    # Both pairs of parentheses matter: the outer keeps the date test and the
    # version test together when the text is ANDed with others, the inner keeps
    # the OR from taking in the date test.
    assert lottery.inversion_work_all('fulltape', 'f.') == (
        "(f.date >= '2026-12-11' AND "
        '(f.inversion_version IS NULL OR f.inversion_version < 2))'
    )
    assert lottery.inversion_work_all('bot_eod', 'f.') == (
        'f.realized_flow_inversion_pct IS NULL AND f.inversion_source IS NULL'
    )
    # The version and the first day are written into the tape's text from their
    # constants, never passed, and read when the text is built.
    monkeypatch.setattr(lottery, 'INVERSION_VERSION', 3)
    assert lottery.inversion_work_all('fulltape') == (
        "(date >= '2026-12-11' AND (inversion_version IS NULL OR inversion_version < 3))"
    )
    monkeypatch.setattr(lottery, 'NEW_RULE_FROM', '2027-01-04')
    assert lottery.inversion_work_all('fulltape') == (
        "(date >= '2027-01-04' AND (inversion_version IS NULL OR inversion_version < 3))"
    )
    # No placeholder and no percent sign: psycopg2 reads either in a statement
    # it is handed parameters with.
    for source in lottery.INVERSION_WORK_ALL:
        assert '%' not in lottery.inversion_work_all(source)
        assert '%' not in lottery.inversion_work_all(source, 'f.')


def test_list_work_dates_bounds_are_parameters() -> None:
    db = FakeDb(work_dates=['2026-07-22', '2026-07-23'])
    got = lottery.list_work_dates(db, 'pending', since='2026-06-01', through='2026-06-30')
    assert got == ['2026-07-22', '2026-07-23']
    sql, params = db.executed[-1]
    assert 'date >= %s::date' in sql
    assert 'date <= %s::date' in sql
    assert params == ('2026-06-01', '2026-06-30')

    lottery.list_work_dates(db, 'pending', through='2026-06-30')
    sql, params = db.executed[-1]
    assert 'date >= %s::date' not in sql
    assert params == ('2026-06-30',)


def test_list_work_dates_all_bounds_both_halves_of_the_union() -> None:
    db = FakeDb()
    lottery.list_work_dates(db, 'all', since='2026-06-01', through='2026-06-30')
    sql, params = db.executed[-1]
    assert sql.count('date >= %s::date') == 2
    assert sql.count('date <= %s::date') == 2
    assert params == ('2026-06-01', '2026-06-30') * 2


def test_list_work_dates_without_bounds_has_no_parameters() -> None:
    db = FakeDb()
    lottery.list_work_dates(db, 'empty')
    assert db.executed[-1][1] == ()


def test_tape_work_carries_the_version_gate_ahead_of_the_bounds(as_source) -> None:
    # The gate's %s sits in the outcome half of the union, before its bounds.
    as_source('fulltape')
    db = FakeDb()
    lottery.list_work_dates(db, 'all', since='2026-06-01', through='2026-06-30')
    sql, params = db.executed[-1]
    assert params == (lottery.OUTCOME_VERSION, *('2026-06-01', '2026-06-30') * 2)

    lottery.list_work_dates(db, 'all')
    assert db.executed[-1][1] == (lottery.OUTCOME_VERSION,)

    # The fetch's own gate (the `writable` column, in the select list) comes
    # before the day; the work's gate, for 'all', after it.
    lottery.fetch_unenriched(db, DAY, 'all')
    assert db.executed[-1][1] == (lottery.OUTCOME_VERSION, DAY, lottery.OUTCOME_VERSION)
    # pending and empty carry the column's gate only.
    lottery.fetch_unenriched(db, DAY, 'pending')
    assert db.executed[-1][1] == (lottery.OUTCOME_VERSION, DAY)


def test_the_tape_gate_selects_unexamined_and_older_rows_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The gate is real SQL, so run it: the fake cannot evaluate a WHERE. The
    # production predicate text goes into stdlib sqlite3 in memory (it speaks
    # the same IS NULL / OR / < / AND), with sqlite's `?` as the version.
    monkeypatch.setattr(lottery, 'OUTCOME_VERSION', 2)
    gate = lottery.outcome_work_all('fulltape', '', '?')
    other_day = '2026-07-23'
    con = sqlite3.connect(':memory:')
    con.execute('CREATE TABLE fires (id INTEGER PRIMARY KEY, date TEXT, outcome_tape_version INTEGER)')
    con.executemany(
        'INSERT INTO fires VALUES (?, ?, ?)',
        [
            (1, DAY, None),  # never examined: selected
            (2, DAY, 1),  # examined at an older version: selected
            (3, DAY, 2),  # examined at this version: not
            (4, DAY, 3),  # examined at a newer version: not
            # The same markers on another day. Without the gate's parentheses
            # `date = ? AND marker IS NULL OR marker < ?` lets row 6 through.
            (5, other_day, None),
            (6, other_day, 1),
        ],
    )
    # One binding per `?` in the predicate: the day, then the version wherever
    # the gate takes it, so a gate that stops taking one fails on its rows.
    params = (DAY, *[lottery.OUTCOME_VERSION] * gate.count('?'))

    rows = con.execute(
        f'SELECT id FROM fires WHERE date = ? AND {gate} ORDER BY id', params
    ).fetchall()

    assert [row[0] for row in rows] == [1, 2]


def test_a_version_bump_reaches_every_tape_gate(
    fulltape: Path, make_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A row the tape examined at an older version is work again, and every
    # guard lets it through: the gate is the constant, read when it runs.
    monkeypatch.setattr(lottery, 'OUTCOME_VERSION', 2)
    db = make_db(fires=[fire_row(1, TSLA), fire_row(2, AAPL)])

    lottery.list_work_dates(db, 'all')
    assert db.executed[-1][1] == (2,)

    lottery.enrich_one_date(db, DAY, select='all')

    fetch_params = next(p for s, p in db.executed if 'entry_time_ct, entry_price' in s)
    assert fetch_params == (2, DAY, 2)  # the column's gate, the day, the work's gate
    (write,) = db.outcome_writes()
    # The priced UPDATE's gate reads the version carried in its VALUES row.
    assert 'f.outcome_tape_version < v.version' in write.sql
    assert [row[-2:] for row in write.rows] == [('fulltape', 2)]
    # (source, outcome version, marker, gate, ids)
    ((_, stamp_params),) = db.outcome_stamps()
    assert stamp_params == ('fulltape', 2, 2, 2, [2])


# ── the outcome pass: conditional, tagged, counted from the DB ──


# The guard each source's priced UPDATE carries, and what it returns.
TAPE_UPDATE_TAIL = (
    'WHERE f.id = v.id AND prior.id = f.id '
    'AND (f.outcome_tape_version IS NULL OR f.outcome_tape_version < v.version) '
    'RETURNING f.id, prior.peak_ceiling_pct IS NOT NULL AS had_outcome'
)
FILL_UPDATE_TAIL = (
    'WHERE f.id = v.id AND f.peak_ceiling_pct IS NULL AND f.outcome_source IS NULL '
    'RETURNING f.id'
)


@pytest.mark.parametrize(
    ('parquet_format', 'source', 'tail'),
    [('fulltape', 'fulltape', TAPE_UPDATE_TAIL), ('trades', 'bot_eod', FILL_UPDATE_TAIL)],
)
def test_outcome_update_is_conditional_and_tagged(
    parquet_format: str,
    source: str,
    tail: str,
    archive: Path,
    archive_globals: None,
    make_db,
) -> None:
    write_tape(archive, parquet_format)
    lottery.configure_archive(archive, parquet_format)
    db = make_db(fires=[fire_row(1, TSLA)])

    result = lottery.enrich_one_date(db, DAY)

    (write,) = db.outcome_writes()
    assert write.sql.endswith(tail)
    assert 'outcome_source = v.source' in write.sql
    assert 'outcome_version = v.version' in write.sql
    assert 'enriched_at = NOW()' in write.sql
    assert write.template == LOTTERY_UPDATE_TEMPLATE
    assert write.kwargs == {'page_size': 500, 'fetch': True}
    assert [row[-2:] for row in write.rows] == [(source, 1)]
    # Canceled (9.00) and zero-price prints are dropped: the peak is 2.00.
    (row,) = write.rows
    assert row[0] == 1
    assert row[5] == pytest.approx(100.0)
    assert result.outcomes_written == 1
    assert result.outcomes_replaced == 0  # nothing was there to replace


def test_tape_replaces_a_cron_outcome(fulltape: Path, make_db) -> None:
    # The fire already holds a value another writer left (had_outcome).
    db = make_db(fires=[fire_row(1, TSLA, had_outcome=True)])

    result = lottery.enrich_one_date(db, DAY, select='all')

    (write,) = db.outcome_writes()
    # The guard is the marker's version gate alone: no test of the prior
    # outcome or its tag.
    assert write.sql.endswith(TAPE_UPDATE_TAIL)
    where = write.sql.split(' WHERE ', 1)[1]
    assert 'peak_ceiling_pct IS NULL' not in where
    assert 'outcome_source' not in where
    # It sets the tag, the version and the marker with the six values.
    assert 'outcome_source = v.source' in write.sql
    assert 'outcome_version = v.version' in write.sql
    assert 'enriched_at = NOW()' in write.sql
    assert 'outcome_tape_version = v.version' in write.sql
    assert 'lottery_finder_fires AS prior' in write.sql
    assert [row[-2:] for row in write.rows] == [('fulltape', 1)]
    assert result.outcomes_written == 1
    assert result.outcomes_replaced == 1
    assert result.stamped_no_outcome == 0
    assert result.outcomes_kept == 0


def test_written_count_comes_from_returning(fulltape: Path, make_db) -> None:
    db = make_db(fires=[fire_row(i, TSLA) for i in (1, 2, 3)])
    # Another tape run examined fire 3 between our SELECT and our UPDATE.
    db.returning = lambda rows: [(r[0], False) for r in rows if r[0] != 3]

    result = lottery.enrich_one_date(db, DAY)

    assert result.fires_selected == 3
    assert result.outcomes_written == 2
    assert result.fires_written == 2
    assert result.stamped_no_outcome == 0


def test_replaced_count_comes_from_returning(fulltape: Path, make_db) -> None:
    db = make_db(fires=[fire_row(i, TSLA, had_outcome=True) for i in (1, 2, 3)])
    # Another tape run examined fire 3 first, so the guard dropped it.
    db.returning = lambda rows: [(r[0], True) for r in rows if r[0] != 3]

    result = lottery.enrich_one_date(db, DAY, select='all')

    assert result.fires_selected == 3
    assert result.outcomes_written == 2
    assert result.outcomes_replaced == 2  # not the three the fetch saw


def test_replaced_count_follows_the_row_not_the_fetch(fulltape: Path, make_db) -> None:
    # Fire 1 had no outcome at the SELECT but the cron wrote one before our
    # UPDATE; fire 2 is the other way round. The statement's own view of the
    # prior row decides.
    db = make_db(fires=[fire_row(1, TSLA), fire_row(2, QQQ, had_outcome=True)])
    db.returning = lambda rows: [(1, True), (2, False)]

    result = lottery.enrich_one_date(db, DAY, select='all')

    assert result.outcomes_written == 2
    assert result.outcomes_replaced == 1


def test_update_fires_returns_written_and_replaced(make_db) -> None:
    db = make_db()
    db.returning = lambda rows: [(rows[0][0], True), (rows[1][0], False)]
    updates = [(i, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0) for i in (7, 8, 9)]
    assert lottery.update_fires(db, updates, 'fulltape') == (2, 1)
    assert lottery.update_fires(db, [], 'fulltape') == (0, 0)
    assert len(db.values_writes) == 1


def test_unpriced_fires_are_tagged_once(fulltape: Path, make_db) -> None:
    # 2: its only print is before the entry; 3: its chain is not in the tape.
    db = make_db(fires=[fire_row(1, TSLA), fire_row(2, AAPL), fire_row(3, NVDA)])

    result = lottery.enrich_one_date(db, DAY)

    stamps = db.outcome_stamps()
    assert len(stamps) == 1
    # (source, version, marker, gate, ids): one statement for both fires.
    assert stamps[0][1] == ('fulltape', 1, 1, 1, [2, 3])
    assert result.fires_selected == 3
    assert result.outcomes_written == 1
    assert result.stamped_no_outcome == 2
    assert result.outcomes_kept == 0
    assert result.fires_written == 3
    assert [row[0] for write in db.outcome_writes() for row in write.rows] == [1]


def test_unpriced_fire_with_an_outcome_keeps_it(fulltape: Path, make_db) -> None:
    # AAPL's only print is before the entry, but the fire holds a cron value.
    db = make_db(fires=[fire_row(2, AAPL, had_outcome=True)])
    db.stamp_returning = lambda ids: [(True,) for _ in ids]  # the row kept its outcome

    result = lottery.enrich_one_date(db, DAY, select='all')

    ((sql, params),) = db.outcome_stamps()
    # The per-row branch is in the statement: with an outcome (peak_ceiling_pct
    # NOT NULL) the marker is set and the tag and the version stay as they
    # were. The six realized columns are not in the SET at all. enriched_at
    # stays too, unless it is NULL (see the next test).
    assert sql == TAPE_STAMP
    set_clause = sql.split(' SET ', 1)[1].split(' WHERE ', 1)[0]
    for column in ('realized_', 'peak_ceiling_pct =', 'minutes_to_peak'):
        assert column not in set_clause
    assert set_clause.count('ELSE f.outcome_source END') == 1
    assert set_clause.count('ELSE f.outcome_version END') == 1
    assert params == ('fulltape', 1, 1, 1, [2])
    assert result.outcomes_kept == 1
    assert result.stamped_no_outcome == 0
    assert result.outcomes_written == 0
    assert result.fires_written == 0


def test_a_kept_row_without_enriched_at_gets_one(fulltape: Path, make_db) -> None:
    # enriched_at is nullable and nothing in the schema forbids a row with a
    # value and a NULL enriched_at. Such a row would stay in 'pending' for
    # good, and the cron's `enriched_at IS NULL` guard would let it overwrite a
    # row the tape examined, so the keep branch fills it defensively. It fills
    # a missing enriched_at and nothing else.
    db = make_db(fires=[fire_row(2, AAPL, had_outcome=True)])

    lottery.enrich_one_date(db, DAY, select='all')

    ((sql, _),) = db.outcome_stamps()
    set_clause = sql.split(' SET ', 1)[1].split(' WHERE ', 1)[0]
    # No outcome: a fresh enriched_at. An outcome: the one it has, or now if
    # it has none. Never a bare `ELSE f.enriched_at`, which would leave NULL.
    assert (
        'enriched_at = CASE WHEN f.peak_ceiling_pct IS NULL '
        'THEN NOW() ELSE COALESCE(f.enriched_at, NOW()) END'
    ) in set_clause
    assert 'ELSE f.enriched_at END' not in set_clause
    # The values, tag and version of the kept row are still untouched.
    assert 'ELSE f.outcome_source END' in set_clause
    assert 'ELSE f.outcome_version END' in set_clause
    for column in ('realized_', 'peak_ceiling_pct =', 'minutes_to_peak'):
        assert column not in set_clause


def test_unpriced_fire_without_an_outcome_is_tagged(fulltape: Path, make_db) -> None:
    db = make_db(fires=[fire_row(2, AAPL)])
    db.stamp_returning = lambda ids: [(False,) for _ in ids]  # nothing was there

    result = lottery.enrich_one_date(db, DAY, select='all')

    ((sql, params),) = db.outcome_stamps()
    # The same statement tags 'fulltape' and sets the marker on such a row.
    assert sql == TAPE_STAMP
    assert 'THEN %s::text ELSE f.outcome_source END' in sql
    assert 'outcome_tape_version = %s::smallint' in sql
    assert params == ('fulltape', 1, 1, 1, [2])
    assert result.stamped_no_outcome == 1
    assert result.outcomes_kept == 0
    assert result.fires_written == 1


def test_kept_and_stamped_come_from_the_row_not_the_fetch(fulltape: Path, make_db) -> None:
    # The fetch saw fire 2 without an outcome and fire 3 with one. By the time
    # of the stamp the cron had written 2's too, so both rows keep an outcome.
    # The statement's RETURNING, from the row itself, decides: counting from
    # the fetch would give kept 1 and stamped 1.
    db = make_db(fires=[fire_row(2, AAPL), fire_row(3, NVDA, had_outcome=True)])
    db.stamp_returning = lambda ids: [(True,), (True,)]

    result = lottery.enrich_one_date(db, DAY, select='all')

    assert result.outcomes_kept == 2
    assert result.stamped_no_outcome == 0
    assert result.fires_written == 0


def test_stamp_no_outcome_is_conditional_per_row_and_chunked(make_db) -> None:
    db = make_db()
    ids = list(range(1, 1002))

    assert lottery.stamp_no_outcome(db, ids, 'fulltape') == (1001, 0)

    assert {sql for sql, _ in db.executed} == {TAPE_STAMP}
    # (source, outcome version, marker, gate) then the chunk of ids.
    assert [(*p[:4], len(p[4])) for _, p in db.executed] == [
        ('fulltape', 1, 1, 1, 500),
        ('fulltape', 1, 1, 1, 500),
        ('fulltape', 1, 1, 1, 1),
    ]
    assert lottery.stamp_no_outcome(db, [], 'fulltape') == (0, 0)
    assert len(db.executed) == 3


def test_bot_eod_stamp_is_conditional_and_chunked(make_db) -> None:
    db = make_db()
    ids = list(range(1, 1002))

    assert lottery.stamp_no_outcome(db, ids, 'bot_eod') == (1001, 0)

    assert {sql for sql, _ in db.executed} == {FILL_STAMP}
    assert [(p[0], p[1], len(p[2])) for _, p in db.executed] == [
        ('bot_eod', 1, 500),
        ('bot_eod', 1, 500),
        ('bot_eod', 1, 1),
    ]
    assert lottery.stamp_no_outcome(db, [], 'bot_eod') == (0, 0)
    assert len(db.executed) == 3


def test_stamp_counts_come_from_what_the_database_returned(
    make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # fulltape: one RETURNING row per row examined. Another tape run took 6.
    tape = make_db()
    tape.stamp_returning = lambda ids: [(True,), (False,)]
    assert lottery.stamp_no_outcome(tape, [5, 6, 7], 'fulltape') == (1, 1)
    # bot_eod: the statement's rowcount; the cron already filled two of three.
    fill = make_db()
    fill.stamp_rowcount = 1
    assert lottery.stamp_no_outcome(fill, [5, 6, 7], 'bot_eod') == (1, 0)
    captured = capsys.readouterr()
    assert captured.err == ''
    assert 'WARN' not in captured.out


def test_bot_eod_never_sets_the_marker_or_replaces(
    archive: Path, archive_globals: None, make_db
) -> None:
    write_tape(archive, 'trades')
    lottery.configure_archive(archive, 'trades')
    # Both fires hold an outcome; fill-only never touches such a row.
    db = make_db(
        fires=[fire_row(1, TSLA, had_outcome=True), fire_row(2, AAPL, had_outcome=True)]
    )

    result = lottery.enrich_one_date(db, DAY, select='all')

    statements = [sql for sql, _ in db.executed] + [w.sql for w in db.values_writes]
    assert statements
    assert not [s for s in statements if 'outcome_tape_version' in s]
    (write,) = db.outcome_writes()
    assert write.sql.endswith(FILL_UPDATE_TAIL)
    assert 'prior' not in write.sql
    ((stamp, params),) = db.outcome_stamps()
    assert stamp == FILL_STAMP
    assert params == ('bot_eod', 1, [2])
    assert (result.outcomes_replaced, result.outcomes_kept) == (0, 0)
    assert (result.outcomes_written, result.stamped_no_outcome) == (1, 1)


# ── the priced UPDATE's casts, and an entry price that can't be used ──


@pytest.mark.parametrize('source', ['fulltape', 'bot_eod'])
def test_the_priced_template_casts_all_six_realized_columns(source: str, make_db) -> None:
    # A VALUES column that is NULL in every row of a batch is typed text, and
    # assigning text to a numeric column fails the whole UPDATE ("column ... is
    # of type numeric but expression is of type text"). So each of the six is
    # cast, and a batch whose six values are all NULL carries the same template.
    db = make_db()

    lottery.update_fires(db, [(1, None, None, None, None, None, None)], source)

    (write,) = db.values_writes
    assert write.template == LOTTERY_UPDATE_TEMPLATE
    middle = write.template.removeprefix('(%s::bigint, ').removesuffix(
        ', %s::text, %s::smallint)'
    )
    assert middle.split(', ') == ['%s::numeric'] * 6


def _fire_with_entry(entry_price: float) -> lottery.Fire:
    return lottery.Fire(
        id=1,
        option_chain_id=TSLA,
        entry_time_ct=pd.Timestamp(ENTRY),
        entry_price=entry_price,
    )


@pytest.mark.parametrize(
    'entry', [0.0, -1.0, float('nan'), float('inf'), float('-inf')]
)
def test_compute_fire_outcomes_refuses_an_unusable_entry(entry: float) -> None:
    # NUMERIC NOT NULL can hold NaN and Infinity, and 0 is a legal number.
    # None of them is a price to divide by: an entry of 0 raised
    # ZeroDivisionError and aborted the day, NaN was written as a "value", and
    # Infinity only warned its way to NaN. A warning is an error here.
    with warnings.catch_warnings():
        warnings.simplefilter('error')
        res = lottery.compute_fire_outcomes(
            _fire_with_entry(entry), _chain_frame([1.1, 1.2])
        )
    assert res is None


def test_compute_fire_outcomes_never_returns_a_non_finite_value() -> None:
    # `price > 0` in the loader lets an infinite print through. Written, the
    # outcome would count as a value and the fire would never be picked again.
    with warnings.catch_warnings():
        warnings.simplefilter('error')
        res = lottery.compute_fire_outcomes(
            _fire_with_entry(1.0), _chain_frame([1.1, float('inf')])
        )
    assert res is None


def test_compute_fire_outcomes_keeps_a_finite_result() -> None:
    res = lottery.compute_fire_outcomes(
        _fire_with_entry(1.0), _chain_frame([1.1, 1.5, 1.2])
    )
    assert res is not None
    assert len(res) == 6
    assert all(math.isfinite(v) for v in res)
    trail, hard30, tier50, eod, peak, mtp = res
    assert peak == pytest.approx(50.0)
    assert eod == pytest.approx(20.0)
    assert mtp == pytest.approx(2.0)  # the 1.5 print, two minutes in


def test_minutes_to_peak_is_an_offset_and_never_none() -> None:
    # Not None at the entry: a peak at the first post-entry print is offset 0.0,
    # an empty list is 0.0, and equal peaks resolve to the first.
    assert lottery.minutes_to_peak([1.5, 1.2, 1.1], [0.0, 5.0, 9.0]) == 0.0
    assert lottery.minutes_to_peak([], []) == 0.0
    assert lottery.minutes_to_peak([1.0, 1.4, 1.4], [2.0, 6.0, 9.0]) == 6.0


def test_an_unusable_entry_is_stamped_not_written(
    fulltape: Path, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # 1 is fine. 2 has an entry of 0 (it raised and aborted the day), 3 NaN, 4
    # Infinity. 5 has no chain in the tape and 6 only a print before its entry.
    # 7 has no chain AND a NaN entry: it counts once, as no-chain, because the
    # chain is checked first.
    db = make_db(
        fires=[
            fire_row(1, TSLA),
            fire_row(2, TSLA, entry_price=Decimal('0')),
            fire_row(3, QQQ, entry_price=Decimal('NaN')),
            fire_row(4, TSLA, entry_price=Decimal('Infinity')),
            fire_row(5, NVDA),
            fire_row(6, AAPL),
            fire_row(7, NVDA, entry_price=Decimal('NaN')),
        ]
    )

    result = lottery.enrich_one_date(db, DAY, select='all')  # raises nothing

    rows = [row for w in db.outcome_writes() for row in w.rows]
    assert [row[0] for row in rows] == [1]
    assert all(math.isfinite(v) for row in rows for v in row[1:7])
    ((_, params),) = db.outcome_stamps()
    assert params == ('fulltape', 1, 1, 1, [2, 3, 4, 5, 6, 7])
    assert result.outcomes_written == 1
    assert result.stamped_no_outcome == 6
    # The log says why, and does not call a bad entry a missing print. Fire 7
    # is a no-chain, not a bad-entry, so the three counts add up to the six.
    out = capsys.readouterr().out
    assert '(unpriced: 2 no-chain, 3 bad-entry, 1 no-usable-prints)' in out


def test_an_infinite_print_is_stamped_not_written(
    archive: Path, archive_globals: None, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    pd.DataFrame(
        {
            'executed_at': [minute(1), minute(2)],
            'option_chain_id': TSLA,
            'price': [1.1, float('inf')],
            'canceled': [False, False],
        }
    ).to_parquet(archive / f'{DAY}-fulltape.parquet')
    lottery.configure_archive(archive, 'fulltape')
    db = make_db(fires=[fire_row(1, TSLA)])

    result = lottery.enrich_one_date(db, DAY, select='all')

    assert db.outcome_writes() == []
    ((_, params),) = db.outcome_stamps()
    assert params == ('fulltape', 1, 1, 1, [1])
    assert result.outcomes_written == 0
    assert result.stamped_no_outcome == 1
    assert '(unpriced: 0 no-chain, 0 bad-entry, 1 no-usable-prints)' in capsys.readouterr().out


# ── the flow-inversion pass ────────────────────────────────────


def test_flow_missing_is_left_and_not_selected(fulltape: Path, make_db) -> None:
    db = make_db(
        flow_fires=[flow_fire_row(4, QQQ)],
        flow={('QQQ', 'C'): []},
        work_dates=[DAY],
    )

    result = lottery.enrich_one_date(db, DAY, select='all')

    assert result.flow_selected == 1
    assert result.flow_input_missing == 1
    assert result.flow_written == 0
    assert result.flow_stamped_undefined == 0
    assert db.flow_writes() == []
    assert db.stamps('inversion_source') == []
    assert db.updates_run() == []

    # And a day is listed for inversion work only while the matched side's
    # flow exists for that UTC day.
    lottery.list_work_dates(db, 'all')
    sql = db.executed[-1][0]
    assert (
        'SELECT DISTINCT date, underlying_symbol, option_type '
        f'FROM lottery_finder_fires WHERE {FLOW_WORK_BY_SOURCE["fulltape"]}'
    ) in sql
    assert 'CROSS JOIN LATERAL (SELECT 1 FROM net_flow_per_ticker_history n' in sql
    assert 'n.ticker = w.underlying_symbol' in sql
    assert "n.ts >= w.date::timestamp AT TIME ZONE 'UTC'" in sql
    assert "n.ts < (w.date + 1)::timestamp AT TIME ZONE 'UTC'" in sql
    assert (
        "CASE WHEN w.option_type = 'C' THEN n.net_call_prem "
        'ELSE n.net_put_prem END IS NOT NULL'
    ) in sql


def test_the_flow_half_of_the_date_list_is_a_lateral_probe_with_a_limit(make_db) -> None:
    # The flow half is a LATERAL subquery that ends in LIMIT 1, never an EXISTS.
    # Postgres drops a LIMIT inside an EXISTS and then flattens it into a hash
    # semi join on the ticker alone: with every fire in the work set that hashed
    # all 7.9M rows of net_flow_per_ticker_history and ran past 100 s on
    # production, against a 300 s statement limit. A LATERAL that has a LIMIT is
    # never flattened, so each (date, ticker, side) group costs one index probe.
    db = make_db()

    lottery.list_work_dates(db, 'all')

    sql = db.executed[-1][0]
    assert 'EXISTS' not in sql
    lateral = re.search(r'\) w CROSS JOIN LATERAL \((SELECT 1 FROM .*?)\) has_flow \) d ', sql)
    assert lateral is not None, sql
    probe = lateral.group(1)
    assert probe.endswith(' IS NOT NULL LIMIT 1')
    # The probe is the whole flow condition: the ticker and the UTC day.
    assert 'FROM net_flow_per_ticker_history n' in probe
    assert 'n.ticker = w.underlying_symbol' in probe
    assert probe.count('n.ts') == 2
    # One row at most a group, and the outer query is DISTINCT.
    assert sql.startswith('SELECT DISTINCT date::text FROM (')


def test_flat_flow_holds_to_the_close(fulltape: Path, make_db) -> None:
    # Ten minutes of flow, all zero: no rollover, so the fire is held and priced
    # at the bid of its last quote before 15:00 CT (minute 20: price 2.00, bid
    # 1.95, +95% on a 1.00 entry). The old rule left such a fire with no value.
    db = make_db(flow_fires=[flow_fire_row(4, QQQ)], flow={('QQQ', 'C'): flat_flow()})

    result = lottery.enrich_one_date(db, DAY)

    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 0
    assert result.flow_input_missing == 0
    assert db.stamps('inversion_source') == []
    (write,) = db.flow_writes()
    (row,) = write.rows
    assert row[0] == 4
    assert row[1] == pytest.approx(95.0)
    assert row[2:] == ('fulltape', 2)


def test_flow_with_no_chain_or_no_print_after_the_trigger_is_tagged(
    fulltape: Path, make_db
) -> None:
    # NVDA is not in the tape (no_chain); AAPL's only print is before the
    # trigger (no usable quote from the entry on). Neither needs the flow to
    # exist. The stamp blanks the value as well as tagging the fire, so nothing
    # the old rule wrote can outlive a pass of the tape.
    db = make_db(
        flow_fires=[flow_fire_row(2, AAPL), flow_fire_row(3, NVDA)],
        flow={('AAPL', 'C'): flat_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    assert result.flow_stamped_undefined == 2
    assert result.flow_input_missing == 0
    ((sql, params),) = db.stamps('inversion_source')
    assert sql == TAPE_INVERSION_STAMP
    assert params == ('fulltape', 2, [2, 3])


def test_flow_value_written_with_tag(fulltape: Path, make_db) -> None:
    # The flow turns over at minute 9 (its rows are known one minute after their
    # stamp), the signal comes at minute 16, and that minute's print is 1.80 with
    # a bid of 1.75: +75% on a 1.00 entry. The old rule's answer was a mid from
    # a minute earlier.
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    (write,) = db.flow_writes()
    assert 'WHERE f.id = v.id' in write.sql
    assert (
        f"AND (f.date >= '{NEW_RULE_DAY}' AND "
        '(f.inversion_version IS NULL OR f.inversion_version < 2))'
    ) in write.sql
    assert 'f.inversion_source IS NULL' not in write.sql
    assert write.sql.endswith('RETURNING f.id')
    assert 'inversion_source = v.source' in write.sql
    assert 'inversion_version = v.version' in write.sql
    assert write.template == '(%s::bigint, %s::numeric, %s::text, %s::smallint)'
    assert write.kwargs == {'page_size': 500, 'fetch': True}
    (row,) = write.rows
    assert row[0] == 1
    assert row[1] == pytest.approx(75.0)
    assert row[2:] == ('fulltape', 2)
    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 0
    assert db.stamps('inversion_source') == []
    assert db.valued_count_reads() == []  # nothing held a value, so nothing could be lost


def test_an_old_value_is_replaced(fulltape: Path, make_db) -> None:
    # The fire holds a value of the old rule (version 1). The tape prices it, so
    # the write goes through under the same guard and the day's total is never read.
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA, had_value=True)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    (write,) = db.flow_writes()
    assert write.rows == [(1, pytest.approx(75.0), 'fulltape', 2)]
    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 0
    assert db.valued_count_reads() == []


def test_an_old_value_the_tape_cannot_price_is_blanked(
    fulltape: Path, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # 1 of the day's 100 values would be lost: under the 5% line, so the pass
    # goes on, blanks it and tags it, and says so.
    db = make_db(
        flow_fires=[flow_fire_row(3, NVDA, had_value=True)],
        day_values=100,
    )

    result = lottery.enrich_one_date(db, DAY)

    assert result.flow_written == 0
    assert result.flow_stamped_undefined == 1
    ((sql, params),) = db.stamps('inversion_source')
    assert sql == TAPE_INVERSION_STAMP
    assert params == ('fulltape', 2, [3])
    assert db.valued_count_reads() == [(DAY,)]
    # The count is read before anything is written.
    sent = [s for s, _ in db.executed]
    assert sent.index(VALUED_COUNT) < sent.index(TAPE_INVERSION_STAMP)
    assert '[flow-inv] would lose 1 of 100 values (1.0%)' in capsys.readouterr().out


@pytest.mark.parametrize(
    ('lost', 'refused'),
    [pytest.param(6, True, id='6-of-100-is-refused'), pytest.param(5, False, id='5-of-100-passes')],
)
def test_a_day_that_would_lose_values_is_refused(
    lost: int, refused: bool, fulltape: Path, make_db
) -> None:
    # Fire 1 is priced; the others hold a value the tape cannot price (no chain).
    # Of the day's 100 values, more than 5 lost refuses the whole pass: the priced
    # fire is not written either.
    db = make_db(
        flow_fires=[
            flow_fire_row(1, TSLA),
            *(flow_fire_row(10 + i, NVDA, had_value=True) for i in range(lost)),
        ],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
        day_values=100,
    )

    if refused:
        with pytest.raises(lottery.LostValuesError, match=rf'{DAY}.*{lost} of 100'):
            lottery.enrich_one_date(db, DAY)
        assert db.flow_writes() == []
        assert db.stamps('inversion_source') == []
        assert db.updates_run() == []
        assert db.commits == 0
    else:
        result = lottery.enrich_one_date(db, DAY)
        assert result.flow_written == 1
        assert result.flow_stamped_undefined == 5
        assert db.stamps('inversion_source')[0][1] == ('fulltape', 2, [10, 11, 12, 13, 14])
    assert db.valued_count_reads() == [(DAY,)]


def test_a_dry_run_of_a_refused_day_says_so_and_does_not_raise(
    fulltape: Path, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    db = make_db(
        flow_fires=[flow_fire_row(10 + i, NVDA, had_value=True) for i in range(6)],
        day_values=100,
    )

    result = lottery.enrich_one_date(db, DAY, dry_run=True)

    assert '[flow-inv] would lose 6 of 100 values (6.0%)' in capsys.readouterr().out
    assert result.flow_stamped_undefined == 6
    assert db.values_writes == []
    assert db.updates_run() == []


def test_leftovers_of_a_finished_day_do_not_trip_the_guard(fulltape: Path, make_db) -> None:
    # A day the nightly has mostly redone: 10 fires are left, every one holding an
    # old value, and one of them can't be priced. That is 10% of the leftovers
    # but 0.025% of the 4,000 values the day holds, and the day's is the share
    # the guard measures.
    db = make_db(
        flow_fires=[
            *(flow_fire_row(i, TSLA, had_value=True) for i in range(1, 10)),
            flow_fire_row(10, NVDA, had_value=True),
        ],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
        day_values=4000,
    )

    result = lottery.enrich_one_date(db, DAY)

    assert result.flow_written == 9
    assert result.flow_stamped_undefined == 1
    assert db.valued_count_reads() == [(DAY,)]


@pytest.mark.parametrize(
    ('day_values', 'lost', 'said'),
    [
        pytest.param(0, 2, '2 of 2 values (100.0%)', id='a-count-of-0'),
        pytest.param(1, 3, '3 of 3 values (100.0%)', id='a-count-under-what-is-lost'),
    ],
)
def test_a_count_under_what_is_lost_is_read_as_all_lost(
    day_values: int, lost: int, said: str, fulltape: Path, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # The day's count of valued fires can come back under the fires this pass is
    # about to blank (a value cleared between the two reads, say). The guard
    # reads that as everything lost: a refusal, never a division by zero.
    db = make_db(
        flow_fires=[flow_fire_row(10 + i, NVDA, had_value=True) for i in range(lost)],
        day_values=day_values,
    )

    with pytest.raises(lottery.LostValuesError, match=rf'{DAY}.*{re.escape(said)}'):
        lottery.enrich_one_date(db, DAY)

    assert f'[flow-inv] would lose {said}' in capsys.readouterr().out
    assert db.stamps('inversion_source') == []
    assert db.commits == 0


def test_a_failing_count_propagates_and_nothing_is_written(fulltape: Path, make_db) -> None:
    # The guard's read of the day's total is the first statement of the pass that
    # needs the database after the net flow: if it fails, the error surfaces as
    # it is and neither the priced fire nor the stamp is written.
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA), flow_fire_row(2, NVDA, had_value=True)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
        day_values=100,
    )
    db.fail_when = lambda sql: sql == VALUED_COUNT

    with pytest.raises(psycopg2.OperationalError, match='server closed'):
        lottery.enrich_one_date(db, DAY)

    assert db.valued_count_reads() == [(DAY,)]  # sent once, never retried
    assert db.flow_writes() == []
    assert db.stamps('inversion_source') == []
    assert db.commits == 0


def test_a_fire_with_a_value_and_no_net_flow_keeps_it(fulltape: Path, make_db) -> None:
    # No net flow yet is "not decided": the old value and its version stay, and
    # the fire counts as lost to no one.
    db = make_db(
        flow_fires=[flow_fire_row(4, QQQ, had_value=True)],
        flow={('QQQ', 'C'): []},
    )

    result = lottery.enrich_one_date(db, DAY)

    assert result.flow_input_missing == 1
    assert db.flow_writes() == []
    assert db.stamps('inversion_source') == []
    assert db.valued_count_reads() == []


def test_the_pass_reads_exit_settings_when_it_runs(
    fulltape: Path, make_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Same fire and flow as test_flow_value_written_with_tag, which gives +75%
    # under the defaults. A 30 minute grace, patched in after import, blocks
    # every signal in 20 minutes of flow, so the fire is held to the close
    # (minute 20: bid 1.95, +95%). A default frozen into the signature at import
    # would have ignored the patch.
    monkeypatch.setattr(lottery, 'EXIT_SETTINGS', lottery.ExitSettings(grace_min=30))
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    lottery.enrich_one_date(db, DAY)

    (write,) = db.flow_writes()
    assert write.rows == [(1, pytest.approx(95.0), 'fulltape', 2)]


# What the pass hands the rule as the trigger, the entry and the insert time.
# Every row is a TSLA fire on rising_then_falling_flow under the default
# settings, against prints that climb 0.05 a minute from minute 1 (the bid is
# 0.05 under the print): minute m has bid 0.95 + 0.05 m. Times are minutes from
# ENTRY. flow_fire_row used to set all three to ENTRY, so swapping any two went
# unseen. The expected values are worked by hand (see the comments).
TIMES_REACH_THE_RULE = [
    # The flow's range turns over at minute 9 and a 3 minute run, 5 minutes behind
    # the peak, completes at minute 16 (peak + 7): the bid there is 1.75, +75%.
    # The insert is 43 s after the entry (2m43s after the trigger): a live fire
    # on screen at minute 2m43s, long before the signal.
    pytest.param(0, 2, 2 + 43 / 60, 75.0, id='live-with-the-usual-lag'),
    # Inserted 25 minutes after the trigger: still live (under 30 minutes), so
    # it reaches the screen at minute 25. The signal cannot come before it, no
    # quote follows minute 25, so the fire is held to the close: the last bid,
    # minute 20's 1.95, +95%.
    pytest.param(0, 2, 25, 95.0, id='live-and-seen-late'),
    # Inserted 3 hours after the trigger: rebuilt from history, nobody saw the
    # alert, so the screen time is the entry (minute 2) and the signal stands.
    pytest.param(0, 2, 180, 75.0, id='rebuilt-from-history'),
    # Triggered at minute 10, after the flow's peak: the series starts there and
    # only falls, so its peak is the alert itself (index 0) and a run of 3
    # minutes 5 behind it completes at index 7: minute 17, bid 1.80, +80%. The
    # entry (minute 12) and insert (+43 s) are on screen by index 3.
    pytest.param(10, 12, 12 + 43 / 60, 80.0, id='triggered-after-the-peak'),
]


@pytest.mark.parametrize(('trigger', 'entry', 'inserted', 'expected'), TIMES_REACH_THE_RULE)
def test_the_trigger_the_entry_and_the_insert_time_reach_the_rule_in_their_places(
    trigger: float, entry: float, inserted: float, expected: float, fulltape: Path, make_db
) -> None:
    db = make_db(
        flow_fires=[
            flow_fire_row(
                1,
                TSLA,
                trigger=minute(trigger),
                entry=minute(entry),
                inserted_at=minute(inserted),
            )
        ],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    lottery.enrich_one_date(db, DAY)

    (write,) = db.flow_writes()
    assert write.rows == [(1, pytest.approx(expected), 'fulltape', 2)]


def test_an_entry_after_the_last_quote_is_not_priced_by_an_earlier_one(
    archive: Path, archive_globals: None, make_db
) -> None:
    # Triggered at minute 0 and entered at minute 3, with the contract's only
    # quotes at minutes 1 and 2, between the two. Nobody could sell after the
    # entry, so the fire is unpriced: it is stamped, not priced at minute 2's
    # bid. A pass that read the trigger as the entry would find the quotes.
    rows = [
        {
            'executed_at': minute(m),
            'option_chain_id': TSLA,
            'price': 1.0 + 0.05 * m,
            'canceled': False,
            'nbbo_bid': 0.95 + 0.05 * m,
            'nbbo_ask': 1.05 + 0.05 * m,
            'size': 1,
        }
        for m in (1, 2)
    ]
    pd.DataFrame(rows).to_parquet(archive / f'{DAY}-fulltape.parquet')
    lottery.configure_archive(archive, 'fulltape')
    db = make_db(
        flow_fires=[
            flow_fire_row(1, TSLA, trigger=minute(0), entry=minute(3))
        ],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    assert db.flow_writes() == []
    ((_, params),) = db.stamps('inversion_source')
    assert params == ('fulltape', 2, [1])
    assert (result.flow_written, result.flow_stamped_undefined) == (0, 1)


def test_quotes_are_built_once_per_chain(
    fulltape: Path, make_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = lottery.usable_quotes
    built: list[int] = []

    def counting(chain_df):
        built.append(len(chain_df))
        return real(chain_df)

    monkeypatch.setattr(lottery, 'usable_quotes', counting)
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA), flow_fire_row(2, TSLA), flow_fire_row(3, QQQ)],
        flow={('TSLA', 'C'): rising_then_falling_flow(), ('QQQ', 'C'): flat_flow()},
    )

    lottery.enrich_one_date(db, DAY)

    assert len(built) == 2  # TSLA once, QQQ once
    assert [row[0] for w in db.flow_writes() for row in w.rows] == [1, 2, 3]


def test_the_tape_work_set_is_parenthesized(fulltape: Path, make_db) -> None:
    # The work set is always joined to other tests with AND: without its
    # parentheses `a OR b AND c` would pick up every old fire in the table. Every
    # statement that carries it has them, and the version sits in the text, so no
    # statement takes an extra parameter for it.
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA), flow_fire_row(3, NVDA)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )
    lottery.fetch_flow_unfilled(db, DAY)
    lottery.list_work_dates(db, 'all', since='2026-06-01', through='2026-06-30')
    lottery.enrich_one_date(db, DAY)

    statements = [
        (sql, params)
        for sql, params in db.executed
        if 'inversion_version IS NULL' in sql
    ] + [(w.sql, None) for w in db.flow_writes()]
    assert len(statements) == 5  # two fetches, the date list, the priced UPDATE, the stamp
    for sql, _ in statements:
        found = list(
            re.finditer(r'(?:f\.)?inversion_version IS NULL OR (?:f\.)?inversion_version < 2', sql)
        )
        assert found, sql
        # The version test's own pair, so the OR does not take in the date test ...
        for m in found:
            assert sql[m.start() - 1] == '(' and sql[m.end()] == ')', sql
        # ... and the whole work set's pair around the date test and that, so
        # the statement's other tests cannot take either apart.
        alias = 'f.' if 'f.inversion_version' in sql else ''
        assert lottery.inversion_work_all('fulltape', alias) in sql, sql
    params = [p for _, p in statements if p is not None]
    assert params.count((DAY,)) == 2  # both flow fetches: the day, nothing else
    # The date list: the outcome gate's version, then the bounds for each half.
    bounds = ('2026-06-01', '2026-06-30')
    assert (lottery.OUTCOME_VERSION, *bounds, *bounds) in params
    assert ('fulltape', 2, [3]) in params  # the stamp: source, version, ids


def test_bot_eod_still_only_fills(
    archive: Path, archive_globals: None, make_db
) -> None:
    # Bot-EOD's flow pass is unchanged: its work set, its priced UPDATE and its
    # stamp read as they did, and a fire it cannot price stays a blank to tag.
    write_tape(archive, 'trades')
    lottery.configure_archive(archive, 'trades')
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA), flow_fire_row(3, NVDA)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    fetch = next(
        sql for sql, _ in db.executed if 'trigger_time_ct' in sql and 'inserted_at' in sql
    )
    assert f'WHERE date = %s AND {FLOW_WORK_BY_SOURCE["bot_eod"]} ORDER BY id ASC' in fetch
    assert 'entry_time_ct, inserted_at, (realized_flow_inversion_pct IS NOT NULL)' in fetch
    (write,) = db.flow_writes()
    assert 'AND f.realized_flow_inversion_pct IS NULL AND f.inversion_source IS NULL' in write.sql
    assert 'inversion_version <' not in write.sql
    assert write.rows == [(1, pytest.approx(75.0), 'bot_eod', 2)]
    ((sql, params),) = db.stamps('inversion_source')
    assert sql == FILL_INVERSION_STAMP
    assert 'realized_flow_inversion_pct = NULL' not in sql
    assert params == ('bot_eod', 2, [3])
    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 1
    assert db.valued_count_reads() == []


def test_flow_unusable_entry_is_tagged_not_written(
    fulltape: Path, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # The rule divides by the entry price. An entry of 0 raised
    # ZeroDivisionError after the main pass had committed, so the day aborted at
    # the flow pass on every rerun, and an entry of -1 wrote a finite -275.0 as
    # a value. 1 is fine; 2 has entry 0, 3 entry -1, 4 Infinity. 5 has no chain
    # AND a NaN entry (counted once, as no-chain: the chain is checked first).
    # 6 has a NaN entry and no net flow: a bad entry never improves when flow
    # arrives, so it is stamped now and not left for later.
    db = make_db(
        flow_fires=[
            flow_fire_row(1, TSLA),
            flow_fire_row(2, TSLA, Decimal('0')),
            flow_fire_row(3, TSLA, Decimal('-1')),
            flow_fire_row(4, TSLA, Decimal('Infinity')),
            flow_fire_row(5, NVDA, Decimal('NaN')),
            flow_fire_row(6, QQQ, Decimal('NaN')),
        ],
        flow={('TSLA', 'C'): rising_then_falling_flow(), ('QQQ', 'C'): []},
    )

    result = lottery.enrich_one_date(db, DAY)  # raises nothing

    rows = [row for w in db.flow_writes() for row in w.rows]
    assert [row[0] for row in rows] == [1]
    assert rows[0][1] == pytest.approx(75.0)
    ((_, params),) = db.stamps('inversion_source')
    assert params == ('fulltape', 2, [2, 3, 4, 5, 6])
    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 5
    assert result.flow_input_missing == 0
    # Counted like the other undefined reasons, in the pass's status lines.
    out = capsys.readouterr().out
    assert '[flow-inv]   bad_entry: 4' in out
    assert '[flow-inv]   no_chain: 1' in out


def test_flow_non_finite_exit_is_tagged_not_written(fulltape: Path, make_db) -> None:
    # A NaN entry (NUMERIC can hold it) must never be written as a "value": it
    # is refused before the rule runs (see the unusable-entry test above) and the
    # fire is stamped.
    db = make_db(
        flow_fires=[
            flow_fire_row(1, TSLA, Decimal('NaN')),
            flow_fire_row(2, TSLA),
        ],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    assert [row[0] for w in db.flow_writes() for row in w.rows] == [2]
    ((_, params),) = db.stamps('inversion_source')
    assert params == ('fulltape', 2, [1])
    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 1


def test_flow_infinite_quote_is_skipped(
    archive: Path, archive_globals: None, make_db
) -> None:
    # The loader keeps a quote of infinity (its price is above 0), but a quote
    # whose ask is not a finite number is not one anybody could sell into: the
    # rule skips it. The signal for this flow is minute 16, so the fire sells at
    # the next usable quote, minute 17's bid of 1.80 (+80%), and nothing
    # non-finite is written.
    rows = []
    for m in range(1, 21):
        price = 1.0 + 0.05 * m
        rows.append(
            {
                'executed_at': minute(m),
                'option_chain_id': TSLA,
                'price': price,
                'canceled': False,
                'nbbo_bid': price - 0.05,
                'nbbo_ask': float('inf') if m == 16 else price + 0.05,
                'size': 1,
            }
        )
    pd.DataFrame(rows).to_parquet(archive / f'{DAY}-fulltape.parquet')
    lottery.configure_archive(archive, 'fulltape')
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )

    result = lottery.enrich_one_date(db, DAY)

    (write,) = db.flow_writes()
    assert write.rows == [(1, pytest.approx(80.0), 'fulltape', 2)]
    assert db.stamps('inversion_source') == []
    assert result.flow_written == 1
    assert result.flow_stamped_undefined == 0


@pytest.mark.parametrize(('side', 'column'), [('C', 'net_call_prem'), ('P', 'net_put_prem')])
def test_matched_flow_window_is_exactly_24_hours(side: str, column: str) -> None:
    # '1 day' on a timestamptz is a calendar day in the session zone: 23 or 25
    # hours across a DST change, while list_work_dates' flow probe is exactly 24.
    db = FakeDb()

    lottery.load_matched_flow(db, DAY, 'TSLA', side)

    sql, params = db.executed[-1]
    assert sql.startswith(f'SELECT ts, {column} FROM net_flow_per_ticker_history')
    assert "AND ts < %s::timestamptz + INTERVAL '24 hours'" in sql
    assert "'1 day'" not in sql
    assert params == ('TSLA', f'{DAY}T00:00:00Z', f'{DAY}T00:00:00Z')


def test_flow_tag_follows_the_archive(archive: Path, archive_globals: None, make_db) -> None:
    write_tape(archive, 'trades')
    lottery.configure_archive(archive, 'trades')
    # QQQ's flat flow is held to the close and written; NVDA has no chain.
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA), flow_fire_row(4, QQQ), flow_fire_row(5, NVDA)],
        flow={('TSLA', 'C'): rising_then_falling_flow(), ('QQQ', 'C'): flat_flow()},
    )

    lottery.enrich_one_date(db, DAY)

    assert [row[2:] for w in db.flow_writes() for row in w.rows] == [
        ('bot_eod', 2),
        ('bot_eod', 2),
    ]
    ((_, params),) = db.stamps('inversion_source')
    assert params == ('bot_eod', 2, [5])


def test_flow_written_count_comes_from_returning(fulltape: Path, make_db) -> None:
    db = make_db(
        flow_fires=[flow_fire_row(1, TSLA)],
        flow={('TSLA', 'C'): rising_then_falling_flow()},
    )
    db.returning = lambda rows: []  # the cron wrote it first

    result = lottery.enrich_one_date(db, DAY)

    assert result.flow_selected == 1
    assert result.flow_written == 0
    assert result.flow_stamped_undefined == 0


def test_inversion_stamp_is_conditional_and_chunked(make_db) -> None:
    db = make_db()
    db.stamp_rowcount = 2
    ids = list(range(1, 1002))

    assert lottery.stamp_inversion_undefined(db, ids, 'fulltape') == 6
    assert [len(p[2]) for _, p in db.executed] == [500, 500, 1]
    assert lottery.stamp_inversion_undefined(db, [], 'fulltape') == 0


def test_update_flow_inversion_returns_the_returned_row_count(make_db) -> None:
    db = make_db()
    db.returning = lambda rows: [(rows[0][0],)]
    assert lottery.update_flow_inversion(db, [(7, 1.5), (8, 2.5)], 'fulltape') == 1
    assert lottery.update_flow_inversion(db, [], 'fulltape') == 0
    assert len(db.values_writes) == 1


# ── legacy and new layouts enrich identically ──────────────────


def _day_db(make_db) -> FakeDb:
    return make_db(
        fires=[
            fire_row(1, TSLA),  # priced
            fire_row(2, AAPL),  # only print before the entry
            fire_row(3, NVDA),  # chain not in the tape
            fire_row(4, QQQ),  # priced
        ],
        flow_fires=[
            flow_fire_row(1, TSLA),  # exit written
            flow_fire_row(2, AAPL),  # no print after the trigger
            flow_fire_row(3, NVDA),  # no chain
            flow_fire_row(4, QQQ),  # no flow rows: left
        ],
        flow={
            ('TSLA', 'C'): rising_then_falling_flow(),
            ('AAPL', 'C'): flat_flow(),
            ('QQQ', 'C'): [],
        },
    )


def test_lottery_legacy_and_new_layouts_agree(
    tmp_path: Path, archive_globals: None, make_db
) -> None:
    outcomes = {}
    for layout in ('legacy', 'new'):
        directory = tmp_path / layout
        directory.mkdir()
        write_tape(directory, 'fulltape', layout)
        lottery.configure_archive(directory, 'fulltape')
        db = _day_db(make_db)
        result = lottery.enrich_one_date(db, DAY, select='all')
        outcomes[layout] = (
            [w.rows for w in db.outcome_writes()],
            [w.rows for w in db.flow_writes()],
            db.outcome_stamps(),
            db.stamps('inversion_source'),
            result,
        )

    assert outcomes['legacy'] == outcomes['new']
    outcome_rows, flow_rows, _, _, result = outcomes['new']
    assert [row[0] for row in outcome_rows[0]] == [1, 4]
    assert flow_rows[0][0][1] == pytest.approx(75.0)
    assert result == lottery.DayResult(
        fires_written=4,
        flow_written=1,
        fires_selected=4,
        outcomes_written=2,
        stamped_no_outcome=2,
        flow_selected=4,
        flow_stamped_undefined=2,
        flow_input_missing=1,
    )


# ── dry run ────────────────────────────────────────────────────


def test_dry_run_writes_nothing(tmp_path: Path, archive_globals: None, make_db) -> None:
    directory = tmp_path / 'tape'
    directory.mkdir()
    write_tape(directory, 'fulltape')
    lottery.configure_archive(directory, 'fulltape')

    written = _day_db(make_db)
    real = lottery.enrich_one_date(written, DAY, select='all')
    assert written.values_writes
    assert written.updates_run()

    dry = _day_db(make_db)
    result = lottery.enrich_one_date(dry, DAY, select='all', dry_run=True)

    assert dry.values_writes == []
    assert dry.updates_run() == []
    assert result == real
    assert result.outcomes_written == 2
    assert result.flow_written == 1


def test_dry_run_counts_would_replace_and_would_keep(fulltape: Path, make_db) -> None:
    # One priced and one unpriced fire, both holding an outcome the feed wrote.
    db = make_db(
        fires=[fire_row(1, TSLA, had_outcome=True), fire_row(2, AAPL, had_outcome=True)]
    )

    result = lottery.enrich_one_date(db, DAY, select='all', dry_run=True)

    # The counts come from the fetch (had_outcome), and nothing is written.
    assert result.outcomes_written == 1
    assert result.outcomes_replaced == 1
    assert result.outcomes_kept == 1
    assert result.stamped_no_outcome == 0
    assert db.values_writes == []
    assert db.updates_run() == []
    assert db.commits == 0
    # A wet run over the same rows reports the same counts.
    wet = make_db(
        fires=[fire_row(1, TSLA, had_outcome=True), fire_row(2, AAPL, had_outcome=True)]
    )
    assert lottery.enrich_one_date(wet, DAY, select='all') == result


def test_day_log_and_run_summary_report_replaced_and_kept(
    fulltape: Path, make_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # 1: priced over an outcome; 2: unpriced, keeps its outcome; 3: unpriced, none.
    db = make_db(
        fires=[
            fire_row(1, TSLA, had_outcome=True),
            fire_row(2, AAPL, had_outcome=True),
            fire_row(3, NVDA),
        ]
    )

    day = lottery.enrich_one_date(db, DAY, select='all')

    out = capsys.readouterr().out
    assert (
        f'[enrich] {DAY} DB updated: 1 rows (1 replaced a prior outcome; '
        '+ 1 tagged with no outcome, 1 unpriced kept their outcome)'
    ) in out

    # The summary adds the days up, and leaves out a day skipped for its archive.
    lottery.print_run_summary(
        {
            DAY: day,
            '2026-07-23': lottery.DayResult(outcomes_replaced=2, outcomes_kept=3),
            '2026-07-24': lottery.DayResult(
                archive_missing=True, outcomes_replaced=9, outcomes_kept=9
            ),
        }
    )
    assert (
        '[enrich] summary: 3 outcome(s) replaced a prior outcome, '
        '4 unpriced fire(s) kept theirs'
    ) in capsys.readouterr().out


def test_dry_run_counts_unpriced_fires_without_an_outcome_as_tagged(
    fulltape: Path, make_db
) -> None:
    db = make_db(fires=[fire_row(2, AAPL), fire_row(3, NVDA, had_outcome=True)])

    result = lottery.enrich_one_date(db, DAY, select='all', dry_run=True)

    assert result.stamped_no_outcome == 1
    assert result.outcomes_kept == 1
    assert db.commits == 0


# The write guard as a fetched column. A dry run counts only the rows the
# guarded statements would touch, so the fetch evaluates the guard on each row:
# the source's own predicate, the text its priced UPDATE and its stamp carry.


def test_fetch_selects_the_write_guard_as_a_column(as_source) -> None:
    # The tape binds the version in the select list, ahead of the day.
    as_source('fulltape')
    db = FakeDb(fires=[fire_row(1, TSLA, had_outcome=True), fire_row(2, AAPL, writable=False)])
    fires = lottery.fetch_unenriched(db, DAY)
    sql, params = db.executed[-1]
    assert sql.startswith(
        'SELECT id, option_chain_id, entry_time_ct, entry_price, '
        f'({ALL_TAPE}) AS writable, peak_ceiling_pct IS NOT NULL AS had_outcome '
        'FROM lottery_finder_fires'
    )
    assert params == (lottery.OUTCOME_VERSION, DAY)
    assert [(f.id, f.writable, f.had_outcome) for f in fires] == [(1, True, True), (2, False, False)]

    as_source('bot_eod')
    db = FakeDb(fires=[fire_row(1, TSLA), fire_row(2, AAPL, writable=False)])
    fires = lottery.fetch_unenriched(db, DAY)
    sql, params = db.executed[-1]
    assert sql.startswith(
        f'SELECT id, option_chain_id, entry_time_ct, entry_price, ({ALL}) AS writable '
        'FROM lottery_finder_fires'
    )
    assert params == (DAY,)
    assert [(f.id, f.writable, f.had_outcome) for f in fires] == [(1, True, False), (2, False, False)]


class SqliteConn:
    """The psycopg2 cursor surface over stdlib sqlite3, which speaks the guards'
    SQL (IS NULL, OR, <, AND): `%s` placeholders become `?`. The fake cannot
    evaluate a WHERE or a select-list expression; this can."""

    def __init__(self, con: sqlite3.Connection) -> None:
        self.cur = con.cursor()

    def cursor(self) -> SqliteConn:
        return self

    def execute(self, sql: str, params: tuple = ()) -> None:
        self.cur.execute(sql.replace('%s', '?'), params)

    def fetchall(self) -> list:
        return self.cur.fetchall()


# (id, enriched_at, peak_ceiling_pct, outcome_source, outcome_tape_version): the
# writers' marks a row can carry, and who may write it.
GUARD_ROWS = [
    (1, None, None, None, None),  # untouched: both
    (2, None, 50, 'cron', None),  # a cron's outcome: the tape only (final say)
    (3, None, None, 'bot_eod', None),  # tagged unpriced by bot_eod: the tape only
    (4, None, 7, 'fulltape', 1),  # examined at this version: neither
    (5, None, None, None, 0),  # examined by an older pass: both
]
GUARD_WRITABLE = {
    'fulltape': {1: True, 2: True, 3: True, 4: False, 5: True},
    'bot_eod': {1: True, 2: False, 3: False, 4: False, 5: True},
}


@pytest.mark.parametrize('source', GUARD_WRITABLE)
def test_the_writable_column_evaluates_the_guard_the_writes_carry(
    source: str, as_source
) -> None:
    # Real SQL: the production fetch, run on rows that carry each writer's marks.
    as_source(source)
    con = sqlite3.connect(':memory:')
    con.execute(
        'CREATE TABLE lottery_finder_fires (id INTEGER PRIMARY KEY, date TEXT, '
        'option_chain_id TEXT, entry_time_ct TEXT, entry_price REAL, inserted_at INTEGER, '
        'enriched_at TEXT, peak_ceiling_pct REAL, outcome_source TEXT, '
        'outcome_tape_version INTEGER)'
    )
    con.executemany(
        'INSERT INTO lottery_finder_fires VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [(i, DAY, TSLA, ENTRY.isoformat(), 1.0, i, *rest) for i, *rest in GUARD_ROWS],
    )

    fires = lottery.fetch_unenriched(SqliteConn(con), DAY, 'pending')

    assert {f.id: f.writable for f in fires} == GUARD_WRITABLE[source]
    if source == 'fulltape':
        assert {f.id: f.had_outcome for f in fires} == {1: False, 2: True, 3: False, 4: True, 5: False}


class SqliteWriteConn(SqliteConn):
    """SqliteConn that also takes the two flow writes: an id array becomes a JSON
    list sqlite can search, and the statement's own rowcount is readable, as
    psycopg2's is. Nothing to commit."""

    @property
    def rowcount(self) -> int:
        return self.cur.rowcount

    def execute(self, sql: str, params: tuple = ()) -> None:
        sql = sql.replace('= ANY(%s::bigint[])', 'IN (SELECT value FROM json_each(%s))')
        super().execute(sql, tuple(json.dumps(p) if isinstance(p, list) else p for p in params))

    def commit(self) -> None:
        pass


def sqlite_execute_values(cur, sql, rows, template=None, page_size=100, fetch=False):
    """psycopg2's execute_values for SqliteWriteConn: the one VALUES list of the
    priced write becomes a one-row subquery, and the statement runs once a row.
    The WHERE, with the work set in it, is the production text untouched; sqlite
    only wants RETURNING without the table's alias."""
    values = '(VALUES %s) AS v(id, exit_pct, source, version)'
    returning = 'RETURNING f.id'
    assert values in sql and returning in sql, sql  # a changed write must fail here
    one_row = sql.replace(
        values, '(SELECT ? AS id, ? AS exit_pct, ? AS source, ? AS version) AS v'
    ).replace(returning, 'RETURNING id')
    written: list = []
    for row in rows:
        cur.execute(one_row, row)
        written.extend(cur.fetchall())
    return written if fetch else None


# (id, date, realized_flow_inversion_pct, inversion_source, inversion_version,
# outcome_tape_version): the marks each writer of the flow pass leaves on a
# fire, the day before the new rule's first session, on it and on a later one.
# The tape examined every outcome (marker 1), so only the inversion decides.
FLOW_WORK_ROWS = [
    # Before NEW_RULE_FROM no fire is work, whatever it holds: the old rule's
    # value, a blank, a value nobody tagged.
    (21, OLD_RULE_DAY, None, None, None, 1),  # blank, never tagged
    (22, OLD_RULE_DAY, 40.0, None, None, 1),  # a cron's value, never tagged
    (23, OLD_RULE_DAY, 25.0, 'fulltape', 1, 1),  # a value of the old rule
    (24, OLD_RULE_DAY, None, 'fulltape', 1, 1),  # the old rule found it undefined
    (25, OLD_RULE_DAY, 30.0, 'fulltape', 2, 1),  # a value of the causal rule
    # From it on, every fire below the version is work.
    (1, NEW_RULE_DAY, None, None, None, 1),  # untouched
    (2, NEW_RULE_DAY, 40.0, None, None, 1),  # a cron's value, never tagged
    (3, NEW_RULE_DAY, 25.0, 'fulltape', 1, 1),  # a value of the old rule
    (4, NEW_RULE_DAY, None, 'fulltape', 1, 1),  # the old rule found it undefined
    (5, NEW_RULE_DAY, 60.0, 'bot_eod', 1, 1),  # Bot-EOD's value
    (6, NEW_RULE_DAY, 30.0, 'fulltape', 2, 1),  # a value of the causal rule
    (7, NEW_RULE_DAY, None, 'fulltape', 2, 1),  # undefined under the causal rule
    # The same marks on another day. Without the tape predicate's parentheses
    # `date = ? AND date >= .. AND version IS NULL OR version < 2` lets every
    # fire below the version through, whatever its day: rows 8 and 9 when the
    # first day is fetched, and rows 21 to 24 as well.
    (8, LATER_DAY, 25.0, 'fulltape', 1, 1),
    (9, LATER_DAY, None, None, None, 1),
]


@pytest.fixture
def flow_work_con() -> sqlite3.Connection:
    con = sqlite3.connect(':memory:')
    con.execute(
        'CREATE TABLE lottery_finder_fires (id INTEGER PRIMARY KEY, date TEXT, '
        'option_chain_id TEXT, underlying_symbol TEXT, option_type TEXT, '
        'trigger_time_ct TEXT, entry_price REAL, entry_time_ct TEXT, inserted_at TEXT, '
        'realized_flow_inversion_pct REAL, inversion_source TEXT, inversion_version INTEGER, '
        'outcome_tape_version INTEGER)'
    )
    when = ENTRY.isoformat()
    con.executemany(
        'INSERT INTO lottery_finder_fires VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [(i, day, TSLA, 'TSLA', 'C', when, 1.0, when, when, *rest) for i, day, *rest in FLOW_WORK_ROWS],
    )
    return con


def inversion_marks(con: sqlite3.Connection) -> dict[int, tuple]:
    """Every fire's (value, source, version): what a write or a stamp can change."""
    return {
        row[0]: row[1:]
        for row in con.execute(
            'SELECT id, realized_flow_inversion_pct, inversion_source, inversion_version '
            'FROM lottery_finder_fires ORDER BY id'
        )
    }


def test_the_flow_work_set_selects_the_right_fires_when_it_is_run(
    flow_work_con, as_source, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Real SQL: the production fetch (`date = %s AND <work set>`), run on a fire
    # of each kind, once as each source. The fake cannot evaluate a WHERE.
    def selected(source: str, day: str) -> dict[int, bool]:
        as_source(source)
        fires = lottery.fetch_flow_unfilled(SqliteConn(flow_work_con), day)
        return {f.id: f.had_value for f in fires}

    # The tape redoes everything below the version from the first day on, a
    # value of any writer included, and nothing at it or on another day.
    assert selected('fulltape', NEW_RULE_DAY) == {1: False, 2: True, 3: True, 4: False, 5: True}
    assert selected('fulltape', LATER_DAY) == {8: True, 9: False}
    # The day before it holds five fires of every kind and none is work.
    assert selected('fulltape', OLD_RULE_DAY) == {}
    # Bot-EOD fills only a fire with no value and no tag.
    assert selected('bot_eod', NEW_RULE_DAY) == {1: False}
    # A version bump makes the causal rule's rows work again, and still leaves
    # the days before the first one alone.
    monkeypatch.setattr(lottery, 'INVERSION_VERSION', 3)
    assert selected('fulltape', NEW_RULE_DAY) == {
        1: False, 2: True, 3: True, 4: False, 5: True, 6: True, 7: False
    }
    assert selected('fulltape', OLD_RULE_DAY) == {}


def test_the_first_day_is_the_constant_read_when_the_work_is_fetched(
    flow_work_con, as_source, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Clearing the limit is what would redo history: with it one day earlier the
    # day's fires below the version are work again, so the empty set above is
    # the limit's doing and not an accident of the rows.
    as_source('fulltape')
    monkeypatch.setattr(lottery, 'NEW_RULE_FROM', OLD_RULE_DAY)

    fires = lottery.fetch_flow_unfilled(SqliteConn(flow_work_con), OLD_RULE_DAY)

    assert {f.id: f.had_value for f in fires} == {21: False, 22: True, 23: True, 24: False}


def test_a_write_or_a_stamp_aimed_at_a_fire_before_the_first_day_changes_nothing(
    flow_work_con, as_source, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Real SQL: the production priced write and stamp, their guards untouched,
    # run on a day before the first one. Another run's ids reach them as ever;
    # the database refuses every one, so nothing counts and nothing changes.
    as_source('fulltape')
    monkeypatch.setattr(lottery, 'execute_values', sqlite_execute_values)
    conn = SqliteWriteConn(flow_work_con)
    before = inversion_marks(flow_work_con)
    old_ids = [21, 22, 23, 24, 25]

    assert lottery.update_flow_inversion(conn, [(i, 77.0) for i in old_ids], 'fulltape') == 0
    assert lottery.stamp_inversion_undefined(conn, old_ids, 'fulltape') == 0

    assert inversion_marks(flow_work_con) == before
    # The old rule's value, the cron's and the blanks are all as they were.
    assert before[23] == (25.0, 'fulltape', 1)
    assert before[22] == (40.0, None, None)
    assert before[21] == (None, None, None)

    # A version bump does not change that: the same write and stamp, version 3.
    monkeypatch.setattr(lottery, 'INVERSION_VERSION', 3)
    assert lottery.update_flow_inversion(conn, [(i, 77.0) for i in old_ids], 'fulltape') == 0
    assert lottery.stamp_inversion_undefined(conn, old_ids, 'fulltape') == 0
    assert inversion_marks(flow_work_con) == before


def test_a_write_and_a_stamp_land_on_a_fire_from_the_first_day_on_below_the_version(
    flow_work_con, as_source, monkeypatch: pytest.MonkeyPatch
) -> None:
    as_source('fulltape')
    monkeypatch.setattr(lottery, 'execute_values', sqlite_execute_values)
    conn = SqliteWriteConn(flow_work_con)

    # Row 1 is blank and untagged, 3 holds the old rule's value, 8 is on a later
    # day, 6 is already at the version (refused), 25 is before the first day.
    written = lottery.update_flow_inversion(
        conn, [(1, 11.0), (3, 12.0), (6, 13.0), (8, 14.0), (25, 15.0)], 'fulltape'
    )

    assert written == 3
    marks = inversion_marks(flow_work_con)
    assert marks[1] == (11.0, 'fulltape', 2)
    assert marks[3] == (12.0, 'fulltape', 2)
    assert marks[8] == (14.0, 'fulltape', 2)
    assert marks[6] == (30.0, 'fulltape', 2)  # the causal rule's own value stays
    assert marks[25] == (30.0, 'fulltape', 2)  # the day before: untouched

    # The stamp blanks a value a fire cannot be priced on and tags it: row 2 held
    # a cron's value, 4 the old rule's tag, 9 is on a later day, 6 is at the
    # version with a value (refused), 22 is before the first day.
    stamped = lottery.stamp_inversion_undefined(conn, [2, 4, 6, 9, 22], 'fulltape')

    assert stamped == 3
    marks = inversion_marks(flow_work_con)
    assert marks[2] == (None, 'fulltape', 2)
    assert marks[4] == (None, 'fulltape', 2)
    assert marks[9] == (None, 'fulltape', 2)
    assert marks[6] == (30.0, 'fulltape', 2)  # the causal rule's own value stays
    assert marks[22] == (40.0, None, None)  # the day before: its value stays


def test_a_version_bump_writes_over_the_causal_rule_but_not_before_the_first_day(
    flow_work_con, as_source, monkeypatch: pytest.MonkeyPatch
) -> None:
    as_source('fulltape')
    monkeypatch.setattr(lottery, 'execute_values', sqlite_execute_values)
    monkeypatch.setattr(lottery, 'INVERSION_VERSION', 3)
    conn = SqliteWriteConn(flow_work_con)

    written = lottery.update_flow_inversion(conn, [(6, 16.0), (25, 17.0)], 'fulltape')

    assert written == 1
    marks = inversion_marks(flow_work_con)
    assert marks[6] == (16.0, 'fulltape', 3)
    assert marks[25] == (30.0, 'fulltape', 2)


def work_dates_by_half(con: sqlite3.Connection) -> tuple[set[str], set[str]]:
    """The dates each half of the production date list picks out, run on `con`:
    the outcome half and the inversion half of `list_work_dates(..., 'all')` for
    the Full Tape, cut out of its text and evaluated. The union is the list; the
    flow probe that gates the inversion half is Postgres-only (LATERAL, AT TIME
    ZONE) and its text has its own tests."""
    db = FakeDb()
    lottery.list_work_dates(db, 'all')
    sql, params = db.executed[-1]
    outcome = sql.split('SELECT date FROM lottery_finder_fires WHERE ', 1)[1].split(' UNION ALL')[0]
    inversion = sql.split(
        'SELECT DISTINCT date, underlying_symbol, option_type FROM lottery_finder_fires WHERE ', 1
    )[1].split(') w CROSS JOIN LATERAL')[0]
    cur = con.cursor()
    outcome_rows = cur.execute(
        f'SELECT date FROM lottery_finder_fires WHERE {outcome.replace("%s", "?")}', params
    ).fetchall()
    inversion_rows = cur.execute(
        f'SELECT DISTINCT date, underlying_symbol, option_type FROM lottery_finder_fires '
        f'WHERE {inversion}'
    ).fetchall()
    return {r[0] for r in outcome_rows}, {r[0] for r in inversion_rows}


def test_the_date_list_leaves_a_day_before_the_first_one_alone_for_inversion_work(
    flow_work_con, as_source, monkeypatch: pytest.MonkeyPatch
) -> None:
    as_source('fulltape')

    outcome_dates, inversion_dates = work_dates_by_half(flow_work_con)

    # The tape examined every outcome, so only inversion work lists a day, and
    # the day before the first one has five fires of work and none counts.
    assert outcome_dates == set()
    assert inversion_dates == {NEW_RULE_DAY, LATER_DAY}
    # A version bump lists the first day again for its causal-rule rows and
    # still not the day before, whose fire at version 2 would be work to redo.
    monkeypatch.setattr(lottery, 'INVERSION_VERSION', 3)
    assert work_dates_by_half(flow_work_con) == (set(), {NEW_RULE_DAY, LATER_DAY})

    # Outcome work still lists it: a day before the first one with a fire the
    # tape has not examined is a work day, for the outcome pass alone.
    flow_work_con.execute('UPDATE lottery_finder_fires SET outcome_tape_version = NULL WHERE id = 21')
    outcome_dates, inversion_dates = work_dates_by_half(flow_work_con)
    assert outcome_dates == {OLD_RULE_DAY}
    assert OLD_RULE_DAY not in inversion_dates
    assert outcome_dates | inversion_dates == {OLD_RULE_DAY, NEW_RULE_DAY, LATER_DAY}


def test_dry_run_counts_only_the_rows_the_write_guard_lets_through(
    fulltape: Path, make_db
) -> None:
    rows = [
        fire_row(1, TSLA, had_outcome=True),  # priced, guard open, holds one: replaced
        fire_row(2, QQQ, writable=False),  # priced, guard shut: counted nowhere
        fire_row(3, AAPL),  # unpriced, guard open, none: tagged
        fire_row(4, NVDA, had_outcome=True, writable=False),  # unpriced, guard shut: not kept
        fire_row(5, NVDA, had_outcome=True),  # unpriced, guard open, holds one: kept
    ]

    dry = lottery.enrich_one_date(make_db(fires=rows), DAY, select='all', dry_run=True)
    wet = lottery.enrich_one_date(make_db(fires=list(rows)), DAY, select='all')

    assert dry == wet
    assert (
        dry.fires_selected,
        dry.outcomes_written,
        dry.outcomes_replaced,
        dry.stamped_no_outcome,
        dry.outcomes_kept,
    ) == (5, 1, 1, 1, 1)


def test_bot_eod_dry_run_counts_only_the_rows_the_write_guard_lets_through(
    archive: Path, archive_globals: None, make_db
) -> None:
    # Fill only: a row the guard lets through holds no outcome, so nothing is
    # replaced or kept, and a row that already holds a peak is counted nowhere.
    write_tape(archive, 'trades')
    lottery.configure_archive(archive, 'trades')
    rows = [
        fire_row(1, TSLA),  # priced, guard open: written
        fire_row(2, QQQ, writable=False),  # priced, already holds a peak: nowhere
        fire_row(3, AAPL),  # unpriced, guard open: tagged
        fire_row(4, NVDA, writable=False),  # unpriced, already holds a peak: nowhere
    ]

    dry = lottery.enrich_one_date(make_db(fires=rows), DAY, select='all', dry_run=True)
    wet = lottery.enrich_one_date(make_db(fires=list(rows)), DAY, select='all')

    assert dry == wet
    assert (
        dry.fires_selected,
        dry.outcomes_written,
        dry.outcomes_replaced,
        dry.stamped_no_outcome,
        dry.outcomes_kept,
    ) == (4, 1, 0, 1, 0)


# ── a write that rejects ───────────────────────────────────────

# (fails_on: text that identifies the statement the database drops,
# issued_after: what must not follow it, commits: commits before it). The day
# has all four writes: outcome values, outcome stamp, inversion values,
# inversion stamp.
WRITE_FAULTS = [
    pytest.param(
        'SET realized_trail30_10_pct',
        lambda db: [
            *db.outcome_stamps(),
            *db.flow_reads(),
            *db.flow_writes(),
            *db.stamps('inversion_source'),
        ],
        0,
        id='outcome-values',
    ),
    pytest.param(
        'outcome_tape_version = %s',
        lambda db: [*db.flow_reads(), *db.flow_writes(), *db.stamps('inversion_source')],
        1,
        id='outcome-stamp',
    ),
    pytest.param(
        'SET realized_flow_inversion_pct',
        lambda db: db.stamps('inversion_source'),
        2,
        id='inversion-values',
    ),
    pytest.param('inversion_source = %s', lambda db: [], 3, id='inversion-stamp'),
]


@pytest.mark.parametrize(('fails_on', 'issued_after', 'commits'), WRITE_FAULTS)
def test_a_rejected_write_propagates_and_stops_the_day(
    fails_on: str, issued_after, commits: int, fulltape: Path, make_db
) -> None:
    db = _day_db(make_db)
    db.fail_when = lambda sql: fails_on in sql

    with pytest.raises(psycopg2.OperationalError, match='server closed'):
        lottery.enrich_one_date(db, DAY, select='all')

    # The rejected statement went out once (no retry, no swallow) ...
    sent = [s for s, _ in db.executed if fails_on in s]
    sent += [w.sql for w in db.values_writes if fails_on in w.sql]
    assert len(sent) == 1
    # ... nothing that follows it ran, in particular no flow pass after a
    # failed main pass, and no stamp after a failed value write ...
    assert issued_after(db) == []
    # ... and only the writes before it were committed.
    assert db.commits == commits


# ── env file ───────────────────────────────────────────────────


def test_load_env_without_file_uses_the_process_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(lottery, 'ENV_FILE', tmp_path / 'missing.env.local')
    monkeypatch.setenv('DATABASE_URL', 'postgresql://process/env')

    lottery.load_env()  # no SystemExit

    assert os.environ['DATABASE_URL'] == 'postgresql://process/env'


def test_load_env_reads_the_module_global_at_call_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # scripts/recompute_peak_from_parquet.py assigns lottery_enrich.ENV_FILE
    # and then calls load_env().
    env_file = tmp_path / 'later.env.local'
    env_file.write_text('PROVENANCE_PROBE="from-file"\n', encoding='utf-8')
    monkeypatch.delenv('PROVENANCE_PROBE', raising=False)
    monkeypatch.setattr(lottery, 'ENV_FILE', env_file)

    lottery.load_env()

    assert os.environ['PROVENANCE_PROBE'] == 'from-file'
    monkeypatch.delenv('PROVENANCE_PROBE')


# ── pass 3 ─────────────────────────────────────────────────────


def test_pass3_never_writes_live_stats(
    monkeypatch: pytest.MonkeyPatch,
    make_db,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv('WRITE_DB', '1')
    # ticker, n_21d, w_21d, n_90d, w_90d
    db = make_db(refit_rows=[('TSLA', 12, 9, 40, 22), ('AAPL', 3, 1, 5, 2)])

    lottery.refit_ticker_inversion_stats(db)

    statements = [sql for sql, _ in db.executed]
    assert statements, 'the refit still reads lottery_finder_fires'
    assert [
        s for s in statements if 'lottery_ticker_stats' in s and not s.startswith('SELECT')
    ] == []
    assert db.values_writes == []
    out = capsys.readouterr().out
    assert '[ticker-quality] 2 tickers seen in 90d window' in out
    assert '[ticker-quality] quintile distribution:' in out
    assert 'WRITE_DB' not in out


def test_pass3_signature_has_no_write_flag() -> None:
    with pytest.raises(TypeError, match='write_db'):
        lottery.refit_ticker_inversion_stats(FakeDb(), write_db=True)


# ── main ───────────────────────────────────────────────────────


def test_main_runs_pending_dates_tagged_by_the_archive(
    archive: Path,
    archive_globals: None,
    make_db,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    env_file = tmp_path / 'absent.env.local'
    monkeypatch.setattr(lottery, 'ENV_FILE', env_file)
    monkeypatch.setenv('DATABASE_URL', 'postgresql://test/none')
    monkeypatch.setenv('WRITE_DB', '1')
    monkeypatch.chdir(tmp_path)
    write_tape(archive, 'fulltape')
    db = make_db(
        fires=[fire_row(1, TSLA), fire_row(2, NVDA)],
        work_dates=[DAY],
    )
    monkeypatch.setattr(lottery, 'connect_with_retry', lambda _url: db)

    lottery.main(
        ['--all-unenriched', '--parquet-dir', str(archive), '--parquet-format', 'fulltape']
    )

    dates_sql = next(sql for sql, _ in db.executed if sql.startswith('SELECT DISTINCT date::text'))
    assert f'WHERE {PENDING} ORDER BY 1' in dates_sql
    assert FLOW_WORK_BY_SOURCE['fulltape'] not in dates_sql
    assert [row[-2:] for w in db.outcome_writes() for row in w.rows] == [('fulltape', 1)]
    assert db.outcome_stamps()[0][1] == ('fulltape', 1, 1, 1, [2])
    # WRITE_DB=1 no longer reaches the live ticker stats.
    assert not any('lottery_ticker_stats' in sql for sql, _ in db.executed)


# ═══════════════════════════════════════════════════════════════
# silent boom: enrich_silent_boom_outcomes.py
#
# The same rules on silent_boom_alerts (alias a), with peak_ceiling_pct as the
# column that says an alert holds an outcome. The predicates and the
# OUTCOME_VERSION marker are the lottery's.
# ═══════════════════════════════════════════════════════════════

SB_BACKFILL = 'realized_trail30_10_pct IS NULL'

# The tape's stamp for alerts it cannot price: per row, from the row's current
# peak_ceiling_pct (see TAPE_STAMP). Gate before the ids.
SB_TAPE_STAMP = (
    'UPDATE silent_boom_alerts AS a '
    'SET outcome_source = CASE WHEN a.peak_ceiling_pct IS NULL '
    'THEN %s::text ELSE a.outcome_source END, '
    'outcome_version = CASE WHEN a.peak_ceiling_pct IS NULL '
    'THEN %s::smallint ELSE a.outcome_version END, '
    'enriched_at = CASE WHEN a.peak_ceiling_pct IS NULL '
    'THEN NOW() ELSE COALESCE(a.enriched_at, NOW()) END, '
    'outcome_tape_version = %s::smallint '
    'WHERE (a.outcome_tape_version IS NULL OR a.outcome_tape_version < %s) '
    'AND a.id = ANY(%s::bigint[]) '
    'RETURNING a.peak_ceiling_pct IS NOT NULL AS had_outcome'
)
SB_FILL_STAMP = (
    'UPDATE silent_boom_alerts SET enriched_at = NOW(), '
    'outcome_source = %s, outcome_version = %s '
    'WHERE id = ANY(%s::bigint[]) '
    'AND peak_ceiling_pct IS NULL AND outcome_source IS NULL'
)
SB_TAPE_UPDATE_TAIL = (
    'WHERE a.id = v.id AND prior.id = a.id '
    'AND (a.outcome_tape_version IS NULL OR a.outcome_tape_version < v.version) '
    'RETURNING a.id, prior.peak_ceiling_pct IS NOT NULL AS had_outcome'
)
SB_FILL_UPDATE_TAIL = (
    'WHERE a.id = v.id AND a.peak_ceiling_pct IS NULL AND a.outcome_source IS NULL '
    'RETURNING a.id'
)
# Every numeric is cast: r30/r60/r120 can be None, and a VALUES column that is
# all NULL has type text, which the NUMERIC column would refuse.
SB_UPDATE_TEMPLATE = (
    '(%s::bigint, ' + ', '.join(['%s::numeric'] * 7) + ', %s::text, %s::smallint)'
)
SB_UPDATE_COLUMNS = (
    'peak_ceiling_pct = v.peak',
    'minutes_to_peak = v.mtp',
    'realized_30m_pct = v.r30',
    'realized_60m_pct = v.r60',
    'realized_120m_pct = v.r120',
    'realized_eod_pct = v.eod',
    'realized_trail30_10_pct = v.trail30',
)


def alert_row(
    alert_id: int,
    chain: str,
    had_outcome: bool = False,
    entry_price: Decimal = Decimal('1.0000'),
    writable: bool = True,
) -> tuple:
    # (id, option_chain_id, bucket_ct, entry_price, writable[, peak_ceiling_pct
    # IS NOT NULL]): entry_price is NUMERIC, so psycopg2 hands back a Decimal;
    # writable is the source's write guard evaluated on the row; the sixth
    # column is selected for the fulltape source only.
    return (alert_id, chain, ENTRY, entry_price, writable, had_outcome)


@pytest.fixture
def sb_globals(monkeypatch: pytest.MonkeyPatch) -> None:
    """configure_archive / main() rebind these; restore them after the test."""
    monkeypatch.setattr(sb, 'PARQUET_DIR', None)
    monkeypatch.setattr(sb, 'PARQUET_FILE_PATTERN', sb.PARQUET_FORMATS['trades'])
    monkeypatch.setattr(sb, 'SOURCE_TAG', sb.ARCHIVE_SOURCES['trades'])


@pytest.fixture
def make_sb_db(monkeypatch: pytest.MonkeyPatch):
    def make(**kwargs) -> FakeDb:
        db = FakeDb(**kwargs)
        monkeypatch.setattr(sb, 'execute_values', db.execute_values)
        return db

    return make


@pytest.fixture
def sb_fulltape(archive: Path, sb_globals: None) -> Path:
    """A Full Tape archive holding the day, configured as the source."""
    write_tape(archive, 'fulltape')
    sb.configure_archive(archive, 'fulltape')
    return archive


@pytest.fixture
def sb_as_source(sb_globals: None, monkeypatch: pytest.MonkeyPatch):
    """Switch the module's source tag for one test; sb_globals puts it back."""

    def switch(source: str) -> None:
        monkeypatch.setattr(sb, 'SOURCE_TAG', source)

    return switch


def _sb_day_db(make_sb_db) -> FakeDb:
    return make_sb_db(
        fires=[
            alert_row(1, TSLA),  # priced
            alert_row(2, AAPL),  # only print before the bucket
            alert_row(3, NVDA),  # chain not in the tape
            alert_row(4, QQQ),  # priced
        ]
    )


# ── vocabulary ─────────────────────────────────────────────────


def test_sb_archive_sources_follow_the_check_vocabulary() -> None:
    # Migration #201's silent_boom_alerts_outcome_source_chk.
    assert sb.ARCHIVE_SOURCES == {'trades': 'bot_eod', 'fulltape': 'fulltape'}
    assert set(sb.ARCHIVE_SOURCES) == set(sb.PARQUET_FORMATS)
    assert sb.OUTCOME_VERSION == 1
    assert sb.TAPE_SOURCE == 'fulltape'
    # A source with no 'all' predicate would fail at the first run.
    assert set(sb.OUTCOME_WORK_ALL) == set(sb.ARCHIVE_SOURCES.values())


def test_sb_configure_archive_sets_dir_pattern_and_tag(
    archive: Path, sb_globals: None
) -> None:
    sb.configure_archive(archive, 'fulltape')
    assert sb.PARQUET_DIR == archive
    assert sb.PARQUET_FILE_PATTERN == '{date}-fulltape.parquet'
    assert sb.SOURCE_TAG == 'fulltape'
    assert sb.day_archive_path(DAY) == archive / f'{DAY}-fulltape.parquet'

    sb.configure_archive(archive, 'trades')
    assert sb.PARQUET_FILE_PATTERN == '{date}-trades.parquet'
    assert sb.SOURCE_TAG == 'bot_eod'
    assert sb.day_archive_path(DAY) == archive / f'{DAY}-trades.parquet'


def test_sb_list_parquet_dates_follows_the_configured_pattern(
    archive: Path, sb_globals: None
) -> None:
    for name in ('2026-07-22-fulltape', '2026-07-23-fulltape', '2026-07-24-trades'):
        (archive / f'{name}.parquet').write_bytes(b'')

    sb.configure_archive(archive, 'fulltape')
    assert sb.list_parquet_dates(None, None) == ['2026-07-22', '2026-07-23']
    assert sb.list_parquet_dates('2026-07-23', None) == ['2026-07-23']

    sb.configure_archive(archive, 'trades')
    assert sb.list_parquet_dates(None, '2026-07-31') == ['2026-07-24']
    assert sb.list_parquet_dates('2026-07-25', None) == []


# ── selection ──────────────────────────────────────────────────


@pytest.mark.parametrize('source', PREDICATES_BY_SOURCE)
@pytest.mark.parametrize('select', PREDICATES)
def test_sb_select_predicates(select: str, source: str, sb_as_source) -> None:
    sb_as_source(source)
    expected = PREDICATES_BY_SOURCE[source][select]
    db = FakeDb()
    sb.fetch_unenriched(db, DAY, select=select)
    fetch_sql = db.executed[-1][0]
    assert 'FROM silent_boom_alerts WHERE date = %s AND ' in fetch_sql
    where = fetch_sql.split('WHERE date = %s AND ', 1)[1].split(' ORDER BY')[0]
    assert where == expected
    assert fetch_sql.endswith('ORDER BY bucket_ct ASC')

    sb.list_work_dates(db, select)
    dates_sql = db.executed[-1][0]
    assert dates_sql.startswith('SELECT DISTINCT date::text FROM silent_boom_alerts')
    assert f'WHERE {expected}' in dates_sql
    assert dates_sql.endswith('ORDER BY 1')
    # Silent boom has no inversion half.
    assert 'net_flow' not in dates_sql
    assert 'UNION' not in dates_sql


@pytest.mark.parametrize('source', PREDICATES_BY_SOURCE)
def test_sb_all_work_follows_the_source(source: str, sb_as_source) -> None:
    sb_as_source(source)
    db = FakeDb()
    sb.fetch_unenriched(db, DAY, select='all')
    fetch_sql = db.executed[-1][0]
    sb.list_work_dates(db, 'all')
    dates_sql = db.executed[-1][0]

    if source == 'fulltape':
        # The marker alone: every row the tape has not examined, whatever
        # another writer left in it.
        assert f'WHERE {ALL_TAPE}' in dates_sql
        for sql in (fetch_sql, dates_sql):
            assert 'peak_ceiling_pct IS NULL' not in sql
            assert 'outcome_source' not in sql
    else:
        assert f'WHERE {ALL}' in dates_sql
        for sql in (fetch_sql, dates_sql):
            assert 'outcome_tape_version' not in sql

    # 'pending' and 'empty' do not depend on the source. (The fetch's select
    # list carries the source's write guard as `writable`, so only its WHERE is
    # the work.)
    for select in ('pending', 'empty'):
        sb.fetch_unenriched(db, DAY, select=select)
        fetch_where = db.executed[-1][0].split('WHERE date = %s AND ', 1)[1].split(' ORDER BY')[0]
        assert fetch_where == PREDICATES[select]
        assert 'outcome_tape_version' not in fetch_where
        sb.list_work_dates(db, select)
        assert f'WHERE {PREDICATES[select]}' in db.executed[-1][0]
        assert 'outcome_tape_version' not in db.executed[-1][0]


def test_sb_fetch_unenriched_defaults_to_pending() -> None:
    db = FakeDb()
    sb.fetch_unenriched(db, DAY)
    assert f'WHERE date = %s AND {PENDING} ORDER BY bucket_ct ASC' in db.executed[-1][0]
    assert db.executed[-1][1] == (DAY,)


def test_sb_fetch_unenriched_reads_the_row_with_its_outcome_flag(sb_as_source) -> None:
    # The fulltape fetch also says whether the alert holds an outcome (it feeds
    # a dry run's replaced and kept counts); bot_eod does not read it.
    sb_as_source('fulltape')
    db = FakeDb(fires=[alert_row(1, TSLA, had_outcome=True), alert_row(2, AAPL)])
    alerts = sb.fetch_unenriched(db, DAY, select='all')
    assert db.executed[-1][0].startswith(
        'SELECT id, option_chain_id, bucket_ct, entry_price, '
    )
    assert db.executed[-1][0].endswith(
        'peak_ceiling_pct IS NOT NULL AS had_outcome FROM silent_boom_alerts '
        'WHERE date = %s AND ' + ALL_TAPE + ' ORDER BY bucket_ct ASC'
    )
    assert [(a['id'], a['chain'], a['had_outcome']) for a in alerts] == [
        (1, TSLA, True),
        (2, AAPL, False),
    ]
    # entry_price is a Decimal in the database and a float in the alert.
    assert all(isinstance(a['entry_price'], float) for a in alerts)
    assert alerts[0]['bucket_ct'] == pd.Timestamp(ENTRY)

    sb_as_source('bot_eod')
    plain = FakeDb(fires=[(1, TSLA, ENTRY, Decimal('1.0'), True)])
    (alert,) = sb.fetch_unenriched(plain, DAY, select='all')
    assert 'had_outcome' not in plain.executed[-1][0]
    assert alert['had_outcome'] is False


def test_sb_backfill_mode_keeps_its_own_select() -> None:
    db = FakeDb()
    sb.fetch_unenriched(db, DAY, True)
    sql, params = db.executed[-1]
    assert f'WHERE date = %s AND {SB_BACKFILL} ORDER BY bucket_ct ASC' in sql
    assert params == (DAY,)


@pytest.mark.parametrize('select', ['empty', 'all'])
def test_sb_backfill_mode_takes_only_the_pending_select(select: str) -> None:
    db = FakeDb()
    with pytest.raises(ValueError, match='backfill'):
        sb.fetch_unenriched(db, DAY, True, select)
    assert db.executed == []  # nothing was asked of the database


def test_sb_backfill_dates_gate_on_the_trail_column() -> None:
    db = FakeDb(work_dates=[DAY, '2026-07-23'])
    assert sb.list_backfill_dates(db) == [DAY, '2026-07-23']
    sql = db.executed[-1][0]
    assert f'FROM silent_boom_alerts WHERE {SB_BACKFILL}' in sql
    assert sql.startswith('SELECT DISTINCT date::text')
    # Replaced, not kept beside it.
    assert not hasattr(sb, 'list_unenriched_dates')


def test_sb_list_work_dates_bounds_are_parameters() -> None:
    db = FakeDb(work_dates=['2026-07-22', '2026-07-23'])
    got = sb.list_work_dates(db, 'pending', since='2026-06-01', through='2026-06-30')
    assert got == ['2026-07-22', '2026-07-23']
    sql, params = db.executed[-1]
    assert 'date >= %s::date' in sql
    assert 'date <= %s::date' in sql
    assert params == ('2026-06-01', '2026-06-30')

    sb.list_work_dates(db, 'pending', through='2026-06-30')
    sql, params = db.executed[-1]
    assert 'date >= %s::date' not in sql
    assert params == ('2026-06-30',)

    sb.list_work_dates(db, 'empty')
    assert db.executed[-1][1] == ()


def test_sb_tape_work_carries_the_version_gate_ahead_of_the_bounds(sb_as_source) -> None:
    # The gate's %s sits in the work predicate, before the bounds.
    sb_as_source('fulltape')
    db = FakeDb()
    sb.list_work_dates(db, 'all', since='2026-06-01', through='2026-06-30')
    assert db.executed[-1][1] == (sb.OUTCOME_VERSION, '2026-06-01', '2026-06-30')

    sb.list_work_dates(db, 'all')
    assert db.executed[-1][1] == (sb.OUTCOME_VERSION,)

    # The fetch's own gate (the `writable` column, in the select list) comes
    # before the day; the work's gate, for 'all', after it.
    sb.fetch_unenriched(db, DAY, select='all')
    assert db.executed[-1][1] == (sb.OUTCOME_VERSION, DAY, sb.OUTCOME_VERSION)
    # pending and empty carry the column's gate only.
    sb.fetch_unenriched(db, DAY, select='pending')
    assert db.executed[-1][1] == (sb.OUTCOME_VERSION, DAY)
    sb.fetch_unenriched(db, DAY, True)
    assert db.executed[-1][1] == (sb.OUTCOME_VERSION, DAY)

    # And the bot_eod 'all' work carries none either.
    sb_as_source('bot_eod')
    sb.list_work_dates(db, 'all')
    assert db.executed[-1][1] == ()
    sb.fetch_unenriched(db, DAY, select='all')
    assert db.executed[-1][1] == (DAY,)


def test_sb_the_tape_gate_selects_unexamined_and_older_rows_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The gate is real SQL, so run it: the fake cannot evaluate a WHERE. The
    # production predicate text goes into stdlib sqlite3 in memory (it speaks
    # the same IS NULL / OR / < / AND), with sqlite's `?` as the version.
    monkeypatch.setattr(sb, 'OUTCOME_VERSION', 2)
    gate = sb.outcome_work_all('fulltape', '', '?')
    other_day = '2026-07-23'
    con = sqlite3.connect(':memory:')
    con.execute(
        'CREATE TABLE alerts (id INTEGER PRIMARY KEY, date TEXT, outcome_tape_version INTEGER)'
    )
    con.executemany(
        'INSERT INTO alerts VALUES (?, ?, ?)',
        [
            (1, DAY, None),  # never examined: selected
            (2, DAY, 1),  # examined at an older version: selected
            (3, DAY, 2),  # examined at this version: not
            (4, DAY, 3),  # examined at a newer version: not
            # The same markers on another day. Without the gate's parentheses
            # `date = ? AND marker IS NULL OR marker < ?` lets row 6 through.
            (5, other_day, None),
            (6, other_day, 1),
        ],
    )
    # One binding per `?` in the predicate: the day, then the version wherever
    # the gate takes it, so a gate that stops taking one fails on its rows.
    params = (DAY, *[sb.OUTCOME_VERSION] * gate.count('?'))

    rows = con.execute(
        f'SELECT id FROM alerts WHERE date = ? AND {gate} ORDER BY id', params
    ).fetchall()

    assert [row[0] for row in rows] == [1, 2]


def test_sb_a_version_bump_reaches_every_tape_gate(
    sb_fulltape: Path, make_sb_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A row the tape examined at an older version is work again, and every
    # guard lets it through: the gate is the constant, read when it runs.
    monkeypatch.setattr(sb, 'OUTCOME_VERSION', 2)
    db = make_sb_db(fires=[alert_row(1, TSLA), alert_row(2, AAPL)])

    sb.list_work_dates(db, 'all')
    assert db.executed[-1][1] == (2,)

    sb.enrich_one_date(db, DAY, select='all')

    fetch_params = next(p for s, p in db.executed if 'bucket_ct, entry_price' in s)
    assert fetch_params == (2, DAY, 2)  # the column's gate, the day, the work's gate
    (write,) = db.sb_outcome_writes()
    # The priced UPDATE's gate reads the version carried in its VALUES row.
    assert 'a.outcome_tape_version < v.version' in write.sql
    assert [row[-2:] for row in write.rows] == [('fulltape', 2)]
    # (source, outcome version, marker, gate, ids)
    ((_, stamp_params),) = db.outcome_stamps()
    assert stamp_params == ('fulltape', 2, 2, 2, [2])


# ── the outcome pass: conditional, tagged, counted from the DB ──


@pytest.mark.parametrize(
    ('parquet_format', 'source', 'tail'),
    [
        ('fulltape', 'fulltape', SB_TAPE_UPDATE_TAIL),
        ('trades', 'bot_eod', SB_FILL_UPDATE_TAIL),
    ],
)
def test_sb_update_is_conditional_and_tagged(
    parquet_format: str,
    source: str,
    tail: str,
    archive: Path,
    sb_globals: None,
    make_sb_db,
) -> None:
    write_tape(archive, parquet_format)
    sb.configure_archive(archive, parquet_format)
    db = make_sb_db(fires=[alert_row(1, TSLA)])

    result = sb.enrich_one_date(db, DAY)

    (write,) = db.sb_outcome_writes()
    assert write.sql.startswith('UPDATE silent_boom_alerts AS a SET peak_ceiling_pct')
    assert write.sql.endswith(tail)
    for column in SB_UPDATE_COLUMNS:
        assert column in write.sql
    assert 'outcome_source = v.source' in write.sql
    assert 'outcome_version = v.version' in write.sql
    assert 'enriched_at = NOW()' in write.sql
    assert write.template == SB_UPDATE_TEMPLATE
    assert write.kwargs == {'page_size': 500, 'fetch': True}
    (row,) = write.rows
    # (id, peak, mtp, r30, r60, r120, eod, trail30, source, version)
    assert len(row) == 10
    assert row[0] == 1
    # Canceled (9.00) and zero-price prints are dropped: the peak is 2.00, at
    # minute 20.
    assert row[1] == pytest.approx(100.0)
    assert row[2] == pytest.approx(20.0)
    assert row[-2:] == (source, 1)
    assert result.outcomes_written == 1
    assert result.alerts_replaced == 0  # nothing was there to replace


def test_sb_tape_replaces_a_cron_outcome(sb_fulltape: Path, make_sb_db) -> None:
    # The alert already holds a value another writer left (had_outcome).
    db = make_sb_db(fires=[alert_row(1, TSLA, had_outcome=True)])

    result = sb.enrich_one_date(db, DAY, select='all')

    (write,) = db.sb_outcome_writes()
    # The guard is the marker's version gate alone: no test of the prior
    # outcome or its tag.
    assert write.sql.endswith(SB_TAPE_UPDATE_TAIL)
    where = write.sql.split(' WHERE ', 1)[1]
    assert 'peak_ceiling_pct IS NULL' not in where
    assert 'outcome_source' not in where
    # It sets the tag, the version and the marker with the seven values.
    assert 'outcome_source = v.source' in write.sql
    assert 'outcome_version = v.version' in write.sql
    assert 'enriched_at = NOW()' in write.sql
    assert 'outcome_tape_version = v.version' in write.sql
    assert 'silent_boom_alerts AS prior' in write.sql
    assert [row[-2:] for row in write.rows] == [('fulltape', 1)]
    assert result.outcomes_written == 1
    assert result.alerts_replaced == 1
    assert result.stamped_no_outcome == 0
    assert result.alerts_kept == 0


def test_sb_written_count_comes_from_returning(sb_fulltape: Path, make_sb_db) -> None:
    db = make_sb_db(fires=[alert_row(i, TSLA) for i in (1, 2, 3)])
    # Another tape run examined alert 3 between our SELECT and our UPDATE.
    db.returning = lambda rows: [(r[0], False) for r in rows if r[0] != 3]

    result = sb.enrich_one_date(db, DAY)

    assert result.alerts_selected == 3
    assert result.outcomes_written == 2
    assert result.stamped_no_outcome == 0


def test_sb_replaced_count_comes_from_returning(sb_fulltape: Path, make_sb_db) -> None:
    db = make_sb_db(fires=[alert_row(i, TSLA, had_outcome=True) for i in (1, 2, 3)])
    # Another tape run examined alert 3 first, so the guard dropped it.
    db.returning = lambda rows: [(r[0], True) for r in rows if r[0] != 3]

    result = sb.enrich_one_date(db, DAY, select='all')

    assert result.alerts_selected == 3
    assert result.outcomes_written == 2
    assert result.alerts_replaced == 2  # not the three the fetch saw


def test_sb_replaced_count_follows_the_row_not_the_fetch(
    sb_fulltape: Path, make_sb_db
) -> None:
    # Alert 1 had no outcome at the SELECT but the cron wrote one before our
    # UPDATE; alert 2 is the other way round. The statement's own view of the
    # prior row decides.
    db = make_sb_db(fires=[alert_row(1, TSLA), alert_row(2, QQQ, had_outcome=True)])
    db.returning = lambda rows: [(1, True), (2, False)]

    result = sb.enrich_one_date(db, DAY, select='all')

    assert result.outcomes_written == 2
    assert result.alerts_replaced == 1


def test_sb_update_outcomes_returns_written_and_replaced(make_sb_db) -> None:
    db = make_sb_db()
    db.returning = lambda rows: [(rows[0][0], True), (rows[1][0], False)]
    updates = [(i, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0) for i in (7, 8, 9)]
    assert sb.update_outcomes(db, updates, 'fulltape') == (2, 1)
    assert sb.update_outcomes(db, [], 'fulltape') == (0, 0)
    assert len(db.values_writes) == 1
    assert db.commits == 1

    # bot_eod fills only: every returned row is a write, none a replacement,
    # and the second returned column (if any) is never read.
    fill = make_sb_db()
    fill.returning = lambda rows: [(r[0],) for r in rows if r[0] != 9]
    assert sb.update_outcomes(fill, updates, 'bot_eod') == (2, 0)


def test_sb_null_horizons_travel_as_nulls(
    sb_fulltape: Path, make_sb_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A chain with no print inside the first 30 minutes has r30 = None. The
    # row is sent as None (NULL in the VALUES list, cast to numeric by the
    # template), never as 0 and never dropped.
    real = sb.compute_outcomes

    def sparse(chain_df, bucket_ct, entry_price):
        out = real(chain_df, bucket_ct, entry_price)
        return (out[0], out[1], None, None, None, out[5], out[6])

    monkeypatch.setattr(sb, 'compute_outcomes', sparse)
    db = make_sb_db(fires=[alert_row(1, TSLA)])

    sb.enrich_one_date(db, DAY)

    rows = [row for w in db.sb_outcome_writes() for row in w.rows]
    assert [row[3:6] for row in rows] == [(None, None, None)]


# ── unpriced alerts ────────────────────────────────────────────


def test_sb_unpriced_alerts_are_tagged_once(sb_fulltape: Path, make_sb_db) -> None:
    # 2: its only print is before the bucket; 3: its chain is not in the tape;
    # 5: priced chain, entry price 0.
    db = make_sb_db(
        fires=[
            alert_row(1, TSLA),
            alert_row(2, AAPL),
            alert_row(3, NVDA),
            alert_row(5, QQQ, entry_price=Decimal('0.0000')),
        ]
    )

    result = sb.enrich_one_date(db, DAY)

    stamps = db.outcome_stamps()
    assert len(stamps) == 1
    # (source, version, marker, gate, ids): one statement for all three.
    assert stamps[0][1] == ('fulltape', 1, 1, 1, [2, 3, 5])
    assert result.alerts_selected == 4
    assert result.outcomes_written == 1
    assert result.stamped_no_outcome == 3
    assert result.alerts_kept == 0
    assert [row[0] for write in db.sb_outcome_writes() for row in write.rows] == [1]


def test_sb_unpriced_alert_with_an_outcome_keeps_it(sb_fulltape: Path, make_sb_db) -> None:
    # AAPL's only print is before the bucket, but the alert holds a cron value.
    db = make_sb_db(fires=[alert_row(2, AAPL, had_outcome=True)])
    db.stamp_returning = lambda ids: [(True,) for _ in ids]  # the row kept its outcome

    result = sb.enrich_one_date(db, DAY, select='all')

    ((sql, params),) = db.outcome_stamps()
    # The per-row branch is in the statement: with an outcome (peak_ceiling_pct
    # NOT NULL) the marker is set and the tag and the version stay as they
    # were. The realized columns are not in the SET at all.
    assert sql == SB_TAPE_STAMP
    set_clause = sql.split(' SET ', 1)[1].split(' WHERE ', 1)[0]
    for column in ('realized_', 'peak_ceiling_pct =', 'minutes_to_peak'):
        assert column not in set_clause
    assert set_clause.count('ELSE a.outcome_source END') == 1
    assert set_clause.count('ELSE a.outcome_version END') == 1
    assert params == ('fulltape', 1, 1, 1, [2])
    assert result.alerts_kept == 1
    assert result.stamped_no_outcome == 0
    assert result.outcomes_written == 0


def test_sb_a_kept_row_without_enriched_at_gets_one(sb_fulltape: Path, make_sb_db) -> None:
    # enriched_at is nullable and nothing in the schema forbids a row with a
    # value and a NULL enriched_at, so the keep branch fills it defensively. It
    # fills a missing enriched_at and nothing else.
    db = make_sb_db(fires=[alert_row(2, AAPL, had_outcome=True)])

    sb.enrich_one_date(db, DAY, select='all')

    ((sql, _),) = db.outcome_stamps()
    set_clause = sql.split(' SET ', 1)[1].split(' WHERE ', 1)[0]
    # No outcome: a fresh enriched_at. An outcome: the one it has, or now if
    # it has none. Never a bare `ELSE a.enriched_at`, which would leave NULL.
    assert (
        'enriched_at = CASE WHEN a.peak_ceiling_pct IS NULL '
        'THEN NOW() ELSE COALESCE(a.enriched_at, NOW()) END'
    ) in set_clause
    assert 'ELSE a.enriched_at END' not in set_clause
    # The values, tag and version of the kept row are still untouched.
    assert 'ELSE a.outcome_source END' in set_clause
    assert 'ELSE a.outcome_version END' in set_clause
    for column in ('realized_', 'peak_ceiling_pct =', 'minutes_to_peak'):
        assert column not in set_clause


def test_sb_unpriced_alert_without_an_outcome_is_tagged(
    sb_fulltape: Path, make_sb_db
) -> None:
    db = make_sb_db(fires=[alert_row(2, AAPL)])
    db.stamp_returning = lambda ids: [(False,) for _ in ids]  # nothing was there

    result = sb.enrich_one_date(db, DAY, select='all')

    ((sql, params),) = db.outcome_stamps()
    # The same statement tags 'fulltape' and sets the marker on such a row.
    assert sql == SB_TAPE_STAMP
    assert 'THEN %s::text ELSE a.outcome_source END' in sql
    assert 'outcome_tape_version = %s::smallint' in sql
    assert params == ('fulltape', 1, 1, 1, [2])
    assert result.stamped_no_outcome == 1
    assert result.alerts_kept == 0


def test_sb_kept_and_stamped_come_from_the_row_not_the_fetch(
    sb_fulltape: Path, make_sb_db
) -> None:
    # The fetch saw alert 2 without an outcome and alert 3 with one. By the
    # time of the stamp the cron had written 2's too, so both rows keep an
    # outcome. The statement's RETURNING decides: counting from the fetch would
    # give kept 1 and stamped 1.
    db = make_sb_db(fires=[alert_row(2, AAPL), alert_row(3, NVDA, had_outcome=True)])
    db.stamp_returning = lambda ids: [(True,), (True,)]

    result = sb.enrich_one_date(db, DAY, select='all')

    assert result.alerts_kept == 2
    assert result.stamped_no_outcome == 0


def test_sb_stamp_no_outcome_is_conditional_per_row_and_chunked(make_sb_db) -> None:
    db = make_sb_db()
    ids = list(range(1, 1002))

    assert sb.stamp_no_outcome(db, ids, 'fulltape') == (1001, 0)

    assert {sql for sql, _ in db.executed} == {SB_TAPE_STAMP}
    # (source, outcome version, marker, gate) then the chunk of ids.
    assert [(*p[:4], len(p[4])) for _, p in db.executed] == [
        ('fulltape', 1, 1, 1, 500),
        ('fulltape', 1, 1, 1, 500),
        ('fulltape', 1, 1, 1, 1),
    ]
    assert db.commits == 1
    assert sb.stamp_no_outcome(db, [], 'fulltape') == (0, 0)
    assert len(db.executed) == 3


def test_sb_bot_eod_stamp_is_conditional_and_chunked(make_sb_db) -> None:
    db = make_sb_db()
    ids = list(range(1, 1002))

    assert sb.stamp_no_outcome(db, ids, 'bot_eod') == (1001, 0)

    assert {sql for sql, _ in db.executed} == {SB_FILL_STAMP}
    assert [(p[0], p[1], len(p[2])) for _, p in db.executed] == [
        ('bot_eod', 1, 500),
        ('bot_eod', 1, 500),
        ('bot_eod', 1, 1),
    ]
    assert sb.stamp_no_outcome(db, [], 'bot_eod') == (0, 0)
    assert len(db.executed) == 3


def test_sb_stamp_counts_come_from_what_the_database_returned(
    make_sb_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # fulltape: one RETURNING row per row examined. Another tape run took 6.
    tape = make_sb_db()
    tape.stamp_returning = lambda ids: [(True,), (False,)]
    assert sb.stamp_no_outcome(tape, [5, 6, 7], 'fulltape') == (1, 1)
    # bot_eod: the statement's rowcount; the cron already filled two of three.
    fill = make_sb_db()
    fill.stamp_rowcount = 1
    assert sb.stamp_no_outcome(fill, [5, 6, 7], 'bot_eod') == (1, 0)
    captured = capsys.readouterr()
    assert captured.err == ''
    assert 'WARN' not in captured.out


def test_sb_bot_eod_never_sets_the_marker_or_replaces(
    archive: Path, sb_globals: None, make_sb_db
) -> None:
    write_tape(archive, 'trades')
    sb.configure_archive(archive, 'trades')
    # Both alerts hold an outcome; fill-only never touches such a row.
    db = make_sb_db(
        fires=[alert_row(1, TSLA, had_outcome=True), alert_row(2, AAPL, had_outcome=True)]
    )

    result = sb.enrich_one_date(db, DAY, select='all')

    statements = [sql for sql, _ in db.executed] + [w.sql for w in db.values_writes]
    assert statements
    assert not [s for s in statements if 'outcome_tape_version' in s]
    (write,) = db.sb_outcome_writes()
    assert write.sql.endswith(SB_FILL_UPDATE_TAIL)
    assert 'prior' not in write.sql
    ((stamp, params),) = db.outcome_stamps()
    assert stamp == SB_FILL_STAMP
    assert params == ('bot_eod', 1, [2])
    assert (result.alerts_replaced, result.alerts_kept) == (0, 0)
    assert (result.outcomes_written, result.stamped_no_outcome) == (1, 1)


# ── the non-finite guard ───────────────────────────────────────


def _chain_frame(prices: list[float], minutes: list[int] | None = None) -> pd.DataFrame:
    """Prints after the bucket, one a minute from minute 1 unless `minutes` says."""
    bucket = pd.Timestamp(ENTRY)
    minutes = minutes or [m + 1 for m in range(len(prices))]
    return pd.DataFrame(
        {
            'executed_at': [bucket + timedelta(minutes=m) for m in minutes],
            'option_chain_id': TSLA,
            'price': prices,
        }
    )


@pytest.mark.parametrize(
    ('entry', 'prices'),
    [
        (float('nan'), [1.1, 1.2]),  # NUMERIC can hold NaN
        (float('inf'), [1.1, 1.2]),
        (1.0, [1.1, float('inf')]),  # price > 0 lets an infinite print through
    ],
)
def test_sb_compute_outcomes_never_returns_a_non_finite_value(
    entry: float, prices: list[float]
) -> None:
    # A warning is an error here: a non-finite entry price must be refused
    # before the arithmetic (inf / inf warns its way to NaN), and an infinite
    # print must be refused by the check on the outcomes.
    with warnings.catch_warnings():
        warnings.simplefilter('error')
        res = sb.compute_outcomes(_chain_frame(prices), pd.Timestamp(ENTRY), entry)
    assert res is None


def test_sb_compute_outcomes_keeps_a_finite_result() -> None:
    res = sb.compute_outcomes(_chain_frame([1.1, 1.5, 1.2]), pd.Timestamp(ENTRY), 1.0)
    assert res is not None
    assert len(res) == 7
    assert all(v is None or math.isfinite(v) for v in res)
    assert res[0] == pytest.approx(50.0)  # peak


def test_sb_compute_outcomes_keeps_a_horizon_with_no_tick_as_none() -> None:
    # The first print is 45 minutes in, so the +30m horizon has no tick: None,
    # a NULL outcome and not a reason to refuse the alert (the finite check
    # skips None). Coding it as 0% would inflate win rates for sparse chains.
    res = sb.compute_outcomes(
        _chain_frame([1.2, 1.5], minutes=[45, 100]), pd.Timestamp(ENTRY), 1.0
    )
    assert res is not None
    peak, mtp, r30, r60, r120, eod, _trail = res
    assert r30 is None
    assert r60 == pytest.approx(20.0)  # the 45m print is the last one inside 60m
    assert r120 == pytest.approx(50.0)
    assert (peak, mtp, eod) == (pytest.approx(50.0), pytest.approx(100.0), pytest.approx(50.0))


def test_sb_non_finite_outcome_is_tagged_not_written(sb_fulltape: Path, make_sb_db) -> None:
    # entry_price is NUMERIC, which can hold NaN or Infinity: float() makes
    # every outcome non-finite. Written, NaN would be stored as a "value" and
    # the alert never picked again.
    db = make_sb_db(
        fires=[
            alert_row(1, TSLA, entry_price=Decimal('NaN')),
            alert_row(2, TSLA),
            alert_row(3, QQQ, entry_price=Decimal('Infinity')),
        ]
    )

    result = sb.enrich_one_date(db, DAY)

    rows = [row for w in db.sb_outcome_writes() for row in w.rows]
    assert [row[0] for row in rows] == [2]
    assert all(v is None or math.isfinite(v) for row in rows for v in row[1:8])
    ((_, params),) = db.outcome_stamps()
    assert params == ('fulltape', 1, 1, 1, [1, 3])
    assert result.outcomes_written == 1
    assert result.stamped_no_outcome == 2


# ── legacy and new layouts enrich identically ──────────────────


def test_sb_legacy_and_new_layouts_agree(tmp_path: Path, sb_globals: None, make_sb_db) -> None:
    outcomes = {}
    for layout in ('legacy', 'new'):
        directory = tmp_path / layout
        directory.mkdir()
        write_tape(directory, 'fulltape', layout)
        sb.configure_archive(directory, 'fulltape')
        db = _sb_day_db(make_sb_db)
        result = sb.enrich_one_date(db, DAY, select='all')
        outcomes[layout] = (
            [w.rows for w in db.sb_outcome_writes()],
            db.outcome_stamps(),
            result,
        )

    assert outcomes['legacy'] == outcomes['new']
    outcome_rows, stamps, result = outcomes['new']
    assert [row[0] for row in outcome_rows[0]] == [1, 4]
    assert stamps[0][1] == ('fulltape', 1, 1, 1, [2, 3])
    assert result == sb.DayResult(alerts_selected=4, outcomes_written=2, stamped_no_outcome=2)


# ── dry run ────────────────────────────────────────────────────


def test_sb_dry_run_writes_nothing(tmp_path: Path, sb_globals: None, make_sb_db) -> None:
    directory = tmp_path / 'tape'
    directory.mkdir()
    write_tape(directory, 'fulltape')
    sb.configure_archive(directory, 'fulltape')

    written = _sb_day_db(make_sb_db)
    real = sb.enrich_one_date(written, DAY, select='all')
    assert written.values_writes
    assert written.updates_run()

    dry = _sb_day_db(make_sb_db)
    result = sb.enrich_one_date(dry, DAY, select='all', dry_run=True)

    assert dry.values_writes == []
    assert dry.updates_run() == []
    assert dry.commits == 0
    assert result == real
    assert result.outcomes_written == 2
    assert result.stamped_no_outcome == 2


def test_sb_dry_run_counts_would_replace_and_would_keep(
    sb_fulltape: Path, make_sb_db
) -> None:
    # One priced and one unpriced alert, both holding an outcome the feed wrote.
    rows = [alert_row(1, TSLA, had_outcome=True), alert_row(2, AAPL, had_outcome=True)]
    db = make_sb_db(fires=rows)

    result = sb.enrich_one_date(db, DAY, select='all', dry_run=True)

    # The counts come from the fetch (had_outcome), and nothing is written.
    assert result.outcomes_written == 1
    assert result.alerts_replaced == 1
    assert result.alerts_kept == 1
    assert result.stamped_no_outcome == 0
    assert db.values_writes == []
    assert db.updates_run() == []
    assert db.commits == 0
    # A wet run over the same rows reports the same counts.
    wet = make_sb_db(fires=list(rows))
    assert sb.enrich_one_date(wet, DAY, select='all') == result


def test_sb_dry_run_counts_unpriced_alerts_without_an_outcome_as_tagged(
    sb_fulltape: Path, make_sb_db
) -> None:
    db = make_sb_db(fires=[alert_row(2, AAPL), alert_row(3, NVDA, had_outcome=True)])

    result = sb.enrich_one_date(db, DAY, select='all', dry_run=True)

    assert result.stamped_no_outcome == 1
    assert result.alerts_kept == 1
    assert db.commits == 0


# The write guard as a fetched column (see the lottery's section): a dry run
# counts only the alerts the guarded statements would touch.


def test_sb_fetch_selects_the_write_guard_as_a_column(sb_as_source) -> None:
    sb_as_source('fulltape')
    db = FakeDb(fires=[alert_row(1, TSLA, had_outcome=True), alert_row(2, AAPL, writable=False)])
    alerts = sb.fetch_unenriched(db, DAY)
    sql, params = db.executed[-1]
    assert sql.startswith(
        'SELECT id, option_chain_id, bucket_ct, entry_price, '
        f'({ALL_TAPE}) AS writable, peak_ceiling_pct IS NOT NULL AS had_outcome '
        'FROM silent_boom_alerts'
    )
    assert params == (sb.OUTCOME_VERSION, DAY)
    assert [(a['id'], a['writable'], a['had_outcome']) for a in alerts] == [
        (1, True, True),
        (2, False, False),
    ]

    sb_as_source('bot_eod')
    db = FakeDb(fires=[alert_row(1, TSLA), alert_row(2, AAPL, writable=False)])
    alerts = sb.fetch_unenriched(db, DAY)
    sql, params = db.executed[-1]
    assert sql.startswith(
        f'SELECT id, option_chain_id, bucket_ct, entry_price, ({ALL}) AS writable '
        'FROM silent_boom_alerts'
    )
    assert params == (DAY,)
    assert [(a['id'], a['writable'], a['had_outcome']) for a in alerts] == [
        (1, True, False),
        (2, False, False),
    ]


@pytest.mark.parametrize('source', GUARD_WRITABLE)
def test_sb_the_writable_column_evaluates_the_guard_the_writes_carry(
    source: str, sb_as_source
) -> None:
    sb_as_source(source)
    con = sqlite3.connect(':memory:')
    con.execute(
        'CREATE TABLE silent_boom_alerts (id INTEGER PRIMARY KEY, date TEXT, '
        'option_chain_id TEXT, bucket_ct TEXT, entry_price REAL, '
        'enriched_at TEXT, peak_ceiling_pct REAL, outcome_source TEXT, '
        'outcome_tape_version INTEGER)'
    )
    con.executemany(
        'INSERT INTO silent_boom_alerts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [(i, DAY, TSLA, ENTRY.isoformat(), 1.0, *rest) for i, *rest in GUARD_ROWS],
    )

    alerts = sb.fetch_unenriched(SqliteConn(con), DAY)

    assert {a['id']: a['writable'] for a in alerts} == GUARD_WRITABLE[source]
    if source == 'fulltape':
        assert {a['id']: a['had_outcome'] for a in alerts} == {
            1: False,
            2: True,
            3: False,
            4: True,
            5: False,
        }


def test_sb_dry_run_counts_only_the_alerts_the_write_guard_lets_through(
    sb_fulltape: Path, make_sb_db
) -> None:
    rows = [
        alert_row(1, TSLA, had_outcome=True),  # priced, guard open, holds one: replaced
        alert_row(2, QQQ, writable=False),  # priced, guard shut: counted nowhere
        alert_row(3, AAPL),  # unpriced, guard open, none: tagged
        alert_row(4, NVDA, had_outcome=True, writable=False),  # unpriced, guard shut
        alert_row(5, NVDA, had_outcome=True),  # unpriced, guard open, holds one: kept
    ]

    dry = sb.enrich_one_date(make_sb_db(fires=rows), DAY, select='all', dry_run=True)
    wet = sb.enrich_one_date(make_sb_db(fires=list(rows)), DAY, select='all')

    assert dry == wet
    assert (
        dry.alerts_selected,
        dry.outcomes_written,
        dry.alerts_replaced,
        dry.stamped_no_outcome,
        dry.alerts_kept,
    ) == (5, 1, 1, 1, 1)


def test_sb_bot_eod_backfill_mode_dry_run_counts_only_the_alerts_the_guard_lets_through(
    archive: Path, sb_globals: None, make_sb_db
) -> None:
    # --backfill-mode picks rows by a NULL trail column, so it can serve an alert
    # that already holds a peak; bot_eod's fill-only guard refuses that write,
    # and a dry run must not count it.
    write_tape(archive, 'trades')
    sb.configure_archive(archive, 'trades')
    rows = [
        alert_row(1, TSLA),  # priced, guard open: written
        alert_row(2, QQQ, writable=False),  # priced, holds a peak already: nowhere
        alert_row(3, AAPL),  # unpriced, guard open: tagged
        alert_row(4, NVDA, writable=False),  # unpriced, holds a peak already: nowhere
    ]

    dry = sb.enrich_one_date(make_sb_db(fires=rows), DAY, backfill_mode=True, dry_run=True)
    wet = sb.enrich_one_date(make_sb_db(fires=list(rows)), DAY, backfill_mode=True)

    assert dry == wet
    assert (
        dry.alerts_selected,
        dry.outcomes_written,
        dry.alerts_replaced,
        dry.stamped_no_outcome,
        dry.alerts_kept,
    ) == (4, 1, 0, 1, 0)


def test_sb_day_log_and_run_summary_report_replaced_and_kept(
    sb_fulltape: Path, make_sb_db, capsys: pytest.CaptureFixture[str]
) -> None:
    # 1: priced over an outcome; 2: unpriced, keeps its outcome; 3: unpriced, none.
    db = make_sb_db(
        fires=[
            alert_row(1, TSLA, had_outcome=True),
            alert_row(2, AAPL, had_outcome=True),
            alert_row(3, NVDA),
        ]
    )

    day = sb.enrich_one_date(db, DAY, select='all')

    out = capsys.readouterr().out
    assert (
        'updated=   1 alerts_replaced=1 tagged=1 alerts_kept=1 '
        'skipped_chain=1 skipped_no_outcome=1'
    ) in out

    # The summary adds the days up, and leaves out a day skipped for its archive.
    sb.print_run_summary(
        {
            DAY: day,
            '2026-07-23': sb.DayResult(alerts_selected=2, alerts_replaced=2, alerts_kept=3),
            '2026-07-24': sb.DayResult(archive_missing=True, alerts_replaced=9, alerts_kept=9),
        }
    )
    out = capsys.readouterr().out
    assert '[enrich-silent-boom] summary: alerts_replaced=3 alerts_kept=4' in out
    assert (
        '[enrich-silent-boom] summary: 2 day(s) enriched, 2 alerts updated; '
        '1 day(s) skipped for a missing archive'
    ) in out


# ── a write that rejects ───────────────────────────────────────

# (fails_on: text that identifies the statement the database drops,
# issued_after: what must not follow it, commits: commits before it). The day
# has both writes: outcome values, then the outcome stamp.
SB_WRITE_FAULTS = [
    pytest.param('SET peak_ceiling_pct', lambda db: db.outcome_stamps(), 0, id='outcome-values'),
    pytest.param('outcome_tape_version = %s', lambda db: [], 1, id='outcome-stamp'),
]


@pytest.mark.parametrize(('fails_on', 'issued_after', 'commits'), SB_WRITE_FAULTS)
def test_sb_a_rejected_write_propagates_and_stops_the_day(
    fails_on: str, issued_after, commits: int, sb_fulltape: Path, make_sb_db
) -> None:
    db = _sb_day_db(make_sb_db)
    db.fail_when = lambda sql: fails_on in sql

    result = None
    with pytest.raises(psycopg2.OperationalError, match='server closed'):
        result = sb.enrich_one_date(db, DAY, select='all')

    # No DayResult came back for the day ...
    assert result is None
    # ... the rejected statement went out once (no retry, no swallow) ...
    sent = [s for s, _ in db.executed if fails_on in s]
    sent += [w.sql for w in db.values_writes if fails_on in w.sql]
    assert len(sent) == 1
    # ... nothing that follows it ran, in particular no stamp after a failed
    # value write ...
    assert issued_after(db) == []
    # ... and only the writes before it were committed.
    assert db.commits == commits


# ── env file ───────────────────────────────────────────────────


def test_sb_load_env_without_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sb, 'ENV_FILE', tmp_path / 'missing.env.local')
    monkeypatch.setenv('DATABASE_URL', 'postgresql://process/env')

    sb.load_env()  # no SystemExit: the nightly service has no env file

    assert os.environ['DATABASE_URL'] == 'postgresql://process/env'


def test_sb_load_env_reads_the_module_global_at_call_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_file = tmp_path / 'later.env.local'
    env_file.write_text('SB_PROVENANCE_PROBE="from-file"\n', encoding='utf-8')
    monkeypatch.delenv('SB_PROVENANCE_PROBE', raising=False)
    monkeypatch.setattr(sb, 'ENV_FILE', env_file)

    sb.load_env()

    assert os.environ['SB_PROVENANCE_PROBE'] == 'from-file'
    monkeypatch.delenv('SB_PROVENANCE_PROBE')


# ── main ───────────────────────────────────────────────────────


@pytest.fixture
def sb_main_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sb, 'ENV_FILE', tmp_path / 'absent.env.local')
    monkeypatch.setenv('DATABASE_URL', 'postgresql://test/none')


def test_sb_main_runs_pending_dates_tagged_bot_eod(
    archive: Path, sb_globals: None, sb_main_env: None, make_sb_db, monkeypatch
) -> None:
    write_tape(archive, 'trades')
    db = make_sb_db(fires=[alert_row(1, TSLA), alert_row(2, NVDA)], work_dates=[DAY])
    monkeypatch.setattr(sb, 'connect_with_retry', lambda _url: db)

    sb.main(['--all-unenriched', '--parquet-dir', str(archive)])

    dates_sql = next(
        sql for sql, _ in db.executed if sql.startswith('SELECT DISTINCT date::text')
    )
    assert f'WHERE {PENDING} ORDER BY 1' in dates_sql
    (write,) = db.sb_outcome_writes()
    assert write.sql.endswith(SB_FILL_UPDATE_TAIL)
    assert [row[-2:] for row in write.rows] == [('bot_eod', 1)]
    ((stamp, params),) = db.outcome_stamps()
    assert stamp == SB_FILL_STAMP
    assert params == ('bot_eod', 1, [2])


def test_sb_main_backfill_mode_lists_dates_by_the_trail_column(
    archive: Path, sb_globals: None, sb_main_env: None, make_sb_db, monkeypatch
) -> None:
    write_tape(archive, 'trades')
    db = make_sb_db(fires=[alert_row(1, TSLA)], work_dates=[DAY])
    monkeypatch.setattr(sb, 'connect_with_retry', lambda _url: db)

    sb.main(['--all-unenriched', '--backfill-mode', '--parquet-dir', str(archive)])

    dates_sql = next(
        sql for sql, _ in db.executed if sql.startswith('SELECT DISTINCT date::text')
    )
    assert f'WHERE {SB_BACKFILL}' in dates_sql
    fetch_sql = next(sql for sql, _ in db.executed if 'bucket_ct, entry_price' in sql)
    assert f'WHERE date = %s AND {SB_BACKFILL} ORDER BY' in fetch_sql
    assert [row[0] for w in db.sb_outcome_writes() for row in w.rows] == [1]


def test_sb_main_lists_parquet_days_without_all_unenriched(
    archive: Path, sb_globals: None, sb_main_env: None, make_sb_db, monkeypatch
) -> None:
    write_tape(archive, 'trades')
    (archive / '2026-07-01-fulltape.parquet').write_bytes(b'')  # another archive's file
    db = make_sb_db(fires=[alert_row(1, TSLA)])
    monkeypatch.setattr(sb, 'connect_with_retry', lambda _url: db)

    sb.main(['--parquet-dir', str(archive)])

    # Only the trades file's day is visited, and no date query is issued.
    assert not any(sql.startswith('SELECT DISTINCT') for sql, _ in db.executed)
    fetches = [p for sql, p in db.executed if 'bucket_ct, entry_price' in sql]
    assert fetches == [(DAY,)]


# ── the Full Tape sister script ────────────────────────────────


def _run_sister(argv: list[str], db: FakeDb, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(sb, 'ENV_FILE', tmp_path / 'absent.env.local')
    monkeypatch.setenv('DATABASE_URL', 'postgresql://test/none')
    monkeypatch.setattr(sb_tape.psycopg2, 'connect', lambda _url: db)
    sb_tape.main(argv)


def test_sb_fulltape_sister_tags_fulltape(
    archive: Path, make_sb_db, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_tape(archive, 'fulltape')
    # 1 priced; 2 unpriced and holding a feed value (kept); 3 chain absent;
    # 5 entry price 0.
    db = make_sb_db(
        fires=[
            alert_row(1, TSLA),
            alert_row(2, AAPL, had_outcome=True),
            alert_row(3, NVDA),
            alert_row(5, QQQ, entry_price=Decimal('0.0000')),
        ]
    )

    _run_sister(['--parquet-dir', str(archive), '--date', DAY], db, tmp_path, monkeypatch)

    # The priced write goes through the tape guard (the marker gate), tagged.
    (write,) = db.sb_outcome_writes()
    assert write.sql.endswith(SB_TAPE_UPDATE_TAIL)
    assert [row[-2:] for row in write.rows] == [('fulltape', 1)]
    assert [row[0] for row in write.rows] == [1]
    # Every unpriced alert is examined: one stamp statement through the tape
    # guard, which keeps the feed value of alert 2.
    ((sql, params),) = db.outcome_stamps()
    assert sql == SB_TAPE_STAMP
    assert params == ('fulltape', 1, 1, 1, [2, 3, 5])


def test_sb_fulltape_sister_keeps_its_own_select(
    archive: Path, make_sb_db, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_tape(archive, 'fulltape')
    db = make_sb_db(fires=[alert_row(1, TSLA)])

    _run_sister(['--parquet-dir', str(archive), '--date', DAY], db, tmp_path, monkeypatch)
    fetch_sql = next(sql for sql, _ in db.executed if 'bucket_ct, entry_price' in sql)
    assert f'WHERE date = %s AND {PENDING} ORDER BY' in fetch_sql

    db = make_sb_db(fires=[alert_row(1, TSLA)])
    _run_sister(
        ['--parquet-dir', str(archive), '--date', DAY, '--backfill-mode'],
        db,
        tmp_path,
        monkeypatch,
    )
    fetch_sql = next(sql for sql, _ in db.executed if 'bucket_ct, entry_price' in sql)
    assert f'WHERE date = %s AND {SB_BACKFILL} ORDER BY' in fetch_sql
