"""Tests for _cumvol_engine: the day frame and the cron's scan minutes, the cron walk of the
windowed versions, then the streaming version, the full-window re-check and `replay_day`.

Every Parquet day is built here with pyarrow, in tmp_path, with the S1+ tape's
column types (TIMESTAMPTZ in microseconds, DOUBLE prices, INTEGER sizes, brace
tags, a DATE expiry). Every websocket tape is a few synthetic lines, gzipped.
The tests of the walk and after it (the last sections) build their `DayFrame`s by hand: no
Parquet, no DuckDB. No row is a real print and nothing leaves the machine. Run:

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
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _cumvol_engine as engine  # noqa: E402
from _cumvol_engine import (  # noqa: E402
    ALL_VERSIONS,
    EXCLUDED_ROOTS,
    INDEX_ROOTS,
    MIN_ALERT_ENTRY_PRICE,
    PER_CHAIN_MIN_PRINTS,
    PRICE_FIELDS,
    PRIOR_FIRE_LOOKBACK_MS,
    RULES,
    SCAN_OFFSET_MS,
    SCAN_WINDOW_MS,
    STREAMING,
    WINDOWED,
    ChainDay,
    DayFrame,
    Fire,
    _tape_connection,
    cron_scan_ends,
    full_window_recheck,
    in_cut,
    load_tape_day,
    load_ws_jsonl_day,
    ms_time,
    occ_root,
    read_tape_sample,
    replay_day,
    side_from_tags,
    streaming_fires,
    ticks_for,
    walk_windowed,
)
from _cumvol_pricing import path_end_ms, price_at_index, price_known_at  # noqa: E402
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


# ── read_tape_sample ─────────────────────────────────────────────────────────

SAMPLE_LO, SAMPLE_HI = _us(_et(10, 0)), _us(_et(10, 15))  # 10:00 to 10:15 ET
SAMPLE_COLUMNS = ['id', 'chain', 't_us', 'price', 'size', 'tags', 'iv', 'delta', 'oi', 'spot', 'volume']


def _sample(tmp_path, rows, roots=('SPY', 'QQQ'), lo=SAMPLE_LO, hi=SAMPLE_HI, **kw) -> pd.DataFrame:
    return read_tape_sample(_write_tape(tmp_path, rows, **kw), DAY, lo, hi, roots)


def test_read_tape_sample_maps_the_columns(tmp_path):
    when = _et(10, 5, 0, 700)
    row = _row(
        root='SPY', strike=600.0, id='aaaaaaaa-0000-4000-8000-000000000001', executed_at=when, price=1.25, size=3,
        underlying_price=601.5, tags='{bid_side,bearish}', implied_volatility=0.31, delta=0.42,
        open_interest=1234, volume=77,
    )  # fmt: skip

    sample = _sample(tmp_path, [row])

    assert list(sample.columns) == SAMPLE_COLUMNS
    assert sample.to_dict('records') == [
        {
            'id': 'aaaaaaaa-0000-4000-8000-000000000001',
            'chain': _occ('SPY', DAY, 'C', 600.0),
            't_us': _us(when),
            'price': 1.25,
            'size': 3.0,
            'tags': '{bid_side,bearish}',
            'iv': 0.31,
            'delta': 0.42,
            'oi': 1234.0,
            'spot': 601.5,
            'volume': 77.0,
        }
    ]
    assert [str(kind) for kind in sample.dtypes] == ['str', 'str', 'int64', *['float64'] * 2, 'str', *['float64'] * 5]


def test_read_tape_sample_keeps_the_roots_it_is_given_by_the_contract_not_the_label(tmp_path):
    rows = [
        _row(root='SPY', strike=600.0),
        _row(root='QQQ', strike=500.0),
        _row(root='IWM', strike=200.0),
        _row(root='SPXW', strike=6000.0),
        _row(root='IWM', strike=201.0, underlying_symbol='SPY'),  # the label says SPY, the contract is IWM's
    ]

    both = _sample(tmp_path, rows)
    only_iwm = _sample(tmp_path, rows, roots=('IWM',))

    assert sorted(both['chain']) == sorted([_occ('SPY', DAY, 'C', 600.0), _occ('QQQ', DAY, 'C', 500.0)])
    assert sorted(only_iwm['chain']) == sorted([_occ('IWM', DAY, 'C', 200.0), _occ('IWM', DAY, 'C', 201.0)])


@pytest.mark.parametrize(
    ('canceled_type', 'canceled', 'live'),
    [(pa.bool_(), True, False), (pa.string(), 't', 'f')],
    ids=['boolean', 'text'],
)
def test_read_tape_sample_drops_canceled_unpriced_and_other_day_expiries(tmp_path, canceled_type, canceled, live):
    def spy(**over):
        return _row(root='SPY', strike=600.0, **{'canceled': live, **over})

    rows = [
        spy(id='keep-1', price=3.0),
        spy(id='drop-canceled', canceled=canceled),
        spy(id='drop-zero-price', price=0.0),
        spy(id='drop-negative-price', price=-1.0),
        spy(id='drop-1dte', expiry=DAY + timedelta(days=1)),
        spy(id='drop-expired', expiry=DAY - timedelta(days=1)),
    ]

    sample = _sample(tmp_path, rows, canceled_type=canceled_type)

    assert list(sample['id']) == ['keep-1']


def test_read_tape_sample_reaches_one_second_either_side_of_the_window(tmp_path):
    # A time another source cut to the millisecond can sit in the window while its print sits just outside.
    second, microsecond = timedelta(seconds=1), timedelta(microseconds=1)
    start, end = _et(10, 0), _et(10, 15)
    edges = {
        'before-out': start - second - microsecond,
        'before-in': start - second,
        'start': start,
        'end-in': end - microsecond,
        'after-in': end + second - microsecond,
        'after-out': end + second,
    }
    rows = [_row(root='SPY', strike=600.0, id=f'edge-{name}', executed_at=when) for name, when in edges.items()]

    sample = _sample(tmp_path, rows)

    assert sorted(sample['id']) == ['edge-after-in', 'edge-before-in', 'edge-end-in', 'edge-start']


def test_read_tape_sample_of_a_day_with_no_such_print_is_empty_with_its_columns(tmp_path):
    sample = _sample(tmp_path, [_row(root='IWM', strike=200.0)])

    assert list(sample.columns) == SAMPLE_COLUMNS
    assert len(sample) == 0


def test_read_tape_sample_spills_beside_the_tape_and_closes_its_connection(tmp_path, monkeypatch):
    opened = []
    real = _tape_connection

    def spy(temp_dir):
        con = real(temp_dir)
        opened.append((temp_dir, con))
        return con

    monkeypatch.setattr('_cumvol_engine._tape_connection', spy)

    _sample(tmp_path, [_row(root='SPY', strike=600.0)])

    [(temp_dir, con)] = opened
    assert temp_dir == tmp_path / '.duckdb-tmp'
    with pytest.raises(duckdb.ConnectionException):  # closed: nothing can be run on it
        con.execute('SELECT 1')


def test_read_tape_sample_raises_for_a_missing_tape_and_for_a_corrupt_one(tmp_path):
    """A tape that cannot be read is an error, never an empty sample the caller would count as quiet."""
    with pytest.raises(duckdb.Error):
        read_tape_sample(tmp_path / 'absent.parquet', DAY, SAMPLE_LO, SAMPLE_HI, ('SPY',))
    corrupt = tmp_path / 'corrupt.parquet'
    corrupt.write_bytes(b'this is not a parquet file')
    with pytest.raises(duckdb.Error):
        read_tape_sample(corrupt, DAY, SAMPLE_LO, SAMPLE_HI, ('SPY',))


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
    match = re.search(rf'const {name} = (\d[\d_]*);', source)
    assert match, name
    return int(match.group(1))


def test_walk_constants_are_lives():
    source = (REPO_ROOT / 'api' / '_lib' / 'lottery-tick-scan.ts').read_text(encoding='utf-8')
    finder = (REPO_ROOT / 'api' / '_lib' / 'lottery-finder.ts').read_text(encoding='utf-8')
    cooldown = re.search(r'LOTTERY_SPEC_V4 = \{.*?\bcooldownMin: (\d+),', finder, re.DOTALL)
    assert cooldown, 'LOTTERY_SPEC_V4.cooldownMin'
    assert WINDOWED == ('window7', 'uw-volume', 'day-sum')
    assert PER_CHAIN_MIN_PRINTS == _ts_const(source, 'PER_CHAIN_MIN_PRINTS') == 5
    # What the cron looked back before the fix of
    # docs/superpowers/specs/2026-12-30-lottery-cooldown-seed-fix.md: a value no TypeScript holds now.
    assert engine.PRIOR_FIRE_LOOKBACK_MS_BEFORE_FIX == 600_000
    # Since the fix: the scan window plus the cooldown, written as that sum in the TypeScript.
    reach_ms = (_ts_const(finder, 'SCAN_WINDOW_MIN') + int(cooldown.group(1))) * 60_000
    assert PRIOR_FIRE_LOOKBACK_MS == reach_ms == 720_000
    assert re.search(
        r'const PRIOR_FIRE_LOOKBACK_MIN =\s*SCAN_WINDOW_MIN \+ LOTTERY_SPEC_V4\.cooldownMin;', source
    )


@pytest.mark.parametrize(('days_from_fix', 'fires'), [(-1, 2), (0, 1), (1, 1)])
def test_the_seed_looks_back_ten_minutes_before_the_fix_day_and_twelve_from_it(days_from_fix, fires):
    # A burst at 11:00 is stored by the first scan. The second scan, 11 minutes after that trigger,
    # sees only a second burst at the front of its slice, 4 minutes after the first: inside the
    # cooldown. A 10-minute lookback doesn't reach the stored trigger, so the second burst fires too.
    first = _burst(_t(11, 0), 5, 1_000)
    trigger = first[-1]
    second = _burst(trigger + 240_000, 5, 1_000)
    day = dataclasses.replace(
        _frame(_chain_day([*first, *second], size=25)),
        day=engine.LOOKBACK_FIX_DAY + timedelta(days=days_from_fix),
    )
    walked = walk_windowed(day, [trigger + 16_000, trigger + 660_000])
    assert {version: len(found) for version, found in walked.items()} == dict.fromkeys(WINDOWED, fires)


def test_the_lookback_changes_on_the_fix_day():
    assert engine.LOOKBACK_FIX_DAY == date(2026, 12, 31)
    assert engine.prior_fire_lookback_ms(date(2026, 12, 30)) == 600_000
    assert engine.prior_fire_lookback_ms(date(2026, 12, 31)) == 720_000
    assert engine.prior_fire_lookback_ms(date(2027, 1, 4)) == 720_000


def test_scan_constants_are_lives():
    tick_scan = (REPO_ROOT / 'api' / '_lib' / 'lottery-tick-scan.ts').read_text(encoding='utf-8')
    detector = (REPO_ROOT / 'api' / '_lib' / 'lottery-finder.ts').read_text(encoding='utf-8')
    assert SCAN_OFFSET_MS == _ts_const(tick_scan, 'SCAN_OFFSET_MS') == 16_000
    assert SCAN_WINDOW_MS == _ts_const(detector, 'SCAN_WINDOW_MIN') * 60_000 == 420_000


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
    monkeypatch.setattr(engine, 'prior_fire_lookback_ms', lambda _day: 0)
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
    largest trigger on the chain at or after `scan` less that day's `prior_fire_lookback_ms`, as
    live's seed query reads it.
    A fire is the tuple (scan end, chain, trigger ms, trigger idx, entry idx, entry price, cum used,
    vol/OI cum, OI, mode)."""
    table: dict[str, list[tuple[str, int]]] = {version: [] for version in versions}
    found: dict[str, list[tuple]] = {version: [] for version in versions}
    lookback = engine.prior_fire_lookback_ms(day.day)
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
                recent = [t for c, t in table[version] if c == chain.chain and t >= scan - lookback]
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


