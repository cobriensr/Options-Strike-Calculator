"""Tests for the exit study's extract (scripts/lottery_exit_study.py).

Neon and R2 are never reached. The Neon connection and the env-file, R2 and
landed-date helpers of ml/src/anchor_backfill_extract.py are replaced at that
module's boundary; `extract_tape_day` reads a local Parquet through a local
DuckDB connection. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_lottery_exit_study.py -q
"""

from __future__ import annotations

import dataclasses
import gc
import hashlib
import inspect
import io
import json
import re
import shutil
import sys
import weakref
from contextlib import redirect_stdout
from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from zoneinfo import ZoneInfo

import duckdb
import numpy as np
import pandas as pd
import psycopg2
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _report_weights  # noqa: E402
import enrich_lottery_outcomes as enrich  # noqa: E402
import ledger_fakes  # noqa: E402
import lottery_exit_study as study  # noqa: E402
from research_ledger.store import LedgerError  # noqa: E402

SLUG = 'lottery-exit-study'
CT = ZoneInfo('America/Chicago')
DAY = '2026-05-20'
CHAIN_A = 'SPXW260520C07400000'
CHAIN_B = 'SPY260520P00580000'
CHAIN_C = 'TSLA260520C00400000'
LAYOUTS = ('legacy', 'string_canceled', 'current')
TAPE_COLUMNS = [
    'executed_at',
    'option_chain_id',
    'price',
    'canceled',
    'nbbo_bid',
    'nbbo_ask',
    'size',
]

# ── The research ledger ─────────────────────────────────────────────────────
#
# Every run of `main` after the arguments parse is one run of the ledger. The
# function-scoped fixtures below send each `main` call through `_recorded`, so a
# test of any subcommand also checks that the run was recorded and how it ended.
# The module-scoped `reported` and `report_base` fixtures write to the session's
# fallback store, which no test reads.


def _run_ids(ledger_store) -> set[str]:
    return {start['run_id'] for start, _ in ledger_fakes.runs(ledger_store.client, SLUG)}


def _recorded(ledger_store, argv: list[str]) -> int:
    """`study.main(argv)`, after which this test's ledger holds exactly one new run
    of the study. It finished `ok` for exit code 0; for any other code it finished
    `error`, naming that code."""
    before = _run_ids(ledger_store)
    code = study.main(argv)
    new = [
        finish
        for start, finish in ledger_fakes.runs(ledger_store.client, SLUG)
        if start['run_id'] not in before
    ]
    assert len(new) == 1, f'{len(new)} new runs of {SLUG}, not one'
    [finish] = new
    assert finish is not None, 'the run has a start record and no finish'
    if code == 0:
        assert finish['status'] == 'ok'
        assert finish['error'] is None
    else:
        assert finish['status'] == 'error'
        assert finish['error'] == {'type': 'ExitCode', 'message': str(code)}
    return code


# ── Full Tape fixtures ──────────────────────────────────────────────────────


def tape_table(layout: str, chain, executed_at, price, bid, ask, size, canceled):
    """A Full Tape day in one of the shapes the archive has held. `legacy`:
    decimal128 numerics, naive UTC, bool canceled (Jan-Apr 2026).
    `string_canceled`: float64, naive UTC, 'f'/'t' canceled. `current`:
    float64 and int32, UTC-aware, bool canceled."""
    n = len(chain)
    if layout == 'legacy':
        decimals = pa.decimal128(18, 4)
        numbers = [
            pa.array([Decimal(f'{v:.4f}') for v in col], type=decimals)
            for col in (price, bid, ask)
        ]
        sizes = pa.array([Decimal(int(v)) for v in size], type=pa.decimal128(18, 0))
    else:
        numbers = [pa.array([float(v) for v in col]) for col in (price, bid, ask)]
        sizes = pa.array([int(v) for v in size], type=pa.int32())
    stamps = pa.timestamp('us', tz='UTC') if layout == 'current' else pa.timestamp('us')
    flags = (
        pa.array(['t' if c else 'f' for c in canceled])
        if layout == 'string_canceled'
        else pa.array([bool(c) for c in canceled])
    )
    return pa.table(
        {
            'executed_at': pa.array(executed_at, type=stamps),
            'underlying_symbol': pa.array(['X'] * n),
            'option_chain_id': pa.array(list(chain)),
            'price': numbers[0],
            'size': sizes,
            'canceled': flags,
            'nbbo_bid': numbers[1],
            'nbbo_ask': numbers[2],
            'tags': pa.array(['ask_side'] * n),
            'premium': pa.array([1.0] * n),
        }
    )


