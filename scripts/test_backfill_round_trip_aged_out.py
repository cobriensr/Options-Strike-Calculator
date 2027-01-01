"""Tests for scripts/backfill_round_trip_aged_out.py.

Specs: docs/superpowers/specs/2026-12-30-round-trip-aged-out-backfill.md and,
for the older days (judged hours, reference days, Silent Boom),
docs/superpowers/specs/2026-12-30-round-trip-older-days-backfill.md, and for the
May to September days
docs/superpowers/specs/2026-12-31-round-trip-may-sept-backfill.md.

Run:

    ml/.venv/Scripts/python -m pytest scripts/test_backfill_round_trip_aged_out.py -q

Every chain, id, size and time here is made up. No test reaches a database or
R2: `psycopg2.connect` is replaced by `FakeDb`, and the tape route reads a
small local Parquet through a local DuckDB connection, with
`fulltape_connection` and the R2 URL replaced at the boundary of ml/src's
anchor_backfill_extract.

`FakeDb` reads the SQL it is given: it applies the `IS NULL` guard only when the
UPDATE carries it and returns rows only when it says RETURNING, so dropping
either shows up as wrong data.
"""

from __future__ import annotations

import csv
import gzip
import importlib.util
import json
import os
import sys
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import duckdb
import polars as pl
import psycopg2
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import backfill_round_trip_aged_out as script  # noqa: E402

CT = ZoneInfo('America/Chicago')
DAY = date(2031, 3, 12)
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
HOUR = timedelta(minutes=60)
MS = timedelta(milliseconds=1)
US = timedelta(microseconds=1)
CHAIN = 'ZZA310312C00100000'
OTHER_CHAIN = 'ZZB310312P00050000'
BOOKEND_CHAIN = 'ZZZ310312C00001000'
DB_URL = 'postgresql://made-up-user:made-up-password@made-up-host.invalid/db'
R2_ENV = {
    'R2_ENDPOINT_URL': 'https://made-up-endpoint.invalid',
    'R2_ACCESS_KEY_ID': 'made-up-key-id',
    'R2_SECRET_ACCESS_KEY': 'made-up-secret-value',
    'R2_BUCKET_FULLTAPE': 'made-up-bucket',
}


def ct(hour: int, minute: int, second: int = 0) -> datetime:
    return datetime(2031, 3, 12, hour, minute, second, tzinfo=CT)


def ms(moment: datetime) -> int:
    return (moment - EPOCH) // MS


# The trigger most fires here share.
T0 = ct(8, 40)


# ── fixtures: fires, the two sources, the database ──────────────────────────


def fire(
    id: int = 1,
    chain: str = CHAIN,
    trigger: datetime = T0,
    entry: datetime | None = None,
    dte: int = 0,
    net: str | None = None,
    deduct: int = 0,
    score: int = 10,
    day: date = DAY,
) -> dict:
    """A lottery_finder_fires row. `net` None is a fire the cron never evaluated."""
    return {
        'id': id,
        'date': day,
        'option_chain_id': chain,
        'trigger_time_ct': trigger,
        'entry_time_ct': entry or trigger,
        'dte': dte,
        'round_trip_net_pct': None if net is None else Decimal(net),
        'round_trip_score_deduct': deduct,
        'score': score,
        'combined_score': max(0, score + deduct),
    }


def as_fire(row: dict) -> script.Fire:
    return script.Fire(
        row['id'],
        row['option_chain_id'],
        row['trigger_time_ct'],
        row['entry_time_ct'],
        row['dte'],
        row['round_trip_net_pct'],
        row['round_trip_score_deduct'],
        row['combined_score'],
    )


# A print is (chain, time, size, side).
BOOKENDS = [
    (BOOKEND_CHAIN, ct(8, 30), 1, 'mid'),
    (BOOKEND_CHAIN, ct(15, 0), 1, 'mid'),
]


def write_export(path: Path, prints: list[tuple], *, bookends: bool = True) -> Path:
    """The saved export: one 14-slot JSON array a line. The bookends are prints of a
    chain no fire uses, which give the file a range from 08:30 to 15:00 CT."""
    rows = [*prints, *(BOOKENDS if bookends else [])]
    with gzip.open(path, 'wt', encoding='utf-8') as out:
        for chain, at, size, side in rows:
            line = [chain[:3], chain, chain[9], 100.0, '2031-03-12', ms(at)]
            line += [1.25, size, 100.5, side, 0.4, 0.5, 0.01, 1000]
            out.write(json.dumps(line) + '\n')
    return path


def tape_schema() -> dict:
    """The layout nightly writes to R2 (nightly/src/tape_convert.py: CORE_SCHEMA,
    with `canceled` as Boolean), loaded from the source so the fixture follows it."""
    nightly_src = Path(__file__).resolve().parent.parent / 'nightly' / 'src'
    borrowed = [n for n in ('constants', 'calendar_nyse') if n not in sys.modules]
    name = 'tape_convert_for_round_trip_test'
    spec = importlib.util.spec_from_file_location(name, nightly_src / 'tape_convert.py')
    assert spec is not None and spec.loader is not None  # a .py path has a loader
    module = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(nightly_src))
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(nightly_src))
        for extra in [name, *borrowed]:
            sys.modules.pop(extra, None)
    return dict(module._OUTPUT_SCHEMA)


def tape_print(
    at: datetime,
    size: int | None = 10,
    tags: str | None = '{ask_side,bullish}',
    *,
    chain: str = CHAIN,
    price: float | None = 1.25,
    canceled: bool = False,
) -> dict:
    return {
        'executed_at': at.astimezone(UTC),
        'option_chain_id': chain,
        'size': size,
        'price': price,
        'tags': tags,
        'canceled': canceled,
    }


def write_tape(
    path: Path, prints: list[dict], *, bookends: bool = True, day: date = DAY
) -> Path:
    rows = list(prints)
    if bookends:
        rows += [
            tape_print(at + (day - DAY), 1, None, chain=c) for c, at, _, _ in BOOKENDS
        ]
    schema = tape_schema()
    columns = {name: [row.get(name) for row in rows] for name in schema}
    pl.DataFrame(columns, schema=schema).write_parquet(path)
    return path


def closing_print(day: date = DAY) -> dict:
    """A print at 15:59:59 CT: with it that day's tape ran its whole session."""
    at = datetime(day.year, day.month, day.day, 15, 59, 59, tzinfo=CT)
    return tape_print(at, 1, chain=BOOKEND_CHAIN)


class FakeCursor:
    def __init__(self, conn: FakeConn) -> None:
        self._conn = conn
        self._result: list[tuple] | None = None

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *exc) -> None:
        return None

    def execute(self, sql: str, params: tuple) -> None:
        db = self._conn.db
        text = ' '.join(sql.split())
        db.statements.append(text)
        if text.startswith('SELECT '):
            columns = text[len('SELECT ') : text.index(' FROM ')].split(', ')
            table = text.split(' FROM ')[1].split()[0]
            rows = sorted(
                (r for r in db.tables[table].values() if r['date'] == params[0]),
                key=lambda r: r['id'],
            )
            self._result = [tuple(r[c] for c in columns) for r in rows]
            return
        assert text.startswith('UPDATE '), text
        table = text.split()[1]
        assert table in db.tables, text
        assert not self._conn.readonly, 'an UPDATE on a read-only session'
        ids, nets, deducts = params
        db.update_sizes.append(len(ids))
        db.updated_tables.append(table)
        if db.before_update is not None:
            db.before_update(db)
        if db.fail_update == len(db.update_sizes):
            raise psycopg2.errors.CheckViolation('made-up constraint violation')
        returned = []
        for row_id, net, deduct in zip(ids, nets, deducts, strict=True):
            row = self._conn.pending.get((table, row_id), db.tables[table][row_id])
            guarded = 'round_trip_net_pct IS NULL' in text
            if guarded and row['round_trip_net_pct'] is not None:
                continue
            new = dict(row)
            new['round_trip_net_pct'] = Decimal(repr(net))
            new['round_trip_score_deduct'] = deduct
            new['combined_score'] = max(0, new['score'] + deduct)
            self._conn.pending[table, row_id] = new
            returned.append(new)
        self._result = None
        if ' RETURNING ' in text:
            names = text.split(' RETURNING ')[1].split(', ')
            self._result = [tuple(r[n.split('.')[-1]] for n in names) for r in returned]

    def fetchall(self) -> list[tuple]:
        if self._result is None:
            raise psycopg2.ProgrammingError('no results to fetch')
        return self._result


class FakeConn:
    def __init__(self, db: FakeDb) -> None:
        self.db = db
        self.pending: dict[tuple[str, int], dict] = {}
        self.readonly = False
        self.closed = False

    def set_session(self, readonly: bool = False, autocommit: bool = False) -> None:
        self.readonly = readonly

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        if self.db.before_commit is not None:
            self.db.before_commit(self.db)
        if self.db.fail_commit:
            raise psycopg2.OperationalError('made-up: the connection dropped')
        for (table, row_id), row in self.pending.items():
            self.db.tables[table][row_id] = row
        self.pending = {}
        self.db.commits += 1

    def rollback(self) -> None:
        self.pending = {}
        self.db.rollbacks += 1

    def close(self) -> None:
        self.closed = True


class FakeDb:
    def __init__(self, fires: list[dict], alerts: list[dict] = ()) -> None:
        self.rows = {f['id']: dict(f) for f in fires}
        self.alert_rows = {a['id']: dict(a) for a in alerts}
        self.tables = {
            'lottery_finder_fires': self.rows,
            'silent_boom_alerts': self.alert_rows,
        }
        self.connections: list[FakeConn] = []
        self.statements: list[str] = []
        self.update_sizes: list[int] = []
        self.updated_tables: list[str] = []
        self.commits = 0
        self.rollbacks = 0
        self.fail_update: int | None = None
        self.fail_commit = False
        self.before_update: Callable[[FakeDb], object] | None = None
        self.before_commit: Callable[[FakeDb], object] | None = None

    def connect(self, dsn: str, **kwargs) -> FakeConn:
        assert dsn == DB_URL
        conn = FakeConn(self)
        self.connections.append(conn)
        return conn

    def updates(self) -> list[str]:
        return [s for s in self.statements if s.startswith('UPDATE ')]


class Harness:
    """`script.main` on a made-up env file, a fake database and local sources."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.tmp = tmp_path
        self.monkeypatch = monkeypatch
        self.out = tmp_path / 'out'
        self.env = tmp_path / 'env.local'
        lines = [f'DATABASE_URL={DB_URL}', *(f'{k}={v}' for k, v in R2_ENV.items())]
        self.env.write_text('\n'.join(lines) + '\n', encoding='utf-8')
        # The script puts the R2 names into os.environ; this makes them go away again.
        for name in R2_ENV:
            monkeypatch.setenv(name, 'placeholder')
            monkeypatch.delenv(name)
        # The made-up dates stand outside the spec's reference window: move it.
        monkeypatch.setattr(script, 'REFERENCE_FIRST', DAY - timedelta(days=10))
        monkeypatch.setattr(script, 'REFERENCE_LAST', DAY + timedelta(days=10))
        monkeypatch.setattr(script, 'TARGET_DAYS', frozenset())

    def db(self, fires: list[dict], alerts: list[dict] = ()) -> FakeDb:
        db = FakeDb(fires, alerts)
        self.monkeypatch.setattr(script.psycopg2, 'connect', db.connect)
        return db

    def export(self, prints: list[tuple], **kwargs) -> Path:
        return write_export(self.tmp / 'export.jsonl.gz', prints, **kwargs)

    def tape(self, prints: list[dict], **kwargs) -> SimpleNamespace:
        """Point the tape route at a local Parquet; returns what it was asked for."""
        path = write_tape(self.tmp / 'tape.parquet', prints, **kwargs)
        return self.tape_at(path)

    def tapes(self, by_day: dict[date, list[dict]]) -> SimpleNamespace:
        """A local Parquet per day; a day without one is a tape R2 does not have."""
        self.paths = {
            day.isoformat(): write_tape(
                self.tmp / f'tape-{day}.parquet', prints, day=day
            )
            for day, prints in by_day.items()
        }
        missing = self.tmp / 'no-such-tape.parquet'
        return self.tape_at(lambda day: self.paths.get(day, missing))

    def tape_at(self, path: Path | Callable[[str], Path]) -> SimpleNamespace:
        asked = SimpleNamespace(threads=[], days=[])

        def connect(threads=None, memory_limit=None):
            asked.threads.append(threads)
            con = duckdb.connect()
            # A session zone far from UTC: an epoch comparison must not care.
            con.execute("SET TimeZone='Pacific/Auckland'")
            return con

        def url(day: str) -> str:
            asked.days.append(day)
            return str(path(day) if callable(path) else path)

        self.monkeypatch.setattr(script.anchor, 'fulltape_connection', connect)
        self.monkeypatch.setattr(script.anchor, 'tape_url', url)
        return asked

    def run(self, *args: str, day: date = DAY) -> int:
        common = ['--date', day.isoformat(), '--env-file', str(self.env)]
        return script.main([*common, '--out', str(self.out), *args])

    def export_run(self, path: Path, *args: str) -> int:
        return self.run('--source', 'export', '--export-path', str(path), *args)


@pytest.fixture(autouse=True)
def no_real_env_file_or_tape(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Without --env-file the script falls back to a checkout's .env.local, which
    holds the production DATABASE_URL and R2 keys, and its tape reader reads R2.
    With a guard broken a test can get that far, so here it finds neither."""
    resolve = script.anchor.resolve_env_file
    monkeypatch.setattr(
        script.anchor, 'resolve_env_file', lambda path: resolve(path) if path else None
    )
    missing = str(tmp_path / 'no-tape-set.parquet')
    monkeypatch.setattr(script.anchor, 'tape_url', lambda day: missing)
    monkeypatch.setattr(
        script.anchor,
        'fulltape_connection',
        lambda threads=None, memory_limit=None: duckdb.connect(),
    )