# ── streaming, the full-window re-check and a priced day ─────────────────────
# The same hand-built frames. `DAY_SCANS` are the day's real cron minutes (09:25:16 through 16:05:16 ET,
# one a minute); a test that cares about one scan hands in its own. At OI 1,000 a burst of five 25-lots
# clears the window gate (125 >= 50) and the cumulative gate (125 >= 100).

DAY_SCANS = cron_scan_ends(DAY)


def _tick_burst(end_ms: int, count: int = 5, gap_ms: int = 10_000) -> list[int]:
    """`count` print times `gap_ms` apart, the last at `end_ms`."""
    return [end_ms - (count - 1 - k) * gap_ms for k in range(count)]


def _with_ask(chain: ChainDay, ask) -> ChainDay:
    return dataclasses.replace(chain, ask=_column(ask, len(chain.t_ms), np.float64))


def _fire_of(chain: ChainDay, trigger_idx: int, **over) -> Fire:
    """A windowed `Fire` built by hand, with the fields the re-check reads at their natural values."""
    trigger_ms = int(chain.t_ms[trigger_idx])
    fields = {
        'version': 'day-sum',
        'chain': chain.chain,
        'trigger_idx': trigger_idx,
        'entry_idx': trigger_idx,
        'trigger_ms': trigger_ms,
        'entry_ms': trigger_ms,
        'entry_price': 1.5,
        'oi': 1000,
        'dte': chain.dte,
        'mode': 'A_intraday_0DTE',
        'cum_used': float(chain.day_cum[trigger_idx]),
        'vol_to_oi_cum': 0.0,
        'scan_end_ms': trigger_ms + 16_000,
        'cron_scan_end_ms': None,
        'lag_ms': 16_000,
    }
    fields.update(over)
    return Fire(**fields)