def sample_tape(layout: str):
    """Thirty prints over three chains. Six prints share each second, two per
    chain, so a chain has prints that tie on time and differ in price: only the
    source's row order keeps them apart."""
    start = datetime(2026, 5, 20, 15, 0, 0, 123456)
    chains = [CHAIN_A, CHAIN_B, CHAIN_C]
    n = 30
    return tape_table(
        layout,
        [chains[i % 3] for i in range(n)],
        [start + timedelta(seconds=i // 6) for i in range(n)],
        [1.0 + i * 0.05 for i in range(n)],
        [0.95 + i * 0.05 for i in range(n)],
        [1.05 + i * 0.05 for i in range(n)],
        [1 + i for i in range(n)],
        [i % 7 == 0 for i in range(n)],
    )


@pytest.fixture
def con():
    connection = duckdb.connect()
    yield connection
    connection.close()


@pytest.fixture
def read_with_loader(monkeypatch):
    """The production loader pointed at a folder through configure_archive,
    with the loader's module state put back afterwards."""
    for name in ('PARQUET_DIR', 'PARQUET_FILE_PATTERN', 'SOURCE_TAG'):
        monkeypatch.setattr(enrich, name, getattr(enrich, name))

    def read(folder: Path, chains: set[str]):
        enrich.configure_archive(folder, 'fulltape')
        return enrich.load_parquet_chain_index(DAY, chains, include_nbbo=True)

    return read


# ── extract_tape_day ────────────────────────────────────────────────────────


def test_extract_keeps_only_the_fired_chains(tmp_path, con):
    source = tmp_path / 'source.parquet'
    pq.write_table(sample_tape('current'), source)
    out = tmp_path / 'tape' / f'{DAY}-fulltape.parquet'

    study.extract_tape_day(con, str(source), [CHAIN_A, CHAIN_C], out)

    table = pq.read_table(out)
    assert table.column_names == TAPE_COLUMNS
    assert set(table['option_chain_id'].to_pylist()) == {CHAIN_A, CHAIN_C}
    assert table.num_rows == 20  # 10 prints each of the two fired chains
    assert not out.with_name(out.name + '.part').exists()


def test_a_day_with_no_fired_chains_writes_an_empty_file(tmp_path, con):
    source = tmp_path / 'source.parquet'
    pq.write_table(sample_tape('current'), source)
    out = tmp_path / 'tape' / f'{DAY}-fulltape.parquet'

    study.extract_tape_day(con, str(source), [], out)

    table = pq.read_table(out)
    assert table.num_rows == 0
    assert table.column_names == TAPE_COLUMNS


@pytest.mark.parametrize('layout', LAYOUTS)
def test_extracted_tape_reads_back_through_the_production_loader(
    tmp_path, con, read_with_loader, layout
):
    source_dir, out_dir = tmp_path / 'source', tmp_path / 'out'
    source_dir.mkdir()
    source = source_dir / f'{DAY}-fulltape.parquet'
    pq.write_table(sample_tape(layout), source)
    study.extract_tape_day(
        con, str(source), [CHAIN_A, CHAIN_C], out_dir / f'{DAY}-fulltape.parquet'
    )

    fired = {CHAIN_A, CHAIN_C}
    want = read_with_loader(source_dir, fired)
    got = read_with_loader(out_dir, fired)

    assert list(got) == list(want) == [CHAIN_A, CHAIN_C]
    for chain in want:
        # The loader keeps each frame's labels from the file it read; the
        # extract is shorter, so compare the rows and their order.
        pd.testing.assert_frame_equal(
            got[chain].reset_index(drop=True), want[chain].reset_index(drop=True)
        )
        assert len(got[chain]) > 0


def test_extract_keeps_the_source_row_order(tmp_path, con):
    """The rows come out in the file's order, which the loader's stable sort
    relies on to break ties between prints of one contract in one microsecond.
    DuckDB does not give that for free: the semi join on the fired chains
    returns rows from its threads in no fixed order (every run of this size
    comes back shuffled without the ORDER BY), so 30 row groups on 8 threads."""
    n = 60_000
    chains = [CHAIN_A, CHAIN_B, CHAIN_C]
    start = datetime(2026, 5, 20, 15, 0, 0)
    table = tape_table(
        'current',
        [chains[i % 3] for i in range(n)],
        [start + timedelta(microseconds=i // 50) for i in range(n)],
        [float(i) for i in range(n)],  # the price is the row's place in the file
        [0.0] * n,
        [0.0] * n,
        [1] * n,
        [False] * n,
    )
    source = tmp_path / 'source.parquet'
    pq.write_table(table, source, row_group_size=2_000)
    out = tmp_path / 'out.parquet'
    con.execute('SET threads = 8')

    study.extract_tape_day(con, str(source), [CHAIN_A, CHAIN_B], out)

    prices = pq.read_table(out)['price'].to_pylist()
    assert prices == [float(i) for i in range(n) if i % 3 != 2]


# ── Atomic writes ───────────────────────────────────────────────────────────


class Killed(BaseException):
    """Stands in for the process dying: not an Exception, so nothing catches it."""


def test_a_killed_extract_is_not_a_finished_day(tmp_path, con, monkeypatch):
    source = tmp_path / 'source.parquet'
    pq.write_table(sample_tape('current'), source)
    out = tmp_path / 'tape' / f'{DAY}-fulltape.parquet'

    def die(*_args):
        raise Killed

    # The data is all written to the .part file; the process dies before the rename.
    with monkeypatch.context() as patch:
        patch.setattr(study.os, 'replace', die)
        with pytest.raises(Killed):
            study.extract_tape_day(con, str(source), [CHAIN_A], out)

    assert not out.exists()
    assert not out.with_name(out.name + '.part').exists()


def test_a_write_that_raises_leaves_the_old_file_whole(tmp_path, monkeypatch):
    path = tmp_path / 'fires' / f'{DAY}.parquet'
    study.write_parquet_atomic(pd.DataFrame({'id': [1, 2, 3]}), path)

    def half_a_file(self, target, **_kwargs):
        Path(target).write_bytes(b'PAR1 half a file')
        raise OSError('disk full')

    with monkeypatch.context() as patch:
        patch.setattr(pd.DataFrame, 'to_parquet', half_a_file)
        with pytest.raises(OSError, match='disk full'):
            study.write_parquet_atomic(pd.DataFrame({'id': [9]}), path)

    assert pd.read_parquet(path)['id'].tolist() == [1, 2, 3]
    assert not path.with_name(path.name + '.part').exists()


def test_a_first_write_that_raises_leaves_no_file(tmp_path, monkeypatch):
    path = tmp_path / 'fires' / f'{DAY}.parquet'

    def half_a_file(self, target, **_kwargs):
        Path(target).write_bytes(b'PAR1 half a file')
        raise OSError('disk full')

    monkeypatch.setattr(pd.DataFrame, 'to_parquet', half_a_file)
    with pytest.raises(OSError, match='disk full'):
        study.write_parquet_atomic(pd.DataFrame({'id': [1]}), path)

    assert not path.exists()
    assert not path.with_name(path.name + '.part').exists()


def test_a_leftover_part_file_does_not_make_the_day_done(tmp_path, con):
    out_dir = tmp_path / 'out'
    study.write_parquet_atomic(
        pd.DataFrame({'option_chain_id': [CHAIN_A]}), study.fires_path(out_dir, DAY)
    )
    tape = study.tape_path(out_dir, DAY)
    tape.parent.mkdir(parents=True)
    leftover = tape.with_name(tape.name + '.part')
    leftover.write_bytes(b'PAR1 a run that was killed')

    assert study.tape_todo(out_dir) == [DAY]

    source = tmp_path / 'source.parquet'
    pq.write_table(sample_tape('current'), source)
    study.extract_tape_day(con, str(source), [CHAIN_A], tape)

    assert study.tape_todo(out_dir) == []
    assert pq.read_table(tape).num_rows == 10
    assert not leftover.exists()


def test_tape_todo_lists_dates_with_fires_and_no_tape(tmp_path):
    out_dir = tmp_path / 'out'
    frame = pd.DataFrame({'option_chain_id': [CHAIN_A]})
    for day in ('2026-05-20', '2026-05-21', '2026-05-22', '2025-12-31', '2026-12-09'):
        study.write_parquet_atomic(frame, study.fires_path(out_dir, day))
    study.write_parquet_atomic(frame, study.tape_path(out_dir, '2026-05-21'))
    (out_dir / 'fires' / 'notes.parquet').write_bytes(b'')

    # 2026-05-21 has its tape; 2025-12-31 and 2026-12-09 are outside the study.
    assert study.tape_todo(out_dir) == ['2026-05-20', '2026-05-22']
    assert study.tape_todo(tmp_path / 'nothing-here') == []


# ── The clock ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize('month_day', [(7, 15), (12, 9)], ids=['july', 'december'])
@pytest.mark.parametrize(
    ('hour', 'minute', 'awake'),
    [
        (5, 0, True),
        (17, 59, True),
        (12, 30, True),
        (4, 59, False),
        (18, 0, False),
        (23, 0, False),
        (0, 0, False),
    ],
)
def test_neon_is_awake(month_day, hour, minute, awake):
    now = datetime(2026, *month_day, hour, minute, tzinfo=CT)
    assert study.neon_is_awake(now) is awake
    # The same instant in UTC reads the same: the zone, not the clock face, decides.
    assert study.neon_is_awake(now.astimezone(UTC)) is awake


def test_neon_is_awake_needs_a_zone():
    with pytest.raises(ValueError, match='timezone'):
        study.neon_is_awake(datetime(2026, 7, 15, 10, 0))


def freeze_clock(monkeypatch, *moments: datetime) -> None:
    """datetime.now() in the study returns each moment in turn, then the last."""
    queue = list(moments)

    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            moment = queue.pop(0) if len(queue) > 1 else queue[0]
            return moment.astimezone(tz) if tz else moment

    monkeypatch.setattr(study, 'datetime', Frozen)


# ── Neon: fakes ─────────────────────────────────────────────────────────────

# Postgres type OIDs, as psycopg2 reports them in cursor.description.
INT8, INT2, INT4, BOOL, TEXT, BPCHAR, DATE, TSTZ, NUMERIC = (
    20,
    21,
    23,
    16,
    25,
    1042,
    1082,
    1184,
    1700,
)
FIRE_COLUMNS = [
    ('id', INT8),
    ('date', DATE),
    ('underlying_symbol', TEXT),
    ('option_chain_id', TEXT),
    ('option_type', BPCHAR),
    ('strike', NUMERIC),
    ('expiry', DATE),
    ('trigger_time_ct', TSTZ),
    ('entry_time_ct', TSTZ),
    ('inserted_at', TSTZ),
    ('entry_price', NUMERIC),
    ('score', INT4),
    ('direction_gated', BOOL),
    ('realized_flow_inversion_pct', NUMERIC),
    ('inversion_source', TEXT),
    ('inversion_version', INT2),
]
FLOW_COLUMNS = [
    ('ticker', TEXT),
    ('ts', TSTZ),
    ('net_call_prem', NUMERIC),
    ('net_put_prem', NUMERIC),
]
STATS_COLUMNS = [
    ('ticker', TEXT),
    ('n_fires', INT4),
    ('high_peak_rate', NUMERIC),
    ('updated_at', TSTZ),
    ('inversion_quintile', INT2),
]
FIVE_HOURS_WEST = timezone(timedelta(hours=-5))


def fire(
    fire_id: int,
    symbol: str,
    chain: str,
    option_type: str,
    *,
    day: str = DAY,
    score: int | None = 14,
    inversion: str | None = None,
    version: int | None = None,
):
    """A lottery_finder_fires row in _FIRES_SQL's column order, as psycopg2
    returns it: Decimal for NUMERIC, aware datetimes in the session's zone."""
    fired_on = date.fromisoformat(day)
    trigger = datetime(fired_on.year, fired_on.month, fired_on.day, 10, 0, tzinfo=FIVE_HOURS_WEST)
    return (
        fire_id,
        fired_on,
        symbol,
        chain,
        option_type,
        Decimal('400.0000'),
        fired_on,
        trigger + timedelta(minutes=fire_id),
        trigger + timedelta(minutes=fire_id, seconds=60),
        trigger + timedelta(minutes=fire_id, seconds=5),
        Decimal('1.2500'),
        score,
        False,
        None if inversion is None else Decimal(inversion),
        'fulltape' if inversion is not None else None,
        version,
    )


def minute(n: int) -> datetime:
    return datetime(2026, 5, 20, 15, n, tzinfo=UTC)


class FakeDb:
    """Answers the study's SELECTs from dicts and records every statement.
    Anything that isn't a SELECT, or isn't one of the three, fails the run."""

    def __init__(self, fires=None, flow=None, stats=None, errors=None):
        self.fires = fires or {}  # date -> rows
        self.flow = flow or {}  # date -> rows
        self.stats = stats or []
        self.errors = errors or {}  # date -> exception raised reading its fires
        self.flow_errors: dict[str, Exception] = {}  # date -> raised reading its flow
        self.statements: list[tuple[str, object]] = []
        self.connections: list[SimpleNamespace] = []

    def connect(self, _env_file):
        conn = SimpleNamespace(closed=False)
        conn.cursor = lambda: FakeCursor(self)
        conn.close = lambda: setattr(conn, 'closed', True)
        self.connections.append(conn)
        return conn

    def queries(self, table: str) -> list[object]:
        return [params for sql, params in self.statements if f'FROM {table}' in sql]


class FakeCursor:
    def __init__(self, db: FakeDb):
        self.db = db
        self.description = None
        self._rows: list[tuple] = []

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def execute(self, sql, params=None):
        assert sql.lstrip().upper().startswith('SELECT'), f'the study only reads: {sql!r}'
        self.db.statements.append((sql, params))
        if 'FROM lottery_finder_fires' in sql:
            (day,) = params
            if day in self.db.errors:
                raise self.db.errors[day]
            self.description, self._rows = FIRE_COLUMNS, list(self.db.fires.get(day, []))
        elif 'FROM net_flow_per_ticker_history' in sql:
            tickers, midnight, _ = params
            if midnight[:10] in self.db.flow_errors:
                raise self.db.flow_errors[midnight[:10]]
            rows = self.db.flow.get(midnight[:10], [])
            self.description = FLOW_COLUMNS
            self._rows = [r for r in rows if r[0] in tickers]
        elif 'FROM lottery_ticker_stats' in sql:
            self.description, self._rows = STATS_COLUMNS, list(self.db.stats)
        else:
            raise AssertionError(f'unexpected statement: {sql!r}')

    def fetchall(self):
        return self._rows


STATS = [
    ('AAPL', 40, Decimal('0.2500'), datetime(2026, 6, 17, 6, 0, tzinfo=UTC), 3),
    ('TSLA', 12, Decimal('0.5000'), datetime(2026, 6, 17, 6, 0, tzinfo=UTC), None),
]
WEIGHTS = ('v7', {'feed_cutoffs': {'tier1_min_score': 16, 'tier2_min_score': 12}})


@pytest.fixture
def neon(monkeypatch, tmp_path, ledger_store):
    """Everything `main(['neon'])` reaches outside this file, replaced: the env
    file (never read), the R2 listing, the Neon connection and the active
    weights. The clock reads 10:00 CT unless a test freezes another. `run()`
    checks that each call was recorded (see `_recorded`)."""
    helpers = study._load_helpers()
    env_file = tmp_path / 'env.local'
    db = FakeDb(stats=STATS)
    plumbing = SimpleNamespace(
        db=db,
        out_dir=tmp_path / 'out',
        env_file=env_file,
        landed=mock.Mock(return_value=['2026-05-20']),
        connect=mock.Mock(side_effect=db.connect),
        load_env=mock.Mock(),
        resolve=mock.Mock(return_value=env_file),
        weights=mock.Mock(return_value=WEIGHTS),
    )
    monkeypatch.setattr(helpers, 'resolve_env_file', plumbing.resolve)
    monkeypatch.setattr(helpers, 'load_env_local', plumbing.load_env)
    monkeypatch.setattr(helpers, 'list_landed_dates', plumbing.landed)
    monkeypatch.setattr(helpers, 'connect_neon', plumbing.connect)
    monkeypatch.setattr(_report_weights, 'load_active_weights', plumbing.weights)
    freeze_clock(monkeypatch, datetime(2026, 5, 20, 10, 0, tzinfo=CT))
    plumbing.run = lambda: _recorded(ledger_store, ['--out-dir', str(plumbing.out_dir), 'neon'])
    return plumbing


def read(path: Path) -> pd.DataFrame:
    return pd.read_parquet(path)


def dates_in(folder: Path) -> list[str]:
    return sorted(p.stem for p in folder.glob('*.parquet'))


def three_days(neon) -> tuple[str, str, str]:
    days = ('2026-05-20', '2026-05-21', '2026-05-22')
    neon.landed.return_value = list(days)
    for i, day in enumerate(days):
        neon.db.fires[day] = [fire(10 * i + 1, 'TSLA', CHAIN_C, 'C', day=day)]
        neon.db.flow[day] = [('TSLA', minute(1), Decimal('1.00'), Decimal('2.00'))]
    # The first day is a check day: its pull also reads the check's tickers, and
    # a day whose flow file lacks one of them is pulled again.
    neon.db.flow[days[0]] += [
        ('NVDA', minute(1), Decimal('3.00'), Decimal('4.00')),
        ('AAPL', minute(1), Decimal('5.00'), Decimal('6.00')),
    ]
    return days


# ── Neon: the run ───────────────────────────────────────────────────────────


def test_neon_refuses_overnight(neon, monkeypatch, capsys):
    freeze_clock(monkeypatch, datetime(2026, 5, 20, 22, 0, tzinfo=CT))

    assert neon.run() == 2

    assert 'Neon sleeps' in capsys.readouterr().err
    neon.connect.assert_not_called()
    neon.landed.assert_not_called()
    neon.resolve.assert_not_called()
    assert not neon.out_dir.exists()


def test_tape_does_not_need_neon_to_be_awake(tape, monkeypatch):
    tape.add_day(DAY)
    freeze_clock(monkeypatch, datetime(2026, 5, 20, 22, 0, tzinfo=CT))

    assert tape.run() == 0

    assert study.tape_path(tape.out_dir, DAY).is_file()


def test_neon_writes_the_fires_the_flow_and_the_reference_files(neon, ledger_store, monkeypatch):
    observed = ledger_fakes.spy_on_observe_dates(monkeypatch)
    declared = ledger_fakes.spy_on_observe_all_history(monkeypatch)
    neon.landed.return_value = ['2025-12-31', DAY, '2026-05-21', '2026-12-09']
    neon.db.fires[DAY] = [
        fire(1, 'TSLA', CHAIN_C, 'C', inversion='62.5', version=1),
        fire(2, 'TSLA', 'TSLA260520P00400000', 'P', score=None),
        fire(3, 'AAPL', 'AAPL260520C00200000', 'C'),
    ]
    neon.db.flow[DAY] = [
        ('AAPL', minute(1), Decimal('100.00'), Decimal('-5.00')),
        ('TSLA', minute(1), Decimal('1000.00'), Decimal('-2000.00')),
        ('TSLA', minute(2), Decimal('NaN'), Decimal('-1500.00')),
        ('TSLA', minute(3), Decimal('Infinity'), None),
        ('TSLA', minute(4), Decimal('1200.00'), Decimal('-1700.00')),
        ('NVDA', minute(1), Decimal('300.00'), Decimal('-4.00')),  # a check ticker, fired by nobody
        ('XYZ', minute(1), Decimal('7.00'), Decimal('8.00')),  # fired by nobody, not checked
    ]

    assert neon.run() == 0

    out = neon.out_dir
    # Only the study's dates are read: 2025-12-31 is before 2026-01-02 and
    # 2026-12-09 after 2026-12-08. A date with no fires is still a done date.
    assert dates_in(out / 'fires') == [DAY, '2026-05-21']
    assert dates_in(out / 'flow') == [DAY, '2026-05-21']
    assert neon.db.queries('lottery_finder_fires') == [(DAY,), ('2026-05-21',)]
    # One flow query, for the date that had fires: both sides, the fired tickers
    # and (the date being a check day) the check's own, from UTC midnight (the
    # window load_matched_flow reads).
    assert neon.db.queries('net_flow_per_ticker_history') == [
        (['AAPL', 'NVDA', 'TSLA'], f'{DAY}T00:00:00Z', f'{DAY}T00:00:00Z')
    ]
    assert all(conn.closed for conn in neon.db.connections)

    fires = read(out / 'fires' / f'{DAY}.parquet')
    assert list(fires.columns) == [name for name, _ in FIRE_COLUMNS]
    assert fires['id'].tolist() == [1, 2, 3]
    assert fires['date'].tolist() == [DAY] * 3
    assert fires['expiry'].tolist() == [DAY] * 3
    assert fires['option_type'].tolist() == ['C', 'P', 'C']
    for numeric in ('strike', 'entry_price', 'realized_flow_inversion_pct'):
        assert str(fires[numeric].dtype) == 'float64'
    assert fires['strike'].tolist() == [400.0] * 3
    assert fires['entry_price'].tolist() == [1.25] * 3
    assert fires['realized_flow_inversion_pct'].iloc[0] == 62.5
    assert fires['realized_flow_inversion_pct'].iloc[1:].isna().all()
    assert fires['score'].tolist() == [14, pd.NA, 14]
    assert fires['inversion_version'].tolist() == [1, pd.NA, pd.NA]
    assert str(fires['direction_gated'].dtype) == 'bool'
    assert fires['inversion_source'].iloc[0] == 'fulltape'
    # 10:01 at -05:00 is 15:01 UTC.
    assert fires['trigger_time_ct'].iloc[0] == pd.Timestamp('2026-05-20T15:01:00Z')
    assert str(fires['trigger_time_ct'].dtype) == 'datetime64[us, UTC]'

    flow = read(out / 'flow' / f'{DAY}.parquet')
    assert list(flow.columns) == ['ticker', 'option_type', 'ts', 'value']
    assert str(flow['value'].dtype) == 'float64'
    assert str(flow['ts'].dtype) == 'datetime64[us, UTC]'
    got = list(zip(flow['ticker'], flow['option_type'], flow['ts'], flow['value'], strict=True))
    # NULL, NaN and infinite premiums are dropped one side at a time, as
    # load_matched_flow drops them; the order is ticker, side, time.
    assert got == [
        ('AAPL', 'C', pd.Timestamp(minute(1)), 100.0),
        ('AAPL', 'P', pd.Timestamp(minute(1)), -5.0),
        ('NVDA', 'C', pd.Timestamp(minute(1)), 300.0),
        ('NVDA', 'P', pd.Timestamp(minute(1)), -4.0),
        ('TSLA', 'C', pd.Timestamp(minute(1)), 1000.0),
        ('TSLA', 'C', pd.Timestamp(minute(4)), 1200.0),
        ('TSLA', 'P', pd.Timestamp(minute(1)), -2000.0),
        ('TSLA', 'P', pd.Timestamp(minute(2)), -1500.0),
        ('TSLA', 'P', pd.Timestamp(minute(4)), -1700.0),
    ]

    # A day with nothing fired writes the same columns and types.
    quiet = out / 'fires' / '2026-05-21.parquet'
    assert read(quiet).empty
    assert read(quiet).dtypes.equals(fires.dtypes)
    quiet_flow = read(out / 'flow' / '2026-05-21.parquet')
    assert quiet_flow.empty
    assert quiet_flow.dtypes.equals(flow.dtypes)

    stats = read(out / 'ticker_stats.parquet')
    assert stats['ticker'].tolist() == ['AAPL', 'TSLA']
    assert stats['high_peak_rate'].tolist() == [0.25, 0.5]
    assert str(stats['high_peak_rate'].dtype) == 'float64'
    assert stats['inversion_quintile'].tolist() == [3, pd.NA]
    assert json.loads((out / 'feed_cutoffs.json').read_text(encoding='utf-8')) == {
        'version': 'v7',
        'tier1_min_score': 16,
        'tier2_min_score': 12,
    }
    neon.weights.assert_called_once()

    # The run observed the two dates it read, not the four the tape lists, and it
    # declared the stats table (all of lottery_ticker_stats) as all history, so its
    # window records null.
    assert observed == [[DAY, '2026-05-21']]
    assert len(declared) == 1
    start, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert start['mode'] == 'exploratory'
    assert start['seeds'] is None
    assert start['declared_window'] == {'start': study.STUDY_FROM, 'end': study.STUDY_TO}
    assert start['params'] == {'out_dir': str(out), 'env_file': None, 'command': 'neon'}
    assert finish['observed_window'] is None
    assert finish['variants'] == []
    assert finish['metrics'] == {}
    # The two reference files are kept, as written; the per-day files never are.
    assert [kept['name'] for kept in finish['attachments']] == [
        'ticker_stats.parquet',
        'feed_cutoffs.json',
    ]
    for kept in finish['attachments']:
        body = (out / kept['name']).read_bytes()
        assert kept['size'] == len(body)
        assert kept['sha256'] == hashlib.sha256(body).hexdigest()


def test_a_done_date_is_not_pulled_again_but_the_reference_files_are(neon, capsys):
    days = three_days(neon)
    assert neon.run() == 0
    neon.db.statements.clear()
    capsys.readouterr()
    # The middle date was cut off before its fires file landed; the third is whole.
    study.fires_path(neon.out_dir, days[1]).unlink()
    neon.db.stats = [STATS[0]]

    assert neon.run() == 0

    assert capsys.readouterr().out.splitlines()[-1] == 'pulled=1 skipped=2 failed=0'
    assert neon.db.queries('lottery_finder_fires') == [(days[1],)]
    # The check day, whole, is not asked for its flow again: only the cut-off one is.
    assert neon.db.queries('net_flow_per_ticker_history') == [
        (['TSLA'], f'{days[1]}T00:00:00Z', f'{days[1]}T00:00:00Z')
    ]
    assert dates_in(neon.out_dir / 'fires') == list(days)
    assert read(neon.out_dir / 'ticker_stats.parquet')['ticker'].tolist() == ['AAPL']


def test_a_check_day_pulled_before_the_check_wanted_its_series_gets_them(
    neon, monkeypatch, capsys
):
    days = three_days(neon)
    with monkeypatch.context() as patch:
        # The earlier pull: no check days, so the files hold the fired tickers only.
        patch.setattr(study, 'TS_DAYS', ())
        assert neon.run() == 0
    check_day = days[0]
    flow_file = study.flow_path(neon.out_dir, check_day)
    assert set(read(flow_file)['ticker']) == {'TSLA'}
    fires_before = read(study.fires_path(neon.out_dir, check_day))
    neon.db.statements.clear()
    capsys.readouterr()

    assert neon.run() == 0

    out = capsys.readouterr().out
    assert out.splitlines()[-1] == 'pulled=1 skipped=2 failed=0'
    assert f'{check_day} flow +4 rows' in out
    # Only the flow, only for the tickers the file lacks: the fires are not read
    # again, so a fire inserted since the extract cannot slip past the tape.
    assert neon.db.queries('lottery_finder_fires') == []
    assert neon.db.queries('net_flow_per_ticker_history') == [
        (['AAPL', 'NVDA'], f'{check_day}T00:00:00Z', f'{check_day}T00:00:00Z')
    ]
    flow = read(flow_file)
    assert list(zip(flow['ticker'], flow['option_type'], flow['value'], strict=True)) == [
        ('AAPL', 'C', 5.0),
        ('AAPL', 'P', 6.0),
        ('NVDA', 'C', 3.0),
        ('NVDA', 'P', 4.0),
        ('TSLA', 'C', 1.0),
        ('TSLA', 'P', 2.0),
    ]
    assert read(study.fires_path(neon.out_dir, check_day)).equals(fires_before)

    # And once the file holds all three, the next run leaves the day alone.
    neon.db.statements.clear()
    assert neon.run() == 0
    assert neon.db.queries('net_flow_per_ticker_history') == []
    assert capsys.readouterr().out.splitlines()[-1] == 'pulled=0 skipped=3 failed=0'


def test_an_unreadable_flow_file_fails_its_day_and_the_run_goes_on(neon, capsys):
    days = three_days(neon)
    assert neon.run() == 0
    # A check day's file is read to see which tickers it holds.
    study.flow_path(neon.out_dir, days[0]).write_bytes(b'not a parquet file')
    capsys.readouterr()

    assert neon.run() == 1

    captured = capsys.readouterr()
    assert f'{days[0]} FAILED: ' in captured.err
    assert f'failed dates: {days[0]}' in captured.err
    assert captured.out.splitlines()[-1] == 'pulled=0 skipped=2 failed=1'


def test_a_failed_top_up_is_reported_by_class_and_leaves_the_flow_file_as_it_was(
    neon, monkeypatch, capsys
):
    days = three_days(neon)
    with monkeypatch.context() as patch:
        patch.setattr(study, 'TS_DAYS', ())
        assert neon.run() == 0
    flow_file = study.flow_path(neon.out_dir, days[0])
    before = read(flow_file)
    neon.db.flow_errors[days[0]] = psycopg2.OperationalError(
        'connection to postgresql://trader:hunter2@db.example.neon.tech/neondb lost'
    )
    capsys.readouterr()

    assert neon.run() == 1

    captured = capsys.readouterr()
    assert f'{days[0]} FAILED: OperationalError' in captured.err
    assert f'failed dates: {days[0]}' in captured.err
    assert 'hunter2' not in captured.out + captured.err
    assert read(flow_file).equals(before)
    assert all(conn.closed for conn in neon.db.connections)
    assert captured.out.splitlines()[-1] == 'pulled=0 skipped=2 failed=1'


def test_the_fires_file_is_written_last(neon, monkeypatch):
    (day,) = neon.landed.return_value
    neon.db.fires[day] = [fire(1, 'TSLA', CHAIN_C, 'C')]
    real_write = study.write_parquet_atomic

    def fires_write_fails(frame, path):
        if path.parent.name == 'fires':
            raise OSError('disk full')
        real_write(frame, path)

    with monkeypatch.context() as patch:
        patch.setattr(study, 'write_parquet_atomic', fires_write_fails)
        assert neon.run() == 1

    # The flow made it and the fires did not: the date is not done.
    assert study.flow_path(neon.out_dir, day).is_file()
    assert not study.fires_path(neon.out_dir, day).exists()
    assert study.tape_todo(neon.out_dir) == []

    neon.db.statements.clear()
    assert neon.run() == 0
    assert neon.db.queries('lottery_finder_fires') == [(day,)]
    assert study.fires_path(neon.out_dir, day).is_file()


def test_one_bad_day_does_not_stop_the_rest_in_neon(neon, capsys, ledger_store):
    first, second, third = three_days(neon)
    neon.db.errors[first] = psycopg2.OperationalError(
        'connection to postgresql://trader:hunter2@db.example.neon.tech/neondb lost'
    )

    assert neon.run() == 1

    assert dates_in(neon.out_dir / 'fires') == [second, third]
    assert dates_in(neon.out_dir / 'flow') == [second, third]
    assert all(conn.closed for conn in neon.db.connections)
    captured = capsys.readouterr()
    assert f'{first} FAILED: OperationalError' in captured.err
    assert f'failed dates: {first}' in captured.err
    # The error's text can hold the connection string, and never reaches the output.
    assert 'hunter2' not in captured.out + captured.err
    assert 'postgresql://' not in captured.out + captured.err
    # The run ends in error, and the reference files it had written before the
    # bad day are kept: they are attached as they are written, not at the end.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert [kept['name'] for kept in finish['attachments']] == [
        'ticker_stats.parquet',
        'feed_cutoffs.json',
    ]


def test_a_failed_cutoffs_write_still_keeps_the_stats_file_already_written(
    neon, monkeypatch, capsys, ledger_store
):
    three_days(neon)

    def cutoffs_write_fails(payload, path):
        raise OSError('disk full')

    monkeypatch.setattr(study, 'write_json_atomic', cutoffs_write_fails)

    assert neon.run() == 1

    assert 'ticker stats and feed cutoffs failed: OSError' in capsys.readouterr().err
    # ticker_stats.parquet is written first and stays on disk; feed_cutoffs.json
    # never lands, and no date is pulled.
    assert (neon.out_dir / 'ticker_stats.parquet').is_file()
    assert not (neon.out_dir / 'feed_cutoffs.json').exists()
    assert not (neon.out_dir / 'fires').exists()
    # The run ends in error, and keeps the one file it wrote, as written: a file
    # is attached the moment it is renamed into place, not when both are.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    [kept] = finish['attachments']
    body = (neon.out_dir / 'ticker_stats.parquet').read_bytes()
    assert kept['name'] == 'ticker_stats.parquet'
    assert kept['size'] == len(body)
    assert kept['sha256'] == hashlib.sha256(body).hexdigest()


def test_pull_reference_reports_each_file_once_it_is_in_place(neon, tmp_path):
    saved: list[tuple[Path, bool]] = []

    def on_saved(path: Path) -> None:
        # The file must already be under its final name, with no `.part` beside it.
        saved.append((path, path.is_file() and not Path(f'{path}.part').exists()))

    con = neon.db.connect(None)
    out_dir = tmp_path / 'direct'
    out_dir.mkdir()

    version = study.pull_reference(con, out_dir, on_saved)

    assert version == 'v7'
    assert saved == [
        (out_dir / 'ticker_stats.parquet', True),
        (out_dir / 'feed_cutoffs.json', True),
    ]


def test_neon_stops_when_neon_goes_to_sleep_mid_run(neon, monkeypatch, capsys):
    first, second, _third = three_days(neon)
    freeze_clock(
        monkeypatch,
        datetime(2026, 5, 20, 17, 0, tzinfo=CT),  # main
        datetime(2026, 5, 20, 17, 59, tzinfo=CT),  # before the first date
        datetime(2026, 5, 20, 18, 0, tzinfo=CT),  # before the second, and after
    )

    assert neon.run() == 2

    assert dates_in(neon.out_dir / 'fires') == [first]
    assert neon.db.queries('lottery_finder_fires') == [(first,)]
    assert f'stopped before {second}' in capsys.readouterr().err


def test_unreadable_weights_stop_the_run_before_any_date(neon, capsys, ledger_store):
    three_days(neon)
    neon.weights.side_effect = _report_weights.ActiveWeightsError(
        '[study] cannot read the active lottery weights (OperationalError); no report written'
    )

    assert neon.run() == 1

    assert 'cannot read the active lottery weights (OperationalError)' in capsys.readouterr().err
    assert neon.db.queries('lottery_finder_fires') == []
    assert not (neon.out_dir / 'fires').exists()
    assert not (neon.out_dir / 'feed_cutoffs.json').exists()
    # Nothing was written, so the run keeps nothing.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['attachments'] == []


def test_a_failed_connection_is_reported_by_class_only(neon, capsys):
    three_days(neon)
    neon.connect.side_effect = psycopg2.OperationalError('postgresql://trader:hunter2@host/db')

    assert neon.run() == 1

    captured = capsys.readouterr()
    assert 'failed: OperationalError' in captured.err
    assert 'hunter2' not in captured.out + captured.err
    assert not neon.out_dir.exists()


def refuses_after_printing_the_dsn(*_args):
    """What utils.get_connection does when its retries run out: it prints the
    driver's error text, host and user included, to stdout, and exits; the
    helper turns the exit into this RuntimeError."""
    print('Error: Could not connect to database: postgresql://trader:hunter2@host/db')
    raise RuntimeError('could not connect to Neon (see the output above)')


def assert_nothing_of_the_dsn_was_shown(capsys) -> str:
    captured = capsys.readouterr()
    shown = captured.out + captured.err
    assert 'hunter2' not in shown
    assert 'postgresql://' not in shown
    return captured.err


def test_the_connection_text_never_reaches_stdout_before_the_dates(neon, capsys):
    three_days(neon)
    neon.connect.side_effect = refuses_after_printing_the_dsn

    assert neon.run() == 1

    err = assert_nothing_of_the_dsn_was_shown(capsys)
    assert 'ticker stats and feed cutoffs failed: RuntimeError' in err


def test_the_connection_text_never_reaches_stdout_for_a_date(neon, capsys):
    days = three_days(neon)
    # The reference step's connection works; each date's connection then refuses.
    connections = iter([neon.db.connect])

    def connect(env_file):
        return next(connections, refuses_after_printing_the_dsn)(env_file)

    neon.connect.side_effect = connect

    assert neon.run() == 1

    err = assert_nothing_of_the_dsn_was_shown(capsys)
    for day in days:
        assert f'{day} FAILED: RuntimeError' in err
    assert dates_in(neon.out_dir / 'fires') == []


def test_a_failed_listing_is_reported_by_class_only(neon, capsys):
    neon.landed.side_effect = RuntimeError('s3://private-bucket/fulltape key=AKIA123')

    assert neon.run() == 1

    captured = capsys.readouterr()
    assert 'listing the landed tape days failed: RuntimeError' in captured.err
    assert 'AKIA123' not in captured.out + captured.err
    neon.connect.assert_not_called()


# ── Neon: rows to columns ───────────────────────────────────────────────────


class Rows:
    """A cursor that has just run a SELECT."""

    def __init__(self, description, rows):
        self.description = description
        self._rows = rows

    def fetchall(self):
        return self._rows


EVERY_TYPE = [
    ('f', NUMERIC),
    ('i', INT4),
    ('b', BOOL),
    ('d', DATE),
    ('t', TSTZ),
    ('s', TEXT),
]


def test_a_column_has_the_same_type_with_or_without_rows():
    filled = study.frame_from_cursor(
        Rows(
            EVERY_TYPE,
            [
                (Decimal('1.5'), 7, True, date(2026, 5, 20), datetime(2026, 5, 20, 10, tzinfo=FIVE_HOURS_WEST), 'a'),
                (None, None, False, None, None, None),
            ],
        )
    )
    empty = study.frame_from_cursor(Rows(EVERY_TYPE, []))

    assert filled.dtypes.equals(empty.dtypes)
    assert [str(t) for t in filled.dtypes] == [
        'float64',
        'Int64',
        'bool',
        'str',
        'datetime64[us, UTC]',
        'str',
    ]
    assert filled['f'].iloc[0] == 1.5
    assert np.isnan(filled['f'].iloc[1])
    assert filled['d'].iloc[0] == '2026-05-20'
    assert filled['t'].iloc[0] == pd.Timestamp('2026-05-20T15:00:00Z')
    assert pd.isna(filled['t'].iloc[1])


def test_a_column_of_a_type_nobody_mapped_is_refused():
    with pytest.raises(study.UnmappedColumnType, match='3802'):
        study.frame_from_cursor(Rows([('doc', 3802)], [({'a': 1},)]))


# ── Tape: the run ───────────────────────────────────────────────────────────


class RecordingConnection:
    """A local DuckDB connection that notes each statement given to `execute`."""

    def __init__(self, connection, statements: list[str]):
        self._connection = connection
        self._statements = statements

    def __getattr__(self, name):
        return getattr(self._connection, name)

    def execute(self, sql, *args):
        self._statements.append(sql)
        return self._connection.execute(sql, *args)


@pytest.fixture
def tape(monkeypatch, tmp_path, ledger_store):
    """Everything `main(['tape'])` reaches outside this file: the env file
    (never read), a local DuckDB connection in place of R2's, and the day's
    Parquet in a local folder in place of its s3:// URL. `run()` checks that each
    call was recorded (see `_recorded`)."""
    helpers = study._load_helpers()
    source_dir = tmp_path / 'r2'
    source_dir.mkdir()
    env_file = tmp_path / 'env.local'
    statements: list[str] = []
    plumbing = SimpleNamespace(
        out_dir=tmp_path / 'out',
        source_dir=source_dir,
        statements=statements,
        resolve=mock.Mock(return_value=env_file),
        load_env=mock.Mock(),
        connect=mock.Mock(
            side_effect=lambda threads=None, memory_limit=None: RecordingConnection(
                duckdb.connect(), statements
            )
        ),
        neon=mock.Mock(),
    )
    monkeypatch.setattr(helpers, 'resolve_env_file', plumbing.resolve)
    monkeypatch.setattr(helpers, 'load_env_local', plumbing.load_env)
    monkeypatch.setattr(helpers, 'fulltape_connection', plumbing.connect)
    monkeypatch.setattr(helpers, 'tape_url', lambda day: str(source_dir / f'{day}-fulltape.parquet'))
    monkeypatch.setattr(helpers, 'connect_neon', plumbing.neon)

    def add_day(
        day: str, in_r2: bool = True, fired_chains=(CHAIN_A, CHAIN_C, CHAIN_A)
    ) -> None:
        fired = pd.DataFrame({'option_chain_id': list(fired_chains)})
        study.write_parquet_atomic(fired, study.fires_path(plumbing.out_dir, day))
        if in_r2:
            pq.write_table(sample_tape('current'), source_dir / f'{day}-fulltape.parquet')

    plumbing.add_day = add_day
    plumbing.run = lambda: _recorded(ledger_store, ['--out-dir', str(plumbing.out_dir), 'tape'])
    return plumbing


def test_tape_extracts_each_date_with_fires_and_no_tape(tape, capsys, ledger_store):
    for day in ('2026-05-20', '2026-05-21'):
        tape.add_day(day)

    assert tape.run() == 0

    out = capsys.readouterr().out.splitlines()
    # Each day: the rows written, and how many of the fired chains had a print.
    assert out[1].startswith('2026-05-20 rows=20 chains=2/2 secs=')
    assert out[2].startswith('2026-05-21 rows=20 chains=2/2 secs=')
    # `tape` lists only the days still to do, so it has no skipped count.
    assert out[-1] == 'pulled=2 failed=0'
    for day in ('2026-05-20', '2026-05-21'):
        table = pq.read_table(study.tape_path(tape.out_dir, day))
        assert table.column_names == TAPE_COLUMNS
        assert set(table['option_chain_id'].to_pylist()) == {CHAIN_A, CHAIN_C}
    assert tape.connect.call_args_list == [mock.call(threads=4, memory_limit='4GB')] * 2
    # A sort that outgrows the memory limit spills under the output folder, not
    # into a .tmp folder in the directory the study was started from.
    spill = tape.out_dir / 'duckdb-tmp'
    assert tape.statements == [f"SET temp_directory = '{spill}'"] * 2
    tape.neon.assert_not_called()
    assert not list(tape.out_dir.rglob('*.part'))
    # The days it extracted are the days it read. It writes only per-day files, so
    # it keeps no report and has nothing to record as a variant or a metric.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['observed_window'] == {'start': '2026-05-20', 'end': '2026-05-21'}
    assert finish['attachments'] == []
    assert finish['variants'] == []
    assert finish['metrics'] == {}


def test_a_fired_chain_with_no_prints_shows_in_the_day_line(tape, capsys):
    gone = 'SPXW260520P07000000'  # fired, but the tape has no print for it
    tape.add_day(DAY, fired_chains=(CHAIN_A, gone))

    assert tape.run() == 0

    # Silent in the file; the line is where a short landing shows.
    assert f'{DAY} rows=10 chains=1/2 secs=' in capsys.readouterr().out
    assert set(pq.read_table(study.tape_path(tape.out_dir, DAY))['option_chain_id'].to_pylist()) == {CHAIN_A}


def test_tape_with_nothing_to_do_never_connects(tape, ledger_store):
    tape.add_day(DAY)
    assert tape.run() == 0
    tape.connect.reset_mock()

    assert tape.run() == 0

    tape.connect.assert_not_called()
    # The second run read no day, so its window is null, and the first run's is its day.
    first, second = ledger_fakes.runs(ledger_store.client, SLUG)
    assert first[1]['observed_window'] == {'start': DAY, 'end': DAY}
    assert second[1]['observed_window'] is None


def test_one_bad_day_does_not_stop_the_rest(tape, capsys):
    first, second, third = '2026-05-20', '2026-05-21', '2026-05-22'
    tape.add_day(first, in_r2=False)  # R2 has no such file: the read raises
    tape.add_day(second)
    tape.add_day(third)

    assert tape.run() == 1

    assert study.tape_path(tape.out_dir, first).exists() is False
    assert study.tape_path(tape.out_dir, second).is_file()
    assert study.tape_path(tape.out_dir, third).is_file()
    captured = capsys.readouterr()
    assert f'{first} FAILED: IOException' in captured.err
    assert f'failed dates: {first}' in captured.err
    # The error's text names the path it tried; only its class is shown.
    assert str(tape.source_dir) not in captured.out + captured.err
    assert not list(tape.out_dir.rglob('*.part'))

    # The next run picks up only the date that failed.
    pq.write_table(sample_tape('current'), tape.source_dir / f'{first}-fulltape.parquet')
    tape.connect.reset_mock()
    assert tape.run() == 0
    assert tape.connect.call_count == 1
    assert study.tape_path(tape.out_dir, first).is_file()


# ── The command line ────────────────────────────────────────────────────────


def test_main_wants_a_subcommand_the_study_has(ledger_store):
    # No later task adds a subcommand by this name, so the test outlives them.
    for argv in ([], ['frobnicate']):
        with pytest.raises(SystemExit) as stop:
            study.main(argv)
        assert stop.value.code == 2
    # A usage error exits before the run block opens, so it writes no record.
    assert ledger_fakes.runs(ledger_store.client, SLUG) == []


def test_the_help_says_what_the_study_is_in_one_whole_sentence(capsys, ledger_store):
    # main() takes the docstring's first line as the description, so the
    # sentence must end on that line.
    first = (study.__doc__ or '').split('\n')[0]
    assert first.endswith('.')

    with pytest.raises(SystemExit) as stop:
        study.main(['--help'])

    assert stop.value.code == 0
    assert ' '.join(first.split()) in ' '.join(capsys.readouterr().out.split())
    # --help exits before the run block opens, so it writes no record.
    assert ledger_fakes.runs(ledger_store.client, SLUG) == []


def test_main_without_an_env_file_exits_2(tape, capsys):
    tape.resolve.return_value = None

    assert tape.run() == 2

    assert 'pass --env-file' in capsys.readouterr().err
    tape.connect.assert_not_called()


def test_the_env_file_option_reaches_the_resolver(tape, ledger_store):
    tape.add_day(DAY)

    code = _recorded(
        ledger_store, ['--out-dir', str(tape.out_dir), '--env-file', 'my.env', 'tape']
    )

    assert code == 0
    # The recorded params are the parsed arguments, the folder as text.
    start, _ = ledger_fakes.the_run(ledger_store, SLUG)
    assert start['params'] == {
        'out_dir': str(tape.out_dir),
        'env_file': 'my.env',
        'command': 'tape',
    }
    tape.resolve.assert_called_once_with('my.env')
    tape.load_env.assert_called_once_with(tape.resolve.return_value)


def test_the_study_window_and_the_default_folder():
    assert (study.STUDY_FROM, study.STUDY_TO) == ('2026-01-02', '2026-12-08')
    # docs/tmp/ is gitignored: the files hold values computed from UW data.
    assert study.DEFAULT_OUT_DIR == study.REPO_ROOT / 'docs' / 'tmp' / 'lottery-exit-fix'
    assert study.REPO_ROOT == Path(__file__).resolve().parent.parent


def test_the_flow_window_is_the_one_load_matched_flow_reads():
    """The flow query can't run here, so hold its window to production's text."""
    production = ' '.join(inspect.getsource(enrich.load_matched_flow).split())
    ours = ' '.join(study._FLOW_SQL.split())
    for clause in (
        'FROM net_flow_per_ticker_history',
        'ts >= %s::timestamptz',
        "ts < %s::timestamptz + INTERVAL '24 hours'",
    ):
        assert clause in production
        assert clause in ours
    assert 'net_call_prem' in ours
    assert 'net_put_prem' in ours


# ══ The checks and the tuning ═══════════════════════════════════════════════

# ── The old rule ────────────────────────────────────────────────────────────
#
# The hindsight rule the nightly pass wrote until INVERSION_VERSION 2 lives here
# now (moved from enrich_lottery_outcomes.py): `check` replays it against the
# stored values and the report prices today's stored values and its exit times.

OLD_TRIGGER = datetime(2026, 5, 2, 15, 0, 0, tzinfo=timezone.utc)
OLD_POST_START = datetime(2026, 5, 2, 15, 1, 0, tzinfo=timezone.utc)


def _old_minutes(start, count, fn):
    return [(start + timedelta(minutes=i), fn(i)) for i in range(count)]


def test_peaks_unimodal():
    # 0,1,3,7,9,7,5,3,1: peak at index 4, prominence = 9 - 1 = 8.
    peaks = study.find_prominent_peaks([0, 1, 3, 7, 9, 7, 5, 3, 1], 0)
    assert len(peaks) == 1
    assert peaks[0][0] == 4
    assert peaks[0][1] == 8


def test_peaks_below_floor():
    peaks = study.find_prominent_peaks([1, 2, 1, 1, 1, 1, 1, 2, 1], 5)
    assert len(peaks) == 0


def test_peaks_multiple():
    peaks = study.find_prominent_peaks([0, 5, 0, 4, 0], 1)
    assert len(peaks) == 2
    assert [p[0] for p in peaks] == [1, 3]


def test_peaks_ignores_edges():
    peaks = study.find_prominent_peaks([10, 5, 0, 5, 10], 0)
    assert len(peaks) == 0


def test_flow_inversion_inversion_status():
    # Mids climb to 1.5 around min 30, fall to 1.2 by 60.
    minutes = _old_minutes(
        OLD_POST_START, 90,
        lambda i: 1.0 + 0.5 * (i / 30) if i <= 30 else 1.5 - 0.3 * ((i - 30) / 60),
    )
    # Flow positive 100 then -100: the slope inverts persistently after the peak.
    flow = _old_minutes(OLD_POST_START, 90, lambda i: 100 if i <= 30 else -100)
    exit_pct, exit_ts, status = study.simulate_flow_inversion(minutes, flow, 1.0, OLD_TRIGGER)
    assert status == 'inversion'
    assert exit_pct is not None
    assert exit_ts is not None


def test_flow_inversion_no_post_trigger():
    pre = _old_minutes(OLD_TRIGGER - timedelta(minutes=60), 30, lambda i: 1.0)
    flow = _old_minutes(OLD_POST_START, 60, lambda i: 100)
    exit_pct, _, status = study.simulate_flow_inversion(pre, flow, 1.0, OLD_TRIGGER)
    assert status == 'no_post_trigger_prices'
    assert exit_pct is None


def test_flow_inversion_insufficient_flow():
    minutes = _old_minutes(OLD_POST_START, 30, lambda i: 1.1)
    flow = _old_minutes(OLD_POST_START, 4, lambda i: 100)
    _, _, status = study.simulate_flow_inversion(minutes, flow, 1.0, OLD_TRIGGER)
    assert status == 'insufficient_flow_data'


def test_flow_inversion_no_peak():
    # Monotonic flow: the cumulative sum is convex, so there is no prominent peak.
    minutes = _old_minutes(OLD_POST_START, 300, lambda i: 1.0 + 0.001 * i)
    flow = _old_minutes(OLD_POST_START, 300, lambda i: 50)
    _, _, status = study.simulate_flow_inversion(minutes, flow, 1.0, OLD_TRIGGER)
    assert status == 'no_flow_peak_detected'


def test_flow_inversion_late_peak_fallback():
    minutes = _old_minutes(
        OLD_POST_START, 300, lambda i: 1.0 + 0.001 * i if i < 250 else 1.25
    )

    def flow_fn(i):
        if i < 100:
            return 100
        if i < 110:
            return -50
        return 0

    flow = _old_minutes(OLD_POST_START, 300, flow_fn)
    _, _, status = study.simulate_flow_inversion(minutes, flow, 1.0, OLD_TRIGGER)
    assert status in {
        'inversion',
        'eod_no_inversion_window',
        'eod_no_inversion_found',
    }


# ── A written study day ─────────────────────────────────────────────────────

SIDES = ('C', 'P')
FIRE_TIMES = ('trigger_time_ct', 'entry_time_ct', 'inserted_at')


@pytest.fixture(autouse=True)
def keep_the_loader_state(monkeypatch):
    """prepare_day points the production loader at the study's folder with
    configure_archive, which sets module state; put it back after every test."""
    for name in ('PARQUET_DIR', 'PARQUET_FILE_PATTERN', 'SOURCE_TAG'):
        monkeypatch.setattr(enrich, name, getattr(enrich, name))


@pytest.fixture(autouse=True, scope='module')
def resample_each_chain_once():
    """Let `study.resample_minute_mid` work out each distinct chain once.

    Every `check` and `replay` test reads the same few written days, and the
    function (about 6 ms a call, a few hundred calls a run) is a pure function
    of the prints it is given: it filters them into new frames and keeps none.
    So the real one runs for the first chain of each kind, and later calls with
    the same prints, column for column and row for row, get a copy of its
    answer. A test that changes one print gives another key, so the real
    function reads it."""
    resample = study.resample_minute_mid
    answers: dict[tuple, list] = {}

    def resample_once(chain_df):
        key = (
            tuple(chain_df.columns),
            tuple(str(dtype) for dtype in chain_df.dtypes),
            pd.util.hash_pandas_object(chain_df, index=False).to_numpy().tobytes(),
        )
        if key not in answers:
            answers[key] = resample(chain_df)
        return list(answers[key])

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(study, 'resample_minute_mid', resample_once)
        yield


def ct(day: str, hour: int, minute_: int = 0, second: int = 0) -> datetime:
    """A Central wall-clock time on `day`, as an aware UTC datetime."""
    year, month, dom = (int(part) for part in day.split('-'))
    return datetime(year, month, dom, hour, minute_, second, tzinfo=CT).astimezone(UTC)


def fire_row(
    fire_id: int,
    *,
    day: str = DAY,
    ticker: str = 'TSLA',
    side: str = 'C',
    chain: str | None = None,
    trigger: datetime | None = None,
    lag: timedelta = timedelta(seconds=5),
    entry_price: float = 1.25,
    stored: float | None = None,
    source: str | None = None,
    version: int | None = None,
    **extra,
) -> dict:
    """One lottery_finder_fires row as the `neon` command writes it."""
    trigger = trigger or ct(day, 10, 0)
    return {
        'id': fire_id,
        'date': day,
        'underlying_symbol': ticker,
        'option_chain_id': chain or f'{ticker}-{fire_id}',
        'option_type': side,
        'strike': 400.0,
        'expiry': day,
        'trigger_time_ct': trigger,
        'entry_time_ct': trigger + timedelta(seconds=1),
        'inserted_at': trigger + lag,
        'entry_price': entry_price,
        'score': 14,
        'direction_gated': False,
        'realized_flow_inversion_pct': np.nan if stored is None else stored,
        'inversion_source': source,
        'inversion_version': version,
        **extra,
    }


def fires_frame(rows: list[dict]) -> pd.DataFrame:
    frame = pd.DataFrame(rows)
    for column in FIRE_TIMES:
        frame[column] = pd.to_datetime(frame[column], utc=True).astype('datetime64[us, UTC]')
    for column in ('id', 'score', 'inversion_version'):
        frame[column] = frame[column].astype('Int64')
    frame['inversion_source'] = frame['inversion_source'].astype('str')
    return frame.astype(
        {
            'strike': 'float64',
            'entry_price': 'float64',
            'realized_flow_inversion_pct': 'float64',
            'direction_gated': 'bool',
        }
    )


def flow_frame(rows: list[tuple]) -> pd.DataFrame:
    """(ticker, 'C' | 'P', ts, value) rows, typed as the `neon` command writes them."""
    frame = pd.DataFrame(rows, columns=['ticker', 'option_type', 'ts', 'value'])
    frame['ts'] = pd.to_datetime(frame['ts'], utc=True).astype('datetime64[us, UTC]')
    return frame.astype({'value': 'float64'})


def prints_frame(chain: str, times: list[datetime], bid, ask) -> pd.DataFrame:
    """One contract's prints as the extracted tape holds them (price = the ask)."""
    stamps = pd.Series(pd.to_datetime(times, utc=True)).astype('datetime64[us, UTC]')
    return pd.DataFrame(
        {
            'executed_at': stamps,
            'option_chain_id': chain,
            'price': np.asarray(ask, dtype='float64'),
            'canceled': False,
            'nbbo_bid': np.asarray(bid, dtype='float64'),
            'nbbo_ask': np.asarray(ask, dtype='float64'),
            'size': 1.0,
        }
    )


def legacy_prints(prints: pd.DataFrame) -> pa.Table:
    """The same prints in the January-April layout: decimal128 numerics and
    naive UTC times."""
    decimals = pa.decimal128(18, 4)

    def money(column: str):
        return pa.array([Decimal(f'{v:.4f}') for v in prints[column]], type=decimals)

    return pa.table(
        {
            'executed_at': pa.array(
                [t.to_pydatetime().replace(tzinfo=None) for t in prints['executed_at']],
                type=pa.timestamp('us'),
            ),
            'option_chain_id': pa.array(prints['option_chain_id'].tolist()),
            'price': money('price'),
            'canceled': pa.array(prints['canceled'].tolist()),
            'nbbo_bid': money('nbbo_bid'),
            'nbbo_ask': money('nbbo_ask'),
            'size': pa.array([Decimal(int(v)) for v in prints['size']], type=pa.decimal128(18, 0)),
        }
    )


def write_day(out_dir: Path, day: str, written, *, legacy: bool = False) -> None:
    """The three files the study holds for a date."""
    study.write_parquet_atomic(written.fires, study.fires_path(out_dir, day))
    study.write_parquet_atomic(written.flow, study.flow_path(out_dir, day))
    if legacy:
        path = study.tape_path(out_dir, day)
        path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(legacy_prints(written.prints), path)
    else:
        study.write_parquet_atomic(written.prints, study.tape_path(out_dir, day))


def random_day(
    day: str,
    seed: int,
    *,
    n_fires: int = 12,
    tickers: tuple[str, ...] = ('TSLA', 'NVDA'),
    first_id: int = 1,
    flat_flow: bool = False,
    rising: tuple[str, ...] = (),
    stored: bool = False,
    tagged: bool = True,
) -> SimpleNamespace:
    """A small day: net flow that waves up and down for each ticker and side,
    one contract per fire with a random-walk quote every minute, a fire every
    seven minutes from 09:00 CT, and every fifth fire rebuilt two hours late.

    With `stored`, each fire carries the value the old rule gives it (tagged
    fulltape version 1 when `tagged`), computed here from the in-memory frames.
    Prices are rounded to four places so the legacy decimal layout is exact.
    `flat_flow` makes every flow zero; the `rising` tickers' flow only climbs."""
    rng = np.random.default_rng(seed)
    stamps = [ct(day, 8, 30) + timedelta(minutes=i) for i in range(390)]
    flows: dict[tuple[str, str], list[tuple[datetime, float]]] = {}
    for ticker in tickers:
        for side in SIDES:
            period, phase = rng.uniform(90, 220), rng.uniform(0, 2 * np.pi)
            wave = 2e5 * np.sin(2 * np.pi * np.arange(390) / period + phase)
            values = wave + rng.normal(0, 4e4, 390)
            if flat_flow:
                values = np.zeros(390)
            if ticker in rising:  # only ever buying: it never rolls over
                values = np.full(390, 1e5)
            flows[(ticker, side)] = list(zip(stamps, values.tolist(), strict=True))
    flow = flow_frame(
        [(t, s, ts, v) for (t, s), series in flows.items() for ts, v in series]
    )
    times = [ct(day, 8, 30) + timedelta(seconds=60 * i) for i in range(396)]  # to 15:05 CT
    rows, chains = [], []
    for i in range(n_fires):
        fire_id = first_id + i
        ticker = tickers[i % len(tickers)]
        side = SIDES[(i // len(tickers)) % 2]
        chain = f'{ticker}{day.replace("-", "")}{side}{fire_id:05d}'
        mid = np.clip(1.5 + np.cumsum(rng.normal(0, 0.04, len(times))), 0.3, None)
        prints = prints_frame(chain, times, np.round(mid - 0.02, 4), np.round(mid + 0.02, 4))
        trigger = ct(day, 9, 0) + timedelta(minutes=7 * i)
        entry_price = float(
            prints.loc[prints['executed_at'] >= trigger + timedelta(seconds=1), 'price'].iloc[0]
        )
        value = None
        if stored:
            value, _, _ = study.simulate_flow_inversion(
                study.resample_minute_mid(prints), flows[(ticker, side)], entry_price, trigger
            )
        rows.append(
            fire_row(
                fire_id,
                day=day,
                ticker=ticker,
                side=side,
                chain=chain,
                trigger=trigger,
                lag=timedelta(hours=2) if i % 5 == 4 else timedelta(seconds=5),
                entry_price=entry_price,
                stored=value,
                source='fulltape' if stored and tagged else None,
                version=1 if stored and tagged else None,
            )
        )
        chains.append(prints)
    return SimpleNamespace(
        fires=fires_frame(rows),
        flow=flow,
        prints=pd.concat(chains, ignore_index=True),
        flows=flows,
    )


# ── first_entries ───────────────────────────────────────────────────────────


def entry_ids(rows: list[dict]) -> list[int]:
    return sorted(study.first_entries(fires_frame(rows))['id'].tolist())


def test_first_entries_keeps_the_earliest_trigger_of_a_contract():
    # `alert_seq` says the 11:00 fire came first; the trigger time is what counts.
    rows = [
        fire_row(3, chain='A', trigger=ct(DAY, 11, 0), alert_seq=1),
        fire_row(7, chain='A', trigger=ct(DAY, 10, 0), alert_seq=2),
        fire_row(9, chain='B', trigger=ct(DAY, 10, 30), alert_seq=1),
    ]
    assert entry_ids(rows) == [7, 9]


def test_first_entries_passes_over_a_rebuilt_fire():
    rows = [
        # The 10:00 fire was inserted two days late: nobody could have traded it.
        fire_row(1, chain='A', trigger=ct(DAY, 10, 0), lag=timedelta(days=2)),
        fire_row(2, chain='A', trigger=ct(DAY, 11, 0)),
        fire_row(3, chain='B', trigger=ct(DAY, 10, 0), lag=timedelta(days=2)),
    ]
    assert entry_ids(rows) == [2]  # chain B has no live fire, so no entry


def test_first_entries_draws_the_live_line_at_thirty_minutes():
    rows = [
        fire_row(1, chain='A', lag=timedelta(minutes=30)),
        fire_row(2, chain='B', lag=timedelta(minutes=30, seconds=1)),
        fire_row(3, chain='C', lag=timedelta(seconds=-1)),  # inserted just before its trigger
    ]
    assert entry_ids(rows) == [1, 3]
    # The same line the rule's own test uses.
    for row in rows:
        live = enrich.is_live_fire(row['trigger_time_ct'], row['inserted_at'])
        assert (row['id'] in (1, 3)) == live


def test_first_entries_keeps_a_contract_on_each_of_its_dates():
    next_day = '2026-05-21'
    rows = [
        fire_row(1, chain='A', trigger=ct(DAY, 10, 0)),
        fire_row(2, chain='A', trigger=ct(next_day, 10, 0), day=next_day),
        fire_row(3, chain='A', trigger=ct(next_day, 12, 0), day=next_day),
    ]
    assert entry_ids(rows) == [1, 2]


def test_first_entries_come_back_in_id_order():
    rows = [
        fire_row(5, chain='A'),
        fire_row(2, chain='B'),
        fire_row(9, chain='C'),
    ]
    got = study.first_entries(fires_frame(rows))

    assert got['id'].tolist() == [2, 5, 9]
    assert got.index.tolist() == [0, 1, 2]


def test_first_entries_of_nothing_is_empty():
    empty = fires_frame([fire_row(1)]).iloc[0:0]
    assert study.first_entries(empty).empty


# ── prepare_day ─────────────────────────────────────────────────────────────


def small_day(fires: list[dict], flow_rows: list[tuple], chains: list[str]) -> SimpleNamespace:
    times = [ct(DAY, 9, 0) + timedelta(minutes=i) for i in range(400)]
    prints = pd.concat(
        [prints_frame(c, times, [1.0] * len(times), [1.1] * len(times)) for c in chains],
        ignore_index=True,
    )
    return SimpleNamespace(
        fires=fires_frame(fires), flow=flow_frame(flow_rows), prints=prints
    )


def test_prepare_day_names_what_it_leaves_out(tmp_path):
    flow_rows = [('TSLA', 'C', ct(DAY, 10, 1) + timedelta(minutes=i), 100.0) for i in range(30)]
    written = small_day(
        [
            fire_row(1, chain='PRICED'),
            fire_row(2, chain='NOT-IN-THE-TAPE'),
            fire_row(3, chain='ZERO-ENTRY', entry_price=0.0),
            fire_row(4, chain='NO-PUT-FLOW', side='P'),
            # No chain and no flow: no_chain comes first.
            fire_row(5, chain='NOT-IN-THE-TAPE-EITHER', side='P'),
            # A bad entry and no flow: bad_entry comes before input_missing.
            fire_row(6, chain='ZERO-ENTRY-NO-FLOW', side='P', entry_price=0.0),
            fire_row(7, chain='NAN-ENTRY', entry_price=np.nan),
            fire_row(8, chain='NEGATIVE-ENTRY', entry_price=-1.0),
            # No chain and a bad entry: no_chain comes before bad_entry.
            fire_row(9, chain='NOT-IN-THE-TAPE-ZERO-ENTRY', entry_price=0.0),
        ],
        flow_rows,
        ['PRICED', 'ZERO-ENTRY', 'NO-PUT-FLOW', 'ZERO-ENTRY-NO-FLOW', 'NAN-ENTRY', 'NEGATIVE-ENTRY'],
    )
    write_day(tmp_path, DAY, written)

    inputs, left_out = study.prepare_day(tmp_path, DAY, written.fires)

    assert [f.id for f in inputs] == [1]
    assert left_out == {
        2: 'no_chain',
        3: 'bad_entry',
        4: 'input_missing',
        5: 'no_chain',
        6: 'bad_entry',
        7: 'bad_entry',
        8: 'bad_entry',
        9: 'no_chain',
    }


def test_prepare_day_holds_what_the_rule_needs(tmp_path):
    written = random_day(DAY, seed=1, n_fires=3)
    write_day(tmp_path, DAY, written)

    inputs, left_out = study.prepare_day(tmp_path, DAY, written.fires)

    assert left_out == {}
    for f, row in zip(inputs, written.fires.itertuples(), strict=True):
        assert (f.id, f.date) == (row.id, DAY)
        assert f.trigger_ts == row.trigger_time_ct.to_pydatetime()
        assert f.entry_ts == row.entry_time_ct.to_pydatetime()
        assert f.inserted_at == row.inserted_at.to_pydatetime()
        assert f.entry_price == row.entry_price
        minute0, cum = enrich.cumulative_flow(
            written.flows[(row.underlying_symbol, row.option_type)], f.trigger_ts
        )
        assert f.minute0 == minute0
        np.testing.assert_array_equal(f.cum, cum)
        assert len(f.quotes.at) == len(written.prints[written.prints['option_chain_id'] == row.option_chain_id])


def test_the_flow_file_need_not_be_in_time_order(tmp_path):
    # The old rule sums the flow in the order it is given, so the study sorts it.
    written = random_day(DAY, seed=7, n_fires=6, stored=True)
    shuffled = written.flow.sample(frac=1.0, random_state=1).reset_index(drop=True)
    write_day(tmp_path, DAY, written)
    study.write_parquet_atomic(shuffled, study.flow_path(tmp_path, DAY))

    replay = study.replay_day(tmp_path, DAY, written.fires)

    assert replay['match'].all()
    assert replay['stored'].notna().sum() >= 4


def test_prepare_day_shares_one_contracts_quotes(tmp_path):
    written = random_day(DAY, seed=1, n_fires=2)
    # Two fires on one contract.
    written.fires.loc[1, 'option_chain_id'] = written.fires.loc[0, 'option_chain_id']
    write_day(tmp_path, DAY, written)

    first, second = study.prepare_day(tmp_path, DAY, written.fires)[0]

    assert first.quotes is second.quotes


def test_prepare_day_of_no_fires_reads_nothing(tmp_path):
    inputs, left_out = study.prepare_day(tmp_path, DAY, fires_frame([fire_row(1)]).iloc[0:0])

    assert (inputs, left_out) == ([], {})


def test_prepare_day_without_its_files_fails_by_name(tmp_path):
    written = random_day(DAY, seed=1, n_fires=2)
    study.write_parquet_atomic(written.flow, study.flow_path(tmp_path, DAY))

    # The production loader would sys.exit; the study raises something it can report.
    with pytest.raises(FileNotFoundError, match=DAY):
        study.prepare_day(tmp_path, DAY, written.fires)

    study.write_parquet_atomic(written.prints, study.tape_path(tmp_path, DAY))
    study.flow_path(tmp_path, DAY).unlink()
    with pytest.raises(FileNotFoundError, match=DAY):
        study.prepare_day(tmp_path, DAY, written.fires)


def write_tape_layout(out_dir: Path, day: str, prints: pd.DataFrame, layout: str) -> None:
    """The day's tape file in one of the shapes the archive has held:
    `us_utc` (today's), `legacy_decimal` (decimal numerics, naive microseconds),
    `ns_naive` and `ns_utc` (nanosecond times, which pandas 3 keeps as they are)."""
    path = study.tape_path(out_dir, day)
    path.parent.mkdir(parents=True, exist_ok=True)
    if layout == 'legacy_decimal':
        pq.write_table(legacy_prints(prints), path)
        return
    stamps = prints['executed_at']
    if layout == 'us_utc':
        timed = stamps
    elif layout == 'ns_utc':
        timed = stamps.astype('datetime64[ns, UTC]')
    elif layout == 'ns_naive':
        timed = stamps.dt.tz_localize(None).astype('datetime64[ns]')
    else:
        raise ValueError(layout)
    pq.write_table(pa.Table.from_pandas(prints.assign(executed_at=timed), preserve_index=False), path)


TAPE_TIME_LAYOUTS = ('us_utc', 'legacy_decimal', 'ns_naive', 'ns_utc')


def test_prepare_day_reads_the_tape_through_the_production_loader(tmp_path):
    written = random_day(DAY, seed=2, n_fires=8, rising=('NVDA',))
    results: dict[str, pd.DataFrame] = {}
    for layout in TAPE_TIME_LAYOUTS:
        out_dir = tmp_path / layout
        write_day(out_dir, DAY, written)
        write_tape_layout(out_dir, DAY, written.prints, layout)

        inputs, left_out = study.prepare_day(out_dir, DAY, written.fires)

        assert left_out == {}, layout
        for f, row in zip(inputs, written.fires.itertuples(), strict=True):
            mine = written.prints[written.prints['option_chain_id'] == row.option_chain_id]
            np.testing.assert_allclose(f.quotes.bid, mine['nbbo_bid'].to_numpy())
            np.testing.assert_allclose(f.quotes.ask, mine['nbbo_ask'].to_numpy())
            # The same instants, whatever unit or zone the file kept them in.
            expected = mine['executed_at'].dt.tz_convert('UTC').dt.tz_localize(None)
            np.testing.assert_array_equal(f.quotes.at, expected.to_numpy('datetime64[us]'))
        results[layout] = study.price(inputs, THE_DEFAULTS)

    # The sale is the same too: a unit read as another would sell every
    # contract at the wrong minute.
    first = results['us_utc']
    assert (first['status'] == 'sold').any()  # the comparison has a signal to move
    assert (first['status'] == 'held_no_signal').any()
    for layout, priced in results.items():
        pd.testing.assert_frame_equal(priced, first, obj=layout)


# ── price ───────────────────────────────────────────────────────────────────

THE_DEFAULTS = enrich.ExitSettings()
A_WIDE_ONE = enrich.ExitSettings(10, 5, 0.2, 15, False)
A_STRICT_ONE = enrich.ExitSettings(10, 5, 0.3, 30, False)


def same_instant(got, want: datetime | None) -> bool:
    return pd.isna(got) if want is None else got == want


def test_price_is_the_production_rule(tmp_path):
    # AAPL only ever buys, so its fires hold to the close.
    written = random_day(
        DAY, seed=3, n_fires=14, tickers=('TSLA', 'NVDA', 'AAPL'), rising=('AAPL',)
    )
    write_day(tmp_path, DAY, written)
    inputs, left_out = study.prepare_day(tmp_path, DAY, written.fires)
    assert left_out == {}
    # The oracle goes round prepare_day: the loader, usable_quotes and the
    # one-call rule, fire by fire.
    enrich.configure_archive(tmp_path / 'tape', 'fulltape')
    chains = enrich.load_parquet_chain_index(
        DAY, set(written.fires['option_chain_id']), include_nbbo=True
    )

    statuses = set()
    for settings in (THE_DEFAULTS, A_WIDE_ONE, A_STRICT_ONE):
        priced = study.price(inputs, settings)
        assert priced['id'].tolist() == written.fires['id'].tolist()
        for got, row in zip(priced.itertuples(), written.fires.itertuples(), strict=True):
            want = enrich.simulate_rollover_exit(
                enrich.usable_quotes(chains[row.option_chain_id]),
                written.flows[(row.underlying_symbol, row.option_type)],
                row.entry_price,
                row.trigger_time_ct.to_pydatetime(),
                row.entry_time_ct.to_pydatetime(),
                row.inserted_at.to_pydatetime(),
                settings,
            )
            statuses.add(want.status)
            assert got.date == DAY
            assert got.status == want.status
            assert got.pct == pytest.approx(want.pct, abs=1e-9)
            assert same_instant(got.signal_ts, want.signal_ts)
            assert same_instant(got.exit_ts, want.exit_ts)
    # Not a vacuous comparison: across the settings the day has sales and holds.
    assert 'sold' in statuses
    assert statuses - {'sold'}


def test_price_of_nothing_is_an_empty_frame_with_the_columns():
    priced = study.price([], THE_DEFAULTS)

    assert priced.empty
    assert list(priced.columns) == ['id', 'date', 'pct', 'status', 'signal_ts', 'exit_ts']


def test_price_gives_no_value_to_a_fire_with_no_usable_quote(tmp_path):
    written = random_day(DAY, seed=4, n_fires=2)
    written.prints.loc[written.prints['option_chain_id'] == written.fires.loc[0, 'option_chain_id'], 'nbbo_bid'] = 5.0
    write_day(tmp_path, DAY, written)
    inputs, _ = study.prepare_day(tmp_path, DAY, written.fires)

    priced = study.price(inputs, THE_DEFAULTS)

    first, second = priced.itertuples()
    assert first.status == 'no_usable_quote'  # a bid above the ask is no quote
    assert np.isnan(first.pct)
    assert pd.isna(first.exit_ts)
    assert second.status != 'no_usable_quote'
    assert np.isfinite(second.pct)


# ── price at the ask ────────────────────────────────────────────────────────


def ask_fire(
    fire_id: int,
    *,
    lag: timedelta,
    until: int = 60,
    crossed: int | None = None,
) -> study.FireInputs:
    """A fire triggered at 10:00 CT on flow that climbs for five minutes and
    then falls: the default rule signals at the end of minute 12 (10:13:00).
    A quote every 30 seconds from 10:00:00, number i with ask 2.0 + 0.1 i and
    bid 0.2 under it, through number `until`; number `crossed` has its bid
    above its ask."""
    trigger = ct(DAY, 10, 0)
    flow = [(ct(DAY, 10, 1) + timedelta(minutes=i), 100.0 if i < 5 else -50.0) for i in range(40)]
    minute0, cum = enrich.cumulative_flow(flow, trigger)
    times = [trigger + timedelta(seconds=30 * i) for i in range(until + 1)]
    ask = np.round(2.0 + 0.1 * np.arange(until + 1), 4)
    bid = ask - 0.2
    if crossed is not None:
        bid[crossed] = ask[crossed] + 1.0
    quotes = enrich.usable_quotes(prints_frame('X', times, bid, ask))
    return study.FireInputs(
        id=fire_id,
        date=DAY,
        quotes=quotes,
        minute0=minute0,
        cum=cum,
        trigger_ts=trigger,
        entry_ts=trigger + timedelta(seconds=1),
        entry_price=2.0,
        inserted_at=trigger + lag,
    )


def test_price_at_the_ask_of_a_rebuilt_fire_starts_from_its_entry():
    rebuilt = ask_fire(1, lag=timedelta(hours=2))

    got = study.price([rebuilt], THE_DEFAULTS, at_ask=True).iloc[0]

    # S is E = 10:00:01, so the entry is the next quote, number 1 at 10:00:30,
    # ask 2.1. The signal at 10:13:00 sells at the bid of quote 26: 4.6 - 0.2.
    assert got.status == 'sold'
    assert got.signal_ts == ct(DAY, 10, 13)
    assert got.exit_ts == ct(DAY, 10, 13)
    assert got.pct == pytest.approx((4.4 - 2.1) / 2.1 * 100)


def test_price_at_the_ask_of_a_live_fire_starts_from_when_it_reached_the_screen():
    live = ask_fire(1, lag=timedelta(minutes=25), crossed=50)

    got = study.price([live], THE_DEFAULTS, at_ask=True).iloc[0]

    # S is inserted_at = 10:25:00. Quote 50 there is crossed, so the entry is
    # quote 51 at 10:25:30, ask 7.1, and that moment is both E and S: the
    # signal can come no sooner than the end of minute 25 (10:26:00), and it
    # sells at the bid of quote 52 (7.2 - 0.2). No sale comes before the entry.
    assert got.status == 'sold'
    assert got.signal_ts == ct(DAY, 10, 26)
    assert got.exit_ts == ct(DAY, 10, 26)
    assert got.exit_ts >= ct(DAY, 10, 25, 30)
    assert got.pct == pytest.approx((7.0 - 7.1) / 7.1 * 100)


def test_price_at_the_ask_differs_from_the_recorded_entry():
    live = ask_fire(1, lag=timedelta(minutes=25))

    at_ask = study.price([live], THE_DEFAULTS, at_ask=True).iloc[0]
    recorded = study.price([live], THE_DEFAULTS).iloc[0]

    # The recorded entry (2.0) sells the same signal minute's bid, which is
    # far above it. The alert reaches the screen at 10:25:00, exactly on
    # quote 50 (ask 7.0): that quote is the entry, "at or after S", and the
    # signal at the end of minute 24 (also 10:25:00) sells at its bid, 6.8.
    assert recorded.pct == pytest.approx((6.8 - 2.0) / 2.0 * 100)
    assert at_ask.pct == pytest.approx((6.8 - 7.0) / 7.0 * 100)
    assert at_ask.exit_ts == ct(DAY, 10, 25)


def test_price_at_the_ask_gives_no_value_when_no_quote_follows_the_screen():
    # Quotes run to 10:10:00 (number 20); the alert reaches the screen at 10:25.
    late = ask_fire(1, lag=timedelta(minutes=25), until=20)

    at_ask = study.price([late], THE_DEFAULTS, at_ask=True).iloc[0]
    recorded = study.price([late], THE_DEFAULTS).iloc[0]

    assert at_ask.status == 'no_usable_quote'
    assert np.isnan(at_ask.pct)
    assert pd.isna(at_ask.exit_ts) and pd.isna(at_ask.signal_ts)
    # At the recorded entry the same fire holds its last bid.
    assert recorded.status == 'held_no_quote'
    assert recorded.pct == pytest.approx((3.8 - 2.0) / 2.0 * 100)  # quote 20's bid


def test_price_at_the_ask_ignores_a_quote_past_the_close():
    # The only quote is at 15:00:01 CT, a second after the close: not an entry.
    trigger = ct(DAY, 14, 59)
    quotes = enrich.usable_quotes(
        prints_frame('X', [ct(DAY, 15, 0, 1)], [1.0], [1.1])
    )
    minute0, cum = enrich.cumulative_flow([], trigger)
    after_close = study.FireInputs(
        id=1, date=DAY, quotes=quotes, minute0=minute0, cum=cum, trigger_ts=trigger,
        entry_ts=trigger + timedelta(seconds=1), entry_price=1.0,
        inserted_at=trigger + timedelta(seconds=5),
    )

    got = study.price([after_close], THE_DEFAULTS, at_ask=True).iloc[0]

    assert got.status == 'no_usable_quote'


def test_price_at_the_ask_takes_a_quote_at_the_close_itself():
    # "No later than the close": a quote stamped 15:00:00 CT is still an entry.
    trigger = ct(DAY, 14, 59)
    quotes = enrich.usable_quotes(prints_frame('X', [ct(DAY, 15, 0)], [1.0], [1.1]))
    minute0, cum = enrich.cumulative_flow([], trigger)
    at_close = study.FireInputs(
        id=1, date=DAY, quotes=quotes, minute0=minute0, cum=cum, trigger_ts=trigger,
        entry_ts=trigger + timedelta(seconds=1), entry_price=1.0,
        inserted_at=trigger + timedelta(seconds=5),
    )

    got = study.price([at_close], THE_DEFAULTS, at_ask=True).iloc[0]

    assert got.status != 'no_usable_quote'
    assert got.pct == pytest.approx((1.0 - 1.1) / 1.1 * 100)  # bought at the ask, held at the bid


# ── day_score ───────────────────────────────────────────────────────────────


def test_day_score_is_the_mean_of_the_days_over_their_spread():
    pct = pd.Series([1.0, 2.0, 3.0])
    day = pd.Series(['a', 'b', 'c'])

    got = study.day_score(pct, day)

    assert got.mean == pytest.approx(2.0)
    assert got.sd == pytest.approx(1.0)  # the sample sd, ddof=1
    assert got.score == pytest.approx(2.0)
    assert got.days == 3


def test_day_score_weighs_each_day_once():
    # Day a: 100 fires averaging 1; day b: one fire at 2; day c: three averaging 3.
    pct = pd.Series([0.5, 1.5] * 50 + [2.0] + [2.0, 3.0, 4.0])
    day = pd.Series(['a'] * 100 + ['b'] + ['c'] * 3)

    got = study.day_score(pct, day)

    assert got.mean == pytest.approx(2.0)
    assert got.sd == pytest.approx(1.0)
    assert got.days == 3


def test_day_score_passes_over_a_fire_with_no_value():
    pct = pd.Series([1.0, np.nan, 2.0, 3.0, np.nan])
    day = pd.Series(['a', 'a', 'b', 'c', 'd'])  # day d has no value at all

    got = study.day_score(pct, day)

    assert (got.mean, got.sd, got.days) == (pytest.approx(2.0), pytest.approx(1.0), 3)


def test_day_score_has_no_score_without_a_spread():
    one_day = study.day_score(pd.Series([1.0, 2.0]), pd.Series(['a', 'a']))
    same_days = study.day_score(pd.Series([2.0, 2.0]), pd.Series(['a', 'b']))
    nothing = study.day_score(pd.Series([], dtype='float64'), pd.Series([], dtype='str'))

    assert one_day.days == 1 and np.isnan(one_day.sd) and np.isnan(one_day.score)
    assert same_days.days == 2 and same_days.sd == 0 and np.isnan(same_days.score)
    assert nothing.days == 0 and np.isnan(nothing.score)


# ── best_shift ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize('shift', [-1, 0, 1])
def test_best_shift_finds_the_minutes_a_series_is_moved(shift):
    rng = np.random.default_rng(11)
    tape = pd.Series(rng.normal(size=300), index=pd.RangeIndex(1000, 1300))
    # flow at minute m is the tape at m + shift
    flow = pd.Series(tape.to_numpy(), index=tape.index - shift)

    assert study.best_shift(flow, tape) == shift


def test_best_shift_ignores_minutes_only_one_series_holds():
    rng = np.random.default_rng(12)
    tape = pd.Series(rng.normal(size=300), index=pd.RangeIndex(1000, 1300))
    flow = tape.drop(index=range(1100, 1150)).copy()
    flow.index = flow.index - 1
    tape = tape.drop(index=range(1200, 1210))

    assert study.best_shift(flow, tape) == 1


def test_best_shift_gives_a_tie_to_zero():
    minutes = range(1000, 1010)
    flow = pd.Series([0, 1, 0, -1, 0, 0, 0, 0, 0, 0], index=minutes, dtype='float64')
    tape = pd.Series([0, 1, -1, 0, 0, 0, 0, 0, 0, 0], index=minutes, dtype='float64')

    # The flow's first spike meets the tape's at shift 0 and its second meets
    # the tape's at shift -1: both correlate at exactly 0.5, and +1 at -0.5.
    assert study.best_shift(flow, tape) == 0


@pytest.mark.parametrize(
    'flow, tape, named',
    [
        (pd.Series([], dtype='float64'), pd.Series([1.0, 2, 3, 4]), 'flow'),
        (pd.Series([1.0, 2, 3, 4]), pd.Series([], dtype='float64'), 'tape'),
        (pd.Series([5.0] * 10), pd.Series(np.arange(10.0)), 'flow'),
        (pd.Series(np.arange(10.0)), pd.Series([5.0] * 10), 'tape'),
    ],
    ids=['empty flow', 'empty tape', 'constant flow', 'constant tape'],
)
def test_best_shift_refuses_a_series_with_nothing_to_correlate(flow, tape, named):
    with pytest.raises(ValueError, match=f'the {named} series'):
        study.best_shift(flow, tape)


def test_best_shift_refuses_series_that_share_no_minutes():
    flow = pd.Series(np.arange(10.0), index=range(100, 110))
    tape = pd.Series(np.arange(10.0), index=range(500, 510))

    with pytest.raises(ValueError, match='minutes'):
        study.best_shift(flow, tape)


# ── GRID ────────────────────────────────────────────────────────────────────


def test_grid():
    assert len(study.GRID) == len(set(study.GRID)) == 96
    assert study.GRID[0] == enrich.ExitSettings()
    assert {s.window_min for s in study.GRID} == {5, 10}
    assert {s.persist_min for s in study.GRID} == {3, 5}
    assert {s.drop_ratio for s in study.GRID} == {0.05, 0.10, 0.20, 0.30}
    assert {s.grace_min for s in study.GRID} == {0, 15, 30}
    assert {s.trigger_is_peak for s in study.GRID} == {True, False}
    assert enrich.ExitSettings(10, 5, 0.2, 15, False) in study.GRID


def test_the_study_windows():
    assert study.TUNE == ('2026-05-01', '2026-07-22')
    assert study.CONFIRM == ('2026-09-08', '2026-12-08')


# ── tune ────────────────────────────────────────────────────────────────────

# Both ends of the tune window, one between, and a day just outside each end
# and in the confirm window: all present, and only the first three may be read.
TUNE_DAYS = ('2026-05-01', '2026-05-20', '2026-07-22')
OUTSIDE_DAYS = ('2026-04-30', '2026-07-23', '2026-09-08', '2026-12-08')
TUNE_COLUMNS = [
    'window_min',
    'persist_min',
    'drop_ratio',
    'grace_min',
    'trigger_is_peak',
    'entries',
    'days',
    'mean',
    'sd',
    'score',
    'rank',
]


@pytest.fixture
def tuning(monkeypatch, tmp_path, ledger_store):
    """`main(['tune'])` with no env file and no connection to anything: any
    call to the helpers that open one fails the test. `run()` checks that each
    call was recorded (see `_recorded`)."""
    helpers = study._load_helpers()
    refused = mock.Mock(side_effect=AssertionError('tune reaches nothing outside the folder'))
    for name in ('resolve_env_file', 'load_env_local', 'connect_neon', 'fulltape_connection'):
        monkeypatch.setattr(helpers, name, refused)
    out_dir = tmp_path / 'out'
    plumbing = SimpleNamespace(out_dir=out_dir, refused=refused, written={})

    def add(day: str, seed: int, **kwargs) -> SimpleNamespace:
        written = random_day(day, seed, **{'n_fires': 10, **kwargs})
        write_day(out_dir, day, written)
        plumbing.written[day] = written
        return written

    plumbing.add = add
    plumbing.run = lambda: _recorded(ledger_store, ['--out-dir', str(out_dir), 'tune'])
    plumbing.table = lambda: pd.read_csv(out_dir / 'tune.csv')
    plumbing.choice = lambda: json.loads((out_dir / 'choice.json').read_text(encoding='utf-8'))
    return plumbing


def add_all(tuning, days=TUNE_DAYS, first_seed=30, **kwargs):
    for i, day in enumerate(days):
        tuning.add(day, first_seed + i, **kwargs)


def test_tune_writes_a_row_a_setting_and_the_best_choice(tuning, capsys, ledger_store):
    add_all(tuning)

    assert tuning.run() == 0

    table = tuning.table()
    assert list(table.columns) == TUNE_COLUMNS
    assert len(table) == 96
    # One row a setting, in GRID order.
    assert [
        (r.window_min, r.persist_min, r.drop_ratio, r.grace_min, r.trigger_is_peak)
        for r in table.itertuples()
    ] == [
        (s.window_min, s.persist_min, s.drop_ratio, s.grace_min, s.trigger_is_peak)
        for s in study.GRID
    ]
    # Ten fires a day, two of them rebuilt: eight live entries a day.
    assert set(table['entries']) == {24}
    assert set(table['days']) == {3}
    assert sorted(table['rank']) == list(range(1, 97))
    assert table['score'].nunique() > 1  # the settings do differ on this data
    # Best score first; the choice file is that row.
    best = table.loc[table['rank'] == 1].iloc[0]
    assert best['score'] == table['score'].max()
    choice = tuning.choice()
    assert set(choice) == {'window_min', 'persist_min', 'drop_ratio', 'grace_min', 'trigger_is_peak', 'score'}
    assert choice['score'] == pytest.approx(best['score'])
    chosen = enrich.ExitSettings(**{k: v for k, v in choice.items() if k != 'score'})
    assert chosen == study.GRID[int(table['score'].idxmax())]  # the first of equal scores
    out = capsys.readouterr().out
    assert 'entries=24' in out and 'days=3' in out
    tuning.refused.assert_not_called()  # no env file, no Neon, no R2
    assert not list(tuning.out_dir.rglob('*.part'))

    # The run: its window is the tune days read, both ends of TUNE here; one
    # variant for each of the 96 settings, named by position in GRID order since a
    # setting's own label is not a name, with the setting itself as its params;
    # the table and the choice kept; and the figures the printed summary shows.
    start, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert start['declared_window'] == {'start': study.STUDY_FROM, 'end': study.STUDY_TO}
    assert start['params'] == {'out_dir': str(tuning.out_dir), 'env_file': None, 'command': 'tune'}
    assert start['seeds'] is None
    assert finish['observed_window'] == {'start': TUNE_DAYS[0], 'end': TUNE_DAYS[-1]}
    assert finish['variants'] == [
        {'name': f'setting-{ordinal}', 'params': dataclasses.asdict(settings)}
        for ordinal, settings in enumerate(study.GRID, start=1)
    ]
    assert [kept['name'] for kept in finish['attachments']] == ['tune.csv', 'choice.json']
    for kept in finish['attachments']:
        assert kept['sha256'] == hashlib.sha256((tuning.out_dir / kept['name']).read_bytes()).hexdigest()
    assert set(finish['metrics']) == {
        'days',
        'entries',
        'best_score',
        'defaults_score',
        'defaults_rank',
    }


def test_tune_scores_what_the_days_say(tuning):
    add_all(tuning)
    tuning.run()
    table = tuning.table()

    # Recomputed without day_score, from the per-fire values of the day files.
    for index in (0, 17, 95):
        settings = study.GRID[index]
        daily = []
        for day in TUNE_DAYS:
            written = tuning.written[day]
            entries = study.first_entries(written.fires)
            inputs, _ = study.prepare_day(tuning.out_dir, day, entries)
            daily.append(study.price(inputs, settings)['pct'].mean())
        row = table.iloc[index]
        assert row['mean'] == pytest.approx(np.mean(daily))
        assert row['sd'] == pytest.approx(np.std(daily, ddof=1))
        assert row['score'] == pytest.approx(np.mean(daily) / np.std(daily, ddof=1))


def test_tune_prints_the_days_it_scored_not_only_the_days_with_a_file(tuning, capsys):
    add_all(tuning)
    # One day has no net flow at all, so none of its entries gets a value: the
    # score has two days, the spec compares that number with 55.
    quiet_day = TUNE_DAYS[1]
    study.write_parquet_atomic(
        tuning.written[quiet_day].flow.iloc[0:0], study.flow_path(tuning.out_dir, quiet_day)
    )

    assert tuning.run() == 0

    assert set(tuning.table()['days']) == {2}
    assert 'tune: days=2 (3 with a fires file) entries=16' in capsys.readouterr().out


def test_tune_never_reads_the_confirm_window(tuning, monkeypatch, ledger_store):
    add_all(tuning)
    add_all(tuning, OUTSIDE_DAYS, first_seed=50)
    prepared: list[str] = []
    real_prepare = study.prepare_day

    def spy(out_dir, day, fires):
        prepared.append(day)
        return real_prepare(out_dir, day, fires)

    read: list[str] = []
    real_read = pd.read_parquet

    def spy_read(path, *args, **kwargs):
        read.append(Path(path).name)
        return real_read(path, *args, **kwargs)

    monkeypatch.setattr(study, 'prepare_day', spy)
    monkeypatch.setattr(pd, 'read_parquet', spy_read)

    assert tuning.run() == 0

    assert prepared == list(TUNE_DAYS)
    # Not one file of any other date was opened, and each tune day's was.
    dates_read = {name[:10] for name in read}
    assert dates_read == set(TUNE_DAYS)
    for name in read:
        assert study.TUNE[0] <= name[:10] <= study.TUNE[1]
    # The record says the same: the days outside the tune window, on disk beside
    # these, are not in the observed window.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['observed_window'] == {'start': TUNE_DAYS[0], 'end': TUNE_DAYS[-1]}


def test_tune_holds_one_days_inputs_at_a_time(tuning, monkeypatch):
    add_all(tuning)
    alive_when_asked: list[int] = []
    handed_out: list[weakref.ref] = []
    real_prepare = study.prepare_day

    def spy(out_dir, day, fires):
        gc.collect()
        alive_when_asked.append(sum(ref() is not None for ref in handed_out))
        inputs, skipped = real_prepare(out_dir, day, fires)
        handed_out.append(weakref.ref(inputs[0]))
        return inputs, skipped

    monkeypatch.setattr(study, 'prepare_day', spy)

    assert tuning.run() == 0

    # Each day is asked for after the last day's inputs are gone.
    assert alive_when_asked == [0, 0, 0]


def test_tune_breaks_a_tie_toward_the_defaults(tuning):
    # Flat flow never rolls over, so every setting holds to the close: all 96
    # tie to the last digit.
    add_all(tuning, flat_flow=True)

    assert tuning.run() == 0

    table = tuning.table()
    assert table['score'].nunique() == 1
    assert table['rank'].tolist() == list(range(1, 97))  # GRID order
    choice = tuning.choice()
    assert enrich.ExitSettings(**{k: v for k, v in choice.items() if k != 'score'}) == enrich.ExitSettings()


def test_tune_stops_when_a_day_has_not_all_its_files(tuning, capsys, ledger_store):
    add_all(tuning)
    study.tape_path(tuning.out_dir, '2026-05-20').unlink()

    assert tuning.run() == 1

    captured = capsys.readouterr()
    assert '2026-05-20' in captured.err
    assert '2026-05-01' not in captured.err
    assert not (tuning.out_dir / 'tune.csv').exists()
    assert not (tuning.out_dir / 'choice.json').exists()
    # A run that refuses before it scores records no variant, no metric and no file.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['variants'] == []
    assert finish['metrics'] == {}
    assert finish['attachments'] == []


def test_tune_with_no_day_in_the_window_stops(tuning, capsys):
    add_all(tuning, OUTSIDE_DAYS)

    assert tuning.run() == 1

    assert 'no fires file' in capsys.readouterr().err
    assert not (tuning.out_dir / 'choice.json').exists()


@pytest.mark.parametrize(
    'command',
    [
        ['neon'],
        ['tape'],
        ['check'],
        ['tune'],
        ['report'],
        ['verify', '--dates', DAY],
    ],
    ids=lambda command: command[0],
)
def test_an_out_dir_the_ledger_could_not_keep_refuses_the_run_before_it_does_anything(
    tuning, ledger_store, command
):
    # Only docs/tmp/, ml/experiments/ and ml/plots/ can be attached from, so a run
    # whose reports would land anywhere else stops first. `tuning` refuses every
    # helper that reaches Neon, R2 or an env file, so a command that got past the
    # check would fail there, not here.
    elsewhere = study.REPO_ROOT / 'docs' / 'not-under-tmp' / 'lottery-exit-fix'

    with pytest.raises(LedgerError, match='outside docs/tmp/'):
        study.main(['--out-dir', str(elsewhere), *command])

    tuning.refused.assert_not_called()
    assert not elsewhere.exists()
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error']['type'] == 'LedgerError'
    assert finish['observed_window'] is None
    assert finish['attachments'] == []


def test_tune_with_one_day_has_no_spread_and_so_no_choice(tuning, capsys, ledger_store):
    add_all(tuning, TUNE_DAYS[:1])

    assert tuning.run() == 1

    assert 'no score' in capsys.readouterr().err
    assert not (tuning.out_dir / 'choice.json').exists()
    # No choice was written, so there is nothing to keep and no figure to record.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['metrics'] == {}
    assert finish['attachments'] == []


def test_tune_names_a_day_it_cannot_read_by_its_class_only(tuning, capsys, ledger_store):
    add_all(tuning)
    study.fires_path(tuning.out_dir, '2026-05-20').write_bytes(b'not parquet: SECRET-TEXT')

    assert tuning.run() == 1

    captured = capsys.readouterr()
    assert '2026-05-20 FAILED: ArrowInvalid' in captured.err
    assert 'SECRET-TEXT' not in captured.out + captured.err
    assert not (tuning.out_dir / 'tune.csv').exists()
    assert not (tuning.out_dir / 'choice.json').exists()
    # The 96 settings are declared before the first day is priced, so a day that cannot be read
    # leaves them all named in the record, and no figure or file.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert [v['name'] for v in finish['variants']] == [
        f'setting-{ordinal}' for ordinal in range(1, len(study.GRID) + 1)
    ]
    assert finish['metrics'] == {}
    assert finish['attachments'] == []


def test_tune_goes_on_without_the_fires_it_cannot_price(tuning, capsys):
    add_all(tuning)
    # One day's first fire has no chain in the tape.
    day = TUNE_DAYS[1]
    fires = tuning.written[day].fires.copy()
    fires.loc[0, 'option_chain_id'] = 'NOT-IN-THE-TAPE'
    study.write_parquet_atomic(fires, study.fires_path(tuning.out_dir, day))

    assert tuning.run() == 0

    assert set(tuning.table()['entries']) == {23}
    assert 'no_chain=1' in capsys.readouterr().out


def test_a_failed_tune_write_leaves_no_half_file(tuning, monkeypatch, ledger_store):
    add_all(tuning)

    def half_a_file(self, target, *args, **kwargs):
        Path(target).write_text('window_min,persist', encoding='utf-8')
        raise OSError('disk full')

    monkeypatch.setattr(pd.DataFrame, 'to_csv', half_a_file)

    with pytest.raises(OSError, match='disk full'):
        tuning.run()

    assert not list(tuning.out_dir.rglob('tune.csv*'))
    assert not (tuning.out_dir / 'choice.json').exists()
    # The run ends in error with the exception's own type, and records no figure
    # for outputs that were never written.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error'] == {'type': 'OSError', 'message': 'disk full'}
    assert finish['attachments'] == []
    assert finish['metrics'] == {}


# ── check: the tape's minutes ───────────────────────────────────────────────

TS_DAYS = ('2026-05-20', '2026-07-15', '2026-10-20')
TS_TICKERS = ('TSLA', 'NVDA', 'AAPL')
# Three tape layouts the three days stand for: old (naive UTC times, `a,b` tag
# lists), new (UTC-aware times, `{a,b}` tag lists) and new with text flags.
TAPE_LAYOUTS = {
    'old': {'naive': True, 'braces': False, 'text_canceled': False},
    'new': {'naive': False, 'braces': True, 'text_canceled': False},
    'new_text_flags': {'naive': False, 'braces': True, 'text_canceled': True},
}


def epoch_minute(moment: datetime) -> int:
    return int(moment.timestamp()) // 60


def write_r2_day(
    root: Path,
    day: str,
    flows: dict[tuple[str, str], list[tuple[datetime, float]]],
    *,
    naive: bool,
    braces: bool,
    text_canceled: bool,
) -> Path:
    """A Full Tape day in R2's folder. For each minute of each series the
    premium tagged ask_side less the premium tagged bid_side is the series'
    value, with the trades that must not count beside them: a cancelled one a
    billion strong, a mid trade, one before 08:30 CT and one at 15:00 CT, and
    another ticker's."""

    def tags(*names: str) -> str:
        return '{' + ','.join(names) + '}' if braces else ','.join(names)

    trades: list[tuple[datetime, str, str, float, str, bool]] = []
    for (ticker, side), series in flows.items():
        kind = 'call' if side == 'C' else 'put'
        for stamp, value in series:
            ask = abs(value) + 50.0
            trades += [
                (stamp + timedelta(seconds=10), ticker, kind, ask, tags('ask_side', 'cross'), False),
                (stamp + timedelta(seconds=40), ticker, kind, ask - value, tags('bid_side'), False),
                (stamp + timedelta(seconds=50), ticker, kind, 777.0, tags('no_side'), False),
                (stamp + timedelta(seconds=20), ticker, kind, 1e9, tags('ask_side'), True),
            ]
        trades += [
            (ct(day, 8, 29, 30), ticker, kind, 5e8, tags('ask_side'), False),
            (ct(day, 15, 0, 30), ticker, kind, 5e8, tags('bid_side'), False),
        ]
    trades.append((ct(day, 10, 0, 30), 'SPY', 'call', 9e8, tags('ask_side'), False))
    stamps = pa.timestamp('us') if naive else pa.timestamp('us', tz='UTC')
    table = pa.table(
        {
            'executed_at': pa.array(
                [t[0].replace(tzinfo=None) if naive else t[0] for t in trades], type=stamps
            ),
            'underlying_symbol': pa.array([t[1] for t in trades]),
            'option_type': pa.array([t[2] for t in trades]),
            'premium': pa.array([t[3] for t in trades]),
            'tags': pa.array([t[4] for t in trades]),
            'canceled': pa.array(
                [('t' if t[5] else 'f') if text_canceled else t[5] for t in trades]
            ),
        }
    )
    path = root / 'fulltape' / f'{day}-fulltape.parquet'
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path)
    return path


def white_noise_flows(day: str, seed: int) -> dict[tuple[str, str], list[tuple[datetime, float]]]:
    """Net flow for the six series of a timestamps day: white noise, so only
    the true alignment correlates."""
    rng = np.random.default_rng(seed)
    stamps = [ct(day, 8, 30) + timedelta(minutes=i) for i in range(390)]
    return {
        (ticker, side): list(zip(stamps, rng.normal(0, 1e5, 390).tolist(), strict=True))
        for ticker in TS_TICKERS
        for side in SIDES
    }


@pytest.mark.parametrize('layout', TAPE_LAYOUTS)
def test_tape_minutes_is_ask_less_bid_premium_in_the_session(tmp_path, con, layout):
    flows = {key: series for key, series in white_noise_flows(DAY, 5).items() if key[0] == 'TSLA'}
    path = write_r2_day(tmp_path, DAY, flows, **TAPE_LAYOUTS[layout])

    got = study.tape_minutes(con, str(path), DAY)

    assert sorted(got) == [('TSLA', 'C'), ('TSLA', 'P')]  # SPY is not a series
    for key, series in flows.items():
        want = pd.Series(
            [value for _, value in series],
            index=[epoch_minute(stamp) for stamp, _ in series],
        )
        # 390 minutes, 08:30 to 14:59 CT: the trades at 08:29 and 15:00, the
        # cancelled ones and the mid trades add nothing.
        assert len(got[key]) == 390
        pd.testing.assert_series_equal(got[key], want, check_names=False, check_index_type=False)


def test_tape_minutes_of_a_day_without_the_tickers_is_empty(tmp_path, con):
    path = write_r2_day(tmp_path, DAY, {('SPY', 'C'): white_noise_flows(DAY, 5)[('TSLA', 'C')]}, **TAPE_LAYOUTS['new'])

    assert study.tape_minutes(con, str(path), DAY) == {}


def test_flow_minutes_reads_the_minute_each_row_starts(tmp_path):
    flows = white_noise_flows(DAY, 6)
    study.write_parquet_atomic(
        flow_frame([(t, s, ts, v) for (t, s), series in flows.items() for ts, v in series]),
        study.flow_path(tmp_path, DAY),
    )

    got = study.flow_minutes(tmp_path, DAY)

    assert sorted(got) == sorted(flows)
    series = flows[('NVDA', 'P')]
    assert got[('NVDA', 'P')].index.tolist() == [epoch_minute(ts) for ts, _ in series]
    assert got[('NVDA', 'P')].tolist() == pytest.approx([v for _, v in series])


def test_flow_minutes_keeps_only_the_session(tmp_path):
    rows = [
        ('TSLA', 'C', ct(DAY, 8, 29), 1.0),  # before 08:30 CT
        ('TSLA', 'C', ct(DAY, 8, 30), 2.0),
        ('TSLA', 'C', ct(DAY, 14, 59), 3.0),
        ('TSLA', 'C', ct(DAY, 15, 0), 4.0),  # 15:00 CT starts after the session
    ]
    study.write_parquet_atomic(flow_frame(rows), study.flow_path(tmp_path, DAY))

    got = study.flow_minutes(tmp_path, DAY)[('TSLA', 'C')]

    assert got.tolist() == [2.0, 3.0]


# ── check: the world it reads ───────────────────────────────────────────────


class LocalR2:
    """A local DuckDB connection standing in for R2's: `s3://test-bucket/` is a
    local folder. A statement whose parameters hold a listed needle raises the
    listed error, as R2 would."""

    def __init__(self, root: Path, failures: list[tuple[str, Exception]]):
        self.root = root.as_posix() + '/'
        self.failures = failures
        self.connection = duckdb.connect()

    def execute(self, sql, params=None):
        for needle, error in self.failures:
            if needle in str(params):
                raise error
        bound = [p.replace('s3://test-bucket/', self.root) if isinstance(p, str) else p for p in params or []]
        return self.connection.execute(sql, bound) if bound else self.connection.execute(sql)

    def close(self):
        self.connection.close()


EXTRACTION_DAYS = {
    # day: (seed, fires). The windows pick 07-14, 09-10 and 11-05; 07-13 holds
    # fewer values than 07-14, and 09-12 more than 09-10 but is superseded.
    '2026-07-13': (1, 8),
    '2026-07-14': (2, 24),
    '2026-09-10': (3, 24),
    '2026-09-12': (4, 36),
    '2026-11-05': (5, 24),
}
OLD_DAY = '2026-04-15'


@pytest.fixture(scope='module')
def passing_world(tmp_path_factory):
    """The folders a passing `check` reads, built once and copied for each test
    that changes them: the study's folder and R2's."""
    root = tmp_path_factory.mktemp('passing-world')
    out_dir, r2_root = root / 'out', root / 'r2'
    for layout, day, seed in zip(TAPE_LAYOUTS, TS_DAYS, (100, 101, 102), strict=True):
        flows = white_noise_flows(day, seed)
        write_r2_day(r2_root, day, flows, **TAPE_LAYOUTS[layout])
        study.write_parquet_atomic(
            flow_frame([(t, s, ts, v) for (t, s), series in flows.items() for ts, v in series]),
            study.flow_path(out_dir, day),
        )
    written = {}
    for day, (seed, n_fires) in EXTRACTION_DAYS.items():
        written[day] = random_day(day, seed, n_fires=n_fires, stored=True)
        write_day(out_dir, day, written[day])
    superseded = r2_root / 'fulltape' / '_superseded'
    superseded.mkdir(parents=True)
    (superseded / '2026-09-12-abc123.parquet').write_bytes(b'the previous object')
    written[OLD_DAY] = random_day(OLD_DAY, 6, n_fires=24, stored=True, tagged=False)
    write_day(out_dir, OLD_DAY, written[OLD_DAY], legacy=True)
    return SimpleNamespace(out_dir=out_dir, r2_root=r2_root, written=written)


@pytest.fixture
def checking(monkeypatch, tmp_path, passing_world, ledger_store):
    """`main(['check'])` over a world that passes every check: R2 is a local
    folder, the study's own folder holds the days, and Neon is never reached.
    The folders are this test's own copy. `run()` checks that each call was
    recorded (see `_recorded`)."""
    helpers = study._load_helpers()
    out_dir, r2_root, env_file = tmp_path / 'out', tmp_path / 'r2', tmp_path / 'env.local'
    shutil.copytree(passing_world.out_dir, out_dir)
    shutil.copytree(passing_world.r2_root, r2_root)
    failures: list[tuple[str, Exception]] = []
    plumbing = SimpleNamespace(
        out_dir=out_dir,
        r2_root=r2_root,
        failures=failures,
        resolve=mock.Mock(return_value=env_file),
        load_env=mock.Mock(),
        connect=mock.Mock(
            side_effect=lambda threads=None, memory_limit=None: LocalR2(r2_root, failures)
        ),
        neon=mock.Mock(),
        written=passing_world.written,  # read only: the files are what a test edits
    )
    monkeypatch.setattr(helpers, 'resolve_env_file', plumbing.resolve)
    monkeypatch.setattr(helpers, 'load_env_local', plumbing.load_env)
    monkeypatch.setattr(helpers, 'fulltape_connection', plumbing.connect)
    monkeypatch.setattr(helpers, 'connect_neon', plumbing.neon)
    monkeypatch.setattr(
        helpers, 'tape_url', lambda day: f's3://test-bucket/fulltape/{day}-fulltape.parquet'
    )
    monkeypatch.setenv('R2_BUCKET_FULLTAPE', 'test-bucket')
    # The real floor of 500 values a date would need 500 fires a day here.
    monkeypatch.setattr(study, 'EXTRACTION_MIN_VALUES', 10)
    plumbing.run = lambda: _recorded(ledger_store, ['--out-dir', str(out_dir), 'check'])
    return plumbing


def edit_fires(checking, day: str, edit) -> pd.DataFrame:
    path = study.fires_path(checking.out_dir, day)
    fires = pd.read_parquet(path)
    edit(fires)
    study.write_parquet_atomic(fires, path)
    return fires


def edit_flow(checking, day: str, edit) -> None:
    path = study.flow_path(checking.out_dir, day)
    flow = pd.read_parquet(path)
    study.write_parquet_atomic(edit(flow), path)


def failures_in(out: str) -> list[str]:
    return [line for line in out.splitlines() if line.startswith('FAIL')]


def test_the_world_the_checks_run_on_has_the_values_the_tests_count_on(checking):
    values = {
        day: int(w.fires['realized_flow_inversion_pct'].notna().sum())
        for day, w in checking.written.items()
    }
    assert values['2026-07-13'] < values['2026-07-14']
    assert values['2026-09-12'] > values['2026-09-10']
    assert min(values[d] for d in ('2026-07-14', '2026-09-10', '2026-11-05')) > 10


def test_check_passes_on_good_data(checking, capsys):
    assert checking.run() == 0

    out = capsys.readouterr().out
    assert failures_in(out) == []
    for day in TS_DAYS:
        for ticker in TS_TICKERS:
            for kind in ('call', 'put'):
                assert f'timestamps {day} {ticker} {kind}: best shift 0' in out
    assert 'timestamps: 18 of 18 series at shift 0' in out
    # The date with the most values in each window, and not the superseded one.
    assert 'extraction 2026-07-14:' in out
    assert 'extraction 2026-09-10:' in out
    assert 'extraction 2026-11-05:' in out
    assert 'extraction 2026-07-13' not in out
    assert 'extraction 2026-09-12' not in out
    # The old rule on the old layout (naive times, decimals) gives every stored
    # value back: a misread time would still give values, but not these.
    old = re.search(
        rf'old layout {OLD_DAY}: (\d+) fires hold a value, (\d+) get one from the old '
        r'rule \(100\.0%\), (\d+) equal it \(100\.0%\)',
        out,
    )
    assert old is not None
    held, valued, equal = (int(n) for n in old.groups())
    assert held == valued == equal
    assert held > 10  # a hundred percent of something
    assert out.splitlines()[-1] == 'check: ok'
    checking.neon.assert_not_called()


def test_check_observes_the_days_it_reads_and_keeps_no_report(
    checking, ledger_store, monkeypatch
):
    observed = ledger_fakes.spy_on_observe_dates(monkeypatch)

    assert checking.run() == 0

    # The three timestamp days, the old-layout day, and every fires file of each
    # extraction window (`most_values_date` reads them all to pick one).
    assert observed == [
        [*TS_DAYS, OLD_DAY, '2026-07-13', '2026-07-14', '2026-09-10', '2026-09-12', '2026-11-05']
    ]
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['observed_window'] == {'start': OLD_DAY, 'end': '2026-11-05'}
    assert finish['attachments'] == []
    assert finish['variants'] == []
    assert finish['metrics'] == {}


def test_every_day_check_reads_lies_inside_the_study_window():
    # A day outside the declared window would stop the run the moment it was observed.
    window_ends = [end for window in study.EXTRACTION_WINDOWS for end in window]
    for day in (*study.TS_DAYS, study.OLD_LAYOUT_DAY, *window_ends):
        assert study.STUDY_FROM <= day <= study.STUDY_TO, day


def test_check_fails_on_a_shifted_series(checking, capsys):
    def move_one_series(flow: pd.DataFrame) -> pd.DataFrame:
        moved = (flow['ticker'] == 'NVDA') & (flow['option_type'] == 'P')
        flow.loc[moved, 'ts'] += pd.Timedelta(minutes=1)
        return flow

    edit_flow(checking, '2026-07-15', move_one_series)

    assert checking.run() == 1

    out = capsys.readouterr().out
    (failure,) = failures_in(out)
    # The flow now at minute m is the tape's of m - 1.
    assert 'timestamps 2026-07-15 NVDA put' in failure
    assert 'best shift -1' in failure
    assert 'timestamps: 17 of 18 series at shift 0' in out
    assert out.splitlines()[-1] == 'check: FAILED'


def test_check_fails_when_a_ticker_has_no_flow_that_day(checking, capsys):
    edit_flow(checking, '2026-10-20', lambda flow: flow[flow['ticker'] != 'AAPL'])

    assert checking.run() == 1

    fails = failures_in(capsys.readouterr().out)
    assert len(fails) == 2
    assert all('timestamps 2026-10-20 AAPL' in f and 'the flow series is empty' in f for f in fails)


def test_check_fails_when_a_day_has_no_flow_file(checking, capsys):
    study.flow_path(checking.out_dir, '2026-05-20').unlink()

    assert checking.run() == 1

    fails = failures_in(capsys.readouterr().out)
    assert len(fails) == 6  # three tickers, both sides
    assert all('timestamps 2026-05-20' in f and 'no flow file' in f for f in fails)


@pytest.mark.parametrize('moved_by, passes', [(0.009, True), (0.011, False)])
def test_check_fails_on_a_changed_value(checking, capsys, moved_by, passes):
    day = '2026-09-10'
    changed = {}

    def change(fires: pd.DataFrame) -> None:
        row = fires['realized_flow_inversion_pct'].first_valid_index()
        changed['id'] = int(fires.loc[row, 'id'])
        changed['was'] = fires.loc[row, 'realized_flow_inversion_pct']
        fires.loc[row, 'realized_flow_inversion_pct'] += moved_by

    edit_fires(checking, day, change)

    assert checking.run() == (0 if passes else 1)

    out = capsys.readouterr().out
    if passes:
        assert failures_in(out) == []
    else:
        (failure,) = failures_in(out)
        assert f'extraction {day}' in failure
        # Every mismatch is printed, with the fire and both values.
        assert any(f'id={changed["id"]}' in line and 'stored=' in line and 'today=' in line for line in out.splitlines())


def test_check_does_not_let_a_null_match_a_value(checking, capsys):
    def blank(fires: pd.DataFrame) -> None:
        fires.loc[fires['realized_flow_inversion_pct'].first_valid_index(), 'realized_flow_inversion_pct'] = np.nan

    edit_fires(checking, '2026-11-05', blank)

    assert checking.run() == 1

    (failure,) = failures_in(capsys.readouterr().out)
    assert 'extraction 2026-11-05' in failure


def test_check_does_not_let_a_value_match_an_undefined_result(checking, capsys):
    # The fire's chain is not in the tape, so the old rule finds nothing for it.
    def lose_the_chain(fires: pd.DataFrame) -> None:
        row = fires['realized_flow_inversion_pct'].first_valid_index()
        fires.loc[row, 'option_chain_id'] = 'NOT-IN-THE-TAPE'

    edit_fires(checking, '2026-07-14', lose_the_chain)

    assert checking.run() == 1

    out = capsys.readouterr().out
    assert any('no_chain' in line for line in out.splitlines() if 'stored=' in line)


def test_check_does_not_count_a_fire_with_no_flow_as_undefined(checking, capsys):
    # Tagged, no value, and no net flow for its ticker: the pass would have left
    # such a fire untagged, so its NULL is not a result of this rule.
    def lose_the_flow(fires: pd.DataFrame) -> None:
        fires.loc[0, 'realized_flow_inversion_pct'] = np.nan
        fires.loc[0, 'underlying_symbol'] = 'NO-FLOW'

    edit_fires(checking, '2026-07-14', lose_the_flow)

    assert checking.run() == 1

    out = capsys.readouterr().out
    assert any('input_missing' in ln for ln in out.splitlines() if 'stored=NULL' in ln)


def test_check_counts_a_bad_entry_as_an_undefined_result(checking, capsys):
    # An entry of 0 is settled "undefined" before the simulation divides by it.
    def zero_the_entry(fires: pd.DataFrame) -> None:
        fires.loc[0, 'realized_flow_inversion_pct'] = np.nan
        fires.loc[0, 'entry_price'] = 0.0

    edit_fires(checking, '2026-07-14', zero_the_entry)

    assert checking.run() == 0
    assert failures_in(capsys.readouterr().out) == []


def test_check_counts_a_null_stored_beside_an_undefined_result_as_a_match(checking, capsys):
    # A tagged fire with no value whose chain is not in the tape: both undefined.
    def lose_the_chain(fires: pd.DataFrame) -> None:
        fires.loc[0, 'realized_flow_inversion_pct'] = np.nan
        fires.loc[0, 'option_chain_id'] = 'NOT-IN-THE-TAPE'

    edit_fires(checking, '2026-07-14', lose_the_chain)

    assert checking.run() == 0
    assert failures_in(capsys.readouterr().out) == []


def test_check_draws_the_match_line_at_99_5_percent_inclusive(checking, capsys, monkeypatch):
    def change(fires: pd.DataFrame) -> None:
        fires.loc[fires['realized_flow_inversion_pct'].first_valid_index(), 'realized_flow_inversion_pct'] += 1.0

    edit_fires(checking, '2026-09-10', change)
    one_in_24 = 23 / 24

    monkeypatch.setattr(study, 'EXTRACTION_MIN_SHARE', one_in_24)
    assert checking.run() == 0
    capsys.readouterr()
    monkeypatch.setattr(study, 'EXTRACTION_MIN_SHARE', one_in_24 + 1e-9)
    assert checking.run() == 1


def test_check_fails_when_a_date_holds_too_few_values(checking, capsys, monkeypatch):
    values = int(checking.written['2026-09-10'].fires['realized_flow_inversion_pct'].notna().sum())
    monkeypatch.setattr(study, 'EXTRACTION_MIN_VALUES', values + 1)

    assert checking.run() == 1

    out = capsys.readouterr().out
    assert any(
        'extraction 2026-09-10' in f and f'{values} values' in f and f'need {values + 1}' in f
        for f in failures_in(out)
    )


def test_check_counts_values_not_tagged_fires_toward_the_floor(checking, capsys, monkeypatch):
    # One tagged fire holds no value and the old rule finds none either (its
    # chain is not in the tape): a match, but not a value.
    def blank_one(fires: pd.DataFrame) -> None:
        fires.loc[0, 'realized_flow_inversion_pct'] = np.nan
        fires.loc[0, 'option_chain_id'] = 'NOT-IN-THE-TAPE'

    fires = edit_fires(checking, '2026-09-10', blank_one)
    values = int(fires['realized_flow_inversion_pct'].notna().sum())
    assert values < len(fires)

    monkeypatch.setattr(study, 'EXTRACTION_MIN_VALUES', values)
    assert checking.run() == 0
    capsys.readouterr()
    monkeypatch.setattr(study, 'EXTRACTION_MIN_VALUES', values + 1)
    assert checking.run() == 1
    assert any(
        f'extraction 2026-09-10: {values} values' in f for f in failures_in(capsys.readouterr().out)
    )


def test_check_fails_when_no_date_of_a_window_holds_a_value(checking, capsys):
    def untag(fires: pd.DataFrame) -> None:
        fires['inversion_version'] = 2

    edit_fires(checking, '2026-11-05', untag)

    assert checking.run() == 1

    assert any('extraction 2026-11-01..2026-12-08' in f for f in failures_in(capsys.readouterr().out))


def test_check_does_not_pick_a_superseded_date_even_when_it_is_the_only_one(checking, capsys):
    (checking.r2_root / 'fulltape' / '_superseded' / '2026-11-05-def456.parquet').write_bytes(b'x')

    assert checking.run() == 1

    assert any('extraction 2026-11-01..2026-12-08' in f for f in failures_in(capsys.readouterr().out))


def test_check_fails_when_the_old_layout_gives_too_few_values(checking, capsys):
    # With no NVDA flow, half the day's fires have no input: no value from the old rule.
    edit_flow(checking, OLD_DAY, lambda flow: flow[flow['ticker'] != 'NVDA'])

    assert checking.run() == 1

    (failure,) = failures_in(capsys.readouterr().out)
    assert f'old layout {OLD_DAY}' in failure


def test_check_prints_but_does_not_judge_how_many_old_values_equal(checking, capsys):
    edit_fires(checking, OLD_DAY, lambda fires: fires.__setitem__('realized_flow_inversion_pct', fires['realized_flow_inversion_pct'] + 5.0))

    assert checking.run() == 0

    out = capsys.readouterr().out
    (line,) = [ln for ln in out.splitlines() if ln.startswith(f'old layout {OLD_DAY}:')]
    assert ' 0 equal it' in line  # every stored value moved by five points


def test_check_judges_only_the_old_fires_that_hold_a_value(checking, capsys):
    def blank_three(fires: pd.DataFrame) -> None:
        fires.loc[[0, 1, 2], 'realized_flow_inversion_pct'] = np.nan

    fires = edit_fires(checking, OLD_DAY, blank_three)
    holding = int(fires['realized_flow_inversion_pct'].notna().sum())
    assert holding < len(fires)

    assert checking.run() == 0

    out = capsys.readouterr().out
    assert f'old layout {OLD_DAY}: {holding} fires hold a value' in out


def test_check_draws_the_old_layout_line_at_90_percent(checking, capsys, monkeypatch):
    edit_flow(checking, OLD_DAY, lambda flow: flow[flow['ticker'] != 'NVDA'])
    held = checking.written[OLD_DAY].fires
    valued = held[(held['underlying_symbol'] == 'TSLA') & held['realized_flow_inversion_pct'].notna()]
    share = len(valued) / int(held['realized_flow_inversion_pct'].notna().sum())

    monkeypatch.setattr(study, 'OLD_LAYOUT_MIN_SHARE', share)
    assert checking.run() == 0
    capsys.readouterr()
    monkeypatch.setattr(study, 'OLD_LAYOUT_MIN_SHARE', share + 1e-9)
    assert checking.run() == 1


def test_check_shows_an_r2_error_by_its_class_only(checking, capsys):
    secret = 'AKIA-SECRET-KEY-s3://test-bucket/fulltape'
    checking.failures.append(('2026-07-15', duckdb.IOException(f'HTTP 403 {secret}')))

    assert checking.run() == 1

    captured = capsys.readouterr()
    fails = failures_in(captured.out)
    assert len(fails) == 6
    assert all('timestamps 2026-07-15' in f and 'IOException' in f for f in fails)
    assert 'SECRET' not in captured.out + captured.err
    assert 'test-bucket' not in captured.out + captured.err
    assert 'timestamps: 12 of 18 series at shift 0' in captured.out


def test_check_shows_a_failed_listing_of_superseded_tapes_by_class_only(checking, capsys):
    checking.failures.append(('_superseded', duckdb.IOException('HTTP 403 SECRET')))

    assert checking.run() == 1

    captured = capsys.readouterr()
    (failure,) = failures_in(captured.out)
    assert 'extraction' in failure and 'IOException' in failure
    assert 'SECRET' not in captured.out + captured.err
    # The other two checks still ran.
    assert 'timestamps: 18 of 18 series at shift 0' in captured.out
    assert f'old layout {OLD_DAY}:' in captured.out


def test_check_shows_a_failed_connection_by_class_only(checking, capsys):
    checking.connect.side_effect = RuntimeError('SECRET endpoint')

    assert checking.run() == 1

    captured = capsys.readouterr()
    assert 'RuntimeError' in captured.err
    assert 'SECRET' not in captured.out + captured.err


def test_check_names_a_date_whose_files_are_missing(checking, capsys):
    study.tape_path(checking.out_dir, '2026-09-10').unlink()

    assert checking.run() == 1

    fails = failures_in(capsys.readouterr().out)
    assert any('extraction 2026-09-10' in f and 'no tape file' in f for f in fails)


@pytest.mark.parametrize(
    'unreadable, named',
    [
        (lambda out: study.fires_path(out, '2026-09-10'), 'extraction 2026-09-08..2026-10-31'),
        (lambda out: study.fires_path(out, OLD_DAY), f'old layout {OLD_DAY}'),
        (lambda out: study.flow_path(out, '2026-07-15'), 'timestamps 2026-07-15'),
        (lambda out: study.tape_path(out, '2026-11-05'), 'extraction 2026-11-05'),
    ],
    ids=['fires of a window', 'old layout fires', 'flow of a timestamps day', 'tape of a chosen date'],
)
def test_check_names_an_unreadable_file_by_its_class_only(checking, capsys, unreadable, named):
    unreadable(checking.out_dir).write_bytes(b'this is not parquet: SECRET-TEXT')

    assert checking.run() == 1

    captured = capsys.readouterr()
    fails = failures_in(captured.out)
    assert fails
    assert any(named in f and 'ArrowInvalid' in f for f in fails)
    assert 'SECRET-TEXT' not in captured.out + captured.err


def test_check_needs_the_env_file(checking, capsys):
    checking.resolve.return_value = None

    assert checking.run() == 2

    assert 'pass --env-file' in capsys.readouterr().err
    checking.connect.assert_not_called()


def test_check_spills_under_the_output_folder(checking):
    statements: list[str] = []
    real_execute = LocalR2.execute

    def record(self, sql, params=None):
        statements.append(sql)
        return real_execute(self, sql, params)

    with mock.patch.object(LocalR2, 'execute', record):
        assert checking.run() == 0

    # Not into a .tmp folder in the directory the study was started from.
    assert f"SET temp_directory = '{checking.out_dir / 'duckdb-tmp'}'" in statements


def test_check_closes_its_r2_connection(checking, monkeypatch):
    closed = []
    real_close = LocalR2.close
    monkeypatch.setattr(LocalR2, 'close', lambda self: (closed.append(self), real_close(self)))

    assert checking.run() == 0

    assert len(closed) == 1


def test_the_checks_constants():
    assert study.TS_TICKERS == ('TSLA', 'NVDA', 'AAPL')
    assert study.TS_DAYS == ('2026-05-20', '2026-07-15', '2026-10-20')
    assert study.EXTRACTION_WINDOWS == (
        ('2026-07-01', '2026-07-22'),
        ('2026-09-08', '2026-10-31'),
        ('2026-11-01', '2026-12-08'),
    )
    assert study.EXTRACTION_MIN_VALUES == 500
    assert study.EXTRACTION_MIN_SHARE == 0.995
    assert study.EXTRACTION_TOLERANCE == 0.01
    assert study.OLD_LAYOUT_DAY == '2026-04-15'
    assert study.OLD_LAYOUT_MIN_SHARE == 0.90


# ── check: choosing the dates ───────────────────────────────────────────────


def fires_with_values(out_dir: Path, day: str, tagged: int, *, null_tagged: int = 0, **tags) -> None:
    """A fires file with `tagged` valued fires carrying the given tags (default
    fulltape version 1), plus `null_tagged` fulltape v1 fires with no value."""
    rows = [
        fire_row(
            i,
            day=day,
            stored=1.0,
            source=tags.get('source', 'fulltape'),
            version=tags.get('version', 1),
        )
        for i in range(tagged)
    ] + [
        fire_row(1000 + i, day=day, source='fulltape', version=1) for i in range(null_tagged)
    ]
    study.write_parquet_atomic(fires_frame(rows), study.fires_path(out_dir, day))


def test_the_date_with_the_most_values_is_picked(tmp_path):
    window = ('2026-07-01', '2026-07-22')
    fires_with_values(tmp_path, '2026-06-30', 50)  # before the window
    fires_with_values(tmp_path, '2026-07-01', 3)
    fires_with_values(tmp_path, '2026-07-08', 7, null_tagged=40)  # nulls are not values
    fires_with_values(tmp_path, '2026-07-09', 5)
    fires_with_values(tmp_path, '2026-07-22', 6)
    fires_with_values(tmp_path, '2026-07-23', 50)  # after the window

    assert study.most_values_date(tmp_path, window, set()) == '2026-07-08'
    # A date's own superseded copy takes it out.
    assert study.most_values_date(tmp_path, window, {'2026-07-08'}) == '2026-07-22'


def test_the_earlier_date_wins_a_tie_and_the_window_ends_are_in(tmp_path):
    window = ('2026-07-01', '2026-07-22')
    fires_with_values(tmp_path, '2026-07-01', 5)
    fires_with_values(tmp_path, '2026-07-22', 5)

    assert study.most_values_date(tmp_path, window, set()) == '2026-07-01'
    assert study.most_values_date(tmp_path, window, {'2026-07-01'}) == '2026-07-22'


def test_only_fulltape_version_1_values_count(tmp_path):
    window = ('2026-07-01', '2026-07-22')
    fires_with_values(tmp_path, '2026-07-01', 30, source='bot_eod')
    fires_with_values(tmp_path, '2026-07-02', 30, version=2)
    fires_with_values(tmp_path, '2026-07-03', 4)

    assert study.most_values_date(tmp_path, window, set()) == '2026-07-03'


def test_no_date_holds_a_value(tmp_path):
    window = ('2026-07-01', '2026-07-22')
    fires_with_values(tmp_path, '2026-07-01', 30, source='bot_eod')

    assert study.most_values_date(tmp_path, window, set()) is None
    assert study.most_values_date(tmp_path / 'nowhere', window, set()) is None


def test_superseded_dates_reads_the_date_of_each_copy(tmp_path):
    folder = tmp_path / 'fulltape' / '_superseded'
    folder.mkdir(parents=True)
    for name in ('2026-09-12-abc123.parquet', '2026-09-12-def456.parquet', '2026-10-01-x.parquet', 'notes.txt'):
        (folder / name).write_bytes(b'x')
    con = duckdb.connect()
    try:
        got = study.superseded_dates(con, f'{tmp_path.as_posix()}/fulltape/_superseded/*')
        # No copy at all is normal.
        none = study.superseded_dates(con, f'{tmp_path.as_posix()}/elsewhere/_superseded/*')
    finally:
        con.close()

    assert got == {'2026-09-12', '2026-10-01'}
    assert none == set()


def test_stored_matches_a_value_within_a_hundredth_and_a_null_only_an_undefined_result():
    stored = pd.Series([1.0, 1.0, 1.0, np.nan, np.nan, 2.0])
    today = pd.Series([1.009, 1.011, np.nan, np.nan, 3.0, 2.0])

    got = study.stored_matches(stored, today)

    assert got.tolist() == [True, False, False, True, False, True]


# ══ The report ══════════════════════════════════════════════════════════════

# ── The refit and the list ──────────────────────────────────────────────────

AS_OF = pd.Timestamp('2026-12-09', tz=CT)


def aged_fires(rows: list[tuple[str, float, float | None]]) -> pd.DataFrame:
    """Fires as the refit reads them: (ticker, days before AS_OF, value)."""
    stamps = [AS_OF - pd.Timedelta(days=days) for _, days, _ in rows]
    return pd.DataFrame(
        {
            'underlying_symbol': pd.Series([t for t, _, _ in rows], dtype='str'),
            'trigger_time_ct': pd.Series(pd.to_datetime(stamps, utc=True)).astype(
                'datetime64[us, UTC]'
            ),
            'value': pd.Series([np.nan if v is None else v for _, _, v in rows], dtype='float64'),
        }
    )


def refit_world() -> tuple[pd.DataFrame, dict[str, tuple[int, int, int, int]]]:
    """Six tickers with hand-counted wins (a win is 50 or more) and the
    (n21, w21, n90, w90) each must come to."""
    rows: list[tuple[str, float, float | None]] = []
    # AAA: nine fires 1-9 days old (six wins), one exactly 21 days old (a win:
    # 50 itself counts); five older (two wins); one 22 days old (a win, so in the
    # 90-day window only); one 91 days old and one after as_of, both wins, in
    # neither.
    rows += [('AAA', d, 100.0 if d <= 6 else 20.0) for d in range(1, 10)]
    rows += [('AAA', 21, 50.0)]
    rows += [('AAA', d, v) for d, v in ((30, 100.0), (35, 100.0), (40, 10.0), (45, 10.0), (50, 10.0))]
    rows += [('AAA', 22, 100.0), ('AAA', 91, 100.0), ('AAA', -1, 100.0)]
    # BBB: ten fires 1-10 days old (three wins), one with no value (it fired,
    # it counts for nothing), one exactly 90 days old (a win, in the 90-day window).
    rows += [('BBB', d, 100.0 if d <= 3 else 0.0) for d in range(1, 11)]
    rows += [('BBB', 2, None), ('BBB', 90, 100.0)]
    # CCC: four wins in the last 21 days (under the floor of ten), then eight
    # fires 40-47 days old (four wins).
    rows += [('CCC', d, 100.0) for d in (2, 4, 6, 8)]
    rows += [('CCC', d, 100.0 if d <= 43 else 0.0) for d in range(40, 48)]
    # DDD: twelve fires, all wins.
    rows += [('DDD', d, 100.0) for d in range(1, 13)]
    # EEE: three wins, under the floor of ten in both windows.
    rows += [('EEE', d, 100.0) for d in (5, 6, 7)]
    # FFF: fired only outside the 90 days up to AS_OF.
    rows += [('FFF', 91, 100.0), ('FFF', -2, 100.0)]
    counts = {
        'AAA': (10, 7, 16, 10),
        'BBB': (10, 3, 11, 4),
        'CCC': (4, 4, 12, 8),
        'DDD': (12, 12, 12, 12),
        'EEE': (3, 3, 3, 3),
    }
    return aged_fires(rows), counts


def ranking_of(fires: pd.DataFrame, value: str, as_of: pd.Timestamp) -> dict[str, int]:
    """The quintile each ticker gets from the refit the report builds its lists
    with (refit_list), leaving out the tickers it gives no rating."""
    listed = study.refit_list(fires, value, as_of, {}, set())
    return {t: q for t, q in listed.items() if q is not None}


def test_refit_list_matches_the_production_refit():
    fires, counts = refit_world()

    got_counts = study.refit_counts(fires, 'value', AS_OF)

    assert got_counts.columns.tolist() == ['n21', 'w21', 'n90', 'w90']
    assert {t: tuple(int(v) for v in row) for t, row in got_counts.iterrows()} == counts
    # FFF has no fire in the window: it is not in the refit at all.
    assert 'FFF' not in got_counts.index

    blends = {
        t: enrich.inversion_blend(enrich.wilson_lcb(w21, n21), enrich.wilson_lcb(w90, n90))
        for t, (n21, w21, n90, w90) in counts.items()
    }
    expected = enrich.quintile_cuts(blends)
    assert set(expected) == {'AAA', 'BBB', 'CCC', 'DDD'}  # EEE is under the floor everywhere
    assert expected['DDD'] == 5  # twelve wins of twelve ranks on top
    assert ranking_of(fires, 'value', AS_OF) == expected
    # EEE fired, but under the floor of ten in both windows: listed, with no rating.
    assert study.refit_list(fires, 'value', AS_OF, {}, set())['EEE'] is None


def test_refit_list_wants_a_win_at_fifty_and_reads_the_value_it_is_given():
    fires = aged_fires([('AAA', d, 49.99) for d in range(1, 12)] + [('BBB', d, 50.0) for d in range(1, 12)])
    fires['other'] = np.where(fires['underlying_symbol'] == 'AAA', 100.0, 0.0)

    assert ranking_of(fires, 'value', AS_OF) == {'AAA': 1, 'BBB': 5}
    assert ranking_of(fires, 'other', AS_OF) == {'AAA': 5, 'BBB': 1}


def test_refit_list_of_nothing_is_empty():
    fires, _ = refit_world()

    assert ranking_of(fires.iloc[0:0], 'value', AS_OF) == {}
    assert study.refit_counts(fires.iloc[0:0], 'value', AS_OF).empty
    assert ranking_of(fires, 'value', AS_OF - pd.Timedelta(days=400)) == {}


def test_a_refit_as_of_an_earlier_day_reads_only_the_fires_before_it():
    fires, _ = refit_world()
    earlier = AS_OF - pd.Timedelta(days=10)

    counts = study.refit_counts(fires, 'value', earlier)

    # AAA's nine fires 1-9 days old and the one after AS_OF now lie after `earlier`
    # and are out. Left, by days before `earlier`: 11 (a win), 12 (a win), 20, 25
    # (wins), 30, 35, 40 (not), and 81 (a win, the old 91-day fire, now inside).
    assert [int(v) for v in counts.loc['AAA']] == [3, 3, 8, 5]
    # FFF's 91-day-old fire is 81 days before `earlier`: it has fired now.
    assert [int(v) for v in counts.loc['FFF']] == [0, 0, 1, 1]
    # DDD's fires were 1-12 days old: those 10, 11 and 12 days old are left (the
    # first is at `earlier` itself, and a fire at as_of is in the window).
    assert [int(v) for v in counts.loc['DDD']] == [3, 3, 3, 3]


@pytest.mark.parametrize(
    ('quintiles', 'ticker', 'rows', 'state'),
    [
        ({'AAA': 1}, 'AAA', {'AAA'}, 'hidden'),
        ({'AAA': 2}, 'AAA', {'AAA'}, 'hidden'),
        # No row: the refit never writes one, so the site has no rating to hide it by.
        ({'AAA': 1}, 'AAA', set(), 'shown (no row)'),
        ({}, 'AAA', set(), 'shown (no row)'),
        ({'AAA': 2}, 'AAA', {'BBB'}, 'shown (no row)'),
        ({'AAA': None}, 'AAA', {'AAA'}, 'shown (no rating)'),
        ({}, 'AAA', {'AAA'}, 'shown (no rating)'),
        ({'AAA': np.nan}, 'AAA', {'AAA'}, 'shown (no rating)'),
        ({'AAA': 3}, 'AAA', {'AAA'}, 'shown'),
        ({'AAA': 5}, 'AAA', {'AAA'}, 'shown'),
        ({'AAA': 4}, 'AAA', {'AAA', 'BBB'}, 'shown'),
    ],
)
def test_list_state(quintiles, ticker, rows, state):
    assert study.list_state(ticker, quintiles, rows) == state


def test_a_ticker_with_no_rating_or_no_row_is_never_in_the_hidden_set():
    quintiles = {'LOW': 1, 'LOW2': 2, 'MID': 3, 'BLANK': None, 'NOROW': 1}

    hidden = study.hidden_set(quintiles, rows={'LOW', 'LOW2', 'MID', 'BLANK'})

    assert hidden == {'LOW', 'LOW2'}


def test_a_refit_leaves_a_row_with_no_fire_at_its_frozen_quintile():
    fires, _ = refit_world()
    frozen = {'AAA': 5, 'BBB': 3, 'EEE': 4, 'GGG': 1, 'HHH': 2, 'III': None}
    rows = set(frozen)

    listed = study.refit_list(fires, 'value', AS_OF, frozen, rows)

    ranking = ranking_of(fires, 'value', AS_OF)
    # Rows that fired take the refit's answer, whatever they were.
    assert listed['AAA'] == ranking['AAA']
    assert listed['BBB'] == ranking['BBB']
    # EEE fired, but under the floor of ten in both windows: no rating, not its frozen 4.
    assert 'EEE' in listed and listed['EEE'] is None
    # Rows with no fire at all in the 90 days are left as they are.
    assert listed['GGG'] == 1
    assert listed['HHH'] == 2
    assert listed['III'] is None
    # Tickers with no row still take part in the ranking, and are named in it.
    assert listed['CCC'] == ranking['CCC']
    assert listed['DDD'] == ranking['DDD']
    # FFF has no row and no fire in the window: it is not listed.
    assert 'FFF' not in listed
    # A frozen quintile with no row behind it is not kept either.
    assert 'ZZZ' not in study.refit_list(fires, 'value', AS_OF, {**frozen, 'ZZZ': 1}, rows)
    # So the states read: frozen quintiles 1 and 2 stay hidden, no rating is shown.
    assert study.hidden_set(listed, rows) >= {'GGG', 'HHH'}
    assert study.list_state('EEE', listed, rows) == 'shown (no rating)'
    assert study.list_state('CCC', listed, rows) == 'shown (no row)'


def test_a_fire_with_no_value_still_counts_as_the_ticker_having_fired():
    # Four fires, none with a value: the row is refit to no rating, not left frozen.
    fires = aged_fires([('AAA', d, None) for d in range(1, 5)])

    listed = study.refit_list(fires, 'value', AS_OF, {'AAA': 1}, {'AAA'})

    assert listed == {'AAA': None}


# ── The feed's rows ─────────────────────────────────────────────────────────


def feed_fire(fire_id: int, *, ticker='TSLA', strike=400.0, side='C', expiry=DAY, entry=1.0,
              trigger=None, day=DAY) -> dict:
    return {
        'id': fire_id,
        'date': day,
        'underlying_symbol': ticker,
        'strike': strike,
        'option_type': side,
        'expiry': expiry,
        'entry_price': entry,
        'trigger_time_ct': trigger or ct(day, 10, 0),
    }


def test_feed_rows():
    fires = pd.DataFrame(
        [
            # Two fires of one contract and date: the later one is the row.
            feed_fire(1, trigger=ct(DAY, 10, 0)),
            feed_fire(2, trigger=ct(DAY, 11, 0)),
            # The same contract on another date is its own row.
            feed_fire(3, day='2026-05-21', expiry=DAY, trigger=ct('2026-05-21', 10, 0)),
            # Another strike, side, expiry and ticker are each another contract.
            feed_fire(4, strike=405.0),
            feed_fire(5, side='P'),
            feed_fire(6, expiry='2026-05-22'),
            feed_fire(7, ticker='NVDA'),
            # An entry of 0.09 is under the feed's floor and is gone; 0.10 stays.
            feed_fire(8, ticker='AAPL', entry=0.09),
            feed_fire(9, ticker='SPY', entry=0.10),
            # The floor comes first: the later fire is under it, so the earlier one is the row.
            feed_fire(10, ticker='QQQ', entry=0.50, trigger=ct(DAY, 10, 0)),
            feed_fire(11, ticker='QQQ', entry=0.09, trigger=ct(DAY, 11, 0)),
            # Two fires at one instant: the larger id is the later.
            feed_fire(12, ticker='IWM', trigger=ct(DAY, 10, 0)),
            feed_fire(13, ticker='IWM', trigger=ct(DAY, 10, 0)),
            # The later trigger wins over the larger id.
            feed_fire(14, ticker='XLF', trigger=ct(DAY, 11, 0)),
            feed_fire(15, ticker='XLF', trigger=ct(DAY, 10, 0)),
        ]
    )

    got = study.feed_rows(fires)

    assert got['id'].tolist() == [2, 3, 4, 5, 6, 7, 9, 10, 13, 14]
    assert got.index.tolist() == list(range(10))


def test_feed_rows_of_nothing_is_empty():
    assert study.feed_rows(pd.DataFrame([feed_fire(1)]).iloc[0:0]).empty


# ── Does hiding help? ───────────────────────────────────────────────────────


def entries_of(rows: list[tuple[str, str, float | None]]) -> pd.DataFrame:
    """(date, ticker, value) first entries, as the hiding test reads them."""
    return pd.DataFrame(
        {
            'date': pd.Series([r[0] for r in rows], dtype='str'),
            'underlying_symbol': pd.Series([r[1] for r in rows], dtype='str'),
            'pct': pd.Series([np.nan if r[2] is None else r[2] for r in rows], dtype='float64'),
        }
    )


def t_interval(diffs: list[float]) -> tuple[float, float, float]:
    """The textbook 95% t-interval of a mean (scipy's own), for the oracle."""
    from scipy import stats

    mean = float(np.mean(diffs))
    low, high = stats.t.interval(0.95, len(diffs) - 1, loc=mean, scale=stats.sem(diffs))
    return mean, float(low), float(high)


def test_hiding_test_gives_each_month_start_a_row_and_a_pooled_row():
    # Three month starts, three days each. H1 and H2 are hidden; S1 is shown; N1
    # has no rating, so it is in nobody's hidden set and is shown.
    hidden = {'2026-07-01': {'H1', 'H2'}, '2026-08-01': {'H1'}, '2026-09-01': {'H2'}}
    entries = entries_of(
        [
            # July: day diffs -35, -30, -20.
            ('2026-07-01', 'H1', -10.0), ('2026-07-01', 'H2', -30.0),
            ('2026-07-01', 'S1', 10.0), ('2026-07-01', 'N1', 20.0),
            ('2026-07-02', 'H2', -20.0), ('2026-07-02', 'S1', 10.0),
            ('2026-07-03', 'H1', 0.0),
            ('2026-07-03', 'S1', 20.0), ('2026-07-03', 'N1', 20.0), ('2026-07-03', 'S1', 20.0),
            # Left out of July: a day with only hidden entries, a day with only shown
            # ones, an entry with no value, and days outside 07-01..07-21.
            ('2026-07-04', 'H1', -50.0),
            ('2026-07-05', 'S1', 50.0),
            ('2026-07-06', 'H1', None), ('2026-07-06', 'S1', 5.0),
            ('2026-06-30', 'H1', -99.0), ('2026-06-30', 'S1', 99.0),
            ('2026-07-22', 'H1', -99.0), ('2026-07-22', 'S1', 99.0),
            # August: H1 hidden. Day diffs +10 and +30.
            ('2026-08-01', 'H1', 10.0), ('2026-08-01', 'S1', 0.0),
            ('2026-08-02', 'H1', 40.0), ('2026-08-02', 'N1', 10.0),
            # September: one day.
            ('2026-09-01', 'H2', -5.0), ('2026-09-01', 'S1', 5.0),
        ]
    )

    got = study.hiding_test(entries, hidden)

    assert got.columns.tolist() == [
        'month_start', 'days', 'hidden_mean', 'shown_mean', 'diff', 'low', 'high', 'verdict',
    ]
    assert got['month_start'].tolist() == ['2026-07-01', '2026-08-01', '2026-09-01', 'pooled']
    july, august, september, pooled = (got.iloc[i] for i in range(4))

    assert july['days'] == 3
    assert july['hidden_mean'] == pytest.approx(np.mean([-20.0, -20.0, 0.0]))
    assert july['shown_mean'] == pytest.approx(np.mean([15.0, 10.0, 20.0]))
    mean, low, high = t_interval([-35.0, -30.0, -20.0])
    assert july['diff'] == pytest.approx(mean)
    assert (july['low'], july['high']) == pytest.approx((low, high))
    assert august['days'] == 2
    assert august['diff'] == pytest.approx(20.0)
    mean, low, high = t_interval([10.0, 30.0])
    assert (august['low'], august['high']) == pytest.approx((low, high))
    # One differing day: a mean, and no interval.
    assert september['days'] == 1
    assert september['diff'] == pytest.approx(-10.0)
    assert np.isnan(september['low']) and np.isnan(september['high'])
    # The pooled row holds every differing day of every month: six days.
    assert pooled['days'] == 6
    day_diffs = [-35.0, -30.0, -20.0, 10.0, 30.0, -10.0]
    mean, low, high = t_interval(day_diffs)
    assert pooled['diff'] == pytest.approx(mean)
    assert (pooled['low'], pooled['high']) == pytest.approx((low, high))
    assert pooled['hidden_mean'] - pooled['shown_mean'] == pytest.approx(pooled['diff'])
    # The verdict is the pooled row's only.
    assert pooled['verdict'] == "can't tell"
    assert got['verdict'].iloc[:3].isna().all() or (got['verdict'].iloc[:3] == '').all()


def months_of(day_diffs: list[float]) -> tuple[pd.DataFrame, dict[str, set[str]]]:
    """One month start, one day per value: H hidden at 0, S shown at -value
    (so the day's hidden-minus-shown is the value)."""
    rows = []
    for i, diff in enumerate(day_diffs):
        day = f'2026-10-{i + 1:02d}'
        rows += [(day, 'H', 0.0), (day, 'S', -diff)]
    return entries_of(rows), {'2026-10-01': {'H'}}


@pytest.mark.parametrize(
    ('day_diffs', 'verdict'),
    [
        ([-30.0, -28.0, -33.0, -31.0, -29.0, -32.0], 'hiding helps'),  # all below zero: top < 0
        ([4.0, 9.0, 6.0, 11.0, 5.0, 8.0], 'no'),  # hidden does better
        ([-12.0, 9.0, -4.0, 6.0, -10.0, 3.0], "can't tell"),  # mean below zero, interval spans it
    ],
)
def test_hiding_test_verdicts(day_diffs, verdict):
    entries, hidden = months_of(day_diffs)

    got = study.hiding_test(entries, hidden)

    pooled = got.iloc[-1]
    mean, low, high = t_interval(day_diffs)
    assert (pooled['diff'], pooled['low'], pooled['high']) == pytest.approx((mean, low, high))
    assert pooled['verdict'] == verdict
    if verdict == 'hiding helps':
        assert high < 0
    elif verdict == 'no':
        assert mean >= 0
    else:
        assert mean < 0 < high


def test_hiding_test_says_no_when_the_mean_difference_is_exactly_zero():
    entries, hidden = months_of([5.0, -5.0, 5.0, -5.0])

    pooled = study.hiding_test(entries, hidden).iloc[-1]

    assert pooled['diff'] == pytest.approx(0.0)
    assert pooled['verdict'] == 'no'


@pytest.mark.parametrize(
    'day_diffs', [[], [-8.0], [8.0]], ids=['no_day', 'one_day', 'one_day_the_other_way']
)
def test_hiding_test_without_two_differing_days_has_no_interval(day_diffs):
    entries, hidden = months_of(day_diffs) if day_diffs else (entries_of([]), {'2026-10-01': {'H'}})

    pooled = study.hiding_test(entries, hidden).iloc[-1]

    assert pooled['days'] == len(day_diffs)
    assert np.isnan(pooled['low']) and np.isnan(pooled['high'])
    assert pooled['verdict'] == "can't tell"
    if day_diffs:
        assert pooled['diff'] == pytest.approx(day_diffs[0])
    else:
        assert np.isnan(pooled['diff'])


def test_hiding_test_with_no_month_start_still_gives_a_pooled_row():
    got = study.hiding_test(entries_of([('2026-10-01', 'H', 1.0)]), {})

    assert got['month_start'].tolist() == ['pooled']
    assert got.iloc[0]['verdict'] == "can't tell"


def test_days_with_identical_differences_have_a_zero_width_interval():
    entries, hidden = months_of([-5.0, -5.0, -5.0])

    pooled = study.hiding_test(entries, hidden).iloc[-1]

    assert (pooled['low'], pooled['high']) == pytest.approx((-5.0, -5.0))
    assert pooled['verdict'] == 'hiding helps'


def test_hiding_test_counts_a_ticker_with_no_rating_as_shown():
    # N has no rating (and so is not in the hidden set); it is the whole shown side.
    entries = entries_of(
        [(f'2026-10-0{d}', 'H', -10.0) for d in range(1, 4)]
        + [(f'2026-10-0{d}', 'N', 10.0) for d in range(1, 4)]
    )
    quintiles = {'H': 1, 'N': None}

    hidden = {'2026-10-01': study.hidden_set(quintiles, rows={'H', 'N'})}
    got = study.hiding_test(entries, hidden)

    assert got.iloc[-1]['days'] == 3
    assert got.iloc[-1]['diff'] == pytest.approx(-20.0)


def month_days(first: str, count: int) -> list[str]:
    start = date.fromisoformat(first)
    return [(start + timedelta(days=i)).isoformat() for i in range(count)]


def test_month_start_is_skipped_under_30_sessions():
    live = month_days('2026-04-02', 30)  # 04-02 .. 05-01, all inside the 90 days before 07-01

    assert study.skip_reason('2026-07-01', live + ['2026-07-02']) is None
    reason = study.skip_reason('2026-07-01', live[:29] + ['2026-07-02'])
    assert reason is not None
    assert reason.startswith('skipped')
    assert '29' in reason and '30' in reason


def test_month_start_counts_only_the_ninety_days_before_it():
    after = ['2026-07-02']
    inside = month_days('2026-04-02', 29)  # the 90 days before 07-01 start on 04-02
    outside = ['2026-04-01', '2026-07-01', '2026-07-05']  # a day too early; the start itself; after it

    assert study.skip_reason('2026-07-01', inside + outside + after) is not None
    assert study.skip_reason('2026-07-01', inside + ['2026-04-02'] + after) is not None  # one day twice
    assert study.skip_reason('2026-07-01', inside + ['2026-06-30'] + after) is None  # the day before counts


def test_month_start_is_skipped_without_live_fires_in_the_21_days_after_it():
    live = month_days('2026-04-02', 40)

    reason = study.skip_reason('2026-07-01', live)
    assert reason is not None and reason.startswith('skipped') and '21' in reason
    # 07-21 is the last day of the 21 (07-01 .. 07-21); 07-22 is outside.
    assert study.skip_reason('2026-07-01', [*live, '2026-07-21']) is None
    assert study.skip_reason('2026-07-01', [*live, '2026-07-22']) is not None
    assert study.skip_reason('2026-07-01', [*live, '2026-07-01']) is None


# ── A sale at the bid, from a signal the flow did not give ──────────────────


def hand_inputs(
    quotes: list[tuple[datetime, float, float]], *, entry_price: float = 0.8, fire_id: int = 1
) -> study.FireInputs:
    """A fire with these (time, bid, ask) quotes; the trigger is 10:00 CT and
    the entry a second later. Its flow is never read by the sale."""
    trigger = ct(DAY, 10, 0)
    at = np.array([study._naive_utc(t) for t, _, _ in quotes], dtype='datetime64[us]')
    return study.FireInputs(
        id=fire_id,
        date=DAY,
        quotes=enrich.Quotes(
            at, np.array([b for _, b, _ in quotes]), np.array([a for _, _, a in quotes])
        ),
        minute0=trigger,
        cum=np.zeros(3),
        trigger_ts=trigger,
        entry_ts=trigger + timedelta(seconds=1),
        entry_price=entry_price,
        inserted_at=trigger + timedelta(seconds=5),
    )


QUOTES_AROUND_13_06 = [
    (ct(DAY, 10, 0, 30), 0.8, 0.9),
    (ct(DAY, 13, 5, 50), 0.9, 1.0),
    (ct(DAY, 13, 6, 20), 1.0, 1.4),  # the mid is 1.2
    (ct(DAY, 13, 8, 0), 1.1, 1.2),
    (ct(DAY, 14, 58, 0), 0.5, 0.6),
]


def test_todays_exit_at_the_bid():
    f = hand_inputs(QUOTES_AROUND_13_06)  # entered at 0.80

    sale = study.sale_at_old_exit(f, 'inversion', ct(DAY, 13, 6, 0))

    # The first quote at or after 13:06 is 13:06:20, and its bid is 1.00, a +25%
    # sale; the mid of that quote (1.20) would have said +50%.
    assert sale.status == 'sold'
    assert sale.exit_ts == ct(DAY, 13, 6, 20)
    assert sale.pct == pytest.approx(25.0)
    assert sale.signal_ts == ct(DAY, 13, 6, 0)


def test_todays_exit_waits_for_a_bid_above_zero():
    quotes = [
        (ct(DAY, 10, 0, 30), 0.8, 0.9),
        (ct(DAY, 13, 6, 20), 0.0, 0.05),  # a zero bid can't be sold into
        (ct(DAY, 13, 7, 0), 0.0, 0.05),
        (ct(DAY, 13, 9, 0), 0.04, 0.05),
        (ct(DAY, 14, 58, 0), 0.5, 0.6),
    ]

    sale = study.sale_at_old_exit(hand_inputs(quotes), 'inversion', ct(DAY, 13, 6, 0))

    assert (sale.status, sale.exit_ts) == ('sold', ct(DAY, 13, 9, 0))
    assert sale.pct == pytest.approx((0.04 - 0.8) / 0.8 * 100)


@pytest.mark.parametrize(
    'status',
    [
        'eod_no_inversion_found',
        'eod_no_inversion_window',
        'inversion_eod_fallback',
        'flat_flow_no_peak',
        'no_flow_peak_detected',
        'insufficient_flow_data',
        'no_post_trigger_prices',
    ],
)
def test_any_old_status_but_inversion_holds_to_the_close(status):
    f = hand_inputs(QUOTES_AROUND_13_06)

    # Even when the old rule names an exit time (an eod fallback does), it is not used.
    sale = study.sale_at_old_exit(f, status, ct(DAY, 13, 6, 0))

    assert sale.status == 'held_no_signal'
    assert sale.exit_ts == ct(DAY, 14, 58, 0)
    assert sale.pct == pytest.approx((0.5 - 0.8) / 0.8 * 100)


def test_an_old_exit_before_the_entry_sells_no_earlier_than_the_entry():
    quotes = [
        (ct(DAY, 9, 59, 30), 5.0, 5.1),  # before the entry at 10:00:01: never sold into
        (ct(DAY, 10, 0, 30), 0.9, 1.0),
        (ct(DAY, 14, 58, 0), 0.5, 0.6),
    ]

    sale = study.sale_at_old_exit(hand_inputs(quotes), 'inversion', ct(DAY, 9, 59, 0))

    assert (sale.status, sale.exit_ts) == ('sold', ct(DAY, 10, 0, 30))
    assert sale.pct == pytest.approx((0.9 - 0.8) / 0.8 * 100)


def test_an_old_exit_with_no_later_quote_holds_at_the_last_bid():
    f = hand_inputs(QUOTES_AROUND_13_06)

    sale = study.sale_at_old_exit(f, 'inversion', ct(DAY, 14, 59, 0))

    assert sale.status == 'held_no_quote'
    assert sale.signal_ts == ct(DAY, 14, 59, 0)
    assert sale.pct == pytest.approx((0.5 - 0.8) / 0.8 * 100)
    assert sale.exit_ts == ct(DAY, 14, 58, 0)


def test_a_sale_has_no_value_without_a_quote_from_the_entry_to_the_close():
    before_the_entry = [(ct(DAY, 9, 59, 0), 0.8, 0.9)]
    after_the_close = [(ct(DAY, 15, 0, 1), 0.8, 0.9)]

    for quotes in (before_the_entry, after_the_close):
        sale = study.sell_from(hand_inputs(quotes), ct(DAY, 11, 0, 0))
        assert (sale.pct, sale.exit_ts, sale.status) == (None, None, 'no_usable_quote')


def test_a_quote_at_the_close_itself_is_usable_and_one_after_it_is_not():
    quotes = [
        (ct(DAY, 10, 0, 30), 0.8, 0.9),
        (ct(DAY, 15, 0, 0), 0.4, 0.5),
        (ct(DAY, 15, 0, 1), 0.9, 1.0),
    ]

    sale = study.sell_from(hand_inputs(quotes), None)

    assert sale.exit_ts == ct(DAY, 15, 0, 0)
    assert sale.pct == pytest.approx((0.4 - 0.8) / 0.8 * 100)


def test_holding_to_the_close_at_a_zero_bid_is_a_total_loss():
    quotes = [(ct(DAY, 10, 0, 30), 0.8, 0.9), (ct(DAY, 14, 58, 0), 0.0, 0.05)]

    sale = study.sell_from(hand_inputs(quotes), None)

    assert (sale.status, sale.pct) == ('held_no_signal', -100.0)


def test_a_sale_after_thirty_minutes_starts_at_the_entry_plus_thirty():
    f = hand_inputs(
        [
            (ct(DAY, 10, 20, 0), 0.7, 0.8),
            (ct(DAY, 10, 30, 0), 0.9, 1.0),  # 29:59 after the entry at 10:00:01: too early
            (ct(DAY, 10, 30, 1), 1.2, 1.3),  # exactly 30 minutes after
            (ct(DAY, 11, 0, 0), 1.0, 1.1),
        ]
    )

    sale = study.sell_from(f, f.entry_ts + timedelta(minutes=study.AFTER_MINUTES))

    assert study.AFTER_MINUTES == 30
    assert (sale.status, sale.exit_ts) == ('sold', ct(DAY, 10, 30, 1))
    assert sale.pct == pytest.approx((1.2 - 0.8) / 0.8 * 100)


def test_a_sale_signalled_after_the_close_holds_to_it_and_is_no_signal():
    f = hand_inputs(QUOTES_AROUND_13_06)

    sale = study.sell_from(f, ct(DAY, 15, 0, 1))

    assert sale.status == 'held_no_signal'  # there is no minute to sell in
    assert sale.signal_ts is None
    assert sale.pct == pytest.approx((0.5 - 0.8) / 0.8 * 100)


def test_sell_from_is_the_rules_own_sale_for_the_same_signal(tmp_path):
    written = random_day(
        DAY, seed=3, n_fires=14, tickers=('TSLA', 'NVDA', 'AAPL'), rising=('AAPL',)
    )
    write_day(tmp_path, DAY, written)
    inputs, _ = study.prepare_day(tmp_path, DAY, written.fires)

    seen = set()
    for settings in (THE_DEFAULTS, A_WIDE_ONE, A_STRICT_ONE):
        priced = study.price(inputs, settings)
        for f, row in zip(inputs, priced.itertuples(), strict=True):
            signal = None if pd.isna(row.signal_ts) else row.signal_ts.to_pydatetime()
            got = study.sell_from(f, signal)
            seen.add(row.status)
            assert got.status == row.status
            assert same_instant(row.exit_ts, got.exit_ts)
            assert (np.isnan(row.pct) and got.pct is None) or got.pct == row.pct
    assert {'sold', 'held_no_signal'} <= seen


# ── The per-fire file and the days that would lose values ───────────────────


def small_priced_day(tmp_path) -> SimpleNamespace:
    """The day of test_prepare_day_names_what_it_leaves_out, priced."""
    flow_rows = [('TSLA', 'C', ct(DAY, 10, 1) + timedelta(minutes=i), 100.0) for i in range(30)]
    written = small_day(
        [
            fire_row(1, chain='PRICED'),
            fire_row(2, chain='NOT-IN-THE-TAPE'),
            fire_row(3, chain='ZERO-ENTRY', entry_price=0.0),
            fire_row(4, chain='NO-PUT-FLOW', side='P'),
            fire_row(5, chain='PRICED', trigger=ct(DAY, 10, 5)),
        ],
        flow_rows,
        ['PRICED', 'ZERO-ENTRY', 'NO-PUT-FLOW'],
    )
    write_day(tmp_path, DAY, written)
    inputs, left_out = study.prepare_day(tmp_path, DAY, written.fires)
    return SimpleNamespace(
        fires=written.fires, left_out=left_out, priced=study.price(inputs, THE_DEFAULTS)
    )


def test_per_fire_has_every_fire(tmp_path):
    day = small_priced_day(tmp_path)

    got = study.per_fire_frame(day.fires, day.priced, day.left_out)

    assert got.columns.tolist() == ['id', 'pct', 'status', 'signal_ts', 'exit_ts']
    assert got['id'].tolist() == [1, 2, 3, 4, 5]
    assert got['status'].tolist() == [
        'held_no_signal', 'no_chain', 'bad_entry', 'input_missing', 'held_no_signal'
    ]
    # The ones the rule never saw have their reason and no value, and no times.
    left = got[got['id'].isin([2, 3, 4])]
    assert left['pct'].isna().all()
    assert left['signal_ts'].isna().all() and left['exit_ts'].isna().all()
    assert got.loc[got['id'] == 1, 'pct'].notna().all()
    assert str(got['signal_ts'].dtype) == 'datetime64[us, UTC]'
    assert str(got['exit_ts'].dtype) == 'datetime64[us, UTC]'
    assert got['pct'].dtype == 'float64' and got['id'].dtype == 'int64'


def test_per_fire_keeps_the_order_of_the_fires_file(tmp_path):
    day = small_priced_day(tmp_path)
    shuffled = day.fires.iloc[[4, 1, 0, 3, 2]].reset_index(drop=True)

    got = study.per_fire_frame(shuffled, day.priced, day.left_out)

    assert got['id'].tolist() == [5, 2, 1, 4, 3]


def test_per_fire_of_a_day_with_no_fires_is_an_empty_frame_with_the_columns():
    empty = fires_frame([fire_row(1)]).iloc[0:0]

    got = study.per_fire_frame(empty, study.price([], THE_DEFAULTS), {})

    assert got.columns.tolist() == ['id', 'pct', 'status', 'signal_ts', 'exit_ts']
    assert got.empty


def test_per_fire_refuses_a_fire_nobody_accounted_for(tmp_path):
    day = small_priced_day(tmp_path)
    left_out = {k: v for k, v in day.left_out.items() if k != 2}  # fire 2 vanishes

    with pytest.raises(ValueError, match='2'):
        study.per_fire_frame(day.fires, day.priced, left_out)


def held_and_statuses(*groups: tuple[int, str, bool]) -> tuple[pd.Series, pd.Series]:
    """(count, status, holds a stored value) groups as the day's two columns."""
    stored, status = [], []
    for count, name, holds in groups:
        stored += [12.5 if holds else np.nan] * count
        status += [name] * count
    return pd.Series(stored, dtype='float64'), pd.Series(status, dtype='str')


def test_days_that_would_lose_values():
    refused = held_and_statuses((94, 'sold', True), (6, 'no_chain', True))
    allowed = held_and_statuses((95, 'sold', True), (5, 'no_usable_quote', True))

    assert study.blanking(*refused) == (100, 6)
    assert study.blanking(*allowed) == (100, 5)
    assert study.is_refused(100, 6) is True
    assert study.is_refused(100, 5) is False  # exactly 5% is allowed
    assert study.is_refused(0, 0) is False
    assert study.is_refused(3, 1) is True  # a third of three


# (fires holding a value, fires that would lose it): both sides of 5%, and
# sizes where `held * 0.05` is not exact in floating point, an empty day, and
# a count under the lost (read as all lost, the guard's clamp).
SHARE_CASES = [
    (100, 4), (100, 5), (100, 6), (20, 1), (19, 1), (60, 3), (140, 7), (141, 7),
    (3, 1), (1, 1), (0, 0), (0, 2), (1, 3),
]


@pytest.mark.parametrize(('held', 'lost'), SHARE_CASES)
def test_the_study_refuses_exactly_the_days_the_guard_refuses(held, lost):
    # The real guard against the report's column, on the same counts: the
    # column cannot say 'refused' for a day production lets through, or the
    # reverse. Its count query is stubbed to answer `held`.
    conn = mock.MagicMock()
    conn.cursor.return_value.fetchone.return_value = (held,)
    try:
        with redirect_stdout(io.StringIO()):
            enrich.refuse_if_values_lost(conn, '2026-07-22', lost, dry_run=False)
        raised = False
    except enrich.LostValuesError:
        raised = True

    assert study.is_refused(held, lost) is raised


def test_the_refusal_follows_the_guards_share_not_a_copy(monkeypatch):
    # A changed MAX_LOST_VALUE_SHARE moves the report's column with the guard.
    assert study.is_refused(100, 10) is True
    monkeypatch.setattr(enrich, 'MAX_LOST_VALUE_SHARE', 0.25)
    assert study.is_refused(100, 10) is False
    assert study.is_refused(100, 26) is True


def test_a_blanked_fire_is_one_of_the_three_undefined_statuses():
    stored, status = held_and_statuses(
        (10, 'sold', True), (1, 'no_chain', True), (2, 'bad_entry', True),
        (3, 'no_usable_quote', True), (4, 'held_no_quote', True), (5, 'held_no_signal', True),
    )

    assert study.blanking(stored, status) == (25, 6)


def test_an_input_missing_fire_counts_as_kept():
    # It keeps its old value and version: the pass leaves it be.
    stored, status = held_and_statuses((90, 'sold', True), (10, 'input_missing', True), (5, 'no_chain', True))

    assert study.blanking(stored, status) == (105, 5)
    assert study.is_refused(*study.blanking(stored, status)) is False


def test_a_fire_with_no_value_now_is_not_counted_either_way():
    stored, status = held_and_statuses((50, 'sold', True), (30, 'no_chain', False), (40, 'sold', False))

    assert study.blanking(stored, status) == (50, 0)


# ── The numbers ─────────────────────────────────────────────────────────────

ALL_METHODS = (
    'chosen', 'defaults', 'stored', 'old_exit', 'hold', 'after_30', 'chosen_ask', 'defaults_ask'
)
COMMON_SIX = ('chosen', 'defaults', 'stored', 'old_exit', 'hold', 'after_30')


def wide_frame(entries: list[dict]) -> pd.DataFrame:
    """The numbers' input: a row an entry, and for each method its value, its
    status and its minutes held. An entry gives each method a value (`pct`) and
    may override one (`stored=None` for no value, `chosen_status='sold'`...)."""
    rows = []
    for i, entry in enumerate(entries, start=1):
        row = {'id': entry.get('id', i), 'date': entry['date']}
        for name in ALL_METHODS:
            pct = entry.get(name, entry['pct'])
            row[f'{name}_pct'] = np.nan if pct is None else pct
            row[f'{name}_status'] = entry.get(f'{name}_status', 'sold')
            row[f'{name}_min'] = entry.get(f'{name}_min', entry.get('minutes', 10.0))
        rows.append(row)
    frame = pd.DataFrame(rows)
    return frame.astype({c: 'float64' for c in frame if c.endswith(('_pct', '_min'))})


def test_numbers_rows_say_what_each_column_counts():
    wide = wide_frame(
        [
            {'date': '2026-09-08', 'pct': 10.0, 'minutes': 30.0},
            {'date': '2026-09-08', 'pct': -20.0, 'minutes': 40.0},
            {'date': '2026-09-08', 'pct': 60.0, 'minutes': 90.0, 'chosen_status': 'held_no_quote'},
            {'date': '2026-09-09', 'pct': 80.0, 'minutes': 20.0},
            {'date': '2026-09-09', 'pct': 0.0, 'minutes': 200.0, 'chosen_status': 'held_no_signal'},
            {'date': '2026-09-09', 'pct': -50.0, 'minutes': 15.0},
        ]
    )

    got = study.numbers_rows(wide, ['chosen']).iloc[0]

    assert got['entries'] == 6
    assert got['mean'] == pytest.approx(80 / 6)
    assert got['median'] == pytest.approx(5.0)
    assert got['win_share'] == pytest.approx(2 / 6)  # 60 and 80; 50 itself would count
    assert got['minutes'] == pytest.approx(35.0)  # the median of 15 20 30 40 90 200
    # Signals are the sold and the held-for-want-of-a-quote: 5; one found no later quote.
    assert got['no_quote_share'] == pytest.approx(1 / 5)
    day_means = [(10 - 20 + 60) / 3, (80 + 0 - 50) / 3]
    assert got['day_score'] == pytest.approx(np.mean(day_means) / np.std(day_means, ddof=1))
    assert got['days'] == 2


def test_the_win_share_counts_fifty_itself():
    wide = wide_frame([{'date': '2026-09-08', 'pct': 50.0}, {'date': '2026-09-08', 'pct': 49.99}])

    assert study.numbers_rows(wide, ['chosen']).iloc[0]['win_share'] == pytest.approx(0.5)


def test_methods_without_signals_or_exit_times_leave_those_cells_blank():
    wide = wide_frame([{'date': '2026-09-08', 'pct': 10.0}, {'date': '2026-09-09', 'pct': 20.0}])
    wide['chosen_ask_min'] = np.nan  # the ask lines know no sale time

    got = study.numbers_rows(wide, ['stored', 'hold', 'chosen_ask', 'after_30']).set_index('method')

    assert np.isnan(got.loc['stored', 'no_quote_share'])
    assert np.isnan(got.loc['hold', 'no_quote_share'])
    assert not np.isnan(got.loc['chosen_ask', 'no_quote_share'])
    assert np.isnan(got.loc['chosen_ask', 'minutes'])
    assert got.loc['after_30', 'minutes'] == pytest.approx(10.0)


def test_numbers_rows_pass_over_an_entry_a_method_gives_no_value():
    wide = wide_frame(
        [
            {'date': '2026-09-08', 'pct': 10.0},
            {'date': '2026-09-08', 'pct': 30.0, 'stored': None},
            {'date': '2026-09-09', 'pct': 20.0},
        ]
    )

    rows = study.numbers_rows(wide, ['chosen', 'stored']).set_index('method')

    assert rows.loc['chosen', 'entries'] == 3
    assert rows.loc['stored', 'entries'] == 2
    assert rows.loc['stored', 'mean'] == pytest.approx(15.0)


def test_numbers_rows_of_a_method_that_prices_nothing_are_blank():
    wide = wide_frame([{'date': '2026-09-08', 'pct': None}])

    got = study.numbers_rows(wide, ['chosen']).iloc[0]

    assert got['entries'] == 0
    assert np.isnan(got['mean']) and np.isnan(got['median']) and np.isnan(got['win_share'])
    assert np.isnan(got['day_score'])


def test_common_block_uses_the_same_fires():
    wide = wide_frame(
        [
            {'date': '2026-09-08', 'pct': 10.0},
            {'date': '2026-09-08', 'pct': 30.0, 'stored': None},  # the old rule gave it nothing
            {'date': '2026-09-09', 'pct': 20.0},
            {'date': '2026-09-09', 'pct': 40.0, 'hold': None},
            {'date': '2026-09-09', 'pct': 50.0, 'chosen_ask': None},  # the ask lines do not choose
        ]
    )

    common = study.common_entries(wide)
    first = study.numbers_rows(wide, COMMON_SIX).set_index('method')
    second = study.numbers_rows(common, COMMON_SIX).set_index('method')

    assert common['id'].tolist() == [1, 3, 5]
    # The entry with no stored value is in the first block (for the rules that price it) ...
    assert first.loc['chosen', 'entries'] == 5
    assert first.loc['stored', 'entries'] == 4
    # ... and not in the second, where every method counts the same three.
    assert set(second['entries']) == {3}
    assert second.loc['chosen', 'mean'] == pytest.approx(np.mean([10.0, 20.0, 50.0]))


def test_common_entries_of_nothing_in_common_is_empty():
    wide = wide_frame([{'date': '2026-09-08', 'pct': 5.0, 'stored': None}])

    assert study.common_entries(wide).empty
    assert study.numbers_rows(study.common_entries(wide), COMMON_SIX)['entries'].tolist() == [0] * 6


# ── The report's constants ──────────────────────────────────────────────────


def test_the_report_constants():
    assert study.AS_OF == pd.Timestamp('2026-12-09 00:00', tz=CT)
    assert study.MONTH_STARTS == (
        '2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01'
    )
    assert study.FEED_SESSIONS == 20
    assert study.HIDING_MIN_SESSIONS == 30
    assert (study.HIDING_BEFORE_DAYS, study.HIDING_AFTER_DAYS) == (90, 21)
    assert study.AFTER_MINUTES == 30
    # The refusal share and the version the recompute writes are the enrich
    # script's, not copies: the study has no constant of its own to drift.
    assert not hasattr(study, 'MAX_BLANKED_SHARE')
    assert not hasattr(study, 'RECOMPUTE_VERSION')


def test_the_ask_prices_cover_the_ninety_days_the_list_reads():
    # The at-the-ask values are priced for the confirm window's days only, and
    # the list built from them reads the 90 days before AS_OF.
    ninety_days_before = study.AS_OF - pd.Timedelta(days=90)

    assert ninety_days_before >= pd.Timestamp(study.CONFIRM[0], tz=CT)
    assert study.AS_OF.date() > date.fromisoformat(study.STUDY_TO)


def test_the_feeds_entry_floor_is_the_feeds_own():
    constants = (Path(__file__).resolve().parent.parent / 'api' / '_lib' / 'constants.ts').read_text(
        encoding='utf-8'
    )

    assert f'export const MIN_ALERT_ENTRY_PRICE = {study.MIN_ALERT_ENTRY_PRICE:g};' in constants


# ── A day of the report, against an oracle ──────────────────────────────────


def entry_oracle(written, row) -> dict[str, tuple[float | None, datetime | None]]:
    """What one first entry earns each way, from the written prints alone
    (the bid column), by the spec's words: the bid of the first quote at or
    after the signal with a bid above zero; else the last bid up to 15:00 CT."""
    prints = written.prints[written.prints['option_chain_id'] == row.option_chain_id]
    times = [t.to_pydatetime() for t in prints['executed_at']]
    bids = prints['nbbo_bid'].tolist()
    entry_ts = row.entry_time_ct.to_pydatetime()
    eod = enrich.eod_ct_for_trigger(row.trigger_time_ct.to_pydatetime())
    held = [(t, b) for t, b in zip(times, bids, strict=True) if entry_ts <= t <= eod]

    def sale(signal: datetime | None) -> tuple[float | None, datetime | None]:
        if not held:
            return None, None
        if signal is not None and signal <= eod:
            for t, b in held:
                if t >= signal and b > 0:
                    return (b - row.entry_price) / row.entry_price * 100.0, t
        t, b = held[-1]
        return (b - row.entry_price) / row.entry_price * 100.0, t

    minutes = study.resample_minute_mid(prints)
    flow = written.flows[(row.underlying_symbol, row.option_type)]
    _, exit_ts, status = study.simulate_flow_inversion(
        minutes, flow, row.entry_price, row.trigger_time_ct.to_pydatetime()
    )
    return {
        'old_exit': sale(exit_ts if status == 'inversion' else None),
        'hold': sale(None),
        'after_30': sale(entry_ts + timedelta(minutes=30)),
        # The stored value is the column as it stands; its minutes run to the old
        # rule's exit minute, whatever the old rule's status.
        'stored': (row.realized_flow_inversion_pct, exit_ts),
    }


def test_a_window_day_prices_every_entry_each_way(tmp_path):
    written = random_day(
        DAY, seed=3, n_fires=14, tickers=('TSLA', 'NVDA', 'AAPL'), rising=('AAPL',), stored=True
    )
    write_day(tmp_path, DAY, written)

    part = study.report_day(tmp_path, DAY, A_WIDE_ONE, 'confirm', keep_feed=False)

    entries = study.first_entries(written.fires)
    wide = part.wide.set_index('id')
    assert wide.index.tolist() == entries['id'].tolist()
    inputs, _ = study.prepare_day(tmp_path, DAY, entries)
    expected = {
        'chosen': study.price(inputs, A_WIDE_ONE),
        'defaults': study.price(inputs, THE_DEFAULTS),
        'chosen_ask': study.price(inputs, A_WIDE_ONE, at_ask=True),
        'defaults_ask': study.price(inputs, THE_DEFAULTS, at_ask=True),
    }
    seen_old_exit_sold = False
    stored_minutes_checked = 0
    for row in entries.itertuples():
        got = wide.loc[row.id]
        for name, priced in expected.items():
            want = priced.set_index('id').loc[row.id]
            assert got[f'{name}_pct'] == pytest.approx(want['pct'], nan_ok=True), name
            assert got[f'{name}_status'] == want['status']
        # Minutes are from the recorded entry to the sale; the ask lines have none.
        want = expected['chosen'].set_index('id').loc[row.id]
        assert got['chosen_min'] == pytest.approx(
            (want['exit_ts'] - row.entry_time_ct).total_seconds() / 60.0
        )
        assert np.isnan(got['chosen_ask_min']) and np.isnan(got['defaults_ask_min'])
        assert got['stored_pct'] == pytest.approx(row.realized_flow_inversion_pct, nan_ok=True)
        # Today's exit time at the bid, holding, selling after 30 minutes, and
        # the stored value (whose minutes run to the old rule's exit minute).
        for name, (pct, at) in entry_oracle(written, row).items():
            assert got[f'{name}_pct'] == pytest.approx(
                np.nan if pct is None else pct, nan_ok=True
            ), name
            if at is not None:
                assert got[f'{name}_min'] == pytest.approx(
                    (at - row.entry_time_ct).total_seconds() / 60.0
                ), name
                stored_minutes_checked += name == 'stored'
        seen_old_exit_sold |= got['old_exit_status'] == 'sold'
        assert got['hold_status'] == 'held_no_signal'
    assert seen_old_exit_sold  # at least one entry sells on today's exit minute
    assert stored_minutes_checked > 1  # and the stored minutes were checked against a clock
    assert part.wide['stored_pct'].notna().any()
    # The stored value's minutes are not one number: they follow each entry's exit.
    assert part.wide['stored_min'].nunique() > 1


def test_a_window_days_ask_lines_buy_at_the_ask_and_the_others_at_the_recorded_entry(tmp_path):
    written = random_day(
        DAY, seed=3, n_fires=14, tickers=('TSLA', 'NVDA', 'AAPL'), rising=('AAPL',), stored=True
    )
    # The fixture records each entry at the ask of the first quote; move it below
    # the ask, so a line that bought at the recorded entry and one that bought at
    # the ask read differently.
    written.fires['entry_price'] = written.fires['entry_price'] - 0.03
    write_day(tmp_path, DAY, written)

    part = study.report_day(tmp_path, DAY, A_WIDE_ONE, 'confirm', keep_feed=False)

    entries = study.first_entries(written.fires)
    wide = part.wide.set_index('id')
    inputs, _ = study.prepare_day(tmp_path, DAY, entries)
    for name, settings in (('chosen', A_WIDE_ONE), ('defaults', THE_DEFAULTS)):
        at_recorded = study.price(inputs, settings).set_index('id')['pct']
        at_ask = study.price(inputs, settings, at_ask=True).set_index('id')['pct']
        ids = entries['id'].tolist()
        # Guard: the fixture tells the two prices apart on at least one entry.
        assert not np.allclose(
            at_recorded.loc[ids].to_numpy(), at_ask.loc[ids].to_numpy(), equal_nan=True
        )
        assert wide[name + '_pct'].to_numpy() == pytest.approx(
            at_recorded.loc[ids].to_numpy(), nan_ok=True
        )
        assert wide[name + '_ask_pct'].to_numpy() == pytest.approx(
            at_ask.loc[ids].to_numpy(), nan_ok=True
        )

    # The lists read every fire's value: the chosen settings' at the recorded
    # entry (`new`) and at the ask (`new_ask`), in the fires file's order.
    every, _ = study.prepare_day(tmp_path, DAY, written.fires)
    new = study.price(every, A_WIDE_ONE).set_index('id')['pct']
    new_ask = study.price(every, A_WIDE_ONE, at_ask=True).set_index('id')['pct']
    assert part.slim['new'].to_numpy() == pytest.approx(
        written.fires['id'].map(new).to_numpy(), nan_ok=True
    )
    assert part.slim['new_ask'].to_numpy() == pytest.approx(
        written.fires['id'].map(new_ask).to_numpy(), nan_ok=True
    )
    assert not np.allclose(
        part.slim['new'].to_numpy(), part.slim['new_ask'].to_numpy(), equal_nan=True
    )


def test_a_tune_day_has_no_ask_prices(tmp_path):
    written = random_day(DAY, seed=4, n_fires=6, stored=True)
    write_day(tmp_path, DAY, written)

    part = study.report_day(tmp_path, DAY, THE_DEFAULTS, 'tune', keep_feed=False)

    assert not [c for c in part.wide.columns if c.endswith('_ask_pct') or 'ask' in c]


def test_a_day_outside_both_windows_has_no_numbers_but_has_every_other_output(tmp_path):
    written = random_day(DAY, seed=5, n_fires=6, stored=True)
    write_day(tmp_path, DAY, written)

    part = study.report_day(tmp_path, DAY, THE_DEFAULTS, None, keep_feed=False)

    assert part.wide is None
    assert len(part.slim) == 6 and part.fires == 6
    assert study.per_fire_path(tmp_path, DAY).is_file()
    assert part.live is True
    assert len(part.entries) == 5  # six fires, one rebuilt: five live contracts


def test_a_day_with_no_live_fire_is_not_a_live_day(tmp_path):
    written = random_day(DAY, seed=5, n_fires=6, stored=True)
    written.fires['inserted_at'] = written.fires['trigger_time_ct'] + pd.Timedelta(hours=3)
    write_day(tmp_path, DAY, written)

    part = study.report_day(tmp_path, DAY, THE_DEFAULTS, None, keep_feed=False)

    assert part.live is False
    assert part.entries.empty


def test_a_day_with_no_fires_still_writes_its_per_fire_file(tmp_path):
    empty = random_day(DAY, seed=5, n_fires=6)
    empty.fires = empty.fires.iloc[0:0]
    write_day(tmp_path, DAY, empty)

    part = study.report_day(tmp_path, DAY, THE_DEFAULTS, 'confirm', keep_feed=True)

    assert part.fires == 0 and part.held == 0 and part.blanked == 0
    assert pd.read_parquet(study.per_fire_path(tmp_path, DAY)).empty
    assert part.entries.empty and part.slim.empty


# ── The whole report ────────────────────────────────────────────────────────

REPORT_TUNE_DAYS = ('2026-05-01', '2026-05-20', '2026-07-22')
REPORT_SEPTEMBER = (
    '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11',
    '2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17',
)
REPORT_OCTOBER = (
    '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08',
)
REPORT_DECEMBER = ('2026-12-07', '2026-12-08')
REPORT_DAYS = REPORT_TUNE_DAYS + REPORT_SEPTEMBER + REPORT_OCTOBER + REPORT_DECEMBER
REPORT_TICKERS = ('TSLA', 'NVDA', 'AAPL')
REPORT_MONTH_STARTS = ('2026-09-01', '2026-10-01', '2026-12-01')


def report_stats_frame() -> pd.DataFrame:
    """lottery_ticker_stats as the `neon` command writes it. TSLA is hidden
    (quintile 2), AAPL has no rating, NVDA has no row; SPY (hidden) and QQQ
    never fire in this world, so a refit leaves them alone."""
    return pd.DataFrame(
        {
            'ticker': pd.Series(['AAPL', 'QQQ', 'SPY', 'TSLA'], dtype='str'),
            'inversion_quintile': pd.Series([None, 4, 1, 2], dtype='Int64'),
            'updated_at': pd.Series(pd.to_datetime(['2026-06-17T11:00:00Z'] * 4)).astype(
                'datetime64[us, UTC]'
            ),
        }
    )


def write_report_reference(out_dir: Path) -> None:
    study.write_parquet_atomic(report_stats_frame(), out_dir / 'ticker_stats.parquet')
    study.write_json_atomic(
        {'version': 'v7', 'tier1_min_score': 16, 'tier2_min_score': 12},
        out_dir / 'feed_cutoffs.json',
    )


@pytest.fixture(scope='module')
def report_base(tmp_path_factory):
    """A study folder with nineteen days, its tune run and the reference files,
    built once. Tests copy it."""
    out_dir = tmp_path_factory.mktemp('report-base') / 'out'
    written = {}
    for i, day in enumerate(REPORT_DAYS):
        written[day] = random_day(
            day, 300 + i, n_fires=12, tickers=REPORT_TICKERS, stored=True, first_id=1 + 100 * i
        )
        write_day(out_dir, day, written[day])
    write_report_reference(out_dir)
    with pytest.MonkeyPatch.context() as patch:
        for name in ('PARQUET_DIR', 'PARQUET_FILE_PATTERN', 'SOURCE_TAG'):
            patch.setattr(enrich, name, getattr(enrich, name))
        # Through `main`, as a person runs it: its run goes to the session's
        # fallback store, which no test reads.
        with redirect_stdout(io.StringIO()):
            assert study.main(['--out-dir', str(out_dir), 'tune']) == 0
    return SimpleNamespace(out_dir=out_dir, written=written)


@pytest.fixture
def reporting(monkeypatch, tmp_path, report_base, ledger_store):
    """`main(['report'])` over this test's own copy of the base folder, with no
    env file and no connection to anything. The month starts and the session
    floor are the small world's. `run()` checks that each call was recorded (see
    `_recorded`). The runs of `report_base` and `reported` are in the fallback
    store, so no test reads them."""
    helpers = study._load_helpers()
    refused = mock.Mock(side_effect=AssertionError('report reaches nothing outside the folder'))
    for name in ('resolve_env_file', 'load_env_local', 'connect_neon', 'fulltape_connection'):
        monkeypatch.setattr(helpers, name, refused)
    monkeypatch.setattr(study, 'MONTH_STARTS', REPORT_MONTH_STARTS)
    monkeypatch.setattr(study, 'HIDING_MIN_SESSIONS', 5)
    out_dir = tmp_path / 'out'
    shutil.copytree(report_base.out_dir, out_dir)
    plumbing = SimpleNamespace(
        out_dir=out_dir, refused=refused, written=report_base.written, helpers=helpers
    )
    plumbing.run = lambda: _recorded(ledger_store, ['--out-dir', str(out_dir), 'report'])
    plumbing.text = lambda: (out_dir / 'report.md').read_text(encoding='utf-8')
    plumbing.list = lambda: pd.read_csv(out_dir / 'list.csv', keep_default_na=False)
    return plumbing


@pytest.fixture(scope='module')
def reported(report_base, tmp_path_factory):
    """One passing run, shared by the tests that only read its output."""
    out_dir = tmp_path_factory.mktemp('reported') / 'out'
    shutil.copytree(report_base.out_dir, out_dir)
    out = io.StringIO()
    with pytest.MonkeyPatch.context() as patch:
        for name in ('PARQUET_DIR', 'PARQUET_FILE_PATTERN', 'SOURCE_TAG'):
            patch.setattr(enrich, name, getattr(enrich, name))
        patch.setattr(study, 'MONTH_STARTS', REPORT_MONTH_STARTS)
        patch.setattr(study, 'HIDING_MIN_SESSIONS', 5)
        with redirect_stdout(out):
            code = study.main(['--out-dir', str(out_dir), 'report'])
    return SimpleNamespace(
        out_dir=out_dir,
        code=code,
        stdout=out.getvalue(),
        text=(out_dir / 'report.md').read_text(encoding='utf-8'),
        list=pd.read_csv(out_dir / 'list.csv', keep_default_na=False),
        written=report_base.written,
    )


def section(text: str, number: int) -> str:
    """The text of `## {number}. ...` up to the next `## `."""
    start = re.search(rf'^## {number}\. .*$', text, flags=re.MULTILINE)
    assert start is not None, f'no section {number}'
    after = re.search(r'^## \d+\. ', text[start.end():], flags=re.MULTILINE)
    return text[start.start(): start.end() + after.start()] if after else text[start.start():]


def table_after(text: str, heading: str) -> list[list[str]]:
    """The cells of each row of the first markdown table after `heading`."""
    start = text.index(heading)
    rows = []
    for line in text[start:].splitlines():
        if line.startswith('|'):
            rows.append([cell.strip() for cell in line.strip().strip('|').split('|')])
        elif rows:
            break
    return [r for r in rows if not set(''.join(r)) <= set('-: ')]


def test_report_writes_its_three_outputs_and_a_progress_line_a_day(reported):
    assert reported.code == 0
    out_dir = reported.out_dir
    assert (out_dir / 'report.md').is_file() and (out_dir / 'list.csv').is_file()
    assert sorted(p.stem for p in (out_dir / 'per_fire').glob('*.parquet')) == sorted(REPORT_DAYS)
    assert not list(out_dir.rglob('*.part'))
    lines = reported.stdout.splitlines()
    for day in REPORT_DAYS:
        assert any(line.startswith(day) and 'fires=' in line for line in lines), day


def test_report_sections_come_in_order(reported):
    headings = re.findall(r'^## (\d)\. (.*)$', reported.text, flags=re.MULTILINE)

    assert [n for n, _ in headings] == ['1', '2', '3', '4', '5']
    assert [title for _, title in headings] == [
        'The list',
        'The feed',
        'Does hiding help?',
        'The numbers',
        'What the recompute would blank',
    ]


def test_report_names_its_settings_and_its_as_of(reported):
    head = reported.text.split('\n## 1.')[0]

    assert '2026-12-09 00:00 CT' in head
    choice = json.loads((reported.out_dir / 'choice.json').read_text(encoding='utf-8'))
    assert f'window {choice["window_min"]}' in head
    assert 'v7' in head  # the weights the tiers come from
    assert 'Unusual Whales' in head  # the file says what it holds, and that it stays local


def test_per_fire_files_hold_the_chosen_settings_value_of_every_fire(reported):
    choice = json.loads((reported.out_dir / 'choice.json').read_text(encoding='utf-8'))
    settings = enrich.ExitSettings(**{k: v for k, v in choice.items() if k != 'score'})
    for day in (REPORT_TUNE_DAYS[0], REPORT_SEPTEMBER[3], REPORT_DECEMBER[1]):
        fires = reported.written[day].fires
        inputs, left_out = study.prepare_day(reported.out_dir, day, fires)
        want = study.per_fire_frame(fires, study.price(inputs, settings), left_out)

        got = pd.read_parquet(study.per_fire_path(reported.out_dir, day))

        pd.testing.assert_frame_equal(got, want)
        assert len(got) == len(fires) == 12


def test_list_csv_has_a_row_a_ticker_with_the_flips_first(reported):
    table = reported.list

    assert table['ticker'].is_unique
    assert set(table['ticker']) == {'AAPL', 'NVDA', 'QQQ', 'SPY', 'TSLA'}
    assert table.columns.tolist() == [
        'ticker', 'flips', 'flip_direction', 'ask_flips', 'ask_flip_direction', 'state_now',
        'state_refit_stored', 'state_refit_new', 'state_refit_new_ask', 'quintile_now',
        'quintile_refit_stored', 'quintile_refit_new', 'quintile_refit_new_ask', 'fires_stored',
        'fires_new',
    ]
    flips = table['flips'].astype(str).str.lower().eq('true').tolist()
    assert flips == sorted(flips, reverse=True)  # the flips first
    # Hidden now (TSLA, SPY) and hidden under the new rule: nothing changes side.
    assert not any(flips)
    assert (table['flip_direction'] == '').all() and (table['ask_flip_direction'] == '').all()
    by_ticker = table.set_index('ticker')
    # Frozen: TSLA hidden (2), AAPL no rating, NVDA no row, SPY hidden (1), QQQ shown (4).
    assert by_ticker.loc['TSLA', 'state_now'] == 'hidden'
    assert by_ticker.loc['AAPL', 'state_now'] == 'shown (no rating)'
    assert by_ticker.loc['NVDA', 'state_now'] == 'shown (no row)'
    assert by_ticker.loc['SPY', 'state_now'] == 'hidden'
    assert by_ticker.loc['QQQ', 'state_now'] == 'shown'
    # SPY and QQQ never fired here: every refit leaves their frozen state alone.
    for kind in ('refit_stored', 'refit_new', 'refit_new_ask'):
        assert by_ticker.loc['SPY', f'state_{kind}'] == 'hidden'
        assert by_ticker.loc['QQQ', f'state_{kind}'] == 'shown'
        assert by_ticker.loc['NVDA', f'state_{kind}'] == 'shown (no row)'
    assert (by_ticker.loc[['SPY', 'QQQ'], ['fires_stored', 'fires_new']] == 0).all().all()


def test_list_csv_states_are_the_refit_of_the_per_fire_values(reported):
    # Rebuilt from the files: the stored values from the fires files, the new
    # rule's from per_fire, 2026-12-09 00:00 CT, the frozen list from the stats.
    frames = []
    for day in REPORT_DAYS:
        fires = reported.written[day].fires.copy()
        new = pd.read_parquet(study.per_fire_path(reported.out_dir, day)).set_index('id')['pct']
        fires['stored'] = fires['realized_flow_inversion_pct']
        fires['new'] = fires['id'].map(new)
        frames.append(fires[['id', 'underlying_symbol', 'trigger_time_ct', 'stored', 'new']])
    fires = pd.concat(frames, ignore_index=True)
    stats = report_stats_frame()
    rows = set(stats['ticker'])
    frozen = {t: (None if pd.isna(q) else int(q)) for t, q in zip(stats['ticker'], stats['inversion_quintile'], strict=True)}
    by_ticker = reported.list.set_index('ticker')

    for column, kind in (('stored', 'refit_stored'), ('new', 'refit_new')):
        listed = study.refit_list(fires, column, AS_OF, frozen, rows)
        for ticker in by_ticker.index:
            assert by_ticker.loc[ticker, f'state_{kind}'] == study.list_state(ticker, listed, rows), (ticker, kind)
    # Fires with a value in the last 90 days, from the same two columns.
    window = fires[fires['trigger_time_ct'] >= AS_OF - pd.Timedelta(days=90)]
    for ticker in ('TSLA', 'NVDA', 'AAPL'):
        mine = window[window['underlying_symbol'] == ticker]
        assert by_ticker.loc[ticker, 'fires_stored'] == mine['stored'].notna().sum()
        assert by_ticker.loc[ticker, 'fires_new'] == mine['new'].notna().sum()


def test_the_list_section_has_a_line_under_the_table_saying_what_it_counts(reported):
    text = section(reported.text, 1)

    assert 'frozen' in text and '2026-06-17' in text
    assert 'no row' in text
    assert 'fires with a value' in text.lower()
    rows = table_after(text, '| ticker')
    assert [r[0] for r in rows[1:]] == reported.list['ticker'].tolist()


def test_the_feed_section_counts_the_last_sessions_under_four_lists(reported):
    text = section(reported.text, 2)

    assert 'last 19 sessions' in text or 'last 20 sessions' in text
    rows = table_after(text, '| list')
    # Every column is a figure a day, none a total over the sessions.
    assert rows[0] == ['list', 'feed rows a day', 'rows hidden a day', 'tier 1 a day', 'tier 2 a day']
    assert [r[0] for r in rows[1:]] == [
        'frozen (now)',
        "refit, today's values",
        'refit, new rule',
        'refit, new rule, entry at the ask',
    ]
    assert 'change sides' in text


def test_the_feed_section_reads_only_the_last_sessions(reporting, monkeypatch):
    monkeypatch.setattr(study, 'FEED_SESSIONS', 5)

    assert reporting.run() == 0

    text = section(reporting.text(), 2)
    assert 'last 5 sessions (2026-10-06 to 2026-12-08)' in text
    last_five = sorted(REPORT_DAYS)[-5:]
    feed = pd.concat([study.feed_rows(reporting.written[d].fires) for d in last_five])
    frozen_row = next(r for r in table_after(text, '| list') if r[0] == 'frozen (now)')
    assert frozen_row[1] == f'{len(feed) / 5:.1f}'  # a day, over the five sessions


def test_the_hiding_section_skips_a_month_and_runs_the_others(reported):
    text = section(reported.text, 3)

    skipped = [line for line in text.splitlines() if '2026-09-01' in line]
    assert skipped and 'skipped' in skipped[0]
    assert '2026-10-01' in text and '2026-12-01' in text
    assert not any('skipped' in line for line in text.splitlines() if '2026-10-01' in line)
    pooled = [line for line in text.splitlines() if 'pooled' in line.lower() and line.startswith('|')]
    # The pooled line, and the pooled line over the entries the feed shows.
    assert len(pooled) == 2
    assert pooled[1].startswith('| pooled, entries the feed shows ($0.10 or more) |')
    verdict = re.search(r'^Verdict: \*\*(.+?)\*\*', text, flags=re.MULTILINE)
    assert verdict is not None
    assert verdict.group(1) in ('hiding helps', 'no', "can't tell")


def test_the_list_section_counts_the_tickers_with_no_row(reported):
    # NVDA fires and has no row in lottery_ticker_stats.
    text = section(reported.text, 1)

    assert 'Tickers with no row: 1. Under the new rule' in text
    no_row = reported.list[reported.list['state_refit_new'] == 'shown (no row)']
    assert no_row['ticker'].tolist() == ['NVDA']


FEED_BONUS = {1: -5, 2: -2, 3: 0, 4: 3, 5: 5}  # the feed's inversion bonus by quintile


def test_the_feed_numbers_are_the_tiers_of_each_lists_quintiles(reported):
    # By hand, from the written files: the feed's last fire of each contract a
    # day; qas is the score (14 on every fire) plus the quintile's bonus; tier 1
    # from 16, tier 2 from 12; a quintile of 1 or 2 hides the row.
    sessions = sorted(REPORT_DAYS)[-study.FEED_SESSIONS:]
    feed = pd.concat([study.feed_rows(reported.written[d].fires) for d in sessions])
    listing = reported.list.set_index('ticker')
    table = {r[0]: r for r in table_after(section(reported.text, 2), '| list')[1:]}
    names = {
        'frozen (now)': 'now',
        "refit, today's values": 'refit_stored',
        'refit, new rule': 'refit_new',
        'refit, new rule, entry at the ask': 'refit_new_ask',
    }
    seen = set()
    for label, kind in names.items():
        hidden = tier1 = tier2 = 0
        for ticker in feed['underlying_symbol']:
            state = listing.loc[ticker, f'state_{kind}']
            quintile = listing.loc[ticker, f'quintile_{kind}']
            rated = None if state == 'shown (no row)' or quintile == '' else int(quintile)
            if rated in (1, 2):
                hidden += 1
                continue
            qas = 14 + FEED_BONUS.get(rated, 0)
            tier1 += qas >= 16
            tier2 += 12 <= qas < 16
        row = table[label]
        # Every figure is a day, over the sessions; the share is of the feed's rows.
        assert row[1] == f'{len(feed) / len(sessions):.1f}'
        assert row[2] == f'{hidden / len(sessions):.1f} ({hidden / len(feed):.1%})'
        assert row[3] == f'{tier1 / len(sessions):.1f}'
        assert row[4] == f'{tier2 / len(sessions):.1f}'
        seen.add((hidden, tier1, tier2))
    assert len(seen) > 1  # the lists differ on this world, so the check can tell them apart


def test_a_ticker_with_no_row_has_no_quintile_in_the_feed():
    feed = pd.DataFrame(
        {
            'id': [1, 2, 3],
            'date': [DAY] * 3,
            'underlying_symbol': pd.Series(['ROW', 'NOROW', 'LOW'], dtype='str'),
            'score': pd.array([14, 14, 14], dtype='Int64'),
            'direction_gated': [False] * 3,
        }
    )
    rated = {'ROW': 5, 'NOROW': 5, 'LOW': 1}
    lists = dict.fromkeys(('now', 'stored', 'new', 'new_ask'), rated)
    slim = study._empty_part(DAY, None, None, 0.0).slim

    lines = study._feed_section(
        feed, [DAY], lists, {'ROW', 'LOW'}, rated, slim,
        {'tier1_min_score': 16, 'tier2_min_score': 12},
    )

    frozen = next(line for line in lines if line.startswith('| frozen'))
    row = [c.strip() for c in frozen.strip('|').split('|')]
    # ROW: qas 14 + 5 = 19, tier 1. NOROW has no row, so no bonus: qas 14, tier 2. LOW is hidden.
    assert row[1:] == ['3.0', '1.0 (33.3%)', '1.0', '1.0']


def test_a_feed_with_no_rows_says_so():
    feed = pd.DataFrame(
        {'id': [], 'date': [], 'underlying_symbol': [], 'score': [], 'direction_gated': []}
    )
    slim = study._empty_part(DAY, None, None, 0.0).slim

    lines = study._feed_section(
        feed, [DAY], {}, set(), {}, slim, {'tier1_min_score': 16, 'tier2_min_score': 12}
    )

    assert 'No feed rows in the last 1 sessions.' in lines


def test_a_tested_month_is_rebuilt_from_the_files(reported):
    # The new rule's list as of 2026-10-01 00:00 CT, from per_fire and the
    # fires files; the month's first entries split by it; the table's line.
    month_start = '2026-10-01'
    fires = []
    for day in REPORT_DAYS:
        frame = reported.written[day].fires.copy()
        new = pd.read_parquet(study.per_fire_path(reported.out_dir, day)).set_index('id')['pct']
        frame['new'] = frame['id'].map(new)
        fires.append(frame)
    fires = pd.concat(fires, ignore_index=True)
    stats = report_stats_frame()
    rows = set(stats['ticker'])
    frozen = {t: None if pd.isna(q) else int(q) for t, q in zip(stats['ticker'], stats['inversion_quintile'], strict=True)}
    listed = study.refit_list(fires, 'new', pd.Timestamp(month_start, tz=CT), frozen, rows)
    hidden = {t for t, q in listed.items() if t in rows and q in (1, 2)}
    assert hidden  # the world hides someone, or the line would test nothing
    diffs, hidden_means, shown_means = [], [], []
    for day in REPORT_OCTOBER:  # every October day is inside the 21 days from the 1st
        entries = study.first_entries(reported.written[day].fires)
        new = pd.read_parquet(study.per_fire_path(reported.out_dir, day)).set_index('id')['pct']
        entries['pct'] = entries['id'].map(new)
        entries = entries[entries['pct'].notna()]
        is_hidden = entries['underlying_symbol'].isin(hidden)
        if is_hidden.any() and not is_hidden.all():
            hidden_means.append(entries.loc[is_hidden, 'pct'].mean())
            shown_means.append(entries.loc[~is_hidden, 'pct'].mean())
            diffs.append(hidden_means[-1] - shown_means[-1])
    mean, low, high = t_interval(diffs)
    line = next(
        r for r in table_after(section(reported.text, 3), '| month start') if r[0] == month_start
    )

    assert line[1:6] == [
        str(len(diffs)),
        f'{np.mean(hidden_means):+.1f}%',
        f'{np.mean(shown_means):+.1f}%',
        f'{mean:+.1f}%',
        f'{low:+.1f}% to {high:+.1f}%',
    ]


def test_the_numbers_section_has_a_table_for_each_window_and_block(reported):
    text = section(reported.text, 4)

    for heading in (
        '### Tune window',
        '### Confirm window',
    ):
        assert heading in text
    assert text.count('Entries every method prices') == 2
    methods = [
        'chosen settings',
        'defaults',
        "today's stored value",
        "today's exit times, sold at the bid",
        'hold to the close',
        'sell after 30 minutes',
    ]
    tune = table_after(text, '### Tune window')
    assert [r[0] for r in tune[1:]] == methods  # no ask lines in the tune window
    confirm = table_after(text, '### Confirm window')
    assert [r[0] for r in confirm[1:]] == [
        *methods, 'chosen settings, entry at the ask', 'defaults, entry at the ask'
    ]
    assert tune[0][1:] == [
        'entries', 'mean', 'median', 'share at +50% or better', 'median minutes held',
        'share of signals with no later quote', 'day score',
    ]
    assert 'without a value' in text  # what the ask lines leave unpriced


def test_the_numbers_for_the_chosen_settings_are_what_tune_scored(reported):
    # The tune window's day score for the chosen settings is the score tune chose it by.
    choice = json.loads((reported.out_dir / 'choice.json').read_text(encoding='utf-8'))
    rows = table_after(section(reported.text, 4), '### Tune window')
    chosen = next(r for r in rows if r[0] == 'chosen settings')

    assert float(chosen[-1]) == pytest.approx(choice['score'], abs=0.005)


def test_the_numbers_for_each_method_in_the_confirm_window_are_recomputed_from_the_files(reported):
    choice = json.loads((reported.out_dir / 'choice.json').read_text(encoding='utf-8'))
    chosen = enrich.ExitSettings(**{k: v for k, v in choice.items() if k != 'score'})
    pct = {'chosen settings': [], 'defaults': [], "today's stored value": []}
    for day in REPORT_SEPTEMBER + REPORT_OCTOBER + REPORT_DECEMBER:
        entries = study.first_entries(reported.written[day].fires)
        inputs, _ = study.prepare_day(reported.out_dir, day, entries)
        pct['chosen settings'] += study.price(inputs, chosen)['pct'].tolist()
        pct['defaults'] += study.price(inputs, THE_DEFAULTS)['pct'].tolist()
        pct["today's stored value"] += entries['realized_flow_inversion_pct'].tolist()
    rows = {r[0]: r for r in table_after(section(reported.text, 4), '### Confirm window')[1:]}

    for name, values in pct.items():
        seen = pd.Series(values, dtype='float64').dropna()
        assert rows[name][1] == f'{len(seen):,}'
        assert rows[name][2] == f'{seen.mean():+.1f}%'
        assert rows[name][3] == f'{seen.median():+.1f}%'
        assert rows[name][4] == f'{(seen >= 50).mean():.1%}'


def test_the_blanking_section_has_a_line_a_day(reported):
    text = section(reported.text, 5)

    lines = [line for line in text.splitlines() if re.match(r'^\| 2026-\d\d-\d\d ', line)]
    assert sorted(line.split('|')[1].strip() for line in lines) == sorted(REPORT_DAYS)
    assert 'no day is above 5%' in text.lower() or 'refused' in text.lower()


def test_a_day_above_five_percent_comes_first_in_the_blanking_section(reporting):
    # Three of October 1st's twelve fires have a stored value and no contract in
    # the tape: a quarter of the day's values would go.
    day = '2026-10-01'
    fires = reporting.written[day].fires.copy()
    held = fires[fires['realized_flow_inversion_pct'].notna()].index[:3]
    fires.loc[held, 'option_chain_id'] = 'NOT-IN-THE-TAPE'
    study.write_parquet_atomic(fires, study.fires_path(reporting.out_dir, day))

    assert reporting.run() == 0

    lines = [line for line in section(reporting.text(), 5).splitlines() if re.match(r'^\| 2026-', line)]
    assert lines[0].split('|')[1].strip() == day
    assert 'refused' in lines[0]
    held = int(fires['realized_flow_inversion_pct'].notna().sum())
    cells = [c.strip() for c in lines[0].strip().strip('|').split('|')]
    assert cells == [day, f'{held:,}', '3', f'{3 / held:.1%}', 'refused']
    assert 'refused' not in ''.join(lines[1:])
    assert [line.split('|')[1].strip() for line in lines[1:]] == sorted(
        d for d in REPORT_DAYS if d != day
    )


def test_every_per_fire_file_lists_the_fires_a_left_out_reason_covers(reporting):
    day = '2026-10-02'
    fires = reporting.written[day].fires.copy()
    fires.loc[0, 'option_chain_id'] = 'NOT-IN-THE-TAPE'
    fires.loc[1, 'entry_price'] = 0.0
    fires.loc[2, 'underlying_symbol'] = 'ZZZ'  # no net flow for it
    study.write_parquet_atomic(fires, study.fires_path(reporting.out_dir, day))

    assert reporting.run() == 0

    got = pd.read_parquet(study.per_fire_path(reporting.out_dir, day))
    assert got['id'].tolist() == fires['id'].tolist()
    assert got['status'].iloc[:3].tolist() == ['no_chain', 'bad_entry', 'input_missing']
    assert got['pct'].iloc[:3].isna().all()
    assert got['pct'].iloc[3:].notna().sum() >= 6


def test_report_records_its_run(reporting, ledger_store, monkeypatch):
    observed = ledger_fakes.spy_on_observe_dates(monkeypatch)
    declared = ledger_fakes.spy_on_observe_all_history(monkeypatch)

    assert reporting.run() == 0

    # It priced every day with a fires file, and it read the stats and the cutoffs
    # (ticker_stats.parquet and feed_cutoffs.json), which carry no session date, so
    # the window records null whatever the days were.
    assert observed == [sorted(REPORT_DAYS)]
    assert len(declared) == 1
    start, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert start['declared_window'] == {'start': study.STUDY_FROM, 'end': study.STUDY_TO}
    assert start['params'] == {
        'out_dir': str(reporting.out_dir),
        'env_file': None,
        'command': 'report',
    }
    assert finish['observed_window'] is None
    # The eight methods its numbers compare, the six every entry has and the two ask-priced
    # ones, in the order the numbers take them.
    assert [v['name'] for v in finish['variants']] == list(ALL_METHODS)
    # The list and the report are kept as written; the per-day files never are.
    assert [kept['name'] for kept in finish['attachments']] == ['list.csv', 'report.md']
    for kept in finish['attachments']:
        body = (reporting.out_dir / kept['name']).read_bytes()
        assert kept['size'] == len(body)
        assert kept['sha256'] == hashlib.sha256(body).hexdigest()
    assert set(finish['metrics']) == {'days', 'tune_day_score'}
    # The report says where its copies are: the folder, and the private ledger.
    assert 'and as a copy in the private research ledger: do not publish it.' in reporting.text()


def test_a_missing_reference_file_stops_the_report_and_names_it(reporting, capsys):
    for name in ('choice.json', 'ticker_stats.parquet', 'feed_cutoffs.json'):
        path = reporting.out_dir / name
        saved = path.read_bytes()
        path.unlink()

        assert reporting.run() == 1

        err = capsys.readouterr().err
        assert name in err
        assert not (reporting.out_dir / 'report.md').exists()
        path.write_bytes(saved)


def test_a_choice_missing_a_setting_stops_the_report_and_names_the_setting(reporting, capsys):
    path = reporting.out_dir / 'choice.json'
    choice = json.loads(path.read_text(encoding='utf-8'))
    del choice['drop_ratio']
    path.write_text(json.dumps(choice), encoding='utf-8')

    assert reporting.run() == 1

    assert 'drop_ratio' in capsys.readouterr().err
    assert not (reporting.out_dir / 'report.md').exists()


def test_a_choice_from_other_data_stops_the_report(reporting, capsys):
    # tune scored the chosen settings so; the tune window now scores them otherwise.
    path = reporting.out_dir / 'choice.json'
    choice = json.loads(path.read_text(encoding='utf-8'))
    choice['score'] = choice['score'] + 0.5
    path.write_text(json.dumps(choice), encoding='utf-8')

    assert reporting.run() == 1

    err = capsys.readouterr().err
    assert 'run tune again' in err
    assert not (reporting.out_dir / 'report.md').exists()


def test_a_day_it_cannot_read_stops_the_report_and_names_every_such_day(
    reporting, capsys, ledger_store
):
    (reporting.out_dir / 'report.md').write_text('the report of an earlier run', encoding='utf-8')
    study.tape_path(reporting.out_dir, '2026-09-10').unlink()
    study.fires_path(reporting.out_dir, '2026-10-05').write_bytes(b'not parquet: SECRET-TEXT')

    assert reporting.run() == 1

    captured = capsys.readouterr()
    assert '2026-09-10 FAILED: FileNotFoundError' in captured.err
    assert '2026-10-05 FAILED: ArrowInvalid' in captured.err
    assert 'SECRET-TEXT' not in captured.out + captured.err
    # No new report: a report missing a day would mislead.
    assert reporting.text() == 'the report of an earlier run'
    assert not (reporting.out_dir / 'list.csv').exists()
    # So the run keeps no file, the earlier run's report.md included, and records no figure. The
    # methods are declared before the first day is priced, so the record names all eight.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert [v['name'] for v in finish['variants']] == list(ALL_METHODS)
    assert finish['attachments'] == []
    assert finish['metrics'] == {}


def test_report_with_no_fires_files_stops(reporting, tmp_path, capsys, ledger_store):
    bare = tmp_path / 'bare'
    bare.mkdir()
    for name in ('choice.json', 'ticker_stats.parquet', 'feed_cutoffs.json'):
        shutil.copy(reporting.out_dir / name, bare / name)

    assert _recorded(ledger_store, ['--out-dir', str(bare), 'report']) == 1

    assert 'no fires file' in capsys.readouterr().err
    assert not (bare / 'report.md').exists()


def test_a_failed_report_write_leaves_no_half_file(reporting, monkeypatch, ledger_store):
    def half_a_file(self, text, *args, **kwargs):
        self.write_bytes(b'# half')
        raise OSError('disk full')

    monkeypatch.setattr(Path, 'write_text', half_a_file)

    with pytest.raises(OSError, match='disk full'):
        reporting.run()

    assert not list(reporting.out_dir.glob('report.md*'))
    # The run ends in error with the exception's own type. list.csv was written
    # before report.md failed, so the run keeps it: each report is attached as it
    # is written. No figure is recorded for a report that was never written.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error'] == {'type': 'OSError', 'message': 'disk full'}
    assert [kept['name'] for kept in finish['attachments']] == ['list.csv']
    assert finish['metrics'] == {}


def test_report_holds_one_days_inputs_at_a_time(reporting, monkeypatch):
    alive_when_asked: list[int] = []
    handed_out: list[weakref.ref] = []
    real = study.prepare_loaded

    def spy(day, fires, chains, flows):
        gc.collect()
        alive_when_asked.append(sum(ref() is not None for ref in handed_out))
        inputs, skipped = real(day, fires, chains, flows)
        if inputs:
            handed_out.append(weakref.ref(inputs[0]))
        return inputs, skipped

    monkeypatch.setattr(study, 'prepare_loaded', spy)

    assert reporting.run() == 0

    assert len(alive_when_asked) == len(REPORT_DAYS)
    assert set(alive_when_asked) == {0}


def test_report_prepares_each_day_once(reporting, monkeypatch):
    # One preparation serves the per-fire file, the list's ask prices and every
    # method of the numbers.
    calls: list[str] = []
    real = study.prepare_loaded

    def spy(day, fires, chains, flows):
        calls.append(day)
        return real(day, fires, chains, flows)

    monkeypatch.setattr(study, 'prepare_loaded', spy)

    assert reporting.run() == 0

    assert sorted(calls) == sorted(REPORT_DAYS)


def test_report_is_a_local_command():
    assert 'report' in study._LOCAL_COMMANDS
    assert 'report' not in study._COMMANDS
    assert 'verify' not in study._LOCAL_COMMANDS


# ── verify: Neon against the per-fire files ─────────────────────────────────

VERIFY_DAY = '2026-05-20'


def expected_rows(rows: list[tuple[int, str, float | None]]) -> pd.DataFrame:
    """A per-fire file's rows: (id, status, value)."""
    return pd.DataFrame(
        {
            'id': pd.Series([r[0] for r in rows], dtype='int64'),
            'pct': pd.Series([np.nan if r[2] is None else r[2] for r in rows], dtype='float64'),
            'status': pd.Series([r[1] for r in rows], dtype='str'),
            'signal_ts': pd.Series([pd.NaT] * len(rows), dtype='datetime64[us, UTC]'),
            'exit_ts': pd.Series([pd.NaT] * len(rows), dtype='datetime64[us, UTC]'),
        }
    )


def neon_state(fire_id: int, value: float | None, source: str | None, version: int | None):
    """A lottery_finder_fires row as `verify` selects it from Neon (the fake
    returns the whole row in _FIRES_SQL's order; verify reads four columns)."""
    row = list(fire(fire_id, 'TSLA', f'C{fire_id}', 'C', day=VERIFY_DAY))
    row[13] = None if value is None else Decimal(f'{value:.4f}')
    row[14], row[15] = source, version
    return tuple(row)


@pytest.fixture
def verifying(monkeypatch, tmp_path, ledger_store):
    """`main(['verify', ...])` with the connection replaced and the clock at
    10:00 CT. A day's expected rows and its Neon rows are set with `set_day`.
    `run()` checks that each call was recorded (see `_recorded`)."""
    helpers = study._load_helpers()
    env_file = tmp_path / 'env.local'
    db = FakeDb()
    plumbing = SimpleNamespace(
        db=db,
        out_dir=tmp_path / 'out',
        connect=mock.Mock(side_effect=db.connect),
        load_env=mock.Mock(),
        resolve=mock.Mock(return_value=env_file),
    )
    monkeypatch.setattr(helpers, 'resolve_env_file', plumbing.resolve)
    monkeypatch.setattr(helpers, 'load_env_local', plumbing.load_env)
    monkeypatch.setattr(helpers, 'connect_neon', plumbing.connect)
    freeze_clock(monkeypatch, datetime(2026, 12, 9, 10, 0, tzinfo=CT))

    def set_day(day: str, expected: list[tuple[int, str, float | None]], neon_rows: list[tuple]):
        study.write_parquet_atomic(expected_rows(expected), study.per_fire_path(plumbing.out_dir, day))
        db.fires[day] = neon_rows

    plumbing.set_day = set_day
    plumbing.run = lambda *days: _recorded(
        ledger_store, ['--out-dir', str(plumbing.out_dir), 'verify', '--dates', *days]
    )
    return plumbing


# The right states in Neon for each kind of fire, and the wrong ones.
GOOD_PRICED = [(12.5, 'fulltape', 2), (12.509, 'fulltape', 2), (12.491, 'fulltape', 2)]
BAD_PRICED = [
    (12.52, 'fulltape', 2),  # more than 0.01 points away
    (12.48, 'fulltape', 2),
    (None, 'fulltape', 2),  # blank where a value belongs
    (12.5, 'fulltape', 1),  # the old version
    (12.5, None, None),  # untouched by the recompute
    (12.5, 'bot_eod', 2),  # another source
    (12.5, 'fulltape', 3),  # not the recompute's version
]
GOOD_UNDEFINED = [(None, 'fulltape', 2)]
BAD_UNDEFINED = [
    (12.5, 'fulltape', 2),  # an old-rule value survived
    (None, 'fulltape', 1),  # not recomputed
    (None, None, None),
    (None, 'fulltape', None),
    (None, 'bot_eod', 2),
]
GOOD_MISSING = [(12.5, 'fulltape', 1), (None, None, None), (3.0, 'bot_eod', None), (None, 'fulltape', 1)]
BAD_MISSING = [(12.5, 'fulltape', 2), (None, 'fulltape', 2)]

VERIFY_KINDS = [
    pytest.param('sold', 12.5, GOOD_PRICED, BAD_PRICED, id='sold'),
    pytest.param('held_no_signal', -30.0, [(-30.0, s, v) for _, s, v in GOOD_PRICED],
                 [(-30.0 if x is not None else None, s, v) for x, s, v in BAD_PRICED[2:]]
                 + [(-29.0, 'fulltape', 2)], id='held_no_signal'),
    pytest.param('held_no_quote', 5.0, [(5.0, 'fulltape', 2)], [(5.0, 'fulltape', 1), (None, 'fulltape', 2)],
                 id='held_no_quote'),
    pytest.param('no_chain', None, GOOD_UNDEFINED, BAD_UNDEFINED, id='no_chain'),
    pytest.param('bad_entry', None, GOOD_UNDEFINED, BAD_UNDEFINED, id='bad_entry'),
    pytest.param('no_usable_quote', None, GOOD_UNDEFINED, BAD_UNDEFINED, id='no_usable_quote'),
    pytest.param('input_missing', None, GOOD_MISSING, BAD_MISSING, id='input_missing'),
]


@pytest.mark.parametrize(('status', 'value', 'good', 'bad'), VERIFY_KINDS)
def test_verify_accepts_the_right_state_in_neon(verifying, capsys, status, value, good, bad):
    for state in good:
        verifying.set_day(VERIFY_DAY, [(7, status, value)], [neon_state(7, *state)])

        assert verifying.run(VERIFY_DAY) == 0, state

        out = capsys.readouterr().out
        assert 'MISMATCH' not in out
        assert f'{VERIFY_DAY} fires=1 ok=1' in out


@pytest.mark.parametrize(('status', 'value', 'good', 'bad'), VERIFY_KINDS)
def test_verify_fails_a_wrong_state_in_neon_and_names_the_fire(
    verifying, capsys, status, value, good, bad
):
    for state in bad:
        verifying.set_day(VERIFY_DAY, [(7, status, value), (8, 'sold', 1.0)], [
            neon_state(7, *state), neon_state(8, 1.0, 'fulltape', 2)
        ])

        assert verifying.run(VERIFY_DAY) == 1, state

        out = capsys.readouterr().out
        assert f'MISMATCH {VERIFY_DAY} id=7 ({status})' in out, state
        assert 'id=8' not in out  # the right one is not named
        assert f'{VERIFY_DAY} fires=2 ok=1 mismatches=1' in out


def test_verify_allows_exactly_a_hundredth_off_and_no_more(verifying, capsys):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5099, 'fulltape', 2)])
    assert verifying.run(VERIFY_DAY) == 0
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5101, 'fulltape', 2)])
    assert verifying.run(VERIFY_DAY) == 1
    assert study.VERIFY_TOLERANCE == 0.01