@pytest.fixture
def harness(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Harness:
    return Harness(tmp_path, monkeypatch)


def test_nothing_here_reaches_a_real_env_file_or_r2(tmp_path):
    assert script.anchor.resolve_env_file(None) is None
    assert script.anchor.tape_url('2031-03-12').startswith(str(tmp_path))


def read_csv(path: Path) -> list[dict]:
    with path.open(newline='', encoding='utf-8') as handle:
        return list(csv.DictReader(handle))


def outcome_of(tmp_path: Path, row: dict, prints: list[tuple], **kwargs):
    path = write_export(tmp_path / 'one.jsonl.gz', prints, **kwargs)
    source = script.load_export(path, {row['option_chain_id']})
    return script.evaluate(as_fire(row), source)


# The trigger's own print: every covered fire has one, and it is outside its window.
TRIGGER_PRINT = (CHAIN, T0, 100, 'ask')


# ── the window and the sums (spec rules 1-6) ────────────────────────────────


@pytest.mark.parametrize(
    ('after', 'total', 'why'),
    [
        (timedelta(0), 0, 'a trade at exactly trigger_time_ct is excluded'),
        (MS, 7, 'the first millisecond after the trigger is in'),
        (HOUR, 7, 'a trade at exactly +60 min is included'),
        (HOUR + MS, 0, 'a millisecond past +60 min is out'),
        (-MS, 0, 'a trade before the trigger is out'),
    ],
)
def test_window_edges(tmp_path, after, total, why):
    prints = [TRIGGER_PRINT, (CHAIN, T0 + after, 7, 'bid')]
    outcome = outcome_of(tmp_path, fire(), prints)
    assert outcome.skip is None, why
    assert outcome.total == total, why
    assert (outcome.net, outcome.deduct) == ((-1.0, -3) if total else (0.0, 0)), why


def test_mid_and_no_side_count_in_the_total_only(tmp_path):
    later = [(10, 'ask'), (40, 'bid'), (30, 'mid'), (20, 'no_side')]
    prints = [TRIGGER_PRINT, *((CHAIN, T0 + MS, size, side) for size, side in later)]
    outcome = outcome_of(tmp_path, fire(), prints)
    assert (outcome.ask, outcome.bid, outcome.total) == (10, 40, 100)
    assert outcome.net == -0.3


def test_no_trades_in_the_window_is_net_0_and_deduct_0(tmp_path):
    outcome = outcome_of(tmp_path, fire(), [TRIGGER_PRINT])
    assert outcome.skip is None
    assert (outcome.total, outcome.net, outcome.deduct) == (0, 0.0, 0)


def test_only_the_fires_own_chain_counts(tmp_path):
    prints = [TRIGGER_PRINT, (OTHER_CHAIN, T0 + MS, 500, 'bid')]
    prints.append((CHAIN, T0 + MS, 4, 'ask'))
    outcome = outcome_of(tmp_path, fire(), prints)
    assert (outcome.total, outcome.net) == (4, 1.0)


def test_the_export_keeps_only_the_asked_chains_but_reads_every_time(tmp_path):
    """A day's export is far too big to hold: other chains only set its range."""
    prints = [TRIGGER_PRINT, (OTHER_CHAIN, T0 + MS, 5, 'bid')]
    path = write_export(tmp_path / 'one.jsonl.gz', prints)
    source = script.load_export(path, {CHAIN})
    assert set(source.chains) == {CHAIN}
    assert (source.first_ms, source.last_ms) == (ms(ct(8, 30)), ms(ct(15, 0)))


@pytest.mark.parametrize(('dte', 'deduct'), [(0, -3), (7, -3), (8, 0), (30, 0)])
def test_the_deduct_stops_above_7_dte_but_the_net_is_still_computed(
    tmp_path, dte, deduct
):
    prints = [TRIGGER_PRINT, (CHAIN, T0 + MS, 5, 'bid')]
    outcome = outcome_of(tmp_path, fire(dte=dte), prints)
    assert (outcome.net, outcome.deduct) == (-1.0, deduct)


@pytest.mark.parametrize(
    ('bid', 'deduct'),
    [(51, -3), (50, -2), (31, -2), (30, -1), (11, -1), (10, 0), (0, 0)],
)
def test_each_bracket_edge(tmp_path, bid, deduct):
    """`bid` of 100 contracts, the rest mid: the net is -bid/100."""
    prints = [TRIGGER_PRINT, (CHAIN, T0 + MS, 100 - bid, 'mid')]
    if bid:
        prints.append((CHAIN, T0 + MS, bid, 'bid'))
    outcome = outcome_of(tmp_path, fire(), prints)
    assert (outcome.net, outcome.deduct) == (-bid / 100, deduct)


# ── which fires a source covers ─────────────────────────────────────────────


@pytest.mark.parametrize(('short_by', 'skip'), [(timedelta(0), False), (MS, True)])
def test_a_window_past_the_sources_last_print_is_skipped(tmp_path, short_by, skip):
    last = (BOOKEND_CHAIN, T0 + HOUR - short_by, 1, 'mid')
    prints = [TRIGGER_PRINT, (CHAIN, T0 + MS, 5, 'bid'), last]
    outcome = outcome_of(tmp_path, fire(), prints, bookends=False)
    assert outcome.skip == (script.SKIP_OUTSIDE if skip else None)


# A tape's last print is about 15:59 CT, so no window from after 15:00 ends inside
# it. On the tape route a tape that ran to the close covers one anyway.
LAST_PRINTS = [
    (ct(15, 59), None),
    (ct(15, 59) - MS, script.SKIP_OUTSIDE),
    (ct(15, 30), script.SKIP_OUTSIDE),
]
LAST_PRINT_IDS = ['at 15:59', 'a ms before', 'cut short at 15:30']


@pytest.mark.parametrize(('last', 'skip'), LAST_PRINTS, ids=LAST_PRINT_IDS)
def test_a_tape_that_ran_to_the_close_covers_a_fire_window_past_it(harness, last, skip):
    """The cron summed whatever had traded. A 15:02 window ends at 16:02."""
    trigger = ct(15, 2)
    prints = [
        tape_print(trigger),
        tape_print(ct(15, 10), 5, '{bid_side}'),
        tape_print(last, 1, chain=BOOKEND_CHAIN),
    ]
    outcome, _ = tape_outcome(harness, fire(trigger=trigger), prints)
    assert outcome.skip == skip
    if skip is None:
        assert (outcome.ask, outcome.bid, outcome.total) == (0, 5, 5)


@pytest.mark.parametrize(('last', 'skip'), LAST_PRINTS, ids=LAST_PRINT_IDS)
def test_a_tape_that_ran_to_the_close_covers_an_alert_window_past_it(
    harness, last, skip
):
    """A 15:00 bucket's window ends at 16:00."""
    prints = [
        tape_print(ct(15, 0), 7),
        tape_print(ct(15, 10), 3, '{bid_side}'),
        tape_print(last, 1, chain=BOOKEND_CHAIN),
    ]
    row = alert(chain=CHAIN, bucket=ct(15, 0), spike=7)
    outcome = alert_outcome(harness, row, prints)
    assert outcome.skip == skip
    if skip is None:
        assert (outcome.ask, outcome.bid, outcome.total) == (0, 3, 3)


def test_the_export_route_still_skips_a_window_past_its_last_print(tmp_path):
    trigger = ct(15, 2)
    last = (BOOKEND_CHAIN, ct(15, 59, 59), 1, 'mid')
    prints = [(CHAIN, trigger, 10, 'ask'), last]
    outcome = outcome_of(tmp_path, fire(trigger=trigger), prints)
    assert outcome.skip == script.SKIP_OUTSIDE


@pytest.mark.parametrize(
    'prints',
    [
        [(OTHER_CHAIN, T0, 100, 'ask')],
        [(CHAIN, T0 - MS, 100, 'ask'), (CHAIN, T0 + MS, 100, 'bid')],
    ],
    ids=['the chain is absent', 'no print at exactly the trigger'],
)
def test_a_fire_whose_trigger_print_is_missing_is_skipped(tmp_path, prints):
    assert outcome_of(tmp_path, fire(), prints).skip == script.SKIP_NO_TRIGGER


def test_a_later_entry_with_no_trades_in_the_window_is_skipped(tmp_path):
    row = fire(entry=T0 + MS)
    assert outcome_of(tmp_path, row, [TRIGGER_PRINT]).skip == script.SKIP_NO_ENTRY
    prints = [TRIGGER_PRINT, (CHAIN, T0 + MS, 3, 'mid')]
    covered = outcome_of(tmp_path, row, prints)
    assert (covered.skip, covered.total, covered.net) == (None, 3, 0.0)


# ── the source's own session ────────────────────────────────────────────────
# A Full Tape day is [day - 1 20:00 ET, day 20:00 ET): the overnight index option
# prints sit before midnight.


def et(day_of_march: int, hour: int, minute: int = 0) -> datetime:
    return datetime(
        2031, 3, day_of_march, hour, minute, tzinfo=ZoneInfo('America/New_York')
    )


@pytest.mark.parametrize('kind', ['export', 'fulltape'])
@pytest.mark.parametrize(
    ('stray', 'accepted'),
    [
        (et(11, 20) - MS, False),
        (et(11, 20), True),
        (et(11, 20, 30), True),
        (et(12, 20) - MS, True),
        (et(12, 20), False),
    ],
    ids=[
        'a ms before the start',
        'at the start',
        'the evening before',
        'a ms before the end',
        'at the end',
    ],
)
def test_a_source_must_lie_inside_the_days_session(
    harness, capsys, kind, stray, accepted
):
    """The stray print is the source's first or last, past the two bookends."""
    db = harness.db([fire()])
    if kind == 'export':
        path = harness.export([TRIGGER_PRINT, (BOOKEND_CHAIN, stray, 1, 'mid')])
        code = harness.export_run(path)
    else:
        harness.tape([tape_print(T0), tape_print(stray, chain=BOOKEND_CHAIN)])
        code = harness.run('--source', 'fulltape')
    assert code == (0 if accepted else 1)
    assert ('wrong file' in capsys.readouterr().err) is (not accepted)
    assert db.updates() == []


@pytest.mark.parametrize('neighbor', [11, 13], ids=['the day before', 'the day after'])
def test_a_neighboring_days_export_is_refused(harness, capsys, neighbor):
    """The saved exports run 09:15 to 16:06 ET on their own day."""
    db = harness.db([fire(net='1', deduct=0), fire(id=2)])
    prints = [
        (BOOKEND_CHAIN, et(neighbor, 9, 15), 1, 'mid'),
        (BOOKEND_CHAIN, et(neighbor, 16, 6), 1, 'mid'),
    ]
    path = harness.export(prints, bookends=False)
    assert harness.export_run(path, '--apply') == 1
    assert 'wrong file' in capsys.readouterr().err
    assert db.updates() == []
    assert not harness.out.exists()


@pytest.mark.parametrize('kind', ['export', 'fulltape'])
def test_a_date_with_no_fires_is_reported_as_none(harness, capsys, kind):
    harness.db([fire(day=DAY - timedelta(days=1))])
    if kind == 'export':
        assert harness.export_run(harness.export([TRIGGER_PRINT])) == 0
    else:
        harness.tape([tape_print(T0)])
        assert harness.run('--source', 'fulltape') == 0
    assert 'target fires 0, covered 0, skipped 0' in capsys.readouterr().out


def test_a_tape_from_another_date_is_refused(harness, capsys):
    db = harness.db([fire()])
    harness.tape([tape_print(T0 - timedelta(days=1))])
    assert harness.run('--source', 'fulltape') == 1
    assert 'wrong file' in capsys.readouterr().err
    assert db.updates() == []


def test_a_source_with_no_prints_is_refused(harness, capsys):
    harness.db([fire()])
    path = harness.export([], bookends=False)
    assert harness.export_run(path) == 1
    assert 'no prints' in capsys.readouterr().err


# ── the tape route's DuckDB query ───────────────────────────────────────────


def tape_outcome(harness: Harness, row: dict, prints: list[dict]):
    asked = harness.tape(prints)
    source = script.load_tape(DAY, [as_fire(row)])
    return script.evaluate(as_fire(row), source), asked


def test_the_tape_query_keeps_canceled_prints_and_reads_the_side_from_the_tags(harness):
    later = T0 + timedelta(seconds=1)
    prints = [
        tape_print(T0),
        tape_print(later, 1, '{ask_side,bullish,etf}'),
        tape_print(later, 2, '{bearish,bid_side}', canceled=True),
        tape_print(later, 4, '{mid_side}'),
        tape_print(later, 8, '{}'),
        tape_print(later, 16, None),
        tape_print(later, 500, '{bid_side}', chain=OTHER_CHAIN),
    ]
    outcome, asked = tape_outcome(harness, fire(), prints)
    assert (outcome.ask, outcome.bid, outcome.total) == (1, 2, 31)
    assert asked.threads == [2]
    assert asked.days == [DAY.isoformat()]


@pytest.mark.parametrize(
    'dropped',
    [
        {'price': 0.0},
        {'price': -1.0},
        {'price': None},
        {'size': 0},
        {'size': -5},
        {'size': None},
    ],
    ids=str,
)
def test_the_tape_query_drops_prints_ingest_would_have_dropped(harness, dropped):
    later = T0 + timedelta(seconds=1)
    prints = [tape_print(T0), tape_print(later, 6)]
    prints.append({**tape_print(later, 9, '{bid_side}'), **dropped})
    outcome, _ = tape_outcome(harness, fire(), prints)
    assert (outcome.ask, outcome.bid, outcome.total) == (6, 0, 6)


def test_a_tape_time_a_hair_after_the_trigger_is_truncated_and_excluded(harness):
    # The trigger print as the tape holds it, with its microseconds. Cut to the
    # millisecond it is the trigger, so it covers the fire and is not in its window.
    outcome, _ = tape_outcome(harness, fire(), [tape_print(T0 + 400 * US, 100)])
    assert outcome.skip is None
    assert outcome.total == 0


@pytest.mark.parametrize(
    ('after', 'total'),
    [(MS - US, 0), (MS, 7), (HOUR + MS - US, 7), (HOUR + MS, 0)],
    ids=['+999us', '+1ms', '+60min+999us', '+60min+1ms'],
)
def test_the_tape_window_compares_whole_milliseconds(harness, after, total):
    prints = [tape_print(T0), tape_print(T0 + after, 7)]
    outcome, _ = tape_outcome(harness, fire(), prints)
    assert outcome.total == total


def test_two_fires_on_one_chain_count_a_shared_print_once_each(harness):
    second = T0 + timedelta(minutes=10)
    shared = tape_print(T0 + timedelta(minutes=20), 5, '{bid_side}')
    harness.tape([tape_print(T0, 1), tape_print(second, 1), shared])
    fires = [as_fire(fire()), as_fire(fire(id=2, trigger=second))]
    source = script.load_tape(DAY, fires)
    assert [script.evaluate(f, source).total for f in fires] == [6, 5]


# ── the dry run ─────────────────────────────────────────────────────────────


def dry_run_fixture(harness: Harness) -> tuple[FakeDb, Path]:
    """Four targets: docked -3, no flow, missing from the source, and 8 DTE."""
    no_flow, missing = 'ZZC310312C00010000', 'ZZD310312C00010000'
    db = harness.db(
        [
            fire(id=1),
            fire(id=2, chain=no_flow),
            fire(id=3, chain=missing),
            fire(id=4, dte=8),
            fire(id=5, net='-1', deduct=-3),
            fire(id=6, day=DAY - timedelta(days=1)),
        ]
    )
    prints = [TRIGGER_PRINT, (CHAIN, T0 + MS, 5, 'bid'), (no_flow, T0, 1, 'ask')]
    return db, harness.export(prints)


def test_the_dry_run_reports_and_writes_nothing(harness, capsys):
    db, path = dry_run_fixture(harness)
    before = dict(db.rows)
    assert harness.export_run(path) == 0
    out = capsys.readouterr().out
    assert 'target fires 4, covered 3, skipped 1' in out
    assert f'{script.SKIP_NO_TRIGGER}: 1' in out
    assert 'no-flow 1' in out
    assert 'deducts: -3: 1, -2: 0, -1: 0, 0: 2' in out
    assert 'non-zero deducts 1' in out
    assert f'id 1 {CHAIN}' in out  # a row to re-derive by hand
    assert f'(epoch ms {ms(T0)})' in out  # the unit the export's lines carry
    assert 'ask=0 bid=5 total=5' in out
    assert 'nothing written' in out
    assert db.rows == before
    assert db.updates() == []
    assert [c.readonly for c in db.connections] == [True]
    assert all(c.closed for c in db.connections)
    assert not harness.out.exists()
    assert DB_URL not in out


# ── --validate ──────────────────────────────────────────────────────────────


def valued_day(stored: list[tuple[str, int]]) -> tuple[list, list]:
    """One valued fire per (net, deduct), each on its own chain whose window holds
    10 contracts at the bid: the recomputation is net -1, deduct -3."""
    fires, prints = [], []
    for index, (net, deduct) in enumerate(stored):
        chain = f'ZZV310312C{index:08d}'
        # Ids well clear of the targets', which count up from 1.
        fires.append(fire(id=90_000 + index, chain=chain, net=net, deduct=deduct))
        prints += [(chain, T0, 1, 'ask'), (chain, T0 + MS, 10, 'bid')]
    return fires, prints


AGREES = ('-1', -3)


def test_validate_reports_a_pass_and_never_writes(harness, capsys):
    fires, prints = valued_day([AGREES] * 3)
    db = harness.db([*fires, fire(id=1)])
    path = harness.export([*prints, TRIGGER_PRINT])
    assert harness.export_run(path, '--validate') == 0
    out = capsys.readouterr().out
    assert 'V1' in out
    assert 'valued fires 3, covered 3, skipped 0' in out
    assert 'PASS' in out
    # The bar line carries the rates it judged.
    assert 'deducts 3/3 (100.00%), nets 3/3 (100.00%)' in out
    assert db.updates() == []
    assert not harness.out.exists()


def test_validate_reports_a_missed_bar_without_failing_the_run(harness, capsys):
    fires, prints = valued_day([('0.5', 0)] * 3)
    harness.db(fires)
    assert harness.export_run(harness.export(prints), '--validate') == 0
    out = capsys.readouterr().out
    assert 'FAIL' in out
    assert 'PASS' not in out
    # The confusion table: the cron said 0, the recomputation says -3.
    assert 'cron 0 -> -3: 3' in out


def test_validate_counts_skipped_valued_fires(harness, capsys):
    fires, prints = valued_day([AGREES])
    harness.db([*fires, fire(id=7, chain=OTHER_CHAIN, net='0')])
    assert harness.export_run(harness.export(prints), '--validate') == 0
    out = capsys.readouterr().out
    assert 'valued fires 2, covered 1, skipped 1' in out
    assert f'{script.SKIP_NO_TRIGGER}: 1' in out


# ── --apply: what it writes ─────────────────────────────────────────────────


def apply_fixture(harness: Harness, targets: list[dict], valued: int = 1):
    """`valued` agreeing fires, so the check passes, plus the targets, each of which
    reads net -1 from the export (or net 0 where its chain has no later print)."""
    fires, prints = valued_day([AGREES] * valued)
    db = harness.db([*fires, *targets])
    prints += [TRIGGER_PRINT, (CHAIN, T0 + MS, 5, 'bid')]
    return db, harness.export(prints)


def test_apply_writes_the_targets_and_both_backup_files(harness, capsys):
    targets = [fire(id=1, score=10), fire(id=2, dte=8, score=4)]
    db, path = apply_fixture(harness, targets)
    assert harness.export_run(path, '--apply') == 0
    assert db.rows[1]['round_trip_net_pct'] == Decimal('-1.0')
    assert db.rows[1]['round_trip_score_deduct'] == -3
    assert db.rows[2]['round_trip_score_deduct'] == 0
    assert db.commits == 1
    before = read_csv(harness.out / '2031-03-12-before.csv')
    assert before == [
        {
            'id': str(row_id),
            'date': '2031-03-12',
            'trigger_time_ct': T0.isoformat(),
            'option_chain_id': CHAIN,
            'round_trip_net_pct': '',
            'round_trip_score_deduct': '0',
            'combined_score': score,
        }
        for row_id, score in ((1, '10'), (2, '4'))
    ]
    after = read_csv(harness.out / '2031-03-12-after.csv')
    assert after == [
        {
            'id': '1',
            'round_trip_net_pct': '-1.0',
            'round_trip_score_deduct': '-3',
            'combined_score': '7',
        },
        {
            'id': '2',
            'round_trip_net_pct': '-1.0',
            'round_trip_score_deduct': '0',
            'combined_score': '4',
        },
    ]
    out = capsys.readouterr().out
    assert 'wrote 2 rows; combined_score changed on 1' in out


def test_the_update_is_guarded_batched_and_returning(harness):
    targets = [fire(id=i) for i in range(1, 1202)]
    db, path = apply_fixture(harness, targets)
    assert harness.export_run(path, '--apply') == 0
    assert db.update_sizes == [500, 500, 201]
    for statement in db.updates():
        assert 'l.round_trip_net_pct IS NULL' in statement
        assert 'RETURNING l.id' in statement
        assert 'unnest(' in statement
    assert db.commits == 1  # one transaction for the date
    assert len(read_csv(harness.out / '2031-03-12-after.csv')) == 1201


def test_a_row_written_by_someone_else_is_left_alone_and_not_listed(harness):
    db, path = apply_fixture(harness, [fire(id=1), fire(id=2)])

    def someone_else(state: FakeDb) -> None:
        state.rows[2] = {**state.rows[2], 'round_trip_net_pct': Decimal('0.25')}

    db.before_update = someone_else
    assert harness.export_run(path, '--apply') == 0
    assert db.rows[2]['round_trip_net_pct'] == Decimal('0.25')
    assert [r['id'] for r in read_csv(harness.out / '2031-03-12-after.csv')] == ['1']


def test_apply_with_no_targets_left_writes_nothing(harness, capsys):
    db, path = apply_fixture(harness, [])
    assert harness.export_run(path, '--apply') == 0
    assert db.updates() == []
    assert not harness.out.exists()
    assert 'no target rows' in capsys.readouterr().out


# ── --apply: every refusal ──────────────────────────────────────────────────


def assert_wrote_nothing(harness: Harness, db: FakeDb) -> None:
    assert db.updates() == []
    assert db.commits == 0
    assert not harness.out.exists()


def test_a_database_rejection_rolls_the_whole_date_back(harness, capsys):
    targets = [fire(id=i) for i in range(1, 601)]
    db, path = apply_fixture(harness, targets)
    db.fail_update = 2
    assert harness.export_run(path, '--apply') == 1
    err = capsys.readouterr().err
    assert 'made-up constraint violation' in err
    # The backup files stay, and they would stop a rerun: the message says so.
    assert 'move them aside' in err
    assert str(harness.out) in err
    assert db.update_sizes == [500, 100]
    assert (db.commits, db.rollbacks) == (0, 2)  # the read's and the write's
    assert all(db.rows[i]['round_trip_net_pct'] is None for i in range(1, 601))


def test_a_failed_commit_says_the_table_must_be_checked(harness, capsys):
    db, path = apply_fixture(harness, [fire(id=1)])
    db.fail_commit = True
    assert harness.export_run(path, '--apply') == 1
    assert 'commit failed' in capsys.readouterr().err
    # The undo record was on disk before the COMMIT, so no written row can lack it.
    assert [r['id'] for r in read_csv(harness.out / '2031-03-12-after.csv')] == ['1']


def test_each_backup_is_on_disk_before_the_step_it_undoes(harness):
    """before.csv is synced before the UPDATE, after.csv before the COMMIT. Each is
    read back through a second handle, so text still in a buffer would not show."""
    db, path = apply_fixture(harness, [fire(id=1)])
    events = []
    real_fsync = os.fsync

    def fsync(fileno: int) -> None:
        events.append('fsync')
        real_fsync(fileno)

    def recorded(when: str) -> list[str]:
        return [r['id'] for r in read_csv(harness.out / f'2031-03-12-{when}.csv')]

    harness.monkeypatch.setattr(script.os, 'fsync', fsync)
    db.before_update = lambda _: events.append(('update', recorded('before')))
    db.before_commit = lambda _: events.append(('commit', recorded('after')))
    assert harness.export_run(path, '--apply') == 0
    assert events == ['fsync', ('update', ['1']), 'fsync', ('commit', ['1'])]


def test_a_connection_that_fails_at_write_time_leaves_no_backup_files(harness, capsys):
    """Files left by a run that wrote nothing would stop the rerun."""
    db, path = apply_fixture(harness, [fire(id=1)])
    connect = db.connect

    def only_the_read(dsn, **kwargs):
        if db.connections:
            raise psycopg2.OperationalError('made-up: the database is away')
        return connect(dsn)

    harness.monkeypatch.setattr(script.psycopg2, 'connect', only_the_read)
    assert harness.export_run(path, '--apply') == 1
    assert 'cannot connect' in capsys.readouterr().err
    assert not harness.out.exists()


@pytest.mark.parametrize('when', ['before', 'after'])
def test_an_existing_backup_file_stops_the_run_and_is_left_alone(harness, capsys, when):
    db, path = apply_fixture(harness, [fire(id=1)])
    harness.out.mkdir()
    existing = harness.out / f'2031-03-12-{when}.csv'
    existing.write_text('the only undo record\n', encoding='utf-8')
    assert harness.export_run(path, '--apply') == 1
    assert 'already exists' in capsys.readouterr().err
    assert existing.read_text(encoding='utf-8') == 'the only undo record\n'
    assert db.connections == []
    assert sorted(p.name for p in harness.out.iterdir()) == [existing.name]


@pytest.mark.parametrize('when', ['before', 'after'])
def test_a_backup_file_is_opened_exclusively(harness, when):
    """A file that appears after the early check must still not be overwritten."""
    db, path = apply_fixture(harness, [fire(id=1)])
    existing = harness.out / f'2031-03-12-{when}.csv'
    real = script.load_export

    def appears_meanwhile(*args, **kwargs):
        harness.out.mkdir()
        existing.write_text('someone else\n', encoding='utf-8')
        return real(*args, **kwargs)

    harness.monkeypatch.setattr(script, 'load_export', appears_meanwhile)
    assert harness.export_run(path, '--apply') == 1
    assert existing.read_text(encoding='utf-8') == 'someone else\n'
    assert db.updates() == []


def test_apply_refuses_when_a_target_is_not_covered(harness, capsys):
    db, path = apply_fixture(harness, [fire(id=1), fire(id=2, chain=OTHER_CHAIN)])
    assert harness.export_run(path, '--apply') == 1
    captured = capsys.readouterr()
    assert '1 target fires are not covered' in captured.err
    assert f'{script.SKIP_NO_TRIGGER}: 1' in captured.out
    assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    ('others', 'passes'),
    [
        # Exactly 99 of 100 deducts equal: the bar is met.
        ([('-1', -2)], True),
        ([('-1', -2)] * 2, False),
        # The nets: 0.01 away still counts, more does not. The deducts all agree.
        ([('-0.99', -3)] * 2, True),
        ([('-0.989', -3)] * 2, False),
    ],
    ids=['deduct 99%', 'deduct 98%', 'net off 0.01', 'net off 0.011'],
)
def test_apply_holds_the_export_route_to_v1(harness, capsys, others, passes):
    stored = [*others, *[AGREES] * (100 - len(others))]
    fires, prints = valued_day(stored)
    db = harness.db([*fires, fire(id=1)])
    path = harness.export([*prints, TRIGGER_PRINT])
    assert harness.export_run(path, '--apply') == (0 if passes else 1)
    if passes:
        assert db.commits == 1
    else:
        assert 'misses its bar' in capsys.readouterr().err
        assert_wrote_nothing(harness, db)


