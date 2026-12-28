"""Tests for _cumvol_engine, part 1: the day frame and the cron's scan minutes.

Every Parquet day is built here with pyarrow, in tmp_path, with the S1+ tape's
column types (TIMESTAMPTZ in microseconds, DOUBLE prices, INTEGER sizes, brace
tags, a DATE expiry). Every websocket tape is a few synthetic lines, gzipped.
No row is a real print and nothing leaves the machine. Run:

    ml/.venv/Scripts/pytest scripts/test_cumvol_engine.py -q
"""

from __future__ import annotations

import gzip
import itertools
import json
import math
import sys
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _cumvol_engine import (  # noqa: E402
    EXCLUDED_ROOTS,
    INDEX_ROOTS,
    SCAN_OFFSET_MS,
    SCAN_WINDOW_MS,
    ChainDay,
    DayFrame,
    _tape_connection,
    cron_scan_ends,
    in_cut,
    load_tape_day,
    load_ws_jsonl_day,
    ms_time,
    occ_root,
    side_from_tags,
)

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