def test_streaming_and_pricing_constants():
    assert STREAMING == 'streaming'
    assert ALL_VERSIONS == ('window7', 'uw-volume', 'day-sum', 'streaming')
    assert RULES == {
        'window7': ('known_at', 'detector'),
        'uw-volume': ('known_at', 'detector'),
        'day-sum': ('known_at', 'detector'),
        'streaming': ('known_at', 'cron', 'detector'),
    }
    assert engine.PRICING_RULES == ('known_at', 'cron', 'detector')
    assert set(engine.PRICING_RULES) == {rule for rules in RULES.values() for rule in rules}
    assert PRICE_FIELDS == (
        'status',
        'entry_ms',
        'ask',
        'delay_ms',
        'ret_pct',
        'stopped',
        'stopped_on_entry',
        'peak_pct',
    )
    assert MIN_ALERT_ENTRY_PRICE == 0.1


def test_min_alert_entry_price_matches_constants_ts():
    constants = (REPO_ROOT / 'api' / '_lib' / 'constants.ts').read_text(encoding='utf-8')
    assert f'export const MIN_ALERT_ENTRY_PRICE = {MIN_ALERT_ENTRY_PRICE:g};' in constants


# streaming_fires


def test_streaming_fires_where_the_clipped_window_cannot():
    # Five 25-lots whose 5-minute window holds two prints from before the scan's 7-minute edge. The only
    # scan comes 150 s after the trigger, so it reads from 270 s before it and sees three of the five.
    trigger = _t(11, 0)
    times = [trigger - 290_000, trigger - 280_000, trigger - 100_000, trigger - 50_000, trigger]
    scan = trigger + 150_000
    day = _frame(_chain_day(times, size=25))
    assert walk_windowed(day, [scan]) == {version: [] for version in WINDOWED}
    (fire,) = streaming_fires(day, [scan])
    assert (fire.trigger_ms, fire.trigger_idx, fire.entry_idx, fire.entry_ms) == (trigger, 4, 4, trigger)
    assert (fire.scan_end_ms, fire.cron_scan_end_ms, fire.lag_ms) == (None, scan, 150_000)
    assert (fire.version, fire.mode, fire.oi, fire.dte) == ('streaming', 'A_intraday_0DTE', 1000, 0)
    assert (fire.cum_used, fire.vol_to_oi_cum, fire.entry_price, fire.recheck) == (125.0, 0.125, 1.5, None)
    assert all(type(v) is int for v in (fire.trigger_ms, fire.trigger_idx, fire.entry_idx, fire.entry_ms, fire.oi))
    assert type(fire.lag_ms) is int
    assert type(fire.cron_scan_end_ms) is int


def test_streaming_ignores_triggers_outside_the_cron_reach_and_they_start_no_cooldown():
    # Five 25-lots trigger at 09:16:00 ET, before the reach starts (the first scan, 09:25:16, less 7 minutes
    # is 09:18:16). The one print inside the reach, at 09:19:30, sees those five in its window and fires by
    # itself. Were the 09:16 trigger allowed to fire, its cooldown (to 09:21:00) would block that print.
    first = [_t(9, 15, 20), _t(9, 15, 30), _t(9, 15, 40), _t(9, 15, 50), _t(9, 16)]
    day = _frame(_chain_day([*first, _t(9, 19, 30)], size=25))
    (fire,) = streaming_fires(day, DAY_SCANS)
    assert (fire.trigger_ms, fire.trigger_idx) == (_t(9, 19, 30), 5)
    assert fire.cum_used == 150  # the earlier prints still count
    assert fire.cron_scan_end_ms == _t(9, 25, 16)


@pytest.mark.parametrize(
    ('trigger_offset_ms', 'fires'),
    [(-SCAN_WINDOW_MS - 1, 0), (-SCAN_WINDOW_MS, 1), (0, 1), (1, 0)],
)
def test_the_streaming_reach_is_closed_at_both_ends(trigger_offset_ms, fires):
    # One scan. A trigger exactly 7 minutes before it, or exactly at it, is in reach; 1 ms outside is not.
    scan = _t(11, 0, 16)
    day = _frame(_chain_day(_tick_burst(scan + trigger_offset_ms), size=25))
    assert len(streaming_fires(day, [scan])) == fires