def test_apply_refuses_when_no_valued_fire_is_covered(harness):
    db, path = apply_fixture(harness, [fire(id=1)], valued=0)
    assert harness.export_run(path, '--apply') == 1
    assert_wrote_nothing(harness, db)


# ── the tape route's bar, per judged hour and per date ──────────────────────


def tape_day(
    stored: list[tuple[str, int, str]],
    at: datetime = T0,
    first_id: int = 100,
    day: date = DAY,
):
    """Like valued_day, on the tape: the recomputation is net -1, deduct -3 where
    `stored` says so, and net 1, deduct 0 for a stored deduct of 0 or a 'flip'."""
    fires, prints = [], []
    for index, (net, deduct, tape_tags) in enumerate(stored):
        row_id = first_id + index
        chain = f'ZZT310312C{row_id:08d}'
        row = fire(id=row_id, chain=chain, trigger=at, net=net, deduct=deduct, day=day)
        fires.append(row)
        prints.append(tape_print(at, 1, chain=chain))
        prints.append(tape_print(at + MS, 10, tape_tags, chain=chain))
    return fires, prints


DOCKED_SAME = ('-1', -3, '{bid_side}')
CLEAN_SAME = ('1', 0, '{ask_side}')
DOCKED_MISSED = ('-1', -3, '{ask_side}')  # the tape reads 0 where the cron docked
CLEAN_DOCKED = ('1', 0, '{bid_side}')  # the tape docks where the cron did not
DOCKED_OTHER = ('-0.4', -2, '{bid_side}')  # both dock, the tape by -3, not -2