def test_a_fire_inserted_since_the_extract_is_counted_not_failed(verifying, capsys):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [
        neon_state(7, 12.5, 'fulltape', 2), neon_state(99, None, None, None)
    ])

    assert verifying.run(VERIFY_DAY) == 0

    out = capsys.readouterr().out
    assert f'{VERIFY_DAY} fires=1 ok=1 new_since_extract=1' in out
    assert 'MISMATCH' not in out


def test_a_fire_neon_no_longer_has_is_a_mismatch(verifying, capsys):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5), (8, 'sold', 3.0)], [neon_state(7, 12.5, 'fulltape', 2)])

    assert verifying.run(VERIFY_DAY) == 1

    assert f'MISMATCH {VERIFY_DAY} id=8' in capsys.readouterr().out


def test_verify_goes_through_every_date_and_exits_1_on_any_mismatch(
    verifying, capsys, ledger_store
):
    verifying.set_day('2026-05-20', [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])
    verifying.set_day('2026-05-21', [(8, 'sold', 12.5)], [neon_state(8, 1.0, 'fulltape', 2)])
    verifying.set_day('2026-05-22', [(9, 'sold', 12.5)], [neon_state(9, 12.5, 'fulltape', 2)])

    assert verifying.run('2026-05-20', '2026-05-21', '2026-05-22') == 1

    out = capsys.readouterr().out
    assert '2026-05-20 fires=1 ok=1' in out
    assert 'MISMATCH 2026-05-21 id=8' in out
    assert '2026-05-22 fires=1 ok=1' in out
    assert verifying.db.queries('lottery_finder_fires') == [('2026-05-20',), ('2026-05-21',), ('2026-05-22',)]
    assert all(conn.closed for conn in verifying.db.connections)
    # The dates it checked are the window; it writes no report, so it keeps none.
    start, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert start['params'] == {
        'out_dir': str(verifying.out_dir),
        'env_file': None,
        'command': 'verify',
        'dates': ['2026-05-20', '2026-05-21', '2026-05-22'],
    }
    assert finish['observed_window'] == {'start': '2026-05-20', 'end': '2026-05-22'}
    assert finish['attachments'] == []
    assert finish['variants'] == []
    assert finish['metrics'] == {}