@pytest.mark.parametrize('leading_spot', [NAN, 0.0, -1.0])
def test_streaming_starts_at_first_usable_spot_but_counts_earlier_size(leading_spot):
    # A 300-lot print with no spot, then five 10-lots from 11:00. The detector would refuse an array that
    # opens on the null spot, so the array starts at print 1; the 300 still counts toward the day's sum
    # (350 here; the burst alone is 50, under the cumulative gate's 100).
    chain = _chain_day([_t(10, 0), *_burst(_t(11, 0), 5)], size=[300, *[10] * 5], spot=[leading_spot, *[601.0] * 5])
    assert detect_chain_fires(ticks_for(chain, 0, 6), 1000, 0, None) == []
    (fire,) = streaming_fires(_frame(chain), DAY_SCANS)
    assert (fire.trigger_idx, fire.entry_idx) == (5, 5)  # indexes of the chain's day, not of the array
    assert (fire.cum_used, fire.vol_to_oi_cum) == (350.0, 0.35)


@pytest.mark.parametrize('spot', [NAN, 0.0, -1.0])
def test_streaming_chain_with_no_usable_spot_gives_no_fire(spot):
    day = _frame(_chain_day(_tick_burst(_t(11, 0)), size=25, spot=spot))
    assert streaming_fires(day, DAY_SCANS) == []


def test_streaming_a_day_count_exactly_at_the_gate_still_fires():
    # Five 20-lots: 100 contracts at OI 1,000 is 0.10, which clears the cumulative gate (`< 0.10` skips).
    chain = _chain_day(_tick_burst(_t(11, 0)), size=20)
    (fire,) = streaming_fires(_frame(chain), DAY_SCANS)
    assert fire.vol_to_oi_cum == 0.1


@pytest.mark.parametrize(
    ('trigger_ms', 'cron_scan_end_ms'),
    [
        (_t(11, 3, 16), _t(11, 3, 16)),  # a trigger at a scan's `now` belongs to that scan
        (_t(11, 3, 16) + 1, _t(11, 4, 16)),
        (_t(11, 3, 16) - 1, _t(11, 3, 16)),
        (_t(11, 3, 40), _t(11, 4, 16)),
    ],
)
def test_streaming_cron_scan_end_is_first_scan_end_at_or_after_trigger(trigger_ms, cron_scan_end_ms):
    scans = [_t(11, m, 16) for m in range(8)]
    day = _frame(_chain_day(_tick_burst(trigger_ms), size=25))
    (fire,) = streaming_fires(day, scans)
    assert fire.trigger_ms == trigger_ms
    assert fire.cron_scan_end_ms == cron_scan_end_ms
    assert fire.lag_ms == cron_scan_end_ms - trigger_ms


@pytest.mark.parametrize(('oi', 'fires'), [(1000.0, 1), (NAN, 0), (0.0, 0), (-5.0, 0)])
def test_streaming_skips_a_chain_day_with_no_open_interest(oi, fires):
    # With a NaN OI the detector alone would fire: NaN passes `oi <= 0` and both volume gates.
    chain = _chain_day(_tick_burst(_t(11, 0)), size=25, oi=oi)
    if oi != oi:
        assert detect_chain_fires(ticks_for(chain, 0, 5), oi, 0, None)
    with warnings.catch_warnings():
        warnings.simplefilter('error')  # an all-NaN max must not warn either
        assert len(streaming_fires(_frame(chain), DAY_SCANS)) == fires


def test_streaming_open_interest_is_the_chain_day_maximum_even_after_the_trigger():
    chain = _chain_day(_burst(_t(11, 0), 6), size=25, oi=[500.0, NAN, 700.0, NAN, 600.0, 1000.0])
    (fire,) = streaming_fires(_frame(chain), DAY_SCANS)
    assert (fire.oi, fire.trigger_idx, fire.entry_idx, fire.vol_to_oi_cum) == (1000, 4, 5, 0.125)


def test_streaming_open_interest_counts_prints_before_the_first_usable_spot():
    # The 4,000 sits on the print with no spot, outside the array, but is the chain-day's largest: the
    # window gate then wants 200 contracts and the burst's 125 falls short.
    chain = _chain_day(
        [_t(10, 0), *_burst(_t(11, 0), 5)], size=[1, *[25] * 5], spot=[NAN, *[601.0] * 5], oi=[4000.0, *[1000.0] * 5]
    )
    assert streaming_fires(_frame(chain), DAY_SCANS) == []


@pytest.mark.parametrize(
    ('leading_print_ms', 'fires'),
    [
        (None, 1),
        (_t(13, 58), 0),  # inside the window: its 40 is the anchor
        (_t(13, 55, 16), 0),  # exactly at the window's start, which is inclusive
        (_t(13, 55, 10), 1),  # 6 s before it (and 6:50 before the trigger): not the window's
    ],
)
def test_streaming_mode_uses_the_emitting_window_anchor(leading_print_ms, fires):
    # A Mode B call struck at 45 opens the day at a spot of 40 and bursts at 14:00 ET with the spot at 45;
    # the trigger is the 5th burst print, 14:02:00 (the 4th, 14:01:30, when a print at 13:58 joins its
    # window), so the emitting scan is 14:02:16 and its window opens at 13:55:16. The anchor is the first
    # usable spot at or after that: the 45 of the burst, where the call is in play (the day's 40 would drop
    # it as 12.5% out). A 1-lot print at 40 inside the window opens it instead, and the anchor goes back to 40.
    burst = _burst(_t(14, 0), 5)
    times, size, spot = [_t(9, 30), *burst], [1, *[25] * 5], [40.0, *[45.0] * 5]
    if leading_print_ms is not None:
        times, size, spot = [_t(9, 30), leading_print_ms, *burst], [1, 1, *[25] * 5], [40.0, 40.0, *[45.0] * 5]
    day = _frame(_chain_day(times, root='META', dte=2, strike=45.0, size=size, spot=spot))
    found = streaming_fires(day, DAY_SCANS)
    assert [f.mode for f in found] == ['B_multi_day_DTE1_3'] * fires