# The bars are tried at their real thresholds: at least 100 judged fires and 50
# docked ones.
@pytest.mark.parametrize(
    ('stored', 'code'),
    [
        # (a) the deducts agree on at least 95% of the judged fires.
        ([CLEAN_DOCKED] * 25 + [CLEAN_SAME] * 425 + [DOCKED_SAME] * 50, 0),
        ([CLEAN_DOCKED] * 26 + [CLEAN_SAME] * 424 + [DOCKED_SAME] * 50, 4),
        # (b) at least 90% of the docked fires are reproduced.
        ([DOCKED_MISSED] * 5 + [DOCKED_SAME] * 45 + [CLEAN_SAME] * 450, 0),
        ([DOCKED_MISSED] * 6 + [DOCKED_SAME] * 44 + [CLEAN_SAME] * 450, 5),
        # Nothing docked: (b) cannot be shown.
        ([CLEAN_SAME] * 100, 5),
        # Reproduced means the same deduct: (a) is 98% here, (b) only 80%.
        ([DOCKED_OTHER] * 10 + [DOCKED_SAME] * 40 + [CLEAN_SAME] * 450, 5),
    ],
    ids=['a=95%', 'a=94.8%', 'b=90%', 'b=88%', 'none docked', 'another deduct'],
)
def test_apply_holds_the_tape_route_to_v2(harness, stored, code):
    fires, prints = tape_day(stored)
    target = fire(id=1)
    db = harness.db([*fires, target])
    harness.tape([*prints, tape_print(T0), tape_print(T0 + MS, 5, '{bid_side}')])
    assert harness.run('--source', 'fulltape', '--apply') == code
    if code == 0:
        assert db.rows[1]['round_trip_score_deduct'] == -3
    else:
        assert_wrote_nothing(harness, db)


def test_a_target_hour_is_judged_on_its_own_hours_fires(harness, capsys):
    """The 09:00 fires disagree, but only the 08:00 hour holds a target. They count
    in the day check alone, which then refuses the date."""
    good, good_prints = tape_day([DOCKED_SAME] * 100, at=ct(8, 59))
    bad, bad_prints = tape_day([CLEAN_DOCKED] * 30, at=ct(9, 0), first_id=500)
    harness.db([*good, *bad, fire(id=1)])
    harness.tape([*good_prints, *bad_prints, tape_print(T0), tape_print(T0 + MS, 5)])
    assert harness.run('--source', 'fulltape', '--validate') == 0
    out = capsys.readouterr().out
    assert 'V2' in out
    assert 'deducts 100/100 (100.00%), docked reproduced 100/100 (100.00%)' in out
    assert 'part (a) PASS' in out
    assert '09:00 CT' in out
    assert '09:00 CT hour:' not in out  # no target there: not a judged hour
    assert 'deducts 100/130 (76.92%) -> FAIL' in out  # the day check
    assert 'would refuse (exit 6)' in out
    assert 'tape total size against the cron' in out  # says why it cannot


def test_the_tape_route_will_not_write_a_target_in_an_hour_it_cannot_judge(
    harness, capsys
):
    """10-28's targets run into 09:00 CT, which the 08:00 fires say nothing about."""
    fires, prints = tape_day([DOCKED_SAME] * 100)
    db = harness.db([*fires, fire(id=1), fire(id=2, trigger=ct(9, 0))])
    for at in (T0, ct(9, 0)):
        prints += [tape_print(at), tape_print(at + MS, 5, '{bid_side}')]
    harness.tape(prints)
    assert harness.run('--source', 'fulltape', '--apply') == 3
    captured = capsys.readouterr()
    assert 'part (a) PASS' in captured.out  # the 08:00 hour
    assert '09:00 CT hour: 0 judged fires, fewer than 100' in captured.err
    assert_wrote_nothing(harness, db)


def test_the_export_route_writes_a_target_of_any_hour(harness):
    """Its bar is the whole day."""
    fires, prints = valued_day([AGREES])
    db = harness.db([*fires, fire(id=1, trigger=ct(9, 0))])
    prints += [(CHAIN, ct(9, 0), 100, 'ask'), (CHAIN, ct(9, 0) + MS, 5, 'bid')]
    assert harness.export_run(harness.export(prints), '--apply') == 0
    assert db.rows[1]['round_trip_score_deduct'] == -3


def test_the_v2_bar_says_how_much_of_its_hour_it_covers(harness, capsys):
    """The bar's denominators leave skipped fires out."""
    fires, prints = tape_day([DOCKED_SAME] * 3)
    absent = fire(id=7, chain=OTHER_CHAIN, net='0')  # valued, 08:40 CT, not on tape
    later, later_prints = tape_day([DOCKED_SAME] * 2, at=ct(9, 0), first_id=500)
    harness.db([*fires, absent, *later, fire(id=1)])
    harness.tape([*prints, *later_prints])
    assert harness.run('--source', 'fulltape', '--validate') == 0
    out = capsys.readouterr().out
    assert '08:00 CT hour: valued fires 4, covered 3, skipped 1' in out


def test_v1_prints_its_agreement_per_ct_hour(harness, capsys):
    fires, prints = valued_day([AGREES] * 2)
    chain = 'ZZV310312C00000900'
    fires.append(fire(id=901, chain=chain, trigger=ct(9, 0), net='-1', deduct=-3))
    prints += [(chain, ct(9, 0), 1, 'ask'), (chain, ct(9, 0) + MS, 10, 'bid')]
    harness.db(fires)
    assert harness.export_run(harness.export(prints), '--validate') == 0
    out = capsys.readouterr().out
    assert '08:00 CT  fires 2 | deduct equal 2/2' in out
    assert '09:00 CT  fires 1 | deduct equal 1/1' in out


# ── the older days: reference days and Silent Boom ──────────────────────────
# A target day the cron valued nothing on, judged on the days around it.

REF_BEFORE = DAY - timedelta(days=1)
REF_AFTER = DAY + timedelta(days=1)
REFS = f'{REF_BEFORE},{REF_AFTER}'
SPIKE = 30
# One reference day's 08:00 hour: 60 valued fires, 30 of them docked, all agreeing.
REF_MIX = [DOCKED_SAME] * 30 + [CLEAN_SAME] * 30
SB_MIX = [DOCKED_SAME] * 8 + [CLEAN_SAME] * 8


def on(day: date, hour: int, minute: int = 0) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=CT)


def alert(
    id: int = 1,
    chain: str = OTHER_CHAIN,
    bucket: datetime = T0,
    dte: int = 0,
    spike: int = SPIKE,
    net: str | None = None,
    deduct: int = 0,
    score: int = 10,
    day: date = DAY,
) -> dict:
    """A silent_boom_alerts row. `net` None is an alert the cron never evaluated."""
    return {
        'id': id,
        'date': day,
        'option_chain_id': chain,
        'bucket_ct': bucket,
        'dte': dte,
        'spike_volume': spike,
        'round_trip_net_pct': None if net is None else Decimal(net),
        'round_trip_score_deduct': deduct,
        'score': score,
        'combined_score': max(0, score + deduct),
    }


def as_alert(row: dict) -> script.Alert:
    return script.Alert(
        row['id'],
        row['option_chain_id'],
        row['bucket_ct'],
        row['dte'],
        row['spike_volume'],
        row['round_trip_net_pct'],
        row['round_trip_score_deduct'],
        row['combined_score'],
    )


def target_prints(chain: str, at: datetime) -> list[dict]:
    """A target's prints: 25 contracts at its anchor (a fire's trigger, an alert's
    bucket start) and 5 at the bid just after: net -1, and a bucket of 30."""
    return [
        tape_print(at, SPIKE - 5, chain=chain),
        tape_print(at + MS, 5, '{bid_side}', chain=chain),
    ]