def test_verify_of_a_date_outside_the_study_fails_that_date_and_ends_the_run_in_error(
    verifying, capsys, ledger_store
):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])
    outside = '2025-12-31'  # the study starts on 2026-01-02

    # Not through `_recorded`: the run's first cause is the window, not the exit code.
    code = study.main(
        ['--out-dir', str(verifying.out_dir), 'verify', '--dates', outside, VERIFY_DAY]
    )

    # The date is named as failed, as any date that can't be checked is, and the
    # other date is still checked.
    assert code == 1
    captured = capsys.readouterr()
    assert f'{outside} FAILED: LedgerWindowError' in captured.err
    # The operator is told why, in the study's own words and values: the exception's
    # text is not printed.
    assert (
        f'{outside} is outside the study ({study.STUDY_FROM}..{study.STUDY_TO})'
        in captured.err
    )
    assert 'declared window' not in captured.err
    assert f'{VERIFY_DAY} fires=1 ok=1' in captured.out
    assert verifying.db.queries('lottery_finder_fires') == [(VERIFY_DAY,)]
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['status'] == 'error'
    assert finish['error']['type'] == 'LedgerWindowError'
    assert outside in finish['error']['message']


def test_verify_reads_and_never_writes(verifying):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])

    assert verifying.run(VERIFY_DAY) == 0

    # FakeCursor fails any statement that is not a SELECT; and only fires were read.
    assert [sql for sql, _ in verifying.db.statements if 'FROM lottery_finder_fires' not in sql] == []
    assert all(sql.lstrip().upper().startswith('SELECT') for sql, _ in verifying.db.statements)
    assert all('UPDATE' not in sql.upper() and 'INSERT' not in sql.upper() for sql, _ in verifying.db.statements)


