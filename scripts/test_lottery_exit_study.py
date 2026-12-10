"""Tests for the exit study's extract (scripts/lottery_exit_study.py).

Neon and R2 are never reached. The Neon connection and the env-file, R2 and
landed-date helpers of ml/src/anchor_backfill_extract.py are replaced at that
module's boundary; `extract_tape_day` reads a local Parquet through a local
DuckDB connection. Run:

    ml/.venv/Scripts/python -m pytest scripts/test_lottery_exit_study.py -q
"""

from __future__ import annotations

import inspect
import json
import sys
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