def sb_day(
    stored: list[tuple[str, int, str]],
    at: datetime = T0,
    first_id: int = 100,
    day: date = DAY,
):
    """Like tape_day, for Silent Boom: each alert's bucket holds its spike_volume."""
    alerts, prints = [], []
    for index, (net, deduct, tags) in enumerate(stored):
        row_id = first_id + index
        chain = f'ZZS310312C{row_id:08d}'
        row = alert(id=row_id, chain=chain, bucket=at, net=net, deduct=deduct, day=day)
        alerts.append(row)
        prints.append(tape_print(at, SPIKE - 10, chain=chain))
        prints.append(tape_print(at + MS, 10, tags, chain=chain))
    return alerts, prints


def older_days(
    harness: Harness,
    *,
    before: list = REF_MIX,
    after: list = REF_MIX,
    sb_before: list = SB_MIX,
    sb_after: list = SB_MIX,
    fires: list[dict] = (),
    alerts: list[dict] = (),
    prints: list[dict] = (),
    refs: tuple[date, date] = (REF_BEFORE, REF_AFTER),
) -> FakeDb:
    """The target day, with two target fires and one target alert at 08:40 CT and
    nothing the cron valued, and its two reference days. `fires`, `alerts` and
    `prints` add to it; a print goes to the tape of its own CT date. `before` and
    `sb_before` are what the first of `refs` holds, `after` and `sb_after` the
    second."""
    all_fires = [fire(id=1), fire(id=2, score=4)]
    all_alerts = [alert()]
    by_day = {
        DAY: target_prints(CHAIN, T0) + target_prints(OTHER_CHAIN, T0),
        **{ref: [] for ref in refs},
    }
    for ref, first_id, mix, sb_mix in zip(
        refs, (1000, 2000), (before, after), (sb_before, sb_after), strict=True
    ):
        at = on(ref, 8, 40)
        ref_fires, ref_prints = tape_day(mix, at=at, first_id=first_id, day=ref)
        ref_alerts, sb_prints = sb_day(sb_mix, at=at, first_id=first_id, day=ref)
        all_fires += ref_fires
        all_alerts += ref_alerts
        by_day[ref] += ref_prints + sb_prints
    for one in prints:
        by_day[one['executed_at'].astimezone(CT).date()].append(one)
    db = harness.db([*all_fires, *fires], [*all_alerts, *alerts])
    harness.asked = harness.tapes(by_day)
    return db


def older_run(harness: Harness, *args: str) -> int:
    return harness.run('--source', 'fulltape', '--reference-dates', REFS, *args)


def test_apply_fills_a_day_the_cron_never_valued_from_its_reference_days(
    harness, capsys
):
    db = older_days(harness)
    assert older_run(harness, '--apply') == 0
    assert db.rows[1]['round_trip_net_pct'] == Decimal('-1.0')
    assert db.rows[1]['round_trip_score_deduct'] == -3
    assert db.rows[2]['combined_score'] == 1
    assert db.alert_rows[1]['round_trip_net_pct'] == Decimal('-1.0')
    assert db.alert_rows[1]['combined_score'] == 7
    assert db.updated_tables == ['lottery_finder_fires', 'silent_boom_alerts']
    assert db.commits == 1  # one transaction for both tables
    # One tape at a time: the day's, then each reference day's.
    days = [DAY, REF_BEFORE, REF_AFTER]
    assert harness.asked.days == [d.isoformat() for d in days]
    assert harness.asked.threads == [2, 2, 2]
    out = capsys.readouterr().out
    assert 'lottery_finder_fires: wrote 2 rows; combined_score changed on 2' in out
    assert 'silent_boom_alerts: wrote 1 rows; combined_score changed on 1' in out


def test_validate_reports_the_judged_hours_the_day_check_and_v5(harness, capsys):
    db = older_days(harness)
    assert older_run(harness, '--validate') == 0
    out = capsys.readouterr().out
    assert '08:00 CT hour: valued fires 0, covered 0, skipped 0' in out
    for ref in (REF_BEFORE, REF_AFTER):
        counts = 'valued fires 60, covered 60, skipped 0, NULL rows 0'
        assert f'pooled with {ref}: {counts}' in out
    assert (
        'judged 120: deducts 120/120 (100.00%), docked reproduced 60/60 (100.00%)'
        ' -> part (a) PASS'
    ) in out
    assert 'part (b), every judged fire: docked reproduced 60/60 (100.00%)' in out
    assert 'day check' in out
    assert 'reported, not gated' in out
    assert 'V5' in out
    assert f'{DAY}: valued alerts 0, covered 0, skipped 0' in out
    assert f'{REF_BEFORE}: valued alerts 16, covered 16, skipped 0' in out
    assert 'covered valued alerts 32' in out
    assert 'would refuse' not in out
    assert db.updates() == []
    assert not harness.out.exists()


@pytest.mark.parametrize(('each', 'code'), [(50, 0), (49, 3)])
def test_a_target_hour_needs_100_judged_fires(harness, capsys, each, code):
    mix = [DOCKED_SAME] * 30 + [CLEAN_SAME] * (each - 30)
    db = older_days(harness, before=mix, after=mix)
    assert older_run(harness, '--apply') == code
    if code:
        err = capsys.readouterr().err
        assert '08:00 CT hour: 98 judged fires, fewer than 100' in err
        assert_wrote_nothing(harness, db)


def test_without_reference_days_a_day_with_no_valued_fire_is_refused(harness):
    db = older_days(harness)
    assert harness.run('--source', 'fulltape', '--apply') == 3
    assert_wrote_nothing(harness, db)


def test_an_hour_the_day_can_judge_alone_takes_nothing_from_the_reference_days(
    harness, capsys
):
    """The reference days disagree, are short and have a NULL: none of it matters."""
    mix = [DOCKED_SAME] * 60 + [CLEAN_SAME] * 40
    own, own_prints = tape_day(mix, at=ct(8, 50), first_id=5000)
    unevaluated = fire(id=3000, trigger=on(REF_BEFORE, 8, 45), day=REF_BEFORE)
    db = older_days(
        harness,
        before=[CLEAN_DOCKED] * 5,
        after=[CLEAN_DOCKED] * 5,
        fires=[*own, unevaluated],
        prints=own_prints,
    )
    assert older_run(harness, '--apply') == 0
    assert db.rows[1]['round_trip_score_deduct'] == -3
    assert 'pooled with' not in capsys.readouterr().out


def test_fires_at_1500_ct_or_later_are_judged_with_the_1400_hour(harness, capsys):
    """99 valued fires at 14:10 and one at exactly 15:00 judge the 15:02 target."""
    fires, prints = tape_day([DOCKED_SAME] * 99, at=ct(14, 10))
    last, last_prints = tape_day([DOCKED_SAME], at=ct(15, 0), first_id=500)
    db = harness.db([*fires, *last, fire(id=1, trigger=ct(15, 2))])
    prints += last_prints + target_prints(CHAIN, ct(15, 2))
    harness.tape([*prints, closing_print()])
    assert harness.run('--source', 'fulltape', '--apply') == 0
    assert db.rows[1]['round_trip_score_deduct'] == -3
    out = capsys.readouterr().out
    assert '14:00 CT hour: valued fires 100, covered 100, skipped 0' in out
    assert '15:00 CT hour:' not in out


def test_a_silent_boom_alert_after_1500_ct_is_judged_and_written(harness, capsys):
    """Its window runs to 16:05, past the last print of a tape that ran to the
    close."""
    fires, prints = tape_day([DOCKED_SAME] * 100, at=ct(14, 10))
    valued, sb_prints = sb_day([CLEAN_SAME] * 30, at=ct(14, 10), first_id=5000)
    db = harness.db(fires, [*valued, alert(bucket=ct(15, 5))])
    late = target_prints(OTHER_CHAIN, ct(15, 5))
    own_tape = [*prints, *sb_prints, *late, closing_print()]
    harness.tapes({DAY: own_tape, REF_BEFORE: [], REF_AFTER: []})
    assert older_run(harness, '--apply') == 0
    assert db.alert_rows[1]['round_trip_score_deduct'] == -3
    out = capsys.readouterr().out
    assert '14:00 CT hour: valued fires 100, covered 100, skipped 0' in out


def reference_hour_14(mix: list) -> tuple[list[dict], list[dict]]:
    """Each reference day's `mix` of valued fires at 14:10, and the closing print
    of the three tapes: a 14:10 target's window ends at 15:10."""
    fires, prints = [], [*target_prints(CHAIN, ct(14, 10)), closing_print()]
    for ref, first_id in ((REF_BEFORE, 6000), (REF_AFTER, 7000)):
        ref_fires, ref_prints = tape_day(
            mix, at=on(ref, 14, 10), first_id=first_id, day=ref
        )
        fires += ref_fires
        prints += [*ref_prints, closing_print(ref)]
    return [*fires, fire(id=3, trigger=ct(14, 10))], prints


def test_a_reference_days_fires_after_1500_ct_count_in_the_1400_hour(harness, capsys):
    """49 at 14:10 and one at 15:01 from each reference day make the 100."""
    fires, prints = reference_hour_14([CLEAN_SAME] * 49)
    for ref, first_id in ((REF_BEFORE, 6500), (REF_AFTER, 7500)):
        late, late_prints = tape_day(
            [CLEAN_SAME], at=on(ref, 15, 1), first_id=first_id, day=ref
        )
        fires += late
        prints += late_prints
    older_days(harness, fires=fires, prints=prints)
    assert older_run(harness, '--apply') == 0
    assert 'judged 100: deducts 100/100' in capsys.readouterr().out


def test_a_reference_null_after_1500_ct_counts_in_the_1400_hour(harness, capsys):
    fires, prints = reference_hour_14([CLEAN_SAME] * 60)
    unevaluated = fire(id=8000, trigger=on(REF_BEFORE, 15, 1), day=REF_BEFORE)
    db = older_days(harness, fires=[*fires, unevaluated], prints=prints)
    assert older_run(harness, '--apply') == 8
    err = capsys.readouterr().err
    assert f'reference day {REF_BEFORE} has 1 NULL rows in the 14:00 CT hour' in err
    assert_wrote_nothing(harness, db)


def test_a_reference_days_skipped_rows_are_counted(harness, capsys):
    """A valued fire and alert the reference tape does not cover."""
    absent = 'ZZQ310312C00000001'
    at = on(REF_BEFORE, 8, 40)
    older_days(
        harness,
        fires=[fire(id=8000, chain=absent, trigger=at, net='0', day=REF_BEFORE)],
        alerts=[alert(id=8000, chain=absent, bucket=at, net='0', day=REF_BEFORE)],
    )
    assert older_run(harness, '--validate') == 0
    out = capsys.readouterr().out
    line = f'pooled with {REF_BEFORE}: valued fires 61, covered 60, skipped 1'
    assert line in out
    assert f'{REF_BEFORE}: valued alerts 17, covered 16, skipped 1' in out


def two_hour_days(harness: Harness, nine: list) -> FakeDb:
    """older_days plus a target at 09:00, judged on `nine` from each reference day."""
    fires, prints = [], target_prints(CHAIN, ct(9, 0))
    for ref, first_id in ((REF_BEFORE, 3000), (REF_AFTER, 4000)):
        ref_fires, ref_prints = tape_day(
            nine, at=on(ref, 9, 0), first_id=first_id, day=ref
        )
        fires += ref_fires
        prints += ref_prints
    target = fire(id=3, trigger=ct(9, 0))
    return older_days(harness, fires=[*fires, target], prints=prints)


def test_part_a_is_judged_hour_by_hour(harness, capsys):
    """Across both hours 233 of 240 agree, but the 09:00 hour alone has 113 of 120."""
    db = two_hour_days(harness, [CLEAN_SAME] * 56 + [CLEAN_DOCKED] * 4)
    assert older_run(harness, '--apply') == 4
    err = capsys.readouterr().err
    assert '09:00 CT hour: deducts 112/120 (93.33%)' in err
    assert_wrote_nothing(harness, db)


def test_part_b_is_judged_over_the_whole_date(harness, capsys):
    """The 09:00 hour reproduces 5 of its 10 docked fires; the date 65 of 70."""
    nine = [DOCKED_SAME] * 2 + [DOCKED_MISSED] * 3 + [CLEAN_SAME] * 55
    five_of_ten = [DOCKED_SAME] * 3 + [DOCKED_MISSED] * 2 + [CLEAN_SAME] * 55
    fires, prints = [], target_prints(CHAIN, ct(9, 0))
    for ref, first_id, mix in (
        (REF_BEFORE, 3000, nine),
        (REF_AFTER, 4000, five_of_ten),
    ):
        ref_fires, ref_prints = tape_day(
            mix, at=on(ref, 9, 0), first_id=first_id, day=ref
        )
        fires += ref_fires
        prints += ref_prints
    older_days(harness, fires=[*fires, fire(id=3, trigger=ct(9, 0))], prints=prints)
    assert older_run(harness, '--apply') == 0
    out = capsys.readouterr().out
    assert 'docked reproduced 5/10 (50.00%) -> part (a) PASS' in out
    assert 'part (b), every judged fire: docked reproduced 65/70 (92.86%)' in out