def test_streaming_anchor_stops_at_the_trigger_when_the_next_scan_is_far_off():
    # Scans 20 minutes apart: the trigger (14:02:00) falls between them, so the first scan at or after it is
    # 14:20:16, whose window starts at 14:13:16, after the trigger. The anchor does not run past the trigger
    # tick (a 45), onto the 14:15 print at 40 that would drop the call.
    burst = _burst(_t(14, 0), 5)
    chain = _chain_day(
        [_t(9, 30), *burst, _t(14, 15)],
        root='META',
        dte=2,
        strike=45.0,
        size=[1, *[25] * 5, 1],
        spot=[40.0, *[45.0] * 5, 40.0],
    )
    (fire,) = streaming_fires(_frame(chain), [_t(14, 0, 16), _t(14, 20, 16)])
    assert (fire.trigger_ms, fire.cron_scan_end_ms, fire.mode) == (burst[-1], _t(14, 20, 16), 'B_multi_day_DTE1_3')


@pytest.mark.parametrize(
    ('bursts', 'triggers'),
    [
        (('first',), []),  # out of universe against its anchor: dropped
        (('second',), [_t(14, 6, 30)]),  # alone, it is in play
        (('first', 'second'), []),  # the dropped fire's cooldown (to 14:07:00) still blocks it
    ],
)
def test_streaming_out_of_universe_fire_still_holds_the_detectors_cooldown(bursts, triggers):
    # Streaming is one detector pass, so a fire that `classify_mode` then drops has already started the
    # cooldown; the windowed walk drops it before it can seed anything. A Mode B call struck at 45. The
    # first burst (14:00:00 to 14:02:00, 30 s apart) opens on a spot of 40, which is where the emitting
    # window (from 13:55:16) starts, so the call is 12.5% out and the 14:02:00 fire is dropped. The second
    # (14:05:30 to 14:06:30, 15 s apart) triggers at 14:06:30, inside the 5 minutes to 14:07:00; its window
    # (from 14:00:16) starts on a 45, so alone it is in play. Both together give no fire: were the dropped
    # fire to leave no cooldown, 14:06:30 would fire.
    times: list[int] = []
    spot: list[float] = []
    if 'first' in bursts:
        times += _burst(_t(14, 0), 5)
        spot += [40.0, *[45.0] * 4]
    if 'second' in bursts:
        times += _burst(_t(14, 5, 30), 5, 15_000)
        spot += [45.0] * 5
    day = _frame(_chain_day(times, root='META', dte=2, strike=45.0, size=25, spot=spot))
    found = streaming_fires(day, DAY_SCANS)
    assert [f.trigger_ms for f in found] == triggers
    assert {f.mode for f in found} <= {'B_multi_day_DTE1_3'}


def test_streaming_fires_come_by_cron_scan_then_by_chain():
    late = _chain_day(_tick_burst(_t(11, 5)), strike=600.0, size=25)
    early = _chain_day(_tick_burst(_t(11, 0)), strike=601.0, size=25)
    same_scan = _chain_day(_tick_burst(_t(11, 0, 10)), strike=602.0, size=25)
    scans = [_t(11, m, 16) for m in range(8)]
    found = streaming_fires(_frame(late, early, same_scan), scans)
    assert [f.chain for f in found] == [early.chain, same_scan.chain, late.chain]
    assert [f.cron_scan_end_ms for f in found] == [_t(11, 0, 16), _t(11, 0, 16), _t(11, 5, 16)]


@pytest.mark.parametrize('bad', [NAN, math.inf])
def test_streaming_a_non_finite_day_count_fails_loudly(bad):
    chain = _chain_day(_tick_burst(_t(11, 0)), size=25)
    column = chain.day_cum.astype(np.float64)
    column[2] = bad
    chain = dataclasses.replace(chain, day_cum=column)
    with pytest.raises(ValueError, match='day_cum holds a non-finite value') as raised:
        streaming_fires(_frame(chain), DAY_SCANS)
    assert chain.chain not in str(raised.value)


@pytest.mark.parametrize('scans', [[_t(11, 3), _t(11, 2)], [_t(11, 2), _t(11, 2)]])
def test_streaming_refuses_scan_ends_that_do_not_ascend(scans):
    with pytest.raises(ValueError, match='ascend'):
        streaming_fires(_frame(_morning_chain()), scans)


def test_streaming_of_no_scans_gives_no_fire():
    assert streaming_fires(_frame(_morning_chain()), []) == []


def test_the_streaming_cum_prefilter_changes_no_fire(monkeypatch):
    day = _random_day()
    skipped = 0
    real = engine._can_pass_cum_gate

    def counting(*args):
        nonlocal skipped
        allowed = real(*args)
        skipped += not allowed
        return allowed

    monkeypatch.setattr(engine, '_can_pass_cum_gate', counting)
    with_prefilter = streaming_fires(day, RANDOM_SCANS)
    assert skipped > 0  # the day does exercise the skip
    assert len(with_prefilter) > 0

    monkeypatch.setattr(engine, '_can_pass_cum_gate', lambda *_: True)
    assert streaming_fires(day, RANDOM_SCANS) == with_prefilter


# full_window_recheck


def _recheck_chain(**over) -> ChainDay:
    """Eight 25-lot ask prints, 10 s apart from 11:00:00 ET. On their sizes alone the detector fires on the 5th."""
    return _chain_day(_burst(_t(11, 0), 8, 10_000), size=25, **over)


def _clipped_bid_chain() -> tuple[ChainDay, int, int]:
    """The spec's clipped-window example: (chain, trigger, scan). Five bid 25-lots from 290 s to 250 s before
    the trigger, then five ask 25-lots from 240 s before it to it, one a minute. A scan 180 s after the trigger
    reads from 240 s before it, inclusive, so it never sees the bids: its ask share is 5/5. Over the full
    window (trigger - 5 min, trigger] it is 5/10, under 0.52."""
    trigger = _t(11, 0)
    bids = [trigger - 290_000 + k * 10_000 for k in range(5)]
    asks = [trigger - 240_000 + k * 60_000 for k in range(5)]
    chain = _chain_day([*bids, *asks], size=25, side=['bid'] * 5 + ['ask'] * 5)
    return chain, trigger, trigger + 180_000


def test_recheck_true_when_full_window_passes():
    chain = _morning_chain()  # the 300-lot at 09:00 is out of the 5 minutes; a print follows the trigger
    (fire,) = walk_windowed(_frame(chain), MORNING_SCANS, ('day-sum',))['day-sum']
    assert fire.trigger_idx == 5
    assert full_window_recheck(chain, fire) is True


