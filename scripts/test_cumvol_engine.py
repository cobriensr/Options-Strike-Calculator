"""Tests for _cumvol_engine, parts 1 and 2: the day frame and the cron's scan minutes,
then the cron walk of the windowed versions.

Every Parquet day is built here with pyarrow, in tmp_path, with the S1+ tape's
column types (TIMESTAMPTZ in microseconds, DOUBLE prices, INTEGER sizes, brace
tags, a DATE expiry). Every websocket tape is a few synthetic lines, gzipped.
The walk's tests (the last section) build their `DayFrame`s by hand: no Parquet,
no DuckDB. No row is a real print and nothing leaves the machine. Run:

    ml/.venv/Scripts/pytest scripts/test_cumvol_engine.py -q
"""

from __future__ import annotations

import dataclasses
import gzip
import itertools
import json
import math
import re
import sys
import warnings
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _cumvol_engine as engine  # noqa: E402
from _cumvol_engine import (  # noqa: E402
    EXCLUDED_ROOTS,
    INDEX_ROOTS,
    PER_CHAIN_MIN_PRINTS,
    PRIOR_FIRE_LOOKBACK_MS,
    SCAN_OFFSET_MS,
    SCAN_WINDOW_MS,
    WINDOWED,
    ChainDay,
    DayFrame,
    Fire,
    _tape_connection,
    cron_scan_ends,
    in_cut,
    load_tape_day,
    load_ws_jsonl_day,
    ms_time,
    occ_root,
    side_from_tags,
    ticks_for,
    walk_windowed,
)
from lottery_detector_py import classify_mode, detect_chain_fires  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent

ET = ZoneInfo('America/New_York')
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
DAY = date(2026, 10, 30)  # a Friday, still on EDT
NAN = float('nan')


def _et(h: int, m: int = 0, s: int = 0, us: int = 0, day: date = DAY) -> datetime:
    """An America/New_York wall-clock instant on `day`."""
    return datetime(day.year, day.month, day.day, h, m, s, us, tzinfo=ET)


def _us(moment: datetime) -> int:
    """Epoch microseconds, by integer arithmetic (no float rounding)."""
    return (moment - EPOCH) // timedelta(microseconds=1)


def _occ(root: str, expiry: date, cp: str, strike: float) -> str:
    """A made-up OCC contract id: root, YYMMDD, C or P, strike x 1000 in 8 digits."""
    return f'{root}{expiry:%y%m%d}{cp}{round(strike * 1000):08d}'


_ids = itertools.count(1)


def _row(**over):
    """One tape row. `cp`, `root` and `expiry` build the chain id unless it is given."""
    cp = over.pop('cp', 'C')
    root = over.pop('root', 'SPXW')
    expiry = over.pop('expiry', DAY)
    strike = over.pop('strike', 6000.0)
    row = {
        'id': f'00000000-0000-4000-8000-{next(_ids):012d}',
        'underlying_symbol': root,
        'option_type': 'call' if cp == 'C' else 'put',
        'strike': strike,
        'expiry': expiry,
        'executed_at': _et(10, 0),
        'price': 1.5,
        'size': 2,
        'underlying_price': 6001.25,
        'tags': '{ask_side,bullish}',
        'implied_volatility': 0.4,
        'delta': 0.3,
        'open_interest': 100,
        'volume': 10,
        'nbbo_ask': 1.6,
        'canceled': False,
    }
    row['option_chain_id'] = _occ(root, expiry, cp, strike)
    row.update(over)
    return row


_COLUMNS = (
    ('id', pa.string()),
    ('underlying_symbol', pa.string()),
    ('option_chain_id', pa.string()),
    ('option_type', pa.string()),
    ('strike', pa.float64()),
    ('expiry', pa.date32()),
    ('executed_at', pa.timestamp('us', tz='UTC')),
    ('price', pa.float64()),
    ('size', pa.int32()),
    ('underlying_price', pa.float64()),
    ('tags', pa.string()),
    ('implied_volatility', pa.float64()),
    ('delta', pa.float64()),
    ('open_interest', pa.int32()),
    ('volume', pa.int32()),
    ('nbbo_ask', pa.float64()),
)


def _write_tape(tmp_path: Path, rows: list[dict], canceled_type: pa.DataType | None = None) -> Path:
    """A one-day tape Parquet in the S1+ layout; `canceled` is a bool (the default) or text column."""
    fields = [*_COLUMNS, ('canceled', canceled_type or pa.bool_())]
    schema = pa.schema(fields)
    table = pa.table({name: [r.get(name) for r in rows] for name, _ in fields}, schema=schema)
    path = tmp_path / f'{DAY.isoformat()}-fulltape.parquet'
    pq.write_table(table, path)
    return path


def _load(tmp_path: Path, rows: list[dict], *, ms_mode='truncate', ids_match=True, **kw) -> DayFrame:
    path = _write_tape(tmp_path, rows, **kw)
    return load_tape_day(path, DAY, ms_mode=ms_mode, ids_match=ids_match)