@pytest.mark.parametrize(('disagree', 'code'), [(6, 0), (7, 4)])
def test_a_target_hour_under_95_percent_refuses_the_date(
    harness, capsys, disagree, code
):
    """114 of 120 agree, then 113."""
    before = [CLEAN_DOCKED] * disagree + [DOCKED_SAME] * 30
    before += [CLEAN_SAME] * (30 - disagree)
    db = older_days(harness, before=before)
    assert older_run(harness, '--apply') == code
    if code:
        assert 'part (a)' in capsys.readouterr().err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(('missed', 'code'), [(6, 0), (7, 5)])
def test_a_date_under_90_percent_of_docked_fires_is_refused(
    harness, capsys, missed, code
):
    """(a) holds either way: 194 and 193 of 200 agree. (b) is 54 and 53 of 60."""
    before = [DOCKED_MISSED] * missed + [DOCKED_SAME] * (30 - missed)
    before += [CLEAN_SAME] * 70
    after = [DOCKED_SAME] * 30 + [CLEAN_SAME] * 70
    db = older_days(harness, before=before, after=after)
    assert older_run(harness, '--apply') == code
    if code:
        assert 'part (b)' in capsys.readouterr().err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(('docked', 'code'), [(50, 0), (49, 5)])
def test_a_date_needs_50_docked_judged_fires(harness, capsys, docked, code):
    before = [DOCKED_SAME] * 25 + [CLEAN_SAME] * 35
    after = [DOCKED_SAME] * (docked - 25) + [CLEAN_SAME] * (85 - docked)
    db = older_days(harness, before=before, after=after)
    assert older_run(harness, '--apply') == code
    if code:
        assert '49 docked judged fires, fewer than 50' in capsys.readouterr().err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    ('stored', 'code'),
    [
        ([CLEAN_DOCKED] * 5 + [CLEAN_SAME] * 95, 0),
        ([CLEAN_DOCKED] * 6 + [CLEAN_SAME] * 94, 6),
        ([CLEAN_DOCKED] * 99, 0),
    ],
    ids=['95 of 100 agree', '94 of 100 agree', '99 fires: reported only'],
)
def test_the_day_check_gates_a_day_with_100_covered_valued_fires(
    harness, capsys, stored, code
):
    """The day's own fires at 10:00, an hour with no target."""
    other, other_prints = tape_day(stored, at=ct(10, 0), first_id=5000)
    db = older_days(harness, fires=other, prints=other_prints)
    assert older_run(harness, '--apply') == code
    captured = capsys.readouterr()
    if len(stored) < 100:
        assert 'deducts 0/99 (0.00%) -> reported, not gated' in captured.out
    if code:
        assert 'day check' in captured.err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize('problem', ['missing', 'another day', 'no prints'])
@pytest.mark.parametrize('mode', ['--apply', '--validate'])
def test_a_reference_tape_that_cannot_be_used_is_refused(
    harness, capsys, problem, mode
):
    db = older_days(harness)
    key = REF_AFTER.isoformat()
    if problem == 'missing':
        del harness.paths[key]
    elif problem == 'another day':
        later = REF_AFTER + timedelta(days=5)
        harness.paths[key] = write_tape(harness.tmp / 'late.parquet', [], day=later)
    else:
        empty = harness.tmp / 'empty.parquet'
        harness.paths[key] = write_tape(empty, [], bookends=False)
    assert older_run(harness, mode) == 7
    err = capsys.readouterr().err
    assert f'reference day {REF_AFTER}: ' in err
    expected = {
        'missing': 'R2 read failed',
        'another day': 'wrong file',
        'no prints': 'holds no prints',
    }
    assert expected[problem] in err
    assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    ('table', 'hour', 'code'),
    [('fires', 8, 8), ('alerts', 8, 8), ('fires', 10, 0), ('alerts', 10, 0)],
)
def test_a_null_on_a_reference_day_in_a_judged_hour_refuses(
    harness, capsys, table, hour, code
):
    row = {'fires': fire, 'alerts': alert}[table]
    extra = row(id=9000, day=REF_BEFORE)
    extra['trigger_time_ct' if table == 'fires' else 'bucket_ct'] = on(
        REF_BEFORE, hour, 45
    )
    db = older_days(harness, **{table: [extra]})
    assert older_run(harness, '--apply') == code
    if code:
        err = capsys.readouterr().err
        assert f'reference day {REF_BEFORE} has 1 NULL rows' in err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(('few', 'code'), [(30, 0), (29, 9)])
def test_a_reference_day_needs_30_covered_valued_fires_in_an_hour_it_judges(
    harness, capsys, few, code
):
    """Five more valued fires are not on the tape, so they don't count."""
    before = [DOCKED_SAME] * 15 + [CLEAN_SAME] * (few - 15)
    after = [DOCKED_SAME] * 45 + [CLEAN_SAME] * 45
    absent = [
        fire(
            id=9000 + n,
            chain=f'ZZQ310312C{n:08d}',
            trigger=on(REF_BEFORE, 8, 40),
            net='0',
            day=REF_BEFORE,
        )
        for n in range(5)
    ]
    db = older_days(harness, before=before, after=after, fires=absent)
    assert older_run(harness, '--apply') == code
    if code:
        err = capsys.readouterr().err
        assert f'reference day {REF_BEFORE} has 29 covered valued fires' in err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    'short',
    [
        alert(id=2, spike=SPIKE + 1),
        alert(id=2, chain='ZZQ310312C00000001'),
    ],
    ids=['one contract short', 'chain not on the tape'],
)
def test_an_uncovered_silent_boom_target_refuses_the_whole_date(harness, capsys, short):
    db = older_days(harness, alerts=[short])
    assert older_run(harness, '--apply') == 10
    captured = capsys.readouterr()
    assert f'{script.SKIP_SHORT_BUCKET}: 1' in captured.out
    assert '1 Silent Boom target alerts are not covered' in captured.err
    assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(('wrong', 'code'), [(1, 0), (2, 11)])
def test_v5_needs_95_percent_of_the_pooled_alerts(harness, capsys, wrong, code):
    """31 of 32 agree, then 30."""
    before = [CLEAN_DOCKED] * wrong + [CLEAN_SAME] * (16 - wrong)
    db = older_days(harness, sb_before=before)
    assert older_run(harness, '--apply') == code
    if code:
        assert 'V5: deducts 30/32 (93.75%)' in capsys.readouterr().err
        assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(('before', 'code'), [(15, 0), (14, 12)])
def test_v5_needs_30_pooled_alerts(harness, capsys, before, code):
    db = older_days(
        harness,
        sb_before=[CLEAN_SAME] * before,
        sb_after=[CLEAN_SAME] * 15,
    )
    assert older_run(harness, '--apply') == code
    if code:
        assert '29 covered valued alerts, fewer than 30' in capsys.readouterr().err
        assert_wrote_nothing(harness, db)


def test_v5_pools_the_days_own_valued_alerts(harness, capsys):
    own, own_prints = sb_day([CLEAN_SAME] * 10, first_id=5000)
    ten = [CLEAN_SAME] * 10
    older_days(harness, sb_before=ten, sb_after=ten, alerts=own, prints=own_prints)
    assert older_run(harness, '--apply') == 0
    out = capsys.readouterr().out
    assert f'{DAY}: valued alerts 10, covered 10, skipped 0' in out
    assert 'covered valued alerts 30' in out


@pytest.mark.parametrize(('mode', 'code'), [('--apply', 12), ('--validate', 0)])
def test_a_silent_boom_target_needs_the_reference_days_for_v5(
    harness, capsys, mode, code
):
    """The date passes every other bar alone, and so would V5 on its own 30 alerts.
    V5 pools the reference days too, so without them it cannot be judged."""
    fires, prints = tape_day([DOCKED_SAME] * 100)
    valued, sb_prints = sb_day([CLEAN_SAME] * 30, first_id=5000)
    db = harness.db([*fires, fire(id=1)], [*valued, alert()])
    late = [*target_prints(CHAIN, T0), *target_prints(OTHER_CHAIN, T0)]
    harness.tape([*prints, *sb_prints, *late])
    assert harness.run('--source', 'fulltape', mode) == code
    captured = capsys.readouterr()
    assert 'covered valued alerts 30' in captured.out
    reason = 'V5 cannot be judged: it pools the two reference days'
    if code:
        assert reason in captured.err
    else:
        assert f'--apply would refuse (exit 12): {reason}' in captured.out
    assert_wrote_nothing(harness, db)


def test_v5_does_not_gate_a_date_with_no_silent_boom_target(harness, capsys):
    """11-05 has no NULL alert: its Silent Boom rows are reported, not gated."""
    fires, prints = tape_day([DOCKED_SAME] * 100)
    alerts, sb_prints = sb_day([CLEAN_DOCKED] * 3)
    db = harness.db([*fires, fire(id=1)], alerts)
    harness.tape([*prints, *sb_prints, *target_prints(CHAIN, T0)])
    assert harness.run('--source', 'fulltape', '--apply') == 0
    assert db.rows[1]['round_trip_score_deduct'] == -3
    assert db.updated_tables == ['lottery_finder_fires']
    out = capsys.readouterr().out
    assert 'deducts 0/3 (0.00%) -> reported: no Silent Boom target' in out


def test_validate_says_apply_would_refuse_an_uncovered_target(harness, capsys):
    """Every check passes, so without these lines the summary would read as a pass."""
    db = older_days(
        harness,
        fires=[fire(id=3, chain='ZZQ310312C00000001')],
        alerts=[alert(id=2, chain='ZZQ310312C00000002')],
    )
    assert older_run(harness, '--validate') == 0
    out = capsys.readouterr().out
    assert '--apply would refuse (exit 1): 1 target fires are not covered' in out
    assert (
        '--apply would refuse (exit 10): 1 Silent Boom target alerts are not covered'
    ) in out
    assert db.updates() == []


def test_validate_on_the_export_route_adds_no_would_refuse_line(harness, capsys):
    """The export route is unchanged: V1's own verdict line is its summary."""
    fires, prints = valued_day([('0.5', 0)] * 3)
    harness.db(fires)
    assert harness.export_run(harness.export(prints), '--validate') == 0
    assert 'would refuse' not in capsys.readouterr().out


def test_apply_on_a_day_with_no_target_has_no_bar_to_miss(harness, capsys):
    """A rerun after the write: no judged hour, so nothing to hold part (b) to."""
    fires, prints = tape_day([CLEAN_SAME] * 3)
    db = harness.db(fires)
    harness.tape(prints)
    assert harness.run('--source', 'fulltape', '--apply') == 0
    out = capsys.readouterr().out
    assert 'part (b)' not in out
    assert 'no target rows: nothing to write' in out
    assert_wrote_nothing(harness, db)


def test_an_hour_with_only_a_silent_boom_target_is_judged_too(harness, capsys):
    """No lottery target at 09:00, and no reference fire there to judge it on."""
    chain = 'ZZC310312C00000001'
    at = on(DAY, 9, 0)
    db = older_days(
        harness,
        alerts=[alert(id=2, chain=chain, bucket=at)],
        prints=target_prints(chain, at),
    )
    # The first thing the hour lacks: the earlier reference day's own fires.
    assert older_run(harness, '--apply') == 9
    err = capsys.readouterr().err
    assert f'reference day {REF_BEFORE} has 0 covered valued fires' in err
    assert 'in the 09:00 CT hour' in err
    assert_wrote_nothing(harness, db)


# ── a Silent Boom alert's bucket and window ─────────────────────────────────


def alert_outcome(harness: Harness, row: dict, prints: list[dict]):
    harness.tape(prints)
    source = script.load_tape(DAY, [as_alert(row)])
    return script.evaluate_alert(as_alert(row), source)


FIVE_MIN = timedelta(minutes=5)


@pytest.mark.parametrize(
    ('after', 'in_bucket', 'in_window'),
    [
        (timedelta(0), True, False),
        (MS, True, True),
        (FIVE_MIN - MS, True, True),
        (FIVE_MIN, False, True),
        (HOUR, False, True),
        (HOUR + MS, False, False),
    ],
    ids=['bucket_ct', '+1ms', '+5min-1ms', '+5min', '+60min', '+60min+1ms'],
)
def test_silent_boom_bucket_and_window_edges(harness, after, in_bucket, in_window):
    """7 contracts at exactly bucket_ct fill the bucket; 3 at the bid probe it."""
    prints = [tape_print(T0, 7), tape_print(T0 + after, 3, '{bid_side}')]
    outcome = alert_outcome(harness, alert(chain=CHAIN, spike=7), prints)
    assert outcome.skip is None
    assert outcome.spike == 7 + 3 * in_bucket
    assert outcome.total == 3 * in_window


