"""Tests for the exit study's extract (scripts/lottery_exit_study.py).

Neon and R2 are never reached. The Neon connection and the env-file, R2 and
landed-date helpers of ml/src/anchor_backfill_extract.py are replaced at that
module's boundary; `extract_tape_day` reads a local Parquet through a local
DuckDB connection. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_lottery_exit_study.py -q
"""

from __future__ import annotations

import gc
import inspect
import json
import re
import shutil
import sys
import weakref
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
import lottery_exit_study as study  # noqa: E402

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
def neon(monkeypatch, tmp_path):
    """Everything `main(['neon'])` reaches outside this file, replaced: the env
    file (never read), the R2 listing, the Neon connection and the active
    weights. The clock reads 10:00 CT unless a test freezes another."""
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
    plumbing.run = lambda: study.main(['--out-dir', str(plumbing.out_dir), 'neon'])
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


def test_neon_writes_the_fires_the_flow_and_the_reference_files(neon):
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
        ('XYZ', minute(1), Decimal('7.00'), Decimal('8.00')),  # fired by nobody
    ]

    assert neon.run() == 0

    out = neon.out_dir
    # Only the study's dates are read: 2025-12-31 is before 2026-01-02 and
    # 2026-12-09 after 2026-12-08. A date with no fires is still a done date.
    assert dates_in(out / 'fires') == [DAY, '2026-05-21']
    assert dates_in(out / 'flow') == [DAY, '2026-05-21']
    assert neon.db.queries('lottery_finder_fires') == [(DAY,), ('2026-05-21',)]
    # One flow query, for the date that had fires: both sides, the fired tickers
    # only, from UTC midnight (the window load_matched_flow reads).
    assert neon.db.queries('net_flow_per_ticker_history') == [
        (['AAPL', 'TSLA'], f'{DAY}T00:00:00Z', f'{DAY}T00:00:00Z')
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
    assert dates_in(neon.out_dir / 'fires') == list(days)
    assert read(neon.out_dir / 'ticker_stats.parquet')['ticker'].tolist() == ['AAPL']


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


def test_one_bad_day_does_not_stop_the_rest_in_neon(neon, capsys):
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


def test_unreadable_weights_stop_the_run_before_any_date(neon, capsys):
    three_days(neon)
    neon.weights.side_effect = _report_weights.ActiveWeightsError(
        '[study] cannot read the active lottery weights (OperationalError); no report written'
    )

    assert neon.run() == 1

    assert 'cannot read the active lottery weights (OperationalError)' in capsys.readouterr().err
    assert neon.db.queries('lottery_finder_fires') == []
    assert not (neon.out_dir / 'fires').exists()
    assert not (neon.out_dir / 'feed_cutoffs.json').exists()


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
def tape(monkeypatch, tmp_path):
    """Everything `main(['tape'])` reaches outside this file: the env file
    (never read), a local DuckDB connection in place of R2's, and the day's
    Parquet in a local folder in place of its s3:// URL."""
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
    plumbing.run = lambda: study.main(['--out-dir', str(plumbing.out_dir), 'tape'])
    return plumbing


def test_tape_extracts_each_date_with_fires_and_no_tape(tape, capsys):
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


def test_a_fired_chain_with_no_prints_shows_in_the_day_line(tape, capsys):
    gone = 'SPXW260520P07000000'  # fired, but the tape has no print for it
    tape.add_day(DAY, fired_chains=(CHAIN_A, gone))

    assert tape.run() == 0

    # Silent in the file; the line is where a short landing shows.
    assert f'{DAY} rows=10 chains=1/2 secs=' in capsys.readouterr().out
    assert set(pq.read_table(study.tape_path(tape.out_dir, DAY))['option_chain_id'].to_pylist()) == {CHAIN_A}


def test_tape_with_nothing_to_do_never_connects(tape):
    tape.add_day(DAY)
    assert tape.run() == 0
    tape.connect.reset_mock()

    assert tape.run() == 0

    tape.connect.assert_not_called()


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


def test_main_wants_a_subcommand_the_study_has():
    # No later task adds a subcommand by this name, so the test outlives them.
    for argv in ([], ['frobnicate']):
        with pytest.raises(SystemExit) as stop:
            study.main(argv)
        assert stop.value.code == 2


def test_the_help_says_what_the_study_is_in_one_whole_sentence(capsys):
    # main() takes the docstring's first line as the description, so the
    # sentence must end on that line.
    first = (study.__doc__ or '').split('\n')[0]
    assert first.endswith('.')

    with pytest.raises(SystemExit) as stop:
        study.main(['--help'])

    assert stop.value.code == 0
    assert ' '.join(first.split()) in ' '.join(capsys.readouterr().out.split())


def test_main_without_an_env_file_exits_2(tape, capsys):
    tape.resolve.return_value = None

    assert tape.run() == 2

    assert 'pass --env-file' in capsys.readouterr().err
    tape.connect.assert_not_called()


def test_the_env_file_option_reaches_the_resolver(tape):
    tape.add_day(DAY)

    code = study.main(['--out-dir', str(tape.out_dir), '--env-file', 'my.env', 'tape'])

    assert code == 0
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

# ── A written study day ─────────────────────────────────────────────────────

SIDES = ('C', 'P')
FIRE_TIMES = ('trigger_time_ct', 'entry_time_ct', 'inserted_at')


@pytest.fixture(autouse=True)
def keep_the_loader_state(monkeypatch):
    """prepare_day points the production loader at the study's folder with
    configure_archive, which sets module state; put it back after every test."""
    for name in ('PARQUET_DIR', 'PARQUET_FILE_PATTERN', 'SOURCE_TAG'):
        monkeypatch.setattr(enrich, name, getattr(enrich, name))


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

    With `stored`, each fire carries the value today's rule gives it (tagged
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
            value, _, _ = enrich.simulate_flow_inversion(
                enrich.resample_minute_mid(prints), flows[(ticker, side)], entry_price, trigger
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
    # Today's rule sums the flow in the order it is given, so the study sorts it.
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
def tuning(monkeypatch, tmp_path):
    """`main(['tune'])` with no env file and no connection to anything: any
    call to the helpers that open one fails the test."""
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
    plumbing.run = lambda: study.main(['--out-dir', str(out_dir), 'tune'])
    plumbing.table = lambda: pd.read_csv(out_dir / 'tune.csv')
    plumbing.choice = lambda: json.loads((out_dir / 'choice.json').read_text(encoding='utf-8'))
    return plumbing


def add_all(tuning, days=TUNE_DAYS, first_seed=30, **kwargs):
    for i, day in enumerate(days):
        tuning.add(day, first_seed + i, **kwargs)


def test_tune_writes_a_row_a_setting_and_the_best_choice(tuning, capsys):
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


def test_tune_never_reads_the_confirm_window(tuning, monkeypatch):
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


def test_tune_stops_when_a_day_has_not_all_its_files(tuning, capsys):
    add_all(tuning)
    study.tape_path(tuning.out_dir, '2026-05-20').unlink()

    assert tuning.run() == 1

    captured = capsys.readouterr()
    assert '2026-05-20' in captured.err
    assert '2026-05-01' not in captured.err
    assert not (tuning.out_dir / 'tune.csv').exists()
    assert not (tuning.out_dir / 'choice.json').exists()


def test_tune_with_no_day_in_the_window_stops(tuning, capsys):
    add_all(tuning, OUTSIDE_DAYS)

    assert tuning.run() == 1

    assert 'no fires file' in capsys.readouterr().err
    assert not (tuning.out_dir / 'choice.json').exists()


def test_tune_with_one_day_has_no_spread_and_so_no_choice(tuning, capsys):
    add_all(tuning, TUNE_DAYS[:1])

    assert tuning.run() == 1

    assert 'no score' in capsys.readouterr().err
    assert not (tuning.out_dir / 'choice.json').exists()


def test_tune_names_a_day_it_cannot_read_by_its_class_only(tuning, capsys):
    add_all(tuning)
    study.fires_path(tuning.out_dir, '2026-05-20').write_bytes(b'not parquet: SECRET-TEXT')

    assert tuning.run() == 1

    captured = capsys.readouterr()
    assert '2026-05-20 FAILED: ArrowInvalid' in captured.err
    assert 'SECRET-TEXT' not in captured.out + captured.err
    assert not (tuning.out_dir / 'tune.csv').exists()
    assert not (tuning.out_dir / 'choice.json').exists()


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


def test_a_failed_tune_write_leaves_no_half_file(tuning, monkeypatch):
    add_all(tuning)

    def half_a_file(self, target, *args, **kwargs):
        Path(target).write_text('window_min,persist', encoding='utf-8')
        raise OSError('disk full')

    monkeypatch.setattr(pd.DataFrame, 'to_csv', half_a_file)

    with pytest.raises(OSError, match='disk full'):
        tuning.run()

    assert not list(tuning.out_dir.rglob('tune.csv*'))
    assert not (tuning.out_dir / 'choice.json').exists()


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
def checking(monkeypatch, tmp_path, passing_world):
    """`main(['check'])` over a world that passes every check: R2 is a local
    folder, the study's own folder holds the days, and Neon is never reached.
    The folders are this test's own copy."""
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
    plumbing.run = lambda: study.main(['--out-dir', str(out_dir), 'check'])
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
    # Today's rule on the old layout (naive times, decimals) gives every stored
    # value back: a misread time would still give values, but not these.
    old = re.search(
        rf"old layout {OLD_DAY}: (\d+) fires hold a value, (\d+) get one from today's "
        r'rule \(100\.0%\), (\d+) equal it \(100\.0%\)',
        out,
    )
    assert old is not None
    held, valued, equal = (int(n) for n in old.groups())
    assert held == valued == equal
    assert held > 10  # a hundred percent of something
    assert out.splitlines()[-1] == 'check: ok'
    checking.neon.assert_not_called()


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
    # The fire's chain is not in the tape, so today's rule finds nothing for it.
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
    # One tagged fire holds no value and today's rule finds none either (its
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
    # With no NVDA flow, half the day's fires have no input: no value from today's rule.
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