def test_verify_refuses_overnight(verifying, monkeypatch, capsys):
    freeze_clock(monkeypatch, datetime(2026, 12, 9, 22, 0, tzinfo=CT))
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])

    assert verifying.run(VERIFY_DAY) == 2

    assert 'Neon sleeps' in capsys.readouterr().err
    verifying.connect.assert_not_called()
    verifying.resolve.assert_not_called()


def test_verify_stops_when_neon_goes_to_sleep_mid_run(
    verifying, monkeypatch, capsys, ledger_store
):
    verifying.set_day('2026-05-20', [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])
    verifying.set_day('2026-05-21', [(8, 'sold', 12.5)], [neon_state(8, 12.5, 'fulltape', 2)])
    freeze_clock(
        monkeypatch,
        datetime(2026, 12, 9, 17, 0, tzinfo=CT),  # main
        datetime(2026, 12, 9, 17, 59, tzinfo=CT),  # before the first date
        datetime(2026, 12, 9, 18, 0, tzinfo=CT),  # before the second, and after
    )

    assert verifying.run('2026-05-20', '2026-05-21') == 2

    assert verifying.db.queries('lottery_finder_fires') == [('2026-05-20',)]
    captured = capsys.readouterr()
    assert 'stopped before 2026-05-21' in captured.err
    # The last line still comes, and says where it stopped.
    assert 'verify: dates=2 mismatches=0 failed=0 stopped_before=2026-05-21' in captured.out
    # Only the date it checked is observed: the one it stopped before was never read.
    _, finish = ledger_fakes.the_run(ledger_store, SLUG)
    assert finish['observed_window'] == {'start': '2026-05-20', 'end': '2026-05-20'}