@pytest.mark.parametrize(
    ('spike', 'skipped'), [(6, False), (7, True)], ids=['holds it', 'short']
)
def test_a_print_before_bucket_ct_is_not_in_the_bucket(harness, spike, skipped):
    prints = [tape_print(T0 - MS, 7), tape_print(T0, 6)]
    outcome = alert_outcome(harness, alert(chain=CHAIN, spike=spike), prints)
    assert outcome.skip == (script.SKIP_SHORT_BUCKET if skipped else None)


def test_a_canceled_print_counts_toward_spike_volume(harness):
    """Live `canceled` is always FALSE, so the live bucket held it."""
    prints = [tape_print(T0, 7, canceled=True)]
    outcome = alert_outcome(harness, alert(chain=CHAIN, spike=7), prints)
    assert (outcome.skip, outcome.spike) == (None, 7)


@pytest.mark.parametrize(
    ('bucket', 'skipped'),
    [
        (ct(8, 30), False),
        (ct(8, 29), True),
        (ct(14, 0), False),
        (ct(14, 0) + MS, True),
    ],
    ids=['at the first print', 'before it', 'ends at the last', 'runs past it'],
)
def test_a_silent_boom_window_must_lie_inside_the_tape(harness, bucket, skipped):
    """The bookends run 08:30 to 15:00 CT."""
    prints = [tape_print(max(bucket, ct(8, 30)), 7)]
    row = alert(chain=CHAIN, bucket=bucket, spike=7)
    outcome = alert_outcome(harness, row, prints)
    assert outcome.skip == (script.SKIP_OUTSIDE if skipped else None)


@pytest.mark.parametrize(('dte', 'deduct'), [(7, -3), (8, 0)])
def test_a_silent_boom_deduct_stops_above_7_dte(harness, dte, deduct):
    prints = [tape_print(T0, 7), tape_print(T0 + MS, 3, '{bid_side}')]
    outcome = alert_outcome(harness, alert(chain=CHAIN, spike=7, dte=dte), prints)
    assert (outcome.net, outcome.deduct) == (-1.0, deduct)


# ── the Silent Boom write ───────────────────────────────────────────────────


def test_the_silent_boom_backups_list_the_targets_and_what_was_written(harness):
    older_days(harness)
    assert older_run(harness, '--apply') == 0
    assert read_csv(harness.out / f'{DAY}-silent-boom-before.csv') == [
        {
            'id': '1',
            'date': str(DAY),
            'bucket_ct': T0.isoformat(),
            'option_chain_id': OTHER_CHAIN,
            'round_trip_net_pct': '',
            'round_trip_score_deduct': '0',
            'combined_score': '10',
        }
    ]
    assert read_csv(harness.out / f'{DAY}-silent-boom-after.csv') == [
        {
            'id': '1',
            'round_trip_net_pct': '-1.0',
            'round_trip_score_deduct': '-3',
            'combined_score': '7',
        }
    ]
    assert [r['id'] for r in read_csv(harness.out / f'{DAY}-after.csv')] == ['1', '2']


def test_the_silent_boom_update_is_guarded_batched_and_returning(harness):
    # Ids clear of the reference days', which start at 1000 and 2000.
    db = older_days(harness, alerts=[alert(id=i) for i in range(10_000, 11_200)])
    assert older_run(harness, '--apply') == 0
    assert db.update_sizes == [2, 500, 500, 201]
    for statement in db.updates()[1:]:
        assert statement.startswith('UPDATE silent_boom_alerts AS s ')
        assert 's.round_trip_net_pct IS NULL' in statement
        assert 'RETURNING s.id' in statement
        assert 'unnest(' in statement
    assert db.commits == 1
    assert len(read_csv(harness.out / f'{DAY}-silent-boom-after.csv')) == 1201


def test_an_alert_written_by_someone_else_is_left_alone_and_not_listed(harness):
    db = older_days(harness, alerts=[alert(id=2)])

    def someone_else(state: FakeDb) -> None:
        if state.updated_tables[-1] == 'silent_boom_alerts':
            state.alert_rows[2] = {
                **state.alert_rows[2],
                'round_trip_net_pct': Decimal('0.25'),
            }

    db.before_update = someone_else
    assert older_run(harness, '--apply') == 0
    assert db.alert_rows[2]['round_trip_net_pct'] == Decimal('0.25')
    listed = read_csv(harness.out / f'{DAY}-silent-boom-after.csv')
    assert [r['id'] for r in listed] == ['1']


def test_a_failed_silent_boom_update_rolls_the_lottery_rows_back(harness, capsys):
    db = older_days(harness)
    db.fail_update = 2
    assert older_run(harness, '--apply') == 1
    err = capsys.readouterr().err
    assert 'made-up constraint violation' in err
    assert 'move them aside' in err
    assert db.updated_tables == ['lottery_finder_fires', 'silent_boom_alerts']
    assert db.commits == 0
    assert db.rows[1]['round_trip_net_pct'] is None
    assert db.alert_rows[1]['round_trip_net_pct'] is None
    # No after file lists a row that was rolled back.
    assert read_csv(harness.out / f'{DAY}-after.csv') == []
    assert read_csv(harness.out / f'{DAY}-silent-boom-after.csv') == []


def test_a_failed_commit_names_both_after_files(harness, capsys):
    db = older_days(harness)
    db.fail_commit = True
    assert older_run(harness, '--apply') == 1
    err = capsys.readouterr().err
    assert 'commit failed' in err
    for name in (f'{DAY}-after.csv', f'{DAY}-silent-boom-after.csv'):
        assert name in err
        assert read_csv(harness.out / name)  # on disk, with rows


def test_all_four_backups_are_on_disk_before_the_step_they_undo(harness):
    db = older_days(harness)
    events = []
    real_fsync = os.fsync

    def fsync(fileno: int) -> None:
        events.append('fsync')
        real_fsync(fileno)

    def rows_in(name: str) -> int:
        return len(read_csv(harness.out / f'{DAY}-{name}.csv'))

    harness.monkeypatch.setattr(script.os, 'fsync', fsync)
    db.before_update = lambda _: events.append(
        (rows_in('before'), rows_in('silent-boom-before'))
    )
    db.before_commit = lambda _: events.append(
        (rows_in('after'), rows_in('silent-boom-after'))
    )
    assert older_run(harness, '--apply') == 0
    assert events == ['fsync', 'fsync', (2, 1), (2, 1), 'fsync', 'fsync', (2, 1)]


BACKUP_NAMES = ('before', 'after', 'silent-boom-before', 'silent-boom-after')


@pytest.mark.parametrize('name', BACKUP_NAMES)
def test_any_of_the_four_backup_files_stops_the_run_before_any_read(
    harness, capsys, name
):
    db = older_days(harness)
    harness.out.mkdir()
    existing = harness.out / f'{DAY}-{name}.csv'
    existing.write_text('the only undo record\n', encoding='utf-8')
    assert older_run(harness, '--apply') == 1
    assert 'already exists' in capsys.readouterr().err
    assert existing.read_text(encoding='utf-8') == 'the only undo record\n'
    assert db.connections == []
    assert harness.asked.days == []
    assert [p.name for p in harness.out.iterdir()] == [existing.name]


@pytest.mark.parametrize('name', ['silent-boom-before', 'silent-boom-after'])
def test_a_silent_boom_backup_is_opened_exclusively(harness, name):
    """A file that appears after the early check is not overwritten."""
    db = older_days(harness)
    existing = harness.out / f'{DAY}-{name}.csv'
    real = script.load_tape

    def appears_meanwhile(*args, **kwargs):
        harness.out.mkdir(exist_ok=True)
        existing.write_text('someone else\n', encoding='utf-8')
        return real(*args, **kwargs)

    harness.monkeypatch.setattr(script, 'load_tape', appears_meanwhile)
    assert older_run(harness, '--apply') == 1
    assert existing.read_text(encoding='utf-8') == 'someone else\n'
    assert db.updates() == []


def test_a_rejected_silent_boom_read_is_refused(harness, capsys):
    db = older_days(harness)
    execute = FakeCursor.execute

    def rejected(self, sql, params):
        if 'silent_boom_alerts' in sql:
            raise psycopg2.errors.UndefinedColumn('made-up: no such column')
        return execute(self, sql, params)

    harness.monkeypatch.setattr(FakeCursor, 'execute', rejected)
    assert older_run(harness, '--apply') == 1
    assert 'no such column' in capsys.readouterr().err
    assert all(c.closed for c in db.connections)
    assert_wrote_nothing(harness, db)


def test_the_dry_run_reports_the_silent_boom_targets(harness, capsys):
    db = older_days(harness, alerts=[alert(id=2, spike=SPIKE + 1)])
    assert harness.run('--source', 'fulltape') == 0
    out = capsys.readouterr().out
    assert 'target fires 2, covered 2, skipped 0' in out
    assert 'target alerts 2, covered 1, skipped 1' in out
    assert f'{script.SKIP_SHORT_BUCKET}: 1' in out
    assert f'id 1 {OTHER_CHAIN} bucket 08:40 CT (epoch ms {ms(T0)})' in out
    assert 'spike_volume=30 tape bucket=30 ask=0 bid=5 total=5' in out
    assert 'nothing written' in out
    assert db.updates() == []
    assert not harness.out.exists()
    # A dry run judges nothing, so it reads the day's tape alone.
    assert harness.asked.days == [DAY.isoformat()]


# ── V3: the tape route against the export ───────────────────────────────────


def test_v3_compares_the_two_routes_on_valued_and_target_fires(harness, capsys):
    fires, export_prints = valued_day([AGREES])
    chain = fires[0]['option_chain_id']
    target = fire(id=1)
    harness.db([*fires, target, fire(id=2, chain=OTHER_CHAIN)])
    export = harness.export([*export_prints, TRIGGER_PRINT, (CHAIN, T0 + MS, 5, 'bid')])
    # The tape holds one more print on the target's chain, and lacks OTHER_CHAIN.
    harness.tape(
        [
            tape_print(T0, chain=chain),
            tape_print(T0 + MS, 10, '{bid_side}', chain=chain),
            tape_print(T0),
            tape_print(T0 + MS, 5, '{bid_side}'),
            tape_print(T0 + MS, 20, '{ask_side}'),
        ]
    )
    args = ('--source', 'fulltape', '--validate', '--export-path', str(export))
    assert harness.run(*args) == 0
    out = capsys.readouterr().out
    # This run gates nothing: no V2 label, no bar, no verdict.
    for word in ('V2', 'PASS', 'FAIL', 'bar,', 'not available'):
        assert word not in out
    against_cron, v3 = out.split('V3:')[1:]
    assert "the tape route against the cron's stored values" in against_cron
    assert 'not gated' in against_cron
    assert 'valued fires 1, covered 1, skipped 0' in against_cron
    assert 'cron -3 -> -3: 1' in against_cron
    assert 'the tape route against the export route' in v3
    assert 'compared 2, covered by the export only 0, by the tape only 0' in v3
    assert 'covered by neither 1' in v3
    assert 'export -3 -> 0: 1' in v3
    assert 'tape had more total size on 1/2' in v3
    assert 'targets' in v3


def test_without_an_export_path_the_tape_validation_has_no_v3(harness, capsys):
    fires, prints = tape_day([DOCKED_SAME])
    harness.db(fires)
    harness.tape(prints)
    assert harness.run('--source', 'fulltape', '--validate') == 0
    assert 'V3' not in capsys.readouterr().out


# ── sources that cannot be read ─────────────────────────────────────────────


def test_a_missing_export_file_is_refused(harness, capsys):
    db = harness.db([fire()])
    assert harness.export_run(harness.tmp / 'no-such-file.jsonl.gz', '--apply') == 1
    assert 'not found' in capsys.readouterr().err
    assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    'content',
    [
        b'not gzip at all',
        gzip.compress(b'{"not": "an array"}\n'),
        gzip.compress(b'["too", "short"]\n'),
        gzip.compress(b'[1,2\n'),
        gzip.compress(b'[1,"a"]\n' * 50)[:20],
        # Unpacks into 14 names, like a line would.
        gzip.compress(json.dumps({f'k{i}': i for i in range(14)}).encode() + b'\n'),
    ],
    ids=[
        'not gzip',
        'not an array',
        'wrong slots',
        'bad json',
        'truncated',
        'an object with 14 keys',
    ],
)
def test_an_unreadable_export_is_refused(harness, capsys, content):
    db = harness.db([fire()])
    path = harness.tmp / 'broken.jsonl.gz'
    path.write_bytes(content)
    assert harness.export_run(path, '--apply') == 1
    assert 'cannot read' in capsys.readouterr().err
    assert_wrote_nothing(harness, db)