def test_recheck_false_when_bid_prints_before_the_scan_window_sink_the_ask_share():
    chain, trigger, scan = _clipped_bid_chain()
    day = _frame(chain)
    (fire,) = walk_windowed(day, [scan], ('day-sum',))['day-sum']
    assert (fire.trigger_ms, fire.lag_ms) == (trigger, 180_000)
    assert full_window_recheck(chain, fire) is False
    assert streaming_fires(day, [scan]) == []  # nothing is clipped there, so it does not fire


def test_recheck_earlier_tick_cannot_block_the_trigger():
    # Eight 25-lots. On their own sizes the detector fires on the 5th and its cooldown covers the 8th,
    # which is the trigger being re-checked. Only the trigger tick carries a cumulative count, so no
    # earlier tick can fire.
    chain = _recheck_chain()
    assert [f.trigger_index for f in detect_chain_fires(ticks_for(chain, 0, 8), 1000, 0, None)] == [4]
    assert full_window_recheck(chain, _fire_of(chain, 7)) is True


def test_recheck_array_ends_at_the_trigger_index_not_the_trigger_millisecond():
    # A print in the trigger's own millisecond comes after it, with no spot: it is not part of the array.
    times = [*_burst(_t(11, 0), 5, 10_000), _t(11, 0, 40)]
    chain = _chain_day(times, size=25, spot=[*[601.0] * 5, NAN])
    assert full_window_recheck(chain, _fire_of(chain, 4)) is True


@pytest.mark.parametrize('spot', [NAN, 0.0, -1.0])
def test_recheck_none_when_first_tick_has_no_spot(spot):
    chain = _recheck_chain(spot=[spot, *[601.0] * 7])
    assert full_window_recheck(chain, _fire_of(chain, 7)) is None


@pytest.mark.parametrize(('offset_ms', 'expected'), [(300_000, True), (299_999, None)])
def test_recheck_reads_back_to_but_not_including_five_minutes_before_the_trigger(offset_ms, expected):
    # A print with no spot sits `offset_ms` before the trigger, then five 25-lots end at it. At exactly five
    # minutes the print is outside (trigger - 5 min, trigger]; a millisecond later it opens the array.
    trigger = _t(11, 0)
    chain = _chain_day([trigger - offset_ms, *_tick_burst(trigger)], size=25, spot=[NAN, *[601.0] * 5])
    assert full_window_recheck(chain, _fire_of(chain, 5)) is expected


@pytest.mark.parametrize(
    ('field', 'value', 'expected'),
    [
        ('cum_used', 400.0, True),
        ('cum_used', 50.0, False),
        ('oi', 1000, True),
        ('oi', 8000, False),
        ('dte', 0, True),
        ('dte', 8, False),
    ],
)
def test_recheck_runs_on_the_fires_own_cum_used_oi_and_dte(field, value, expected):
    # The chain-day's largest OI (4,000) and its dte (0) are not what the re-check reads.
    chain = _recheck_chain(oi=[4000.0, *[1000.0] * 7])
    fire = dataclasses.replace(_fire_of(chain, 7), **{field: value})
    assert full_window_recheck(chain, fire) is expected


@pytest.mark.parametrize('bad', [NAN, math.inf])
def test_recheck_refuses_a_non_finite_cum_used(bad):
    chain = _recheck_chain()
    with pytest.raises(ValueError, match='cum_used is not finite') as raised:
        full_window_recheck(chain, _fire_of(chain, 7, cum_used=bad))
    assert chain.chain not in str(raised.value)


def test_streaming_and_recheck_hand_the_detector_whole_python_ints(monkeypatch):
    # The day's count may be a float array holding whole numbers; the detector is handed ints either way.
    seen: list[list[type]] = []
    real = engine.detect_chain_fires

    def spy(ticks, oi, dte, prior_last_fire_ms=None):
        seen.append([type(tick.cum_volume) for tick in ticks])
        return real(ticks, oi, dte, prior_last_fire_ms)

    monkeypatch.setattr(engine, 'detect_chain_fires', spy)
    chain = _chain_day(_tick_burst(_t(11, 0)), size=25)
    chain = dataclasses.replace(chain, day_cum=chain.day_cum.astype(np.float64))
    (fire,) = streaming_fires(_frame(chain), DAY_SCANS)
    assert type(fire.cum_used) is float
    assert full_window_recheck(chain, fire) is True
    assert seen == [[int] * 5, [int] * 5]


# replay_day


def _two_burst_chain(first_entry: float, second_entry: float) -> ChainDay:
    """A SPY 0DTE chain of 25-lots with a burst that triggers at 10:00:00 ET and another at 10:06:30, outside
    the first's cooldown. The trigger print and the print after it carry each burst's entry price (the
    second burst's has one more print after it, at 10:08:00); every ask is its price + 0.05."""
    times = [
        *_tick_burst(_t(10, 0), gap_ms=15_000),
        _t(10, 0, 30),
        *_tick_burst(_t(10, 6, 30), gap_ms=15_000),
        _t(10, 7),
        _t(10, 8),
    ]
    price = [1.0] * 4 + [first_entry] * 2 + [1.0] * 4 + [second_entry] * 3
    return _with_ask(_chain_day(times, size=25, price=price), [p + 0.05 for p in price])


def _pricing_chain() -> ChainDay:
    """Five 25-lots ending at 11:00:00 ET (the trigger), then prints 3 s, 6 s, 30 s, 60 s and 90 s after it,
    so that each entry rule lands on a different print."""
    trigger = _t(11, 0)
    times = [*_tick_burst(trigger), *(trigger + s * 1000 for s in (3, 6, 30, 60, 90))]
    price = [1.0] * 5 + [1.1, 1.2, 1.3, 2.0, 1.5]
    return _with_ask(_chain_day(times, size=25, price=price), [p + 0.1 for p in price])


def _row_of(frame: pd.DataFrame, version: str, n: int = 0) -> pd.Series:
    return frame[frame['version'] == version].iloc[n]