def test_verify_that_stops_for_the_night_after_a_mismatch_exits_1_and_still_sums_up(
    verifying, monkeypatch, capsys
):
    verifying.set_day('2026-05-20', [(7, 'sold', 12.5)], [neon_state(7, 1.0, 'fulltape', 2)])
    verifying.set_day('2026-05-21', [(8, 'sold', 12.5)], [neon_state(8, 12.5, 'fulltape', 2)])
    freeze_clock(
        monkeypatch,
        datetime(2026, 12, 9, 17, 0, tzinfo=CT),
        datetime(2026, 12, 9, 17, 59, tzinfo=CT),
        datetime(2026, 12, 9, 18, 0, tzinfo=CT),
    )

    assert verifying.run('2026-05-20', '2026-05-21') == 1  # a mismatch outranks the stop

    captured = capsys.readouterr()
    assert 'MISMATCH 2026-05-20 id=7' in captured.out
    assert 'verify: dates=2 mismatches=1 failed=0 stopped_before=2026-05-21' in captured.out
    assert 'stopped before 2026-05-21' in captured.err


def test_verify_names_a_database_error_by_its_class_only(verifying, capsys):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])
    verifying.db.errors[VERIFY_DAY] = psycopg2.OperationalError(
        'connection to postgresql://trader:hunter2@db.example.neon.tech/neondb lost'
    )

    assert verifying.run(VERIFY_DAY) == 1

    captured = capsys.readouterr()
    assert f'{VERIFY_DAY} FAILED: OperationalError' in captured.err
    assert 'hunter2' not in captured.out + captured.err
    assert 'postgresql://' not in captured.out + captured.err
    assert all(conn.closed for conn in verifying.db.connections)