def test_a_tape_with_no_prints_is_refused(harness, capsys):
    db = harness.db([fire()])
    harness.tape([], bookends=False)
    assert harness.run('--source', 'fulltape', '--apply') == 1
    assert 'holds no prints' in capsys.readouterr().err
    assert_wrote_nothing(harness, db)


def test_a_tape_that_is_not_in_r2_is_refused(harness, capsys):
    db = harness.db([fire()])
    harness.tape_at(harness.tmp / 'no-such-tape.parquet')
    assert harness.run('--source', 'fulltape', '--apply') == 1
    assert 'R2 read failed' in capsys.readouterr().err
    assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    'quoted',
    [
        R2_ENV['R2_SECRET_ACCESS_KEY'],
        # fulltape_connection hands DuckDB the endpoint without its scheme.
        R2_ENV['R2_ENDPOINT_URL'].removeprefix('https://'),
    ],
    ids=['a key', 'the endpoint host alone'],
)
def test_a_failed_r2_read_shows_no_credential(harness, capsys, quoted):
    harness.db([fire()])
    harness.tape_at(harness.tmp / 'unused.parquet')

    def refused(threads=None, memory_limit=None):
        raise duckdb.IOException(f'HTTP 403 for {quoted}')

    harness.monkeypatch.setattr(script.anchor, 'fulltape_connection', refused)
    assert harness.run('--source', 'fulltape') == 1
    err = capsys.readouterr().err
    assert 'HTTP 403' in err
    assert quoted not in err


def test_the_tape_route_takes_the_r2_names_from_the_env_file(harness):
    harness.db([fire()])
    harness.tape([tape_print(T0)])
    seen = {}
    local = script.anchor.fulltape_connection

    def connect(threads=None, memory_limit=None):
        seen.update({k: script.os.environ.get(k) for k in [*R2_ENV, 'DATABASE_URL']})
        return local(threads=threads)

    harness.monkeypatch.setattr(script.anchor, 'fulltape_connection', connect)
    assert harness.run('--source', 'fulltape') == 0
    assert seen == {**R2_ENV, 'DATABASE_URL': None}


# ── the database connection and the env file ────────────────────────────────


def test_a_failed_connection_never_shows_the_url(harness, capsys):
    def refuse(dsn, **kwargs):
        raise psycopg2.OperationalError(f'could not connect to {dsn}')

    harness.monkeypatch.setattr(script.psycopg2, 'connect', refuse)
    assert harness.export_run(harness.export([TRIGGER_PRINT])) == 1
    captured = capsys.readouterr()
    assert 'cannot connect' in captured.err
    assert 'made-up-password' not in captured.err + captured.out


def test_a_rejected_read_is_refused(harness, capsys):
    db = harness.db([fire()])

    def rejected(self, sql, params):
        raise psycopg2.errors.UndefinedColumn('made-up: no such column')

    harness.monkeypatch.setattr(FakeCursor, 'execute', rejected)
    assert harness.export_run(harness.export([TRIGGER_PRINT])) == 1
    assert 'no such column' in capsys.readouterr().err
    assert all(c.closed for c in db.connections)


def test_an_env_file_without_a_database_url_is_refused(harness, capsys):
    harness.env.write_text('SOMETHING_ELSE=1\n', encoding='utf-8')
    assert harness.export_run(harness.export([TRIGGER_PRINT])) == 1
    assert 'DATABASE_URL' in capsys.readouterr().err


def test_no_env_file_anywhere_is_refused(harness, capsys):
    harness.monkeypatch.setattr(script.anchor, 'resolve_env_file', lambda _: None)
    path = harness.export([TRIGGER_PRINT])
    assert harness.export_run(path) == 1
    assert '.env.local' in capsys.readouterr().err


# ── the command line ────────────────────────────────────────────────────────


def test_help_shows_every_flag(capsys):
    with pytest.raises(SystemExit) as exit_:
        script.main(['--help'])
    assert exit_.value.code == 0
    out = capsys.readouterr().out
    flags = ['--date', '--source', '--export-path', '--validate', '--apply']
    for flag in [*flags, '--out', '--env-file', '--reference-dates']:
        assert flag in out


@pytest.mark.parametrize(
    'args',
    [
        ['--source', 'export'],
        ['--date', '2031-03-12'],
        ['--date', '12 March', '--source', 'fulltape'],
        ['--date', '2031-03-12', '--source', 'neon'],
        ['--date', '2031-03-12', '--source', 'export'],
        ['--date', '2031-03-12', '--source', 'fulltape', '--export-path', 'x'],
        ['--date', '2031-03-12', '--source', 'fulltape', '--apply', '--validate'],
    ],
)
def test_bad_arguments_exit_2(args):
    with pytest.raises(SystemExit) as exit_:
        script.main(args)
    assert exit_.value.code == 2


TAPE_APPLY = ['--date', '2031-03-12', '--source', 'fulltape', '--apply']


@pytest.mark.parametrize(
    'args',
    [
        [*TAPE_APPLY, '--reference-dates', '2031-03-11'],
        [*TAPE_APPLY, '--reference-dates', '2031-03-11,2031-03-13,2031-03-14'],
        [*TAPE_APPLY, '--reference-dates', '2031-03-11,2031-03-11'],
        [*TAPE_APPLY, '--reference-dates', '2031-03-11,2031-03-12'],
        [*TAPE_APPLY, '--reference-dates', '2031-03-11,later'],
        [*TAPE_APPLY[:4], '--reference-dates', '2031-03-11,2031-03-13'],
        [*TAPE_APPLY[:4], '--validate', '--export-path', 'x']
        + ['--reference-dates', '2031-03-11,2031-03-13'],
        ['--date', '2031-03-12', '--source', 'export', '--export-path', 'x']
        + ['--apply', '--reference-dates', '2031-03-11,2031-03-13'],
    ],
    ids=[
        'one day',
        'three days',
        'the same day twice',
        'the target day',
        'not a date',
        'a dry run',
        'the V3 run',
        'the export route',
    ],
)
def test_bad_reference_dates_exit_2(args, capsys):
    """A day pooled twice would count its fires twice."""
    with pytest.raises(SystemExit) as exit_:
        script.main(args)
    assert exit_.value.code == 2
    assert '--reference-dates' in capsys.readouterr().err


def days_of_2026(month_days: str) -> set[date]:
    return {date.fromisoformat(f'2026-{one}') for one in month_days.split()}


def test_the_reference_window_and_target_days_are_the_specs():
    assert script.REFERENCE_FIRST == date(2026, 5, 18)
    assert script.REFERENCE_LAST == date(2026, 10, 26)
    # No day before these can be their reference.
    no_earlier = '05-18 05-19 05-20 05-21 05-22 05-26'
    assert days_of_2026(no_earlier) == script.NO_EARLIER_REFERENCE_DAYS
    may_to_september = days_of_2026(
        f'{no_earlier} 05-29 06-05 06-10 06-12 06-18 06-26 06-29 07-01 07-02 '
        '07-10 07-17 09-11 09-18 09-25'
    )
    october = days_of_2026('10-02 10-09 10-16 10-20 10-21 10-22')
    assert (len(may_to_september), len(october)) == (20, 6)
    assert may_to_september | october == script.TARGET_DAYS
    assert script.NO_EARLIER_REFERENCE_DAYS <= script.TARGET_DAYS


# The made-up reference days are DAY - 1 and DAY + 1.
@pytest.mark.parametrize(
    ('setting', 'value', 'code', 'why'),
    [
        ('REFERENCE_FIRST', REF_BEFORE, 0, ''),
        ('REFERENCE_FIRST', DAY, 13, f'{REF_BEFORE} is outside'),
        ('REFERENCE_LAST', REF_AFTER, 0, ''),
        ('REFERENCE_LAST', DAY, 13, f'{REF_AFTER} is outside'),
        ('TARGET_DAYS', frozenset({REF_BEFORE}), 14, f'{REF_BEFORE} is a target'),
        ('TARGET_DAYS', frozenset({REF_AFTER}), 14, f'{REF_AFTER} is a target'),
    ],
    ids=[
        'on the first day of the window',
        'before the window',
        'on the last day of the window',
        'after the window',
        'the earlier one is a target day',
        'the later one is a target day',
    ],
)
def test_a_reference_day_must_be_in_the_window_and_no_target_day(
    harness, capsys, monkeypatch, setting, value, code, why
):
    db = older_days(harness)
    monkeypatch.setattr(script, setting, value)
    assert older_run(harness, '--apply') == code
    if code:
        assert why in capsys.readouterr().err
        assert db.statements == []  # refused before anything is read
        assert_wrote_nothing(harness, db)


def run_with_references_at(harness: Harness, *offsets: int) -> int:
    """--apply with the reference days that many days from DAY."""
    refs = ','.join(str(DAY + timedelta(days=offset)) for offset in offsets)
    return harness.run('--source', 'fulltape', '--apply', '--reference-dates', refs)


@pytest.mark.parametrize('targets', [(), (DAY,)], ids=['a plain date', 'a target date'])
@pytest.mark.parametrize('days', [(-3, -1), (1, 3)], ids=['both before', 'both after'])
def test_the_reference_days_must_bracket_the_date(
    harness, capsys, monkeypatch, days, targets
):
    """Being a target changes nothing: only NO_EARLIER_REFERENCE_DAYS does."""
    monkeypatch.setattr(script, 'TARGET_DAYS', frozenset(targets))
    db = harness.db([fire()])
    assert run_with_references_at(harness, *days) == 15
    assert f'one day before {DAY} and one after' in capsys.readouterr().err
    assert db.statements == []
    assert_wrote_nothing(harness, db)


def test_a_day_with_no_earlier_reference_is_filled_from_two_later_days(
    harness, monkeypatch
):
    monkeypatch.setattr(script, 'TARGET_DAYS', frozenset({DAY}))
    monkeypatch.setattr(script, 'NO_EARLIER_REFERENCE_DAYS', frozenset({DAY}))
    later = (REF_AFTER, DAY + timedelta(days=2))
    db = older_days(harness, refs=later)
    assert run_with_references_at(harness, 1, 2) == 0
    assert db.rows[1]['round_trip_score_deduct'] == -3
    assert db.alert_rows[1]['round_trip_score_deduct'] == -3
    assert harness.asked.days == [d.isoformat() for d in (DAY, *later)]


@pytest.mark.parametrize(
    'days', [(-1, 1), (-3, -1)], ids=['one before, one after', 'both before']
)
def test_a_day_with_no_earlier_reference_takes_only_later_days(
    harness, capsys, monkeypatch, days
):
    monkeypatch.setattr(script, 'NO_EARLIER_REFERENCE_DAYS', frozenset({DAY}))
    db = harness.db([fire()])
    assert run_with_references_at(harness, *days) == 15
    assert f'two days after {DAY}' in capsys.readouterr().err
    assert db.statements == []
    assert_wrote_nothing(harness, db)


@pytest.mark.parametrize(
    ('setting', 'value', 'code', 'why'),
    [
        ('TARGET_DAYS', frozenset({REF_AFTER}), 14, f'{REF_AFTER} is a target'),
        ('REFERENCE_LAST', REF_AFTER, 13, f'{DAY + timedelta(days=2)} is outside'),
    ],
    ids=['one is a target day', 'one is past the window'],
)
def test_two_later_references_are_still_held_to_the_window_and_targets(
    harness, capsys, monkeypatch, setting, value, code, why
):
    monkeypatch.setattr(script, 'NO_EARLIER_REFERENCE_DAYS', frozenset({DAY}))
    monkeypatch.setattr(script, setting, value)
    db = harness.db([fire()])
    assert run_with_references_at(harness, 1, 2) == code
    assert why in capsys.readouterr().err
    assert db.statements == []
    assert_wrote_nothing(harness, db)


def test_the_default_out_folder_is_in_the_main_checkout(monkeypatch, tmp_path):
    asked = {}

    def run(command, **kwargs):
        asked['command'] = command
        return SimpleNamespace(stdout=f'{tmp_path / "main" / ".git"}\n')

    monkeypatch.setattr(script.subprocess, 'run', run)
    assert script.default_out() == (
        tmp_path / 'main' / 'docs' / 'tmp' / 'round-trip-backfill-2026-12-30'
    )
    assert '--git-common-dir' in asked['command']


def test_a_main_checkout_git_cannot_find_is_refused(monkeypatch):
    def run(command, **kwargs):
        raise OSError('made-up: git is missing')

    monkeypatch.setattr(script.subprocess, 'run', run)
    with pytest.raises(script.Refusal, match='--out'):
        script.default_out()