@pytest.mark.parametrize(
    ('first_entry', 'second_entry', 'is_first'),
    [
        (0.08, 0.20, [False, True]),  # the floor is applied before the earliest is chosen
        (0.1, 0.20, [True, False]),  # an entry of exactly 0.10 clears it
        (0.0999, 0.20, [False, True]),
    ],
)
def test_first_fire_filters_entry_floor_before_choosing(first_entry, second_entry, is_first):
    frame = replay_day(_frame(_two_burst_chain(first_entry, second_entry)), DAY_SCANS, ('day-sum', 'streaming'))
    assert frame['version'].tolist() == ['day-sum', 'day-sum', 'streaming', 'streaming']
    for version in ('day-sum', 'streaming'):
        rows = frame[frame['version'] == version]
        assert rows['trigger_ms'].tolist() == [_t(10, 0), _t(10, 6, 30)]
        assert rows['entry_price'].tolist() == [first_entry, second_entry]
        assert rows['is_first'].tolist() == is_first
        assert rows['n_fires_contract_day'].tolist() == [2, 2]  # every fire counts, whatever its entry
        priced = rows['known_at_status'].eq('priced').tolist()
        assert priced == is_first  # only the first fire is priced


def test_no_first_fire_when_no_entry_clears_the_floor():
    frame = replay_day(_frame(_two_burst_chain(0.05, 0.08)), DAY_SCANS, ('day-sum', 'streaming'))
    assert len(frame) == 4
    assert frame['is_first'].tolist() == [False] * 4
    assert frame['n_fires_contract_day'].tolist() == [2] * 4
    priced_columns = [f'{rule}_{field}' for rule in ('known_at', 'cron', 'detector') for field in PRICE_FIELDS]
    assert frame[priced_columns].isna().all().all()


def test_refires_are_counted_not_priced():
    frame = replay_day(_frame(_two_burst_chain(0.20, 0.30)), DAY_SCANS, ('day-sum', 'streaming'))
    for version, rules in (('day-sum', ('known_at', 'detector')), ('streaming', ('known_at', 'cron', 'detector'))):
        first, refire = _row_of(frame, version, 0), _row_of(frame, version, 1)
        assert (first['is_first'], refire['is_first']) == (True, False)
        assert (first['n_fires_contract_day'], refire['n_fires_contract_day']) == (2, 2)
        for rule in rules:
            assert first[f'{rule}_status'] == 'priced'
            assert pd.isna(refire[f'{rule}_status'])
            assert refire[[f'{rule}_{field}' for field in PRICE_FIELDS]].isna().all()


def test_a_chain_of_another_version_or_contract_does_not_add_to_the_count():
    other = _chain_day(_tick_burst(_t(11, 0)), strike=601.0, size=25)
    frame = replay_day(_frame(_two_burst_chain(0.20, 0.30), other), DAY_SCANS, ('day-sum', 'streaming'))
    counts = frame.groupby(['version', 'option_chain_id'])['n_fires_contract_day'].agg(['min', 'max', 'size'])
    assert (counts['min'] == counts['max']).all()
    assert counts['size'].tolist() == counts['min'].tolist()
    assert sorted(counts['size'].tolist()) == [1, 1, 2, 2]


def test_replay_day_columns_and_rule_nulls():
    chain = _two_burst_chain(0.20, 0.30)
    frame = replay_day(_frame(chain), DAY_SCANS)
    base = [
        'version', 'group', 'date', 'root', 'option_chain_id', 'option_type', 'strike', 'expiry', 'dte', 'mode',
        'trigger_ms', 'trigger_idx', 'entry_idx', 'entry_ms', 'entry_price', 'open_interest', 'cum_used',
        'vol_to_oi_cum', 'scan_end_ms', 'cron_scan_end_ms', 'lag_s', 'recheck', 'is_first', 'n_fires_contract_day',
    ]  # fmt: skip
    rules = ('known_at', 'cron', 'detector')
    assert list(frame.columns) == base + [f'{rule}_{field}' for rule in rules for field in PRICE_FIELDS]
    assert frame['version'].tolist() == [v for v in ALL_VERSIONS for _ in range(2)]
    cron_columns = ['cron_scan_end_ms'] + [f'cron_{field}' for field in PRICE_FIELDS]
    for version in WINDOWED:
        rows = frame[frame['version'] == version]
        assert rows[cron_columns].isna().all().all()  # a windowed version has no cron cadence
        assert rows['scan_end_ms'].tolist() == [_t(10, 0, 16), _t(10, 7, 16)]
        assert rows['lag_s'].tolist() == [16.0, 46.0]
        assert rows['trigger_idx'].tolist() == [4, 10]
        assert rows['entry_idx'].tolist() == [4, 11]  # the first scan holds nothing after the trigger
        assert rows['known_at_status'].tolist()[0] == 'priced'
    rows = frame[frame['version'] == STREAMING]
    assert rows['scan_end_ms'].isna().all()
    assert rows['cron_scan_end_ms'].tolist() == [_t(10, 0, 16), _t(10, 7, 16)]
    assert rows['lag_s'].tolist() == [16.0, 46.0]
    assert (rows['trigger_idx'].tolist(), rows['entry_idx'].tolist()) == ([4, 10], [5, 11])
    first = rows.iloc[0]
    assert [first[f'{rule}_status'] for rule in rules] == ['priced'] * 3
    # What a row says about its contract and the day.
    assert set(frame['date']) == {'2026-10-30'}
    assert set(frame['expiry']) == {'2026-10-30'}
    assert set(frame['option_chain_id']) == {chain.chain}
    assert (set(frame['group']), set(frame['root']), set(frame['option_type'])) == ({'main'}, {'SPY'}, {'C'})
    assert (set(frame['strike']), set(frame['dte']), set(frame['open_interest'])) == ({600.0}, {0}, {1000})
    assert set(frame['mode']) == {'A_intraday_0DTE'}
    assert frame['is_first'].tolist() == [True, False] * 4
    # The non-first rows hold no price at all.
    priced_columns = [f'{rule}_{field}' for rule in rules for field in PRICE_FIELDS]
    assert frame.loc[~frame['is_first'], priced_columns].isna().all().all()
    # A windowed row holds nothing for the rule it does not use; a streaming one holds all three.
    assert frame.loc[frame['is_first'] & (frame['version'] != STREAMING), cron_columns].isna().all().all()