def test_verify_never_shows_the_connection_text(verifying, capsys):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])
    verifying.connect.side_effect = refuses_after_printing_the_dsn

    assert verifying.run(VERIFY_DAY) == 1

    err = assert_nothing_of_the_dsn_was_shown(capsys)
    assert f'{VERIFY_DAY} FAILED: RuntimeError' in err


def test_verify_names_a_date_with_no_per_fire_file(verifying, capsys):
    assert verifying.run(VERIFY_DAY) == 1

    err = capsys.readouterr().err
    assert f'{VERIFY_DAY} FAILED: FileNotFoundError' in err
    assert 'report' in err  # which command writes it


def test_verify_wants_dates_and_dates_that_are_dates(verifying, capsys, ledger_store):
    for argv in (['verify'], ['verify', '--dates'], ['verify', '--dates', '2026-5-20'],
                 ['verify', '--dates', 'yesterday'], ['verify', '--dates', '2026-13-45'],
                 ['verify', '--dates', DAY, '2026-02-30'], ['verify', '--dates', '20260520']):
        with pytest.raises(SystemExit) as stop:
            study.main(['--out-dir', str(verifying.out_dir), *argv])
        assert stop.value.code == 2
    verifying.connect.assert_not_called()
    assert ledger_fakes.runs(ledger_store.client, SLUG) == []  # no usage error opens a run