def _ws_line(**over) -> list:
    """One websocket tape row, in the slot order of replay-day.ts's Row type."""
    ms = over.pop('ms', _us(_et(10, 0)) // 1000)
    cp = over.pop('cp', 'C')
    ticker = over.pop('ticker', 'SPXW')
    expiry = over.pop('expiry', DAY)
    strike = over.pop('strike', 6000)
    slots = {
        'ticker': ticker,
        'chain': _occ(ticker, expiry, cp, strike),
        'type': cp,
        'strike': strike,
        'expiry': expiry.isoformat(),
        'ms': ms,
        'price': 1.5,
        'size': 2,
        'und': 6001.0,
        'side': 'ask',
        'iv': 0.4,
        'delta': 0.3,
        'gamma': 0.01,
        'oi': 100,
    }
    slots.update(over)
    return list(slots.values())


def _write_ws(tmp_path: Path, lines: list, name: str = 'tape.jsonl.gz') -> Path:
    path = tmp_path / name
    with gzip.open(path, 'wt', encoding='utf-8') as fh:
        for line in lines:
            fh.write((line if isinstance(line, str) else json.dumps(line)) + '\n')
    return path


# ── pure helpers ─────────────────────────────────────────────────────────────


def test_constants_are_the_specs():
    assert INDEX_ROOTS == frozenset({'SPXW', 'NDXP'})
    assert EXCLUDED_ROOTS == frozenset({'RUTW'})
    assert SCAN_WINDOW_MS == 7 * 60_000
    assert SCAN_OFFSET_MS == 16_000


@pytest.mark.parametrize(
    ('tags', 'expected'),
    [
        ('{ask_side,bearish}', 'ask'),
        ('{bid_side}', 'bid'),
        ('{mid_side,bullish,index}', 'mid'),
        ('ask_side,bearish', 'ask'),  # the pre-2026-05-04 bare comma list
        ('bid_side', 'bid'),
        ('{bearish, ask_side}', 'ask'),  # a space after the comma
        ('{bid_side,ask_side}', 'bid'),  # the first side tag wins
        ('{bullish}', 'no_side'),
        ('{no_side,bullish}', 'no_side'),
        ('{}', 'no_side'),
        ('', 'no_side'),
        (None, 'no_side'),
    ],
)
def test_side_from_tags_table(tags, expected):
    assert side_from_tags(tags) == expected


def test_occ_root_strips_fifteen_characters():
    assert occ_root('SPXW300101C00001000') == 'SPXW'
    assert occ_root('SPY300101P00450000') == 'SPY'
    assert occ_root('NDXP300101C00020000') == 'NDXP'


@pytest.mark.parametrize(
    ('root', 'dte', 'excluded', 'expected'),
    [
        ('SPY', 0, EXCLUDED_ROOTS, True),
        ('SPY', 1, EXCLUDED_ROOTS, False),  # SPY and IWM are Mode A only
        ('IWM', 2, EXCLUDED_ROOTS, False),
        ('META', 2, EXCLUDED_ROOTS, True),
        ('META', 0, EXCLUDED_ROOTS, False),  # extended-only names have no 0DTE
        ('META', 3, EXCLUDED_ROOTS, True),
        ('META', 4, EXCLUDED_ROOTS, False),
        ('META', -1, EXCLUDED_ROOTS, False),  # an expired chain
        ('SPXW', 0, EXCLUDED_ROOTS, True),
        ('SPXW', 1, EXCLUDED_ROOTS, False),  # V3-only: no multi-day mode
        ('RUTW', 0, EXCLUDED_ROOTS, False),
        ('RUTW', 0, frozenset(), True),
        ('AAPL', 4, EXCLUDED_ROOTS, False),
        ('AAPL', 1, EXCLUDED_ROOTS, True),
        ('ZZZZ', 0, EXCLUDED_ROOTS, False),  # not in either list
        ('SPY', -1, EXCLUDED_ROOTS, False),
    ],
)
def test_in_cut_table(root, dte, excluded, expected):
    assert in_cut(root, dte, excluded) is expected


def test_in_cut_defaults_to_the_study_exclusions():
    assert in_cut('RUTW', 0) is False


def _utc(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, UTC).strftime('%Y-%m-%dT%H:%M:%SZ')


def test_cron_scan_ends_full_day_edt():
    ends = cron_scan_ends(date(2026, 10, 30))
    assert len(ends) == 401
    assert _utc(ends[0]) == '2026-10-30T13:25:16Z'
    assert _utc(ends[-1]) == '2026-10-30T20:05:16Z'
    assert all(b - a == 60_000 for a, b in itertools.pairwise(ends))


def test_cron_scan_ends_after_dst():
    ends = cron_scan_ends(date(2026, 11, 2))
    assert len(ends) == 401
    assert _utc(ends[0]) == '2026-11-02T14:25:16Z'
    assert _utc(ends[-1]) == '2026-11-02T21:05:16Z'


def test_cron_scan_ends_half_day():
    ends = cron_scan_ends(date(2026, 11, 27))
    assert len(ends) == 221
    assert _utc(ends[0]) == '2026-11-27T14:25:16Z'
    assert _utc(ends[-1]) == '2026-11-27T18:05:16Z'


def test_cron_scan_ends_takes_the_offset_given():
    assert _utc(cron_scan_ends(date(2026, 10, 30), 17_000)[0]) == '2026-10-30T13:25:17Z'
    assert cron_scan_ends(date(2026, 10, 30), 0)[0] % 60_000 == 0


def test_cron_scan_ends_holiday_and_weekend_are_empty():
    assert cron_scan_ends(date(2026, 11, 26)) == []  # Thanksgiving
    assert cron_scan_ends(date(2026, 10, 31)) == []  # a Saturday


def test_cron_scan_ends_are_python_ints():
    assert all(type(v) is int for v in cron_scan_ends(date(2026, 11, 27)))


def test_ms_time_truncate_and_round():
    t_us = np.array([1_234_567, 1_234_499, 1_234_500, 1_000_000, 0], dtype=np.int64)
    truncated = ms_time(t_us, 'truncate')
    rounded = ms_time(t_us, 'round')
    assert truncated.tolist() == [1234, 1234, 1234, 1000, 0]
    assert rounded.tolist() == [1235, 1234, 1235, 1000, 0]  # a tie of exactly .5 ms goes up
    assert truncated.dtype == np.int64
    assert rounded.dtype == np.int64


def test_ms_time_rejects_an_unknown_mode():
    with pytest.raises(ValueError, match='ms mode'):
        ms_time(np.array([1], dtype=np.int64), 'ceil')  # type: ignore[arg-type]


def test_tape_connection_session_settings(tmp_path):
    spill = tmp_path / 'spill'
    con = _tape_connection(spill)
    try:
        assert con.execute("SELECT current_setting('threads')").fetchone()[0] == 4
        assert con.execute("SELECT current_setting('memory_limit')").fetchone()[0] == '3.7 GiB'
        assert Path(con.execute("SELECT current_setting('temp_directory')").fetchone()[0]) == spill
        assert con.execute("SELECT current_setting('TimeZone')").fetchone()[0] == 'UTC'
    finally:
        con.close()


# ── load_tape_day ────────────────────────────────────────────────────────────


def test_load_spills_beside_the_tape(tmp_path, monkeypatch):
    """The day's DuckDB spill directory is `.duckdb-tmp` in the tape's own folder (the study's out dir)."""
    seen = []
    real = _tape_connection

    def spy(temp_dir):
        seen.append(temp_dir)
        return real(temp_dir)

    monkeypatch.setattr('_cumvol_engine._tape_connection', spy)
    path = _write_tape(tmp_path, [_row()])
    load_tape_day(path, DAY, ms_mode='truncate', ids_match=True)
    assert seen == [tmp_path / '.duckdb-tmp']


def test_load_maps_every_column(tmp_path):
    when = _et(10, 0, 0, 123_456)
    put = _row(cp='P', strike=5995.0, id='x-1', executed_at=when, tags='{bid_side,bearish}', price=2.25, size=7)
    put_again = _row(
        cp='P',
        strike=5995.0,
        id='x-2',
        executed_at=_et(10, 0, 5),
        tags=None,
        underlying_price=None,
        implied_volatility=None,
        delta=None,
        open_interest=None,
        nbbo_ask=None,
        volume=None,
    )
    frame = _load(tmp_path, [put, put_again])
    chain_id = _occ('SPXW', DAY, 'P', 5995.0)
    assert list(frame.chains) == [chain_id]
    chain = frame.chains[chain_id]
    assert isinstance(chain, ChainDay)
    assert (chain.chain, chain.root, chain.option_type, chain.strike) == (chain_id, 'SPXW', 'P', 5995.0)
    assert (chain.expiry, chain.dte, chain.group) == (DAY, 0, 'index')
    assert chain.t_ms.tolist() == [_us(when) // 1000, _us(_et(10, 0, 5)) // 1000]
    assert chain.price.tolist() == [2.25, 1.5]
    assert chain.size.tolist() == [7, 2]
    assert chain.spot[0] == 6001.25 and math.isnan(chain.spot[1])
    assert chain.iv[0] == 0.4 and math.isnan(chain.iv[1])
    assert chain.delta[0] == 0.3 and math.isnan(chain.delta[1])
    assert chain.oi[0] == 100.0 and math.isnan(chain.oi[1])
    assert chain.ask[0] == 1.6 and math.isnan(chain.ask[1])
    assert chain.side.tolist() == ['bid', 'no_side']
    assert chain.day_cum.tolist() == [7, 9]
    assert chain.uw_cum.tolist() == [10.0, 10.0]
    dtypes = {
        'int64': (chain.t_ms, chain.size, chain.day_cum),
        'float64': (chain.price, chain.spot, chain.iv, chain.delta, chain.oi, chain.ask, chain.uw_cum),
        'object': (chain.side,),
    }
    for name, arrays in dtypes.items():
        assert all(a.dtype == np.dtype(name) for a in arrays), name
    assert frame.day == DAY
    assert (frame.rows_read, frame.rows_kept) == (2, 2)
    assert (frame.null_volume, frame.off_date_rows, frame.bad_size_rows, frame.dup_id_rows) == (1, 0, 0, 0)


def test_load_drops_canceled_nonpositive_off_cut_and_off_date(tmp_path):
    keep = _row(id='keep-1', price=3.0)
    rows = [
        keep,
        _row(canceled=True, price=9.1),  # canceled
        _row(price=0.0),  # a zero price is cut in the query
        _row(size=0, price=9.2),  # bad size
        _row(size=None, price=9.3),  # bad size
        _row(expiry=DAY + timedelta(days=4), price=9.4),  # 4 DTE: outside the query's 0..3
        _row(expiry=DAY - timedelta(days=1), price=9.5),  # an expired chain: negative DTE
        _row(root='META', price=9.6),  # 0DTE on an extended-only name: the query passes it, in_cut drops it
        _row(root='RUTW', price=9.7),  # excluded root
        _row(root='ZZZZ', price=9.8),  # a root in neither list
        _row(executed_at=_et(10, 0, day=DAY - timedelta(days=1)), price=9.9),  # the day before
    ]
    frame = _load(tmp_path, rows)
    kept = [(c.chain, c.price.tolist()) for c in frame.chains.values()]
    assert kept == [(_occ('SPXW', DAY, 'C', 6000.0), [3.0])]
    assert frame.bad_size_rows == 2
    assert frame.off_date_rows == 1
    assert frame.dup_id_rows == 0
    assert frame.rows_kept == 1
    # The query returns what is left after its own cut: price > 0, the root list and 0..3 DTE.
    # Three rows never leave it (price 0, the 4-DTE row, the expired chain), nor RUTW and ZZZZ.
    assert frame.rows_read == len(rows) - 5


@pytest.mark.parametrize(
    ('canceled_type', 'dropped', 'kept'),
    [
        (pa.bool_(), [True], [False, None]),
        (pa.string(), ['t', 'true', 'T', 'TRUE'], ['f', 'false', None, '']),
    ],
    ids=['boolean', 'text'],
)
def test_load_drops_canceled_in_both_encodings(tmp_path, canceled_type, dropped, kept):
    rows = [_row(canceled=v, price=100.0 + i) for i, v in enumerate(dropped)]
    rows += [_row(canceled=v, price=1.0 + i, executed_at=_et(10, 1 + i)) for i, v in enumerate(kept)]
    frame = _load(tmp_path, rows, canceled_type=canceled_type)
    (chain,) = frame.chains.values()
    assert chain.price.tolist() == [1.0 + i for i in range(len(kept))]


def test_load_drops_a_duplicate_id_and_counts_it(tmp_path):
    rows = [
        _row(id='dup-1', price=1.0),
        _row(id='dup-1', price=2.0, executed_at=_et(10, 0, 1)),  # the same print again: dropped
        _row(id='dup-1', price=3.0, executed_at=_et(10, 0, 2)),
        _row(id='other', price=4.0, executed_at=_et(10, 0, 3)),
        # A cancel can reuse the trade's id: dedupe runs over what is left after the cancel drop,
        # so the canceled row must not shadow the live one that follows it.
        _row(id='twin', price=5.0, canceled=True, executed_at=_et(10, 0, 4)),
        _row(id='twin', price=6.0, executed_at=_et(10, 0, 5)),
        # "First" is the first in the file, not the earliest in time.
        _row(id='late', price=7.0, executed_at=_et(10, 0, 9)),
        _row(id='late', price=8.0, executed_at=_et(10, 0, 6)),
        # A row with no id has no identity to repeat.
        _row(id=None, price=9.0, executed_at=_et(10, 0, 7)),
        _row(id=None, price=10.0, executed_at=_et(10, 0, 8)),
    ]
    frame = _load(tmp_path, rows)
    (chain,) = frame.chains.values()
    assert chain.price.tolist() == [1.0, 4.0, 6.0, 9.0, 10.0, 7.0]  # in time order
    assert frame.dup_id_rows == 3
    assert frame.rows_kept == 6


def test_load_keys_on_occ_root_not_underlying_symbol(tmp_path):
    rows = [
        _row(root='SPXW', underlying_symbol='SPX', id='a-1'),  # underlying_symbol is a label that can differ from the root
        _row(root='SPY', strike=600.0, id='a-2'),
        _row(root='NDXP', strike=21000.0, id='a-3'),
        _row(root='QQQ', strike=500.0, id='a-4', underlying_symbol='QQQ'),
    ]
    frame = _load(tmp_path, rows)
    got = {c.chain: (c.root, c.group) for c in frame.chains.values()}
    assert got == {
        _occ('SPXW', DAY, 'C', 6000.0): ('SPXW', 'index'),
        _occ('SPY', DAY, 'C', 600.0): ('SPY', 'main'),
        _occ('NDXP', DAY, 'C', 21000.0): ('NDXP', 'index'),
        _occ('QQQ', DAY, 'C', 500.0): ('QQQ', 'main'),
    }
    assert list(frame.chains) == sorted(frame.chains)  # the chains come back in the order of their ids


def test_load_takes_each_roots_dte_from_the_expiry(tmp_path):
    rows = [
        _row(root='META', strike=700.0, expiry=DAY + timedelta(days=2), id='m-2'),
        _row(root='META', strike=700.0, expiry=DAY + timedelta(days=3), id='m-3'),
        _row(root='SPY', strike=600.0, expiry=DAY + timedelta(days=1), id='s-1'),  # SPY is 0DTE only
        _row(root='SPY', strike=600.0, expiry=DAY, id='s-0'),
    ]
    frame = _load(tmp_path, rows)
    got = {(c.root, c.dte, c.expiry) for c in frame.chains.values()}
    assert got == {
        ('META', 2, DAY + timedelta(days=2)),
        ('META', 3, DAY + timedelta(days=3)),
        ('SPY', 0, DAY),
    }


def _tie_rows() -> list[dict]:
    """Six prints; the price names each. Prints 1-4 and 6 share a millisecond: the id order and
    the volume order differ from the file order and from each other, print 4 is a later
    microsecond with the lowest volume, and print 6 has no volume. Print 5 is an earlier
    millisecond whose id sorts last and whose volume is the highest, so only the time puts it
    first."""
    t0 = _et(10, 0, 0, 100)
    return [
        _row(id='C-1', price=1.0, volume=5, executed_at=t0),
        _row(id='a-1', price=2.0, volume=9, executed_at=t0),
        _row(id='b-1', price=3.0, volume=7, executed_at=t0),
        _row(id='a-2', price=4.0, volume=1, executed_at=_et(10, 0, 0, 400)),
        _row(id='z-9', price=5.0, volume=99, executed_at=_et(9, 59, 59, 995_000)),
        _row(id='d-1', price=6.0, volume=None, executed_at=t0),
    ]


def test_load_orders_by_time_then_lowercase_id_when_ids_match(tmp_path):
    frame = _load(tmp_path, _tie_rows(), ids_match=True)
    (chain,) = frame.chains.values()
    # 5 first (earlier ms); then lowercase id: a-1 < a-2 < b-1 < c-1 < d-1 (the upper-case "C-1" must not sort first)
    assert chain.price.tolist() == [5.0, 2.0, 4.0, 3.0, 1.0, 6.0]


def test_load_orders_by_time_then_counter_otherwise(tmp_path):
    frame = _load(tmp_path, _tie_rows(), ids_match=False)
    (chain,) = frame.chains.values()
    # 5 first; one microsecond: volume ascending (5, 7, 9) with the null last; the later microsecond
    # after them whatever its volume
    assert chain.price.tolist() == [5.0, 1.0, 3.0, 2.0, 6.0, 4.0]


def test_load_breaks_a_full_tie_by_file_order(tmp_path):
    t0 = _et(10, 0, 0, 100)
    rows = [_row(id='same', price=1.0, volume=5, executed_at=t0), _row(id='SAME', price=2.0, volume=5, executed_at=t0)]
    for ids_match in (True, False):
        frame = _load(tmp_path, rows, ids_match=ids_match)
        (chain,) = frame.chains.values()
        assert chain.price.tolist() == [1.0, 2.0]


def test_load_ms_mode_decides_the_millisecond(tmp_path):
    when = _et(10, 0, 0, 1_700)  # 0.0017 s: 1.7 ms past the second
    rows = [_row(executed_at=when)]
    truncated = _load(tmp_path, rows, ms_mode='truncate')
    rounded = _load(tmp_path, rows, ms_mode='round')
    base = _us(when) // 1000
    assert next(iter(truncated.chains.values())).t_ms.tolist() == [base]
    assert next(iter(rounded.chains.values())).t_ms.tolist() == [base + 1]


def test_uw_cum_forward_fills_null_volume(tmp_path):
    rows = [
        _row(id='v-1', volume=None, executed_at=_et(10, 0, 1)),
        _row(id='v-2', volume=5, executed_at=_et(10, 0, 2)),
        _row(id='v-3', volume=None, executed_at=_et(10, 0, 3)),
        _row(id='v-4', volume=9, executed_at=_et(10, 0, 4)),
        # a canceled row's null volume is not a kept print's
        _row(id='v-5', volume=None, canceled=True, executed_at=_et(10, 0, 5)),
        # another chain: its null takes no value from the first chain's counter
        _row(id='w-1', volume=None, strike=6005.0, executed_at=_et(10, 0, 6)),
    ]
    frame = _load(tmp_path, rows)
    by_strike = {c.strike: c.uw_cum.tolist() for c in frame.chains.values()}
    assert by_strike == {6000.0: [0.0, 5.0, 5.0, 9.0], 6005.0: [0.0]}
    assert frame.null_volume == 3


def test_day_cum_counts_premarket(tmp_path):
    rows = [
        _row(id='p-1', size=3, executed_at=_et(8, 0)),  # pre-market
        _row(id='p-2', size=4, executed_at=_et(10, 0)),
        _row(id='p-3', size=100, canceled=True, executed_at=_et(10, 0, 1)),  # not a kept print
        _row(id='p-4', size=5, executed_at=_et(10, 0, 2)),
    ]
    frame = _load(tmp_path, rows)
    (chain,) = frame.chains.values()
    assert chain.size.tolist() == [3, 4, 5]
    assert chain.day_cum.tolist() == [3, 7, 12]


def test_off_date_is_the_eastern_date_and_follows_the_dst_change(tmp_path):
    """2026-11-01 is 25 hours long in New York. Its last print, 23:30 EST, is 04:30Z on Nov 2:
    a UTC date, or a fixed -04:00 midnight, would call it off the day."""
    day = date(2026, 11, 1)
    midnight_end = _et(0, 0, day=day + timedelta(days=1))
    rows = [
        _row(id='d-1', expiry=day, executed_at=_et(23, 30, day=day), price=1.0),  # 04:30Z Nov 2: on the day
        _row(id='d-2', expiry=day, executed_at=_et(0, 30, day=day + timedelta(days=1)), price=2.0),  # off
        _row(id='d-3', expiry=day, executed_at=_et(0, 30, day=day), price=3.0),  # 04:30Z Nov 1: on the day
        _row(id='d-4', expiry=day, executed_at=_et(0, 0, day=day), price=4.0),  # the first instant: on the day
        _row(id='d-5', expiry=day, executed_at=midnight_end, price=5.0),  # the next day's first instant: off
        _row(id='d-6', expiry=day, executed_at=midnight_end - timedelta(microseconds=1), price=6.0),  # on
        _row(id='d-7', expiry=day, executed_at=_et(23, 0, day=day - timedelta(days=1)), price=7.0),  # 03:00Z Nov 1: off
    ]
    path = _write_tape(tmp_path, rows)
    frame = load_tape_day(path, day, ms_mode='truncate', ids_match=True)
    assert frame.off_date_rows == 3
    assert next(iter(frame.chains.values())).price.tolist() == [4.0, 3.0, 1.0, 6.0]


def test_load_an_empty_day_has_no_chains(tmp_path):
    frame = _load(tmp_path, [_row(price=0.0)])
    assert frame.chains == {}
    assert (frame.rows_read, frame.rows_kept) == (0, 0)


@pytest.mark.parametrize('bad', ['straddle', None, ''], ids=['unknown', 'null', 'empty'])
def test_load_raises_for_an_option_type_that_is_not_call_or_put(tmp_path, bad):
    """A kept row's option_type must be call or put: anything else would read as a put."""
    junk_chain = _row(strike=6100.0, option_type=bad, canceled=True)  # a chain with no kept row is not read
    frame = _load(tmp_path, [_row(price=1.0), junk_chain])
    assert [c.option_type for c in frame.chains.values()] == ['C']
    with pytest.raises(ValueError, match='option_type') as raised:
        _load(tmp_path, [_row(option_type=bad)])
    assert 'straddle' not in str(raised.value)


def test_load_raises_for_a_missing_tape_and_for_a_missing_column(tmp_path):
    """A day that cannot be read is an error, never an empty frame the study would count as quiet."""
    with pytest.raises(duckdb.Error):
        load_tape_day(tmp_path / 'absent.parquet', DAY, ms_mode='truncate', ids_match=True)
    path = _write_tape(tmp_path, [_row()])
    table = pq.read_table(path).drop_columns(['volume'])
    pq.write_table(table, path)
    with pytest.raises(duckdb.Error):
        load_tape_day(path, DAY, ms_mode='truncate', ids_match=True)


# ── load_ws_jsonl_day ────────────────────────────────────────────────────────


def test_ws_jsonl_keeps_file_order_for_ties(tmp_path):
    ms = _us(_et(10, 0)) // 1000
    path = _write_ws(
        tmp_path,
        [
            _ws_line(ms=ms + 5, price=4.0),
            _ws_line(ms=ms, price=1.0),
            _ws_line(ms=ms, price=2.0),  # same ms as the line above: file order holds
            _ws_line(ms=ms, price=3.0),
        ],
    )
    frame = load_ws_jsonl_day(path, DAY)
    (chain,) = frame.chains.values()
    assert chain.price.tolist() == [1.0, 2.0, 3.0, 4.0]
    assert chain.t_ms.tolist() == [ms, ms, ms, ms + 5]


def test_ws_jsonl_maps_the_slots(tmp_path):
    ms = _us(_et(10, 0)) // 1000
    path = _write_ws(
        tmp_path,
        [
            _ws_line(ms=ms, ticker='SPY', cp='P', strike=600.5, price=2, size=3, und=601.25, side='bid', iv=0.5, delta=-0.4, oi=77),
            _ws_line(ms=ms + 1, ticker='SPY', cp='P', strike=600.5, price=2.5, size=4, und=None, side='no_side', iv=None, delta=None, oi=None),
            _ws_line(ms=ms + 2, ticker='SPY', cp='P', strike=600.5, side='unheard-of'),  # a side we do not know
            _ws_line(ms=ms + 3, ticker='SPY', cp='P', strike=600.5, side=None),
        ],
    )
    frame = load_ws_jsonl_day(path, DAY)
    chain_id = _occ('SPY', DAY, 'P', 600.5)
    assert frame.day == DAY
    (chain,) = frame.chains.values()
    assert (chain.chain, chain.root, chain.option_type, chain.strike) == (chain_id, 'SPY', 'P', 600.5)
    assert (chain.expiry, chain.dte, chain.group) == (DAY, 0, 'main')
    assert chain.t_ms.dtype == np.int64 and chain.t_ms.tolist() == [ms, ms + 1, ms + 2, ms + 3]
    assert chain.price.tolist() == [2.0, 2.5, 1.5, 1.5]
    assert chain.size.dtype == np.int64 and chain.size.tolist() == [3, 4, 2, 2]
    assert chain.spot[0] == 601.25 and math.isnan(chain.spot[1]) and chain.spot[2] == 6001.0
    assert chain.iv[0] == 0.5 and math.isnan(chain.iv[1])
    assert chain.delta[0] == -0.4 and math.isnan(chain.delta[1])
    assert chain.oi[0] == 77.0 and math.isnan(chain.oi[1])
    assert chain.side.tolist() == ['bid', 'no_side', 'no_side', 'no_side']
    assert chain.day_cum.tolist() == [3, 7, 9, 11]
    assert np.isnan(chain.ask).all() and chain.ask.dtype == np.float64
    assert chain.uw_cum.tolist() == [0.0] * 4 and chain.uw_cum.dtype == np.float64
    assert (frame.rows_read, frame.rows_kept, frame.null_volume, frame.dup_id_rows) == (4, 4, 0, 0)


def test_ws_jsonl_roots_on_the_ticker_slot_not_the_chain_id(tmp_path):
    line = _ws_line(ticker='SPXW')
    line[1] = _occ('SPX', DAY, 'C', 6000)  # the chain id carries the monthly root, the ticker slot says SPXW
    frame = load_ws_jsonl_day(_write_ws(tmp_path, [line]), DAY)
    (chain,) = frame.chains.values()
    assert (chain.chain, chain.root, chain.group) == (_occ('SPX', DAY, 'C', 6000), 'SPXW', 'index')


def test_ws_jsonl_keys_on_the_ticker_and_keeps_rutw(tmp_path):
    path = _write_ws(
        tmp_path,
        [
            _ws_line(ticker='RUTW', strike=2400),
            _ws_line(ticker='NDXP', strike=21000),
            _ws_line(ticker='META', strike=700),  # 0DTE on an extended-only name
            _ws_line(ticker='META', strike=700, expiry=DAY + timedelta(days=2)),
            _ws_line(ticker='SPY', strike=600, expiry=DAY + timedelta(days=1)),  # SPY has no 1 DTE
            _ws_line(ticker='SPXW', strike=6000, expiry=DAY + timedelta(days=4)),
        ],
    )
    frame = load_ws_jsonl_day(path, DAY)
    got = {(c.root, c.dte, c.group) for c in frame.chains.values()}
    assert got == {('RUTW', 0, 'main'), ('NDXP', 0, 'index'), ('META', 2, 'main')}
    assert (frame.rows_read, frame.rows_kept) == (6, 3)


def test_ws_jsonl_drops_and_counts_bad_size_and_off_date_rows(tmp_path):
    ms = _us(_et(10, 0)) // 1000
    yesterday = _us(_et(10, 0, day=DAY - timedelta(days=1))) // 1000
    first_instant = _us(_et(0, 0)) // 1000
    next_day_first_instant = _us(_et(0, 0, day=DAY + timedelta(days=1))) // 1000
    path = _write_ws(
        tmp_path,
        [
            _ws_line(ms=ms, price=1.0),
            _ws_line(ms=ms + 1, size=0, price=9.0),
            _ws_line(ms=ms + 2, size=None, price=9.1),
            _ws_line(ms=ms + 3, price=0.0),  # no price: dropped as the cron's query does, not counted
            _ws_line(ms=ms + 4, price=None),
            _ws_line(ms=yesterday, price=9.2),
            _ws_line(ms=first_instant, price=2.0),  # midnight opens the day
            _ws_line(ms=next_day_first_instant, price=9.3),  # and closes it, exclusive
            '',  # a blank line is not a row
        ],
    )
    frame = load_ws_jsonl_day(path, DAY)
    (chain,) = frame.chains.values()
    assert chain.price.tolist() == [2.0, 1.0]
    assert frame.bad_size_rows == 2
    assert frame.off_date_rows == 2
    assert (frame.rows_read, frame.rows_kept) == (8, 2)


def test_ws_jsonl_rejects_a_malformed_line_by_number(tmp_path):
    path = _write_ws(tmp_path, [_ws_line(), [1, 2, 3]])
    with pytest.raises(ValueError, match='line 2'):
        load_ws_jsonl_day(path, DAY)
    path = _write_ws(tmp_path, [_ws_line(), '{not json'], name='bad.jsonl.gz')
    with pytest.raises(ValueError, match='line 2'):
        load_ws_jsonl_day(path, DAY)


# ── the cron walk of the windowed versions ───────────────────────────────────
# Hand-built frames: a SPY 0DTE chain (Mode A) unless a test says otherwise, OI 1,000, prints
# 10-30 s apart. At OI 1,000 the window gate (0.05) wants 50 contracts inside 5 minutes and the
# cumulative gate (0.10) wants 100.


def _t(h: int, m: int = 0, s: int = 0) -> int:
    """Epoch ms of an America/New_York wall-clock time on DAY."""
    return _us(_et(h, m, s)) // 1000


def _burst(start_ms: int, count: int, gap_ms: int = 30_000) -> list[int]:
    return [start_ms + k * gap_ms for k in range(count)]


def _column(value, n: int, dtype) -> np.ndarray:
    """A length-n column from a scalar (repeated) or a sequence (taken as it is)."""
    if np.ndim(value) == 0:
        return np.full(n, value, dtype=dtype)
    column = np.asarray(value, dtype=dtype)
    assert len(column) == n
    return column


def _chain_day(
    times: list[int],
    *,
    root: str = 'SPY',
    dte: int = 0,
    strike: float = 600.0,
    cp: str = 'C',
    size=10,
    side='ask',
    spot=601.0,
    oi=1000.0,
    iv=0.4,
    delta=0.3,
    price=1.5,
    day_cum=None,
    uw_cum=None,
) -> ChainDay:
    """One chain's prints, ascending, built by hand. `day_cum` is the running sum of `size` and
    `uw_cum` its float copy (UW's counter equal to the day's count) unless given."""
    n = len(times)
    sizes = _column(size, n, np.int64)
    running = np.cumsum(sizes, dtype=np.int64)
    expiry = DAY + timedelta(days=dte)
    return ChainDay(
        chain=_occ(root, expiry, cp, strike),
        root=root,
        option_type=cp,  # type: ignore[arg-type]
        strike=strike,
        expiry=expiry,
        dte=dte,
        group='index' if root in INDEX_ROOTS else 'main',
        t_ms=np.asarray(times, dtype=np.int64),
        price=_column(price, n, np.float64),
        size=sizes,
        spot=_column(spot, n, np.float64),
        iv=_column(iv, n, np.float64),
        delta=_column(delta, n, np.float64),
        oi=_column(oi, n, np.float64),
        side=_column(side, n, object),
        ask=np.full(n, NAN),
        day_cum=running if day_cum is None else day_cum,
        uw_cum=running.astype(np.float64) if uw_cum is None else uw_cum,
    )


def _frame(*chains: ChainDay) -> DayFrame:
    kept = sum(len(c.t_ms) for c in chains)
    return DayFrame(
        day=DAY,
        chains={c.chain: c for c in chains},
        rows_read=kept,
        rows_kept=kept,
        null_volume=0,
        off_date_rows=0,
        bad_size_rows=0,
        dup_id_rows=0,
    )


# The morning example: 300 contracts at 09:00 ET, then six 10-lot ask prints from 11:00 ET. The
# 5th burst print is the trigger (print index 5 of 7), and the cron has seen five prints by 11:02:16.
MORNING_PRICES = [2.0, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5]
MORNING_SCANS = [_t(11, m, 16) for m in range(8)]


def _morning_chain(**over) -> ChainDay:
    return _chain_day([_t(9, 0), *_burst(_t(11, 0), 6)], size=[300, *[10] * 6], price=MORNING_PRICES, **over)


def _ts_const(source: str, name: str) -> int:
    match = re.search(rf'const {name} = (\d+);', source)
    assert match, name
    return int(match.group(1))


def test_walk_constants_are_lives():
    source = (REPO_ROOT / 'api' / 'cron' / 'detect-lottery-fires.ts').read_text(encoding='utf-8')
    assert WINDOWED == ('window7', 'uw-volume', 'day-sum')
    assert PER_CHAIN_MIN_PRINTS == _ts_const(source, 'PER_CHAIN_MIN_PRINTS') == 5
    assert PRIOR_FIRE_LOOKBACK_MS == _ts_const(source, 'PRIOR_FIRE_LOOKBACK_MIN') * 60_000 == 600_000


def test_ticks_for_builds_one_slice_of_detector_ticks():
    chain = _chain_day(
        [_t(10, 0), _t(10, 0, 1), _t(10, 0, 2)],
        root='META',
        dte=2,
        strike=45.0,
        cp='P',
        size=[3, 4, 5],
        side=['bid', 'mid', 'no_side'],
        spot=[40.5, NAN, 41.0],
        iv=[0.5, NAN, 0.6],
        delta=[-0.3, NAN, -0.2],
        oi=[700.0, NAN, 900.0],
        price=[1.25, 1.5, 1.75],
    )
    first, second = ticks_for(chain, 0, 2)
    assert first.executed_at == datetime(2026, 10, 30, 14, 0, tzinfo=UTC)  # 10:00 EDT
    assert first.executed_at.utcoffset() == timedelta(0)
    assert first.expiry == datetime(2026, 11, 1, tzinfo=UTC)  # the chain's expiry at UTC midnight
    assert (first.option_chain, first.option_type, first.strike) == (chain.chain, 'P', 45.0)
    assert (first.price, first.size, first.side) == (1.25, 3, 'bid')
    assert (first.underlying_price, first.implied_volatility, first.delta) == (40.5, 0.5, -0.3)
    assert first.open_interest == 700
    assert type(first.size) is int
    assert type(first.open_interest) is int
    assert first.cum_volume is None
    # NaN becomes None, in every nullable field.
    assert second.executed_at == first.executed_at + timedelta(seconds=1)
    assert second.underlying_price is None
    assert second.implied_volatility is None
    assert second.delta is None
    assert second.open_interest is None
    # The slice is [lo, hi).
    assert [t.size for t in ticks_for(chain, 1, 3)] == [4, 5]
    assert ticks_for(chain, 2, 2) == []


def test_window7_misses_and_day_sum_catches_the_morning_example():
    fires = walk_windowed(_frame(_morning_chain()), MORNING_SCANS)
    assert list(fires) == list(WINDOWED)
    assert fires['window7'] == []
    for version in ('uw-volume', 'day-sum'):
        (fire,) = fires[version]
        assert fire.trigger_ms == _t(11, 2)
        assert fire.scan_end_ms == _t(11, 2, 16)  # the first scan that holds five burst prints
        assert fire.cum_used == 350  # the 300 and the first five burst prints


def test_a_fire_carries_the_fields_live_would_store():
    chain = _morning_chain()
    (fire,) = walk_windowed(_frame(chain), MORNING_SCANS, ('day-sum',))['day-sum']
    assert fire == Fire(
        version='day-sum',
        chain=chain.chain,
        trigger_idx=5,
        entry_idx=5,  # the scan holds no print after the trigger, so the entry is the trigger itself
        trigger_ms=_t(11, 2),
        entry_ms=_t(11, 2),
        entry_price=1.4,
        oi=1000,
        dte=0,
        mode='A_intraday_0DTE',
        cum_used=350.0,
        vol_to_oi_cum=pytest.approx(0.35),
        scan_end_ms=_t(11, 2, 16),
        cron_scan_end_ms=None,
        lag_ms=16_000,
        recheck=None,
    )
    assert type(fire.trigger_ms) is int
    assert type(fire.trigger_idx) is int
    assert type(fire.oi) is int


def test_the_entry_is_the_next_print_when_the_scan_holds_one():
    chain = _morning_chain()
    (fire,) = walk_windowed(_frame(chain), [_t(11, 3, 16)], ('day-sum',))['day-sum']
    assert (fire.trigger_idx, fire.entry_idx) == (5, 6)
    assert (fire.entry_ms, fire.entry_price) == (_t(11, 2, 30), 1.5)
    assert fire.scan_end_ms == _t(11, 3, 16)


@pytest.mark.parametrize('earlier_print', [True, False])
def test_window7_cum_used_is_the_slice_sum_up_to_the_trigger(earlier_print):
    # Six 25-lots; with an earlier 300-lot outside the slice the day's count at the trigger is 425.
    # Without it the slice starts at index 0 (no `lo - 1` to subtract).
    times = _burst(_t(11, 0), 6)
    sizes = [25] * 6
    if earlier_print:
        times, sizes = [_t(9, 0), *times], [300, *sizes]
    day = _frame(_chain_day(times, size=sizes))
    (fire,) = walk_windowed(day, [_t(11, 2, 16)], ('window7',))['window7']
    assert fire.cum_used == 125
    assert fire.vol_to_oi_cum == 0.125
    assert fire.trigger_idx == (5 if earlier_print else 4)


def _spying_detector(monkeypatch) -> list[tuple[float | None, int]]:
    """Wrap the engine's `detect_chain_fires`; each call logs (the seed it got, fires it returned)."""
    calls: list[tuple[float | None, int]] = []
    real = engine.detect_chain_fires

    def spy(ticks, oi, dte, prior_last_fire_ms=None):
        fires = real(ticks, oi, dte, prior_last_fire_ms)
        calls.append((prior_last_fire_ms, len(fires)))
        return fires

    monkeypatch.setattr(engine, 'detect_chain_fires', spy)
    return calls


def test_next_scan_adds_nothing_for_a_stored_trigger(monkeypatch):
    calls = _spying_detector(monkeypatch)
    scans = [_t(11, 2, 16), _t(11, 3, 16)]
    (fire,) = walk_windowed(_frame(_morning_chain()), scans, ('day-sum',))['day-sum']
    assert fire.scan_end_ms == scans[0]  # the earlier scan stored it
    # The second scan was seeded with the stored trigger, and the detector emitted nothing.
    assert calls == [(None, 1), (_t(11, 2), 0)]


def test_a_trigger_seen_again_is_stored_once_with_its_first_scan(monkeypatch):
    # The dedupe is a guard behind the seed. With no lookback the seed is off, so the detector
    # emits the trigger a second time and only the guard keeps the list at one.
    monkeypatch.setattr(engine, 'PRIOR_FIRE_LOOKBACK_MS', 0)
    calls = _spying_detector(monkeypatch)
    scans = [_t(11, 2, 16), _t(11, 3, 16)]
    (fire,) = walk_windowed(_frame(_morning_chain()), scans, ('day-sum',))['day-sum']
    assert calls == [(None, 1), (None, 1)]
    assert fire.scan_end_ms == scans[0]
    assert fire.lag_ms == 16_000


# Two bursts of five 20-lots, 10 s apart. The first triggers at FIRST_TRIGGER, the second 240 s
# later (inside the 300 s cooldown).
FIRST_TRIGGER = _t(11, 0)
FIRST_BURST = [FIRST_TRIGGER - 40_000 + k * 10_000 for k in range(5)]
SECOND_BURST = [FIRST_TRIGGER + 200_000 + k * 10_000 for k in range(5)]


@pytest.mark.parametrize(
    ('second_scan_offset', 'second_fires'),
    [(600_000, False), (600_001, True)],
)
def test_seed_exactly_ten_minutes_old_still_seeds(second_scan_offset, second_fires):
    # Two scans: one stores the first trigger; the second reads only the second burst (the first is
    # older than its 7 minutes). The seed is the first trigger when it is at most 10 minutes old.
    day = _frame(_chain_day([*FIRST_BURST, *SECOND_BURST], size=20))
    scans = [FIRST_TRIGGER + 1_000, FIRST_TRIGGER + second_scan_offset]
    walked = walk_windowed(day, scans)
    for version in WINDOWED:
        fires = walked[version]
        assert [f.trigger_ms for f in fires] == [FIRST_TRIGGER, *([FIRST_TRIGGER + 240_000] if second_fires else [])]
        assert [f.scan_end_ms for f in fires] == scans[: len(fires)]


def test_the_seed_is_the_latest_stored_trigger():
    # Triggers at T1, T2 = T1 + 6 min (stored by a scan right after it) and T3 = T2 + 4 min, which only a
    # late scan reads: its slice no longer holds T2's print. T3 is inside T2's cooldown and outside
    # T1's, so it is blocked only if the seed has moved on to T2.
    t2 = FIRST_TRIGGER + 360_000
    t3 = t2 + 240_000
    times = [
        *FIRST_BURST,
        *(t2 - 40_000 + k * 10_000 for k in range(5)),
        *(t3 - 40_000 + k * 10_000 for k in range(5)),
    ]
    day = _frame(_chain_day(times, size=20))
    scans = [FIRST_TRIGGER + 1_000, t2 + 1_000, t2 + 600_000]
    walked = walk_windowed(day, scans)
    for version in WINDOWED:
        assert [(f.trigger_ms, f.scan_end_ms) for f in walked[version]] == [
            (FIRST_TRIGGER, scans[0]),
            (t2, scans[1]),
        ]


@pytest.mark.parametrize(('leading_print', 'fires'), [(True, 0), (False, 1)])
def test_mode_is_classified_against_the_slices_first_spot(leading_print, fires):
    # A Mode B call struck at 45. The burst trades with a spot of 45, where it is in play. A 1-lot print
    # at a spot of 40 before it opens the slice, and live classifies against that first tick (12.5% out).
    burst = _burst(_t(10, 1), 5)
    times, size, spot = burst, 25, 45.0
    if leading_print:
        times, size, spot = [_t(10, 0), *burst], [1, *[25] * 5], [40.0, *[45.0] * 5]
    day = _frame(_chain_day(times, root='META', dte=2, strike=45.0, size=size, spot=spot))
    walked = walk_windowed(day, [burst[-1] + 1_000])
    assert {version: len(found) for version, found in walked.items()} == dict.fromkeys(WINDOWED, fires)


def test_out_of_universe_fire_is_not_stored_and_does_not_seed():
    # A Mode B call struck 12.5% above a spot of 40 is out of the universe, so its fire is dropped. The
    # second scan opens on a spot of 45, where it is in play; the dropped fire must not block it.
    day = _frame(
        _chain_day(
            [*FIRST_BURST, *SECOND_BURST],
            root='META',
            dte=2,
            strike=45.0,
            spot=[40.0] * 5 + [45.0] * 5,
            size=20,
        )
    )
    scans = [FIRST_TRIGGER + 1_000, FIRST_TRIGGER + 600_000]
    for version, fires in walk_windowed(day, scans).items():
        (fire,) = fires
        assert (fire.trigger_ms, fire.mode, fire.scan_end_ms) == (FIRST_TRIGGER + 240_000, 'B_multi_day_DTE1_3', scans[1]), version
        assert fire.dte == 2


def test_null_first_tick_spot_blocks_the_slice():
    # One 1-lot print with no spot, then five 25-lots from 10:01. While that print is the slice's first
    # tick the detector refuses the slice; once it has aged out of the 7 minutes the burst fires.
    times = [_t(10, 0), *_burst(_t(10, 1), 6)]
    day = _frame(_chain_day(times, size=[1, *[25] * 6], spot=[NAN, *[601.0] * 6]))
    blocked = walk_windowed(day, [_t(10, 3, 40), _t(10, 5), _t(10, 7)])  # 10:07:00 still holds 10:00:00
    assert blocked == {version: [] for version in WINDOWED}
    freed = walk_windowed(day, [_t(10, 7, 16)])
    for version in WINDOWED:
        (fire,) = freed[version]
        assert fire.trigger_idx == 5  # the 5th burst print


def test_lag_is_scan_end_minus_trigger():
    burst = _burst(_t(11, 0), 5)
    day = _frame(_chain_day(burst, size=25))
    scans = [burst[-1] - 1_000, burst[-1] + 37_000]  # the first scan holds four prints
    fires = walk_windowed(day, scans)
    for version in WINDOWED:
        (fire,) = fires[version]
        assert fire.scan_end_ms == scans[1]
        assert fire.lag_ms == 37_000 == fire.scan_end_ms - fire.trigger_ms


@pytest.mark.parametrize(('late_by_ms', 'fires'), [(0, 1), (1, 0)])
def test_the_slice_keeps_a_print_at_scan_end_and_drops_one_after(late_by_ms, fires):
    scan = _t(10, 5, 16)
    # Five 20-lots 10 s apart; the last one is at the scan's `now` or 1 ms after it.
    times = [scan - 40_000 + late_by_ms + k * 10_000 for k in range(5)]
    walked = walk_windowed(_frame(_chain_day(times, size=20)), [scan])
    assert {version: len(found) for version, found in walked.items()} == dict.fromkeys(WINDOWED, fires)


@pytest.mark.parametrize(('early_by_ms', 'fires'), [(0, 0), (1, 1)])
def test_the_slice_keeps_a_print_exactly_seven_minutes_back_and_drops_one_before(early_by_ms, fires):
    scan = _t(10, 5, 16)
    # A print with no spot opens the slice when it is in it; five 25-lots follow inside the slice.
    times = [scan - SCAN_WINDOW_MS - early_by_ms, *_burst(scan - 100_000, 5, 10_000)]
    day = _frame(_chain_day(times, size=[1, *[25] * 5], spot=[NAN, *[601.0] * 5]))
    walked = walk_windowed(day, [scan])
    assert {version: len(found) for version, found in walked.items()} == dict.fromkeys(WINDOWED, fires)


@pytest.mark.parametrize('oi', [NAN, 0.0, -5.0])
def test_a_slice_with_no_usable_open_interest_gives_no_fire(oi):
    # With a NaN OI the detector alone would fire: NaN passes `oi <= 0` and both volume gates.
    times = _burst(_t(11, 0), 5)
    day = _frame(_chain_day(times, size=25, oi=oi))
    with warnings.catch_warnings():
        warnings.simplefilter('error')  # an all-NaN max must not warn either
        walked = walk_windowed(day, [times[-1] + 1_000])
    assert walked == {version: [] for version in WINDOWED}


@pytest.mark.parametrize(
    'oi',
    [
        [NAN, 1000.0, NAN, 500.0, NAN, 800.0],  # the max is early, and the last print is not it
        [NAN, 500.0, NAN, 800.0, NAN, 1000.0],  # the max is on the print after the trigger
    ],
)
def test_open_interest_is_the_slice_max_and_a_null_print_is_ignored(oi):
    times = _burst(_t(11, 0), 6)
    day = _frame(_chain_day(times, size=25, oi=oi))
    walked = walk_windowed(day, [times[-1] + 1_000])
    for version in WINDOWED:
        (fire,) = walked[version]
        # The max is over the whole slice, a print after the trigger included, as live's group is.
        assert (fire.oi, fire.trigger_idx, fire.entry_idx) == (1000, 4, 5)


@pytest.mark.parametrize('bad', [NAN, math.inf])
@pytest.mark.parametrize(
    ('version', 'field'),
    [('uw-volume', 'uw_cum'), ('day-sum', 'day_cum'), ('window7', 'day_cum')],
)
def test_a_non_finite_cumulative_volume_fails_loudly(version, field, bad):
    # NaN passes the detector's `is not None` check and then the 0.10 gate, so it must never get there.
    chain = _morning_chain()
    column = getattr(chain, field).astype(np.float64)
    column[3] = bad
    chain = dataclasses.replace(chain, **{field: column})
    with pytest.raises(ValueError, match=f'{field} holds a non-finite value') as raised:
        walk_windowed(_frame(chain), MORNING_SCANS, (version,))
    assert chain.chain not in str(raised.value)


def test_a_version_reads_only_the_counter_it_uses():
    uw_cum = _morning_chain().uw_cum.copy()
    uw_cum[3] = NAN
    chain = _morning_chain(uw_cum=uw_cum)
    walked = walk_windowed(_frame(chain), MORNING_SCANS, ('window7', 'day-sum'))
    assert list(walked) == ['window7', 'day-sum']
    assert len(walked['day-sum']) == 1


def test_each_version_reads_its_own_counter():
    # Five 10-lots: 50 contracts in the slice, 50 in the day, but UW's counter says 500. Only
    # uw-volume (500 / 1,000 >= 0.10) clears the cumulative gate.
    times = _burst(_t(11, 0), 5)
    chain = _chain_day(times, size=10, uw_cum=np.array([100.0, 200.0, 300.0, 400.0, 500.0]))
    walked = walk_windowed(_frame(chain), [times[-1] + 1_000])
    assert walked['window7'] == []
    assert walked['day-sum'] == []
    (fire,) = walked['uw-volume']
    assert (fire.cum_used, fire.vol_to_oi_cum) == (500.0, 0.5)


def test_a_version_does_not_inherit_a_counter_another_version_set():
    # The ticks are built once per slice and shared. window7 walked after day-sum must still run on
    # the slice's own sizes (50 here), not on the day count the previous version left on the ticks.
    chain = _morning_chain()
    after = walk_windowed(_frame(chain), MORNING_SCANS, ('day-sum', 'window7'))
    assert len(after['day-sum']) == 1
    assert after['window7'] == []


def test_walk_refuses_a_version_it_does_not_walk():
    with pytest.raises(ValueError, match='streaming'):
        walk_windowed(_frame(_morning_chain()), MORNING_SCANS, ('streaming',))


@pytest.mark.parametrize('scans', [[_t(11, 3), _t(11, 2)], [_t(11, 2), _t(11, 2)]])
def test_walk_refuses_scan_ends_that_do_not_ascend(scans):
    with pytest.raises(ValueError, match='ascend'):
        walk_windowed(_frame(_morning_chain()), scans)


def test_walk_of_no_scans_gives_an_empty_list_per_version():
    assert walk_windowed(_frame(_morning_chain()), []) == {version: [] for version in WINDOWED}


RANDOM_SCANS = [_t(10, m, 16) for m in range(41)]


def _random_day(seed: int = 20261227, n_chains: int = 30) -> DayFrame:
    """Thirty chains (SPY 0DTE and META 1-3 DTE, some out of the money) with 3-89 random prints in the
    half hour from 10:00 ET: random sizes and sides, null spots, IVs, deltas and OIs now and then."""
    rng = np.random.default_rng(seed)
    chains = []
    for k in range(n_chains):
        meta = k % 5 == 4
        n = int(rng.integers(3, 90))
        oi = np.where(rng.random(n) < 0.2, NAN, float(rng.integers(150, 2500)))
        if k == 3:
            oi[:] = NAN  # a chain with no open interest at all
        chains.append(
            _chain_day(
                np.sort(rng.integers(_t(10, 0), _t(10, 30), n)).tolist(),
                root='META' if meta else 'SPY',
                dte=int(rng.integers(1, 4)) if meta else 0,
                strike=100.0 + k if meta else 600.0 + k,
                cp='P' if k % 2 else 'C',
                size=rng.integers(1, 60, n),
                side=rng.choice(['ask', 'bid', 'mid'], n, p=[0.7, 0.2, 0.1]).astype(object),
                spot=np.where(rng.random(n) < 0.03, NAN, 100.0 if meta else 601.0),
                oi=oi,
                iv=np.where(rng.random(n) < 0.05, NAN, rng.uniform(0.3, 0.6, n)),
                delta=np.where(rng.random(n) < 0.05, NAN, rng.uniform(0.05, 0.5, n)),
                price=rng.uniform(0.2, 3.0, n),
            )
        )
    return _frame(*chains)


def test_prefilter_skip_matches_no_prefilter(monkeypatch):
    day = _random_day()
    skipped = 0
    real = engine._can_pass_window_gate

    def counting(*args):
        nonlocal skipped
        allowed = real(*args)
        skipped += not allowed
        return allowed

    monkeypatch.setattr(engine, '_can_pass_window_gate', counting)
    with_prefilter = walk_windowed(day, RANDOM_SCANS)
    assert skipped > 0  # the day does exercise the skip
    assert sum(len(fires) for fires in with_prefilter.values()) > 0

    monkeypatch.setattr(engine, '_can_pass_window_gate', lambda *_: True)
    assert walk_windowed(day, RANDOM_SCANS) == with_prefilter


def test_versions_share_all_but_cum_volume():
    day = _random_day()  # uw_cum is a float copy of day_cum on every chain
    walked = walk_windowed(day, RANDOM_SCANS)
    assert len(walked['day-sum']) > 0
    assert [dataclasses.replace(f, version='x') for f in walked['uw-volume']] == [
        dataclasses.replace(f, version='x') for f in walked['day-sum']
    ]
    # The cron's order: by scan, and a scan's fires in chain order.
    for fires in walked.values():
        assert [f.scan_end_ms for f in fires] == sorted(f.scan_end_ms for f in fires)
        assert all(f.cron_scan_end_ms is None and f.recheck is None for f in fires)


def _scan_by_scan_walk(day: DayFrame, scans: list[int], versions=WINDOWED) -> dict[str, list[tuple]]:
    """The cron's own loop, written the long way: for each scan, for each chain, with no prefilter and
    no per-chain bookkeeping. Each version has a table of stored (chain, trigger) rows; the seed is the
    largest trigger on the chain at or after `scan - 10 min`, as live's seed query reads it.
    A fire is the tuple (scan end, chain, trigger ms, trigger idx, entry idx, entry price, cum used,
    vol/OI cum, OI, mode)."""
    table: dict[str, list[tuple[str, int]]] = {version: [] for version in versions}
    found: dict[str, list[tuple]] = {version: [] for version in versions}
    for scan in scans:
        for chain in day.chains.values():
            inside = [i for i, t in enumerate(chain.t_ms.tolist()) if scan - SCAN_WINDOW_MS <= t <= scan]
            if len(inside) < PER_CHAIN_MIN_PRINTS:
                continue
            lo, hi = inside[0], inside[-1] + 1
            usable = [x for x in chain.oi[lo:hi].tolist() if x == x and x > 0]
            oi = int(max(usable)) if usable else 0
            if oi <= 0:
                continue
            for version in versions:
                recent = [t for c, t in table[version] if c == chain.chain and t >= scan - PRIOR_FIRE_LOOKBACK_MS]
                ticks = ticks_for(chain, lo, hi)
                for k, tick in enumerate(ticks):
                    if version == 'uw-volume':
                        tick.cum_volume = int(chain.uw_cum[lo + k])
                    elif version == 'day-sum':
                        tick.cum_volume = int(chain.day_cum[lo + k])
                for f in detect_chain_fires(ticks, oi, chain.dte, max(recent) if recent else None):
                    mode = classify_mode(chain.root, chain.dte, f.trigger_ask_pct, chain.strike, f.spot_at_first)
                    trigger_ms = int(chain.t_ms[lo + f.trigger_index])
                    if mode == 'OUT_OF_UNIVERSE' or (chain.chain, trigger_ms) in table[version]:
                        continue
                    table[version].append((chain.chain, trigger_ms))
                    if version == 'window7':
                        cum = float(chain.size[lo : lo + f.trigger_index + 1].sum())
                    else:
                        cum = float(ticks[f.trigger_index].cum_volume)
                    found[version].append(
                        (
                            scan,
                            chain.chain,
                            trigger_ms,
                            lo + f.trigger_index,
                            lo + f.entry_index,
                            f.entry_price,
                            cum,
                            f.trigger_vol_to_oi_cum,
                            oi,
                            mode,
                        )
                    )
    return found


@pytest.mark.parametrize('seed', [20261227, 1, 2])
def test_the_walk_matches_a_scan_by_scan_reference(seed):
    # A leak of one chain's seed or stored triggers into another's would hit the prefilter-off and the
    # uw-volume-vs-day-sum comparisons alike, so only an outside reference can see it.
    day = _random_day(seed=seed)
    walked = walk_windowed(day, RANDOM_SCANS)
    reference = _scan_by_scan_walk(day, RANDOM_SCANS)
    for version in WINDOWED:
        got = [
            (
                f.scan_end_ms,
                f.chain,
                f.trigger_ms,
                f.trigger_idx,
                f.entry_idx,
                f.entry_price,
                f.cum_used,
                f.vol_to_oi_cum,
                f.oi,
                f.mode,
            )
            for f in walked[version]
        ]
        assert reference[version], version  # the day gives fires, so the comparison says something
        assert got == reference[version], version  # the same fires, field by field and in order


def test_two_chains_that_trigger_in_the_same_millisecond_both_fire():
    # Two strikes of one root print the same burst: the same trigger ms on two chains. Each chain's seed
    # and its stored triggers are its own, so neither blocks the other, in a scan or in the next.
    burst = _burst(_t(11, 0), 5)
    first = _chain_day(burst, strike=600.0, size=25)
    second = _chain_day(burst, strike=601.0, size=25)
    scans = [burst[-1] + 1_000, burst[-1] + 61_000]
    walked = walk_windowed(_frame(first, second), scans)
    for version in WINDOWED:
        fires = walked[version]
        assert [(f.chain, f.trigger_ms, f.scan_end_ms) for f in fires] == [
            (first.chain, burst[-1], scans[0]),
            (second.chain, burst[-1], scans[0]),
        ]