def test_replay_day_prices_each_rule_from_its_own_time():
    chain = _pricing_chain()
    trigger = int(chain.t_ms[4])
    frame = replay_day(_frame(chain), DAY_SCANS, ('day-sum', 'streaming'))
    end = path_end_ms(DAY)
    t, p, a = chain.t_ms, chain.price, chain.ask
    # The scan that stores a fire is 11:00:16; the cron-cadence and windowed entries wait to 11:00:21.
    expected = {
        ('day-sum', 'known_at'): price_known_at(t, p, a, _t(11, 0, 21), end),
        ('day-sum', 'detector'): price_at_index(t, p, a, 5, end),
        ('streaming', 'known_at'): price_known_at(t, p, a, trigger + 5_000, end),
        ('streaming', 'cron'): price_known_at(t, p, a, _t(11, 0, 21), end),
        ('streaming', 'detector'): price_at_index(t, p, a, 5, end),
    }
    assert {k: v.entry_idx for k, v in expected.items()} == {
        ('day-sum', 'known_at'): 7,  # the print at +30 s
        ('day-sum', 'detector'): 5,  # the print at +3 s
        ('streaming', 'known_at'): 6,  # +6 s
        ('streaming', 'cron'): 7,
        ('streaming', 'detector'): 5,
    }
    assert len({v.ret_pct for v in expected.values()}) > 1  # the rules do not all price alike
    for (version, rule), priced in expected.items():
        assert priced.status == 'priced'
        row = _row_of(frame, version)
        for field in PRICE_FIELDS:
            want = getattr(priced, 'entry_ask' if field == 'ask' else field)
            got = row[f'{rule}_{field}']
            if want is None:
                assert pd.isna(got), (version, rule, field)
            else:
                assert got == want, (version, rule, field)
    assert _row_of(frame, 'streaming')['known_at_delay_ms'] == 1_000
    assert _row_of(frame, 'streaming')['detector_delay_ms'] is pd.NA


@pytest.mark.parametrize(('late_by_ms', 'status'), [(0, 'priced'), (1, 'no_print')])
def test_pricing_ends_the_path_at_the_days_16_15_et(late_by_ms, status):
    # The trigger at 16:04:30 is the last print before one at 16:15:00 (or 1 ms after it), which is its
    # detector entry. The path ends at 16:15 ET, so a print after it is not one.
    trigger = _t(16, 4, 30)
    late = _t(16, 15) + late_by_ms
    chain = _with_ask(_chain_day([*_tick_burst(trigger), late], size=25), 1.6)
    frame = replay_day(_frame(chain), DAY_SCANS, (STREAMING,))
    assert frame['detector_status'].tolist() == [status]


def test_replay_day_records_the_recheck_of_every_fire_re_fires_included():
    frame = replay_day(_frame(_two_burst_chain(0.20, 0.30)), DAY_SCANS)
    assert frame['recheck'].tolist() == [True] * 8


def test_replay_day_carries_a_failed_recheck():
    chain, _, scan = _clipped_bid_chain()
    frame = replay_day(_frame(chain), [scan], ('day-sum', 'streaming'))
    assert frame['version'].tolist() == ['day-sum']
    assert frame['recheck'].tolist() == [False]


def test_replay_day_runs_only_the_versions_asked_for(monkeypatch):
    walked: list[tuple[str, ...]] = []
    streamed: list[int] = []
    real_walk, real_stream = engine.walk_windowed, engine.streaming_fires

    def walk(day, scans, versions=WINDOWED):
        walked.append(tuple(versions))
        return real_walk(day, scans, versions)

    def stream(day, scans):
        streamed.append(1)
        return real_stream(day, scans)

    monkeypatch.setattr(engine, 'walk_windowed', walk)
    monkeypatch.setattr(engine, 'streaming_fires', stream)
    day = _frame(_two_burst_chain(0.20, 0.30))

    assert set(replay_day(day, DAY_SCANS, (STREAMING,))['version']) == {STREAMING}
    assert (walked, len(streamed)) == ([], 1)
    assert set(replay_day(day, DAY_SCANS, ('day-sum',))['version']) == {'day-sum'}
    assert (walked, len(streamed)) == ([('day-sum',)], 1)
    order = replay_day(day, DAY_SCANS, ('uw-volume', STREAMING, 'window7'))['version'].tolist()
    assert order == ['uw-volume'] * 2 + [STREAMING] * 2 + ['window7'] * 2  # in `versions` order
    assert (walked[1:], len(streamed)) == ([('uw-volume', 'window7')], 2)


@pytest.mark.parametrize('versions', [('window7', 'nope'), ('streaming', 'streaming'), ('day-sum', 'day-sum')])
def test_replay_day_refuses_an_unknown_or_repeated_version(versions):
    with pytest.raises(ValueError, match='version'):
        replay_day(_frame(_morning_chain()), MORNING_SCANS, versions)


def test_replay_day_frame_types_do_not_depend_on_the_rows():
    # A day with no fire, one with unpriced fires and one with priced ones give one schema, so the days
    # concatenate and write to Parquet alike.
    empty = replay_day(_frame(), DAY_SCANS)
    unpriced = replay_day(_frame(_two_burst_chain(0.05, 0.08)), DAY_SCANS)
    priced = replay_day(_frame(_two_burst_chain(0.20, 0.30)), DAY_SCANS)
    assert len(empty) == 0
    assert list(empty.columns) == list(priced.columns)
    assert empty.dtypes.astype(str).tolist() == priced.dtypes.astype(str).tolist()
    assert unpriced.dtypes.astype(str).tolist() == priced.dtypes.astype(str).tolist()
    kinds = dict(zip(priced.columns, priced.dtypes.astype(str), strict=True))
    assert kinds['trigger_ms'] == 'int64'
    assert kinds['scan_end_ms'] == 'Int64'
    assert kinds['recheck'] == 'boolean'
    assert kinds['is_first'] == 'bool'
    assert kinds['lag_s'] == 'float64'
    assert kinds['known_at_ret_pct'] == 'float64'
    assert kinds['known_at_stopped'] == 'boolean'