def test_verify_without_an_env_file_exits_2(verifying, capsys):
    verifying.resolve.return_value = None

    assert verifying.run(VERIFY_DAY) == 2

    assert 'pass --env-file' in capsys.readouterr().err
    verifying.connect.assert_not_called()


def test_verify_loads_the_env_file_it_resolved(verifying):
    verifying.set_day(VERIFY_DAY, [(7, 'sold', 12.5)], [neon_state(7, 12.5, 'fulltape', 2)])

    assert verifying.run(VERIFY_DAY) == 0

    verifying.load_env.assert_called_once_with(verifying.resolve.return_value)


# ── What the report tells the owner ─────────────────────────────────────────


def a_list_world():
    """Eight tickers with the quintile each of the four lists gives them. H2S,
    S2H and BOTH change sides between the frozen list and the new rule; ASKONLY,
    ASKUP and BOTH between the new rule and the new rule at the ask. REFITONLY
    differs between the two refits only, so it is no flip. NOROW has no row."""
    rows = {'H2S', 'S2H', 'ASKONLY', 'ASKUP', 'BOTH', 'REFITONLY', 'ALWAYS_HIDDEN'}
    lists = {
        'now': {'H2S': 1, 'S2H': 4, 'ASKONLY': 4, 'ASKUP': 1, 'BOTH': 2, 'REFITONLY': 4, 'ALWAYS_HIDDEN': 1},
        'stored': {
            'H2S': 1, 'S2H': 4, 'ASKONLY': 4, 'ASKUP': 1, 'BOTH': 2, 'REFITONLY': 1, 'ALWAYS_HIDDEN': 1,
            'NOROW': 5,
        },
        'new': {
            'H2S': 4, 'S2H': 2, 'ASKONLY': 3, 'ASKUP': 2, 'BOTH': 4, 'REFITONLY': 4, 'ALWAYS_HIDDEN': 2,
            'NOROW': 1,
        },
        'new_ask': {
            'H2S': 4, 'S2H': 2, 'ASKONLY': 2, 'ASKUP': 4, 'BOTH': 1, 'REFITONLY': 4, 'ALWAYS_HIDDEN': 2,
            'NOROW': 1,
        },
    }
    return lists, rows, study._empty_part(DAY, None, None, 0.0).slim


def test_a_flip_is_the_frozen_list_against_the_new_rule_and_says_which_way():
    lists, rows, slim = a_list_world()

    frame = study.list_frame(lists, rows, slim)

    # The flips first, then the changes at the ask, then the rest, each by ticker
    # (ALWAYS_HIDDEN sorts ahead of the ask changes, so a sort on flips alone
    # would put it among them).
    assert frame['ticker'].tolist() == [
        'BOTH', 'H2S', 'S2H', 'ASKONLY', 'ASKUP', 'ALWAYS_HIDDEN', 'NOROW', 'REFITONLY'
    ]
    by = frame.set_index('ticker')
    assert by['flips'].to_dict() == {
        'BOTH': True, 'H2S': True, 'S2H': True, 'ASKONLY': False, 'ASKUP': False,
        'NOROW': False, 'REFITONLY': False, 'ALWAYS_HIDDEN': False,
    }
    assert by['flip_direction'].to_dict() == {
        'BOTH': 'hidden to shown', 'H2S': 'hidden to shown', 'S2H': 'shown to hidden',
        'ASKONLY': '', 'ASKUP': '', 'NOROW': '', 'REFITONLY': '', 'ALWAYS_HIDDEN': '',
    }
    assert by['ask_flips'].to_dict() == {
        'BOTH': True, 'H2S': False, 'S2H': False, 'ASKONLY': True, 'ASKUP': True,
        'NOROW': False, 'REFITONLY': False, 'ALWAYS_HIDDEN': False,
    }
    assert by['ask_flip_direction'].to_dict() == {
        'BOTH': 'shown to hidden', 'H2S': '', 'S2H': '', 'ASKONLY': 'shown to hidden',
        'ASKUP': 'hidden to shown', 'NOROW': '', 'REFITONLY': '', 'ALWAYS_HIDDEN': '',
    }


def test_the_list_section_counts_the_flips_by_direction_and_the_changes_at_the_ask():
    lists, rows, slim = a_list_world()
    lines = study._list_section(study.list_frame(lists, rows, slim), '2026-06-17')
    text = '\n'.join(lines)

    flips = next(line for line in lines if line.startswith('- *now to new rule*'))
    asks = next(line for line in lines if line.startswith('- *new rule to the ask*'))
    assert '3 of 8 tickers change sides' in flips
    assert '2 hidden to shown, 1 shown to hidden' in flips
    assert '3 of 8 tickers change sides' in asks
    assert '1 hidden to shown, 2 shown to hidden' in asks
    table = table_after(text, '| ticker')
    assert table[0][:3] == ['ticker', 'now to new rule', 'new rule to the ask']
    assert {r[0]: r[1:3] for r in table[1:]} == {
        'BOTH': ['hidden to shown', 'shown to hidden'],
        'H2S': ['hidden to shown', ''],
        'S2H': ['shown to hidden', ''],
        'ASKONLY': ['', 'shown to hidden'],
        'ASKUP': ['', 'hidden to shown'],
        'NOROW': ['', ''],
        'REFITONLY': ['', ''],
        'ALWAYS_HIDDEN': ['', ''],
    }


def test_a_list_that_does_not_move_says_so_in_both_counts():
    quiet = {'AAA': 1, 'BBB': 4}
    lists = dict.fromkeys(('now', 'stored', 'new', 'new_ask'), quiet)
    slim = study._empty_part(DAY, None, None, 0.0).slim

    lines = study._list_section(study.list_frame(lists, {'AAA', 'BBB'}, slim), '2026-06-17')

    flips = next(line for line in lines if line.startswith('- *now to new rule*'))
    asks = next(line for line in lines if line.startswith('- *new rule to the ask*'))
    assert flips.count('0 of 2 tickers change sides (0 hidden to shown, 0 shown to hidden)') == 1
    assert asks.count('0 of 2 tickers change sides (0 hidden to shown, 0 shown to hidden)') == 1


def numbers_pair(chosen_mean, chosen_score, hold_mean, hold_score) -> pd.DataFrame:
    rows = [
        {
            'method': method, 'entries': 10, 'mean': mean, 'median': mean, 'win_share': 0.1,
            'minutes': 5.0, 'no_quote_share': np.nan, 'day_score': score, 'days': 4,
        }
        for method, mean, score in (
            ('chosen', chosen_mean, chosen_score), ('hold', hold_mean, hold_score)
        )
    ]
    return pd.DataFrame(rows, columns=study._NUMBER_COLUMNS)


@pytest.mark.parametrize(
    ('figures', 'says', 'does_not_say'),
    [
        # Beats holding on both.
        (
            (2.0, 0.5, -1.0, -0.2),
            ['beat holding to the close on the mean (+2.0% against -1.0%)',
             'and beat it on the day score (0.50 against -0.20)'],
            ['do not beat', 'does not beat'],
        ),
        # Loses on both: the report says the rule does not beat holding.
        (
            (-2.0, -0.5, 1.0, 0.3),
            ['do not beat holding to the close on the mean (-2.0% against +1.0%)',
             'and do not beat it on the day score (-0.50 against 0.30)',
             'The rule does not beat holding to the close.'],
            ['settings beat holding', 'and beat it'],
        ),
        # The mean beats it, the day score does not.
        (
            (2.0, -0.5, -1.0, 0.3),
            ['beat holding to the close on the mean (+2.0% against -1.0%)',
             'and do not beat it on the day score (-0.50 against 0.30)'],
            ['The rule does not beat'],
        ),
        # The day score beats it, the mean does not.
        (
            (-2.0, 0.5, -1.0, 0.3),
            ['do not beat holding to the close on the mean (-2.0% against -1.0%)',
             'and beat it on the day score (0.50 against 0.30)'],
            ['The rule does not beat'],
        ),
        # A tie is not a win.
        (
            (1.0, 0.4, 1.0, 0.4),
            ['do not beat holding to the close on the mean (+1.0% against +1.0%)',
             'and do not beat it on the day score (0.40 against 0.40)',
             'The rule does not beat holding to the close.'],
            ['settings beat holding', 'and beat it'],
        ),
        # Ahead by a hair that the printed figures do not show: the line prints
        # equal figures, so it must not say one beat the other.
        (
            (1.04, 0.404, 1.0, 0.40),
            ['do not beat holding to the close on the mean (+1.0% against +1.0%)',
             'and do not beat it on the day score (0.40 against 0.40)',
             'The rule does not beat holding to the close.'],
            ['settings beat holding', 'and beat it'],
        ),
        # Only the day score is a printed tie; the mean is a real win.
        (
            (2.0, 0.404, -1.0, 0.40),
            ['beat holding to the close on the mean (+2.0% against -1.0%)',
             'and do not beat it on the day score (0.40 against 0.40)'],
            ['The rule does not beat', 'and beat it'],
        ),
        # No day score to compare: no claim about it.
        (
            (-2.0, np.nan, 1.0, np.nan),
            ['do not beat holding to the close on the mean (-2.0% against +1.0%)',
             'the day score cannot be compared (fewer than two days differ)',
             'The rule does not beat holding to the close.'],
            ['and beat it', 'and do not beat it'],
        ),
        (
            (2.0, np.nan, 1.0, 0.3),
            ['beat holding to the close on the mean (+2.0% against +1.0%)',
             'the day score cannot be compared (fewer than two days differ)'],
            ['The rule does not beat'],
        ),
    ],
)
def test_the_report_says_whether_the_rule_beats_holding_to_the_close(figures, says, does_not_say):
    line = study._against_hold(numbers_pair(*figures))

    assert line.startswith('On the entries every method prices, the chosen settings ')
    for text in says:
        assert text in line
    for text in does_not_say:
        assert text not in line


def test_each_window_says_whether_the_rule_beats_holding_to_the_close(reported):
    text = section(reported.text, 4)
    answers = []
    for heading in ('### Tune window', '### Confirm window'):
        start = text.index(heading)
        end = text.find('### ', start + 4)
        block = text[start: end if end > 0 else len(text)]
        # The line sets the figures of the second table (the entries every method
        # prices) against each other, and sits under it.
        common = table_after(block[block.index('Entries every method prices'):], '| method')
        rows = {r[0]: r for r in common[1:]}
        chosen, hold = rows['chosen settings'], rows['hold to the close']
        found = [
            row for row in block.splitlines()
            if row.startswith('On the entries every method prices, the chosen settings')
        ]
        assert len(found) == 1, heading
        said = found[0]
        mean = f'on the mean ({chosen[2]} against {hold[2]})'
        score = f'on the day score ({chosen[-1]} against {hold[-1]})'
        assert mean in said and score in said
        beats_mean = float(chosen[2].rstrip('%')) > float(hold[2].rstrip('%'))
        beats_score = float(chosen[-1]) > float(hold[-1])
        assert (f'the chosen settings beat holding to the close {mean}' in said) == beats_mean
        assert (f'and beat it {score}' in said) == beats_score
        answers.append((beats_mean, beats_score))
    # The sample world answers differently in its two windows, so this reads both ways.
    assert len(set(answers)) == 2


def ask_gap_world(tmp_path):
    """A confirm-window day with an entry the recorded entry prices and the ask
    leaves without a value (fire 1: it reaches the screen after the last quote
    of the session), one with no net flow (fire 2, input_missing) and one that
    entered under 0.10 (fire 3)."""
    written = random_day(
        DAY, seed=3, n_fires=14, tickers=('TSLA', 'NVDA', 'AAPL'), rising=('AAPL',), stored=True
    )
    fires = written.fires

    def stamp(*args) -> pd.Timestamp:
        return pd.Timestamp(ct(DAY, *args)).tz_convert('UTC').as_unit('us')

    late = fires['id'] == 1
    fires.loc[late, 'trigger_time_ct'] = stamp(14, 45)
    fires.loc[late, 'entry_time_ct'] = stamp(14, 45, 1)
    fires.loc[late, 'inserted_at'] = stamp(15, 0, 30)
    fires.loc[fires['id'] == 2, 'underlying_symbol'] = 'ZZZ'
    fires.loc[fires['id'] == 3, 'entry_price'] = 0.05
    write_day(tmp_path, DAY, written)
    return written


def test_the_ask_lines_count_only_the_entries_the_ask_alone_leaves_without_a_value(tmp_path):
    written = ask_gap_world(tmp_path)
    part = study.report_day(tmp_path, DAY, A_WIDE_ONE, 'confirm', keep_feed=False)
    entries = study.first_entries(written.fires)
    inputs, left_out = study.prepare_day(tmp_path, DAY, entries)
    assert left_out == {2: 'input_missing'}  # the world holds an entry with no net flow

    lines = study._numbers_section({'confirm': part.wide})

    for name, settings in (('chosen', A_WIDE_ONE), ('defaults', THE_DEFAULTS)):
        at_recorded = study.price(inputs, settings).set_index('id')['pct']
        at_ask = study.price(inputs, settings, at_ask=True).set_index('id')['pct']
        priced = int(at_recorded.notna().sum())
        lost = int((at_recorded.notna() & at_ask.isna()).sum())
        assert lost == 1  # fire 1, and not the entry with no net flow
        # Every blank ask value is one more: the world can tell the two counts apart.
        assert int(part.wide[f'{name}_ask_pct'].isna().sum()) == lost + 1
        label = study._LABELS[f'{name}_ask']
        line = next(row for row in lines if row.startswith(f'- {label}:'))
        assert (
            f'{lost} of the {priced} entries it prices at the recorded entry are left without a '
            'value at the ask (no_usable_quote 1)'
        ) in line


def test_the_numbers_count_the_first_entries_under_the_feeds_floor(tmp_path):
    ask_gap_world(tmp_path)
    part = study.report_day(tmp_path, DAY, A_WIDE_ONE, 'confirm', keep_feed=False)

    text = '\n'.join(study._numbers_section({'confirm': part.wide}))

    n = len(part.wide)
    assert (
        f'1 of {n} first entries ({1 / n:.1%}) have an entry price under $0.10, which the feed '
        'never shows. Every row here keeps them.'
    ) in text
    # The entry price travels with each entry, for this count and the hiding test.
    assert part.wide.set_index('id').loc[3, 'entry_price'] == pytest.approx(0.05)
    assert part.entries.set_index('id').loc[3, 'entry_price'] == pytest.approx(0.05)
    assert (part.entries['entry_price'] >= study.MIN_ALERT_ENTRY_PRICE).sum() == n - 1


def test_the_numbers_say_which_rows_do_not_sell_at_the_bid_from_the_recorded_entry(reported):
    intro = section(reported.text, 4).split('### Tune window')[0]

    assert 'with two exceptions' in intro
    assert "*Today's stored value*" in intro and 'sells at the mid of the minute' in intro
    assert 'hindsight' in intro and 'the next row sells at the same moments at the bid' in intro
    assert 'The *entry at the ask* rows' in intro and 'buy at the ask' in intro
    assert 'Returns are from the recorded entry price to the bid at the sale, in percent.' not in intro


def hiding_world():
    """Five tickers, a month start of 2026-10-01 and four live days. Before it,
    AAA and BBB do worst (and are hidden); after it they do best, which a list
    built from the fires up to AS_OF (2026-12-09) would read."""
    def fired(day: str, ticker: str, wins: int, losses: int):
        stamp = pd.Timestamp(f'{day} 12:00', tz=CT).tz_convert('UTC')
        return [(ticker, stamp, 100.0)] * wins + [(ticker, stamp, 0.0)] * losses

    rows = []
    for ticker, wins in zip(('AAA', 'BBB', 'CCC', 'DDD', 'EEE'), (0, 2, 6, 9, 12), strict=True):
        rows += fired('2026-09-20', ticker, wins, 12 - wins)
    for ticker in ('AAA', 'BBB'):
        rows += fired('2026-10-05', ticker, 40, 0)
    for ticker in ('CCC', 'DDD', 'EEE'):
        rows += fired('2026-10-05', ticker, 0, 40)
    slim = pd.DataFrame(
        {
            'underlying_symbol': pd.Series([r[0] for r in rows], dtype='str'),
            'trigger_time_ct': pd.Series([r[1] for r in rows]).astype('datetime64[us, UTC]'),
            'new': pd.Series([r[2] for r in rows], dtype='float64'),
        }
    )

    def entry(day, ticker, pct, price=1.0):
        return {'date': day, 'underlying_symbol': ticker, 'pct': pct, 'entry_price': price}

    entries = []
    for k, day in enumerate(('2026-10-02', '2026-10-05', '2026-10-06')):
        entries += [entry(day, 'AAA', -10.0 - k), entry(day, 'BBB', -10.0 - k)]
        entries += [entry(day, t, 10.0 + k) for t in ('CCC', 'DDD', 'EEE')]
    entries.append(entry('2026-10-02', 'AAA', -70.0, price=0.05))  # under the feed's floor
    frame = pd.DataFrame(entries)
    frame['id'] = range(len(frame))
    parts = [dataclasses.replace(study._empty_part('2026-09-20', None, None, 0.0), live=True)]
    for day in ('2026-10-02', '2026-10-05', '2026-10-06'):
        parts.append(
            dataclasses.replace(
                study._empty_part(day, None, None, 0.0),
                live=True,
                entries=frame[frame['date'] == day].reset_index(drop=True),
            )
        )
    return parts, slim


@pytest.fixture
def hiding_study(monkeypatch):
    monkeypatch.setattr(study, 'MONTH_STARTS', ('2026-10-01',))
    monkeypatch.setattr(study, 'HIDING_MIN_SESSIONS', 1)


def test_a_months_hidden_list_is_built_from_the_fires_before_its_start(hiding_study):
    parts, slim = hiding_world()
    names = ('AAA', 'BBB', 'CCC', 'DDD', 'EEE')

    lines = study._hiding_section(parts, slim, dict.fromkeys(names, 3), set(names))

    table = table_after('\n'.join(lines), '| month start')
    month = next(r for r in table if r[0] == '2026-10-01')
    # Before 2026-10-01, AAA and BBB rank last: they are the hidden tickers. Each
    # day's hidden mean is theirs (-10, -11, -12 and -70 on the first day for
    # the AAA entry under the floor); the shown mean is CCC, DDD and EEE's.
    assert month[1:5] == ['3', '-17.7%', '+11.0%', '-28.7%']
    # Guard: a list read from the fires up to AS_OF would hide two others.
    leaked = study.refit_list(slim, 'new', study.AS_OF, dict.fromkeys(names, 3), set(names))
    assert study.hidden_set(leaked, set(names)) == {'CCC', 'DDD'}


def test_a_second_pooled_line_leaves_out_the_entries_the_feed_never_shows(hiding_study):
    parts, slim = hiding_world()
    names = ('AAA', 'BBB', 'CCC', 'DDD', 'EEE')

    lines = study._hiding_section(parts, slim, dict.fromkeys(names, 3), set(names))

    table = table_after('\n'.join(lines), '| month start')
    pooled = next(r for r in table if r[0] == 'pooled')
    feed_pooled = next(r for r in table if r[0].startswith('pooled, entries the feed shows'))
    assert feed_pooled[0] == 'pooled, entries the feed shows ($0.10 or more)'
    # All entries: day differences -40, -22, -24. Without the 0.05 entry: -20, -22, -24.
    mean, low, high = t_interval([-40.0, -22.0, -24.0])
    assert pooled[1:6] == [
        '3', '-17.7%', '+11.0%', f'{mean:+.1f}%', f'{low:+.1f}% to {high:+.1f}%'
    ]
    mean, low, high = t_interval([-20.0, -22.0, -24.0])
    assert feed_pooled[1:6] == [
        '3', '-11.0%', '+11.0%', f'{mean:+.1f}%', f'{low:+.1f}% to {high:+.1f}%'
    ]
    # No verdict on the second line: the Verdict reads the first.
    assert feed_pooled[6] == ''
    assert pooled[6] == 'hiding helps'
    text = '\n'.join(lines)
    assert 'Verdict: **hiding helps**' in text
    assert 'The lists are still the ones built from every fire' in text


def test_the_feed_pooled_line_exists_with_no_entry_at_all(hiding_study):
    names = ('AAA', 'BBB')
    parts = [study._empty_part(DAY, None, None, 0.0)]
    slim = study._empty_part(DAY, None, None, 0.0).slim

    lines = study._hiding_section(parts, slim, dict.fromkeys(names, 3), set(names))

    table = table_after('\n'.join(lines), '| month start')
    assert [r[0] for r in table][-2:] == [
        'pooled', 'pooled, entries the feed shows ($0.10 or more)'
    ]
    assert "can't tell" in '\n'.join(lines)


def churn_world():
    """Five tickers and three sessions. The new-rule list at the start of each
    session hides {AAA, BBB}, then {BBB, CCC}, then {BBB, EEE}: two tickers change
    sides each time. The fires that move it come on the days before each session
    after the first."""
    def fired(day: str, ticker: str, wins: int, losses: int):
        stamp = pd.Timestamp(f'{day} 12:00', tz=CT).tz_convert('UTC')
        return [(ticker, stamp, 100.0)] * wins + [(ticker, stamp, 0.0)] * losses

    rows = []
    for ticker, wins in zip(('AAA', 'BBB', 'CCC', 'DDD', 'EEE'), (0, 1, 5, 8, 10), strict=True):
        rows += fired('2026-10-25', ticker, wins, 10 - wins)
    rows += fired('2026-11-02', 'AAA', 30, 0)  # AAA climbs out of the bottom two
    rows += fired('2026-11-03', 'EEE', 0, 30)  # and EEE falls into them
    return pd.DataFrame(
        {
            'underlying_symbol': pd.Series([r[0] for r in rows], dtype='str'),
            'trigger_time_ct': pd.Series([r[1] for r in rows]).astype('datetime64[us, UTC]'),
            'new': pd.Series([r[2] for r in rows], dtype='float64'),
        }
    )


def churn_line(slim: pd.DataFrame, sessions: list[str]) -> str:
    names = ('AAA', 'BBB', 'CCC', 'DDD', 'EEE')
    feed = pd.DataFrame(
        {
            'id': [1], 'date': [sessions[0]],
            'underlying_symbol': pd.Series(['AAA'], dtype='str'),
            'score': pd.array([14], dtype='Int64'), 'direction_gated': [False],
        }
    )
    rated = dict.fromkeys(names, 3)
    lists = dict.fromkeys(('now', 'stored', 'new', 'new_ask'), rated)
    lines = study._feed_section(
        feed, sessions, lists, set(names), rated, slim,
        {'tier1_min_score': 16, 'tier2_min_score': 12},
    )
    return next(line for line in lines if 'change sides' in line)


def test_the_tickers_that_change_sides_are_counted_from_each_sessions_own_start():
    slim = churn_world()
    names = {'AAA', 'BBB', 'CCC', 'DDD', 'EEE'}
    # The hidden set at each session's start, by hand: the base fires rank AAA,
    # BBB lowest; AAA's 30 wins (11-02) lift it out and CCC drops in; EEE's 30
    # losses (11-03) put it in and CCC out.
    for day, hidden in (
        ('2026-11-02', {'AAA', 'BBB'}), ('2026-11-03', {'BBB', 'CCC'}), ('2026-11-04', {'BBB', 'EEE'})
    ):
        listed = study.refit_list(slim, 'new', pd.Timestamp(day, tz=CT), dict.fromkeys(names, 3), names)
        assert study.hidden_set(listed, names) == hidden, day

    line = churn_line(slim, ['2026-11-02', '2026-11-03', '2026-11-04'])

    assert 'change sides from one session to the next' in line
    assert ': 2.0 (over 2 session pairs)' in line


def test_a_single_session_has_no_pair_of_sessions_to_compare():
    line = churn_line(churn_world(), ['2026-11-02'])

    assert 'needs two sessions' in line


def test_tune_names_the_best_setting_over_the_entries_the_feed_shows(tuning, capsys):
    # Three entries a day cost 0.05 against quotes near 1.5, so each is a huge
    # gain, and the setting that wins with them is not the one that wins without.
    for i, day in enumerate(TUNE_DAYS):
        written = random_day(day, 30 + i, n_fires=10)
        written.fires.loc[written.fires['id'].isin([2, 3, 4]), 'entry_price'] = 0.05
        write_day(tuning.out_dir, day, written)
        tuning.written[day] = written

    assert tuning.run() == 0

    out = capsys.readouterr().out
    # By hand: each setting's day score over the first entries priced 0.10 or more.
    scores, counts = [], []
    for settings in study.GRID:
        pct, days = [], []
        for day in TUNE_DAYS:
            entries = study.first_entries(tuning.written[day].fires)
            inputs, _ = study.prepare_day(tuning.out_dir, day, entries)
            priced = study.price(inputs, settings)['pct'].to_numpy()
            keep = np.array([f.entry_price >= 0.1 for f in inputs])
            pct += priced[keep].tolist()
            days += [day] * int(keep.sum())
        scored = study.day_score(pd.Series(pct), pd.Series(days))
        scores.append(scored.score)
        counts.append(int(np.isfinite(pct).sum()))
    best = int(np.nanargmax(scores))
    expected = (
        f'best over entries of $0.10 or more: {study.GRID[best]} '
        f'score={scores[best]:.4f} entries={counts[best]:,}'
    )
    assert expected in out
    # The choice is still the one over every entry.
    table = tuning.table()
    chosen = tuning.choice()
    assert chosen['score'] == pytest.approx(table['score'].max())
    assert scores[best] != pytest.approx(table['score'].max())  # the filter changed the answer
    assert set(chosen) == {
        'window_min', 'persist_min', 'drop_ratio', 'grace_min', 'trigger_is_peak', 'score'
    }


def test_tune_says_so_when_no_entry_costs_the_feeds_floor(tuning, capsys):
    for i, day in enumerate(TUNE_DAYS):
        written = random_day(day, 30 + i, n_fires=10)
        written.fires['entry_price'] = 0.05
        write_day(tuning.out_dir, day, written)
        tuning.written[day] = written

    assert tuning.run() == 0

    out = capsys.readouterr().out
    assert 'no score over entries of $0.10 or more' in out
    assert 'best over entries' not in out
    assert (tuning.out_dir / 'choice.json').is_file()
