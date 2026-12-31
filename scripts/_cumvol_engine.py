"""The day frame of the Lottery Finder volume-gate study: one session's prints as
per-chain, time-sorted arrays, the cron's scan minutes, and the walk of those minutes
for the windowed versions.

Two sources fill the same frame:

  - `load_tape_day`: one Full Tape day (Parquet, the S1+ layout: TIMESTAMPTZ
    `executed_at`, brace `tags`, a DATE `expiry`). DuckDB applies the cut inside
    the query, so a day never loads every underlying (a tape day is 1.1-1.7 GB
    across all of them).
  - `load_ws_jsonl_day`: one saved websocket tape (`replay-day.ts`'s jsonl.gz),
    the source of the port-parity check.

`read_tape_sample` is apart from the frame: a small, timed slice of one tape day (a few roots, 0 DTE) for
a caller that compares the tape with another source (`ws-check`).

A print is kept when it is in the universe (`in_cut`), has a price above 0, is
not canceled, has a size above 0, is the first row of its trade id, and falls on
`day` in America/New_York. Pre-market prints are kept: `day_cum` counts them.
The study keys a print on its OCC root (the chain id less its last 15
characters), never on `underlying_symbol`: the tape's `underlying_symbol` is a
label that can differ from the contract's root.

`walk_windowed` replays the live cron over a frame for the three versions that read only its
7-minute slice (`WINDOWED`): at each cron minute it hands each chain's slice to the Python port of
the detector, seeds the cooldown the way the cron's seed query does, and stores what the cron would
have stored. `streaming_fires` runs the detector once over each chain's whole day instead (no
clipped window), `full_window_recheck` asks whether a fire survives with nothing clipped, and
`replay_day` puts the versions together: one row per fire, each chain's first fire priced.

Counters on `DayFrame`:

  rows_read     rows the source gave after its own cut (the query's WHERE, or
                the websocket tape's lines)
  rows_kept     rows in the frame's chains
  bad_size_rows in the universe, not canceled, with a null or non-positive size
  dup_id_rows   a repeat of a trade id already kept (the first stays)
  off_date_rows kept so far, but not on `day` in New York
  null_volume   kept rows whose UW `volume` is null

A row the cut drops, and a canceled row, are dropped without being counted. Of
the rest, each row is counted at the first stage that drops it, in this order:
size, duplicate id, date.

Reads files and nothing else: the only state is the constants below.
"""

from __future__ import annotations

import bisect
import gzip
import importlib.util
import itertools
import json
import math
import operator
from array import array
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Literal

import duckdb
import numpy as np
import pandas as pd
from _cumvol_pricing import (
    ET,
    KNOWN_AT_DELAY_MS,
    Priced,
    path_end_ms,
    price_at_index,
    price_known_at,
)
from lottery_detector_py import (
    LOTTERY_EXTENDED_TICKERS,
    LOTTERY_V3_TICKERS,
    LOTTERY_WINDOW_MIN,
    VOL_TO_OI_CUM_MIN,
    VOL_TO_OI_WINDOW_MIN,
    OptionTradeTick,
    SideLit,
    classify_mode,
    detect_chain_fires,
)

ROOT = Path(__file__).resolve().parent.parent
# The session's open and close live in uw-stream's calendar, which is standard library only and
# is held to src/data/marketHours.ts by a parity test. Loaded by path, as
# enrich_interval_ba_outcomes.py does; nothing else is taken from uw-stream.
MARKET_CALENDAR_PATH = ROOT / 'uw-stream' / 'src' / 'market_calendar.py'

INDEX_ROOTS = frozenset({'SPXW', 'NDXP'})
EXCLUDED_ROOTS = frozenset({'RUTW'})
# The cron reads the last 7 minutes of prints at each run.
SCAN_WINDOW_MS = 420_000
# A run's `now` sits this long after its minute (the offset Vercel was seen to start at).
SCAN_OFFSET_MS = 16_000
# The versions that run on the cron's 7-minute slices (`walk_windowed`). They differ only in the
# `cum_volume` handed to the detector: none (the slice's own sizes), UW's counter, the day's sum.
WINDOWED = ('window7', 'uw-volume', 'day-sum')
# lottery-tick-scan.ts's PER_CHAIN_MIN_PRINTS.
PER_CHAIN_MIN_PRINTS = 5
# How far back the cron's seed query reads a chain's stored fires, by the session it ran in
# (docs/superpowers/specs/2026-12-30-lottery-cooldown-seed-fix.md). Before the fix it looked back
# 10 minutes. From LOOKBACK_FIX_DAY it looks back the scan window plus the cooldown, 12 minutes,
# which is lottery-tick-scan.ts's PRIOR_FIRE_LOOKBACK_MIN. A replay walks each day as the cron then
# ran, so its fires compare with that day's stored rows. A deploy that lands after 08:30 CT on a
# session day leaves that day's rows mixed, and the fix day is then the next session.
PRIOR_FIRE_LOOKBACK_MS_BEFORE_FIX = 600_000
PRIOR_FIRE_LOOKBACK_MS = 720_000
LOOKBACK_FIX_DAY: date = date(2026, 12, 31)

OCC_SUFFIX_LEN = 15  # YYMMDD + C|P + 8 digits of strike x 1000
_MODE_B_EXCLUDED = frozenset({'SPY', 'IWM'})  # Mode A only (classify_mode)
_MAX_DTE = 3
_CRON_MARGIN_MS = 5 * 60_000  # the cron's isMarketHours(): open - 5 min through close + 5 min
_MINUTE_MS = 60_000
_TAPE_SPILL_DIR = '.duckdb-tmp'
_WS_SLOTS = 14  # [ticker, chain, type, strike, expiry, execMs, price, size, und, side, iv, delta, gamma, oi]

EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_NAN = float('nan')

# uw-stream's _TAG_TO_SIDE.
_TAG_TO_SIDE: dict[str, SideLit] = {'ask_side': 'ask', 'bid_side': 'bid', 'mid_side': 'mid'}
_SIDES: tuple[SideLit, ...] = ('ask', 'bid', 'mid', 'no_side')
_SIDE_CODE = {side: code for code, side in enumerate(_SIDES)}
_NO_SIDE_CODE = _SIDE_CODE['no_side']


def _load_session_bounds():
    """`session_bounds` from uw-stream's market calendar."""
    spec = importlib.util.spec_from_file_location('uw_stream_market_calendar', MARKET_CALENDAR_PATH)
    if spec is None or spec.loader is None:
        raise ImportError(f'cannot load {MARKET_CALENDAR_PATH}')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.session_bounds


_session_bounds = _load_session_bounds()


@dataclass
class ChainDay:
    """One contract's kept prints of a session, ascending in the replay's order.

    `t_ms` through `ask` are views into one day-sized sorted array per column (the chains'
    views are disjoint); `day_cum` and `uw_cum` are per-chain arrays. A consumer must not
    resize or reorder any of them in place.
    """

    chain: str
    root: str
    option_type: Literal['C', 'P']
    strike: float
    expiry: date
    dte: int
    group: Literal['main', 'index']
    t_ms: np.ndarray  # int64, live's millisecond time
    price: np.ndarray  # float64
    size: np.ndarray  # int64
    spot: np.ndarray  # float64, NaN for null
    iv: np.ndarray  # float64, NaN for null
    delta: np.ndarray  # float64, NaN for null
    oi: np.ndarray  # float64, NaN for null
    side: np.ndarray  # object: 'ask' | 'bid' | 'mid' | 'no_side'
    ask: np.ndarray  # float64 nbbo_ask, NaN for null (all NaN from a ws jsonl tape)
    day_cum: np.ndarray  # int64 cumsum(size): the day's kept prints so far, pre-market included
    uw_cum: np.ndarray  # float64 UW `volume`, forward-filled, 0 before the first non-null


@dataclass
class DayFrame:
    day: date
    chains: dict[str, ChainDay]
    rows_read: int
    rows_kept: int
    null_volume: int
    off_date_rows: int
    bad_size_rows: int
    dup_id_rows: int


@dataclass
class Fire:
    """One fire a version stored, as the live cron would have written it.

    `trigger_idx` and `entry_idx` index the chain's day arrays. `scan_end_ms` is the cron run that
    stored the fire (None for a version that runs on no slice) and `cron_scan_end_ms` the first run
    that could have seen it (None for a windowed version, whose run is `scan_end_ms`). `lag_ms` is
    the wait from the trigger to that run. `cum_used` is the cumulative volume the version handed
    the detector at the trigger tick; `recheck` is filled in by the full-window re-check.
    """

    version: str
    chain: str
    trigger_idx: int
    entry_idx: int
    trigger_ms: int
    entry_ms: int
    entry_price: float
    oi: int
    dte: int
    mode: str
    cum_used: float
    vol_to_oi_cum: float
    scan_end_ms: int | None
    cron_scan_end_ms: int | None
    lag_ms: int
    recheck: bool | None = None


# ── helpers ──────────────────────────────────────────────────────────────────


def occ_root(chain_id: str) -> str:
    """The OCC root of a contract id: the id less its 15-character suffix."""
    return chain_id[:-OCC_SUFFIX_LEN]


def side_from_tags(tags: str | None) -> SideLit:
    """The aggressor side in a tape's `tags`, as uw-stream reads it.

    `'{ask_side,bearish}'` gives `'ask'`; the pre-2026-05-04 bare list `'ask_side,bearish'`
    gives it too. The first of ask_side, bid_side and mid_side wins; none gives `'no_side'`.
    """
    if not tags:
        return 'no_side'
    for tag in tags.strip().strip('{}').split(','):
        side = _TAG_TO_SIDE.get(tag.strip())
        if side is not None:
            return side
    return 'no_side'


def ms_time(t_us: np.ndarray, mode: Literal['truncate', 'round']) -> np.ndarray:
    """Epoch microseconds as live's epoch milliseconds: floored, or rounded to nearest (a tie goes up)."""
    t = np.asarray(t_us, dtype=np.int64)
    if mode == 'truncate':
        return t // 1000
    if mode == 'round':
        return (t + 500) // 1000
    raise ValueError(f'unknown ms mode: {mode!r}')


def in_cut(root: str, dte: int, excluded: frozenset[str] = EXCLUDED_ROOTS) -> bool:
    """Whether a print of `root` at `dte` can fire in Lottery Finder's universe.

    Mode A: a V3 name at 0 DTE. Mode B: an extended name other than SPY and IWM at 1-3 DTE.
    """
    if root in excluded:
        return False
    if dte == 0:
        return root in LOTTERY_V3_TICKERS
    if 1 <= dte <= _MAX_DTE:
        return root in LOTTERY_EXTENDED_TICKERS and root not in _MODE_B_EXCLUDED
    return False


# Every root `in_cut` can accept under the default exclusions, for the query's root list.
_CUT_ROOTS = tuple(
    sorted(
        root
        for root in LOTTERY_V3_TICKERS | LOTTERY_EXTENDED_TICKERS
        if any(in_cut(root, dte) for dte in range(_MAX_DTE + 1))
    )
)


def _epoch_ms(moment: datetime) -> int:
    return (moment - EPOCH) // timedelta(milliseconds=1)


def _epoch_us(moment: datetime) -> int:
    return (moment - EPOCH) // timedelta(microseconds=1)


def cron_scan_ends(day: date, offset_ms: int = SCAN_OFFSET_MS) -> list[int]:
    """The `now` of each cron run on `day`, in epoch ms: one a minute from 5 minutes before
    the open to 5 minutes after the close, inclusive, each `offset_ms` past its minute.

    Empty on a weekend or a closure. The open and close come from uw-stream's calendar, so a
    half day ends at 13:00 ET and daylight saving needs no handling here.
    """
    bounds = _session_bounds(day)
    if bounds is None:
        return []
    opens, closes = bounds
    first = _epoch_ms(opens) - _CRON_MARGIN_MS + offset_ms
    last = _epoch_ms(closes) + _CRON_MARGIN_MS + offset_ms
    return list(range(first, last + 1, _MINUTE_MS))


def _eastern_day_bounds_us(day: date) -> tuple[int, int]:
    """[start, end) of `day` in New York, in epoch microseconds: 23, 24 or 25 hours apart."""
    start = datetime.combine(day, time(0), tzinfo=ET)
    end = datetime.combine(day + timedelta(days=1), time(0), tzinfo=ET)
    return _epoch_us(start), _epoch_us(end)


def _forward_fill(volume: np.ndarray) -> np.ndarray:
    """`volume` with each NaN replaced by the last non-NaN before it, 0 before the first."""
    last_valid = np.where(np.isnan(volume), -1, np.arange(len(volume)))
    np.maximum.accumulate(last_valid, out=last_valid)
    return np.where(last_valid >= 0, volume[np.maximum(last_valid, 0)], 0.0)


def _assemble(
    day: date,
    *,
    codes: np.ndarray,
    names: list[str],
    root: list[str],
    option_type: list[str],
    strike: list[float],
    dte: list[int],
    tiebreak: list[np.ndarray],
    t_ms: np.ndarray,
    price: np.ndarray,
    size: np.ndarray,
    spot: np.ndarray,
    iv: np.ndarray,
    delta: np.ndarray,
    oi: np.ndarray,
    side: np.ndarray,
    ask: np.ndarray,
    volume: np.ndarray | None,
) -> dict[str, ChainDay]:
    """Group kept rows by chain and sort each chain by `tiebreak` (key arrays, the most
    significant first; the sort is stable, so equal keys keep their input order).

    The row arrays run one entry a row. `names`, `root`, `option_type`, `strike` and `dte` run one
    entry a chain, indexed by `codes`. `volume` is the UW counter, or None for a source without
    one. The chains come back in the order of their ids.
    """
    n = len(codes)
    if n == 0:
        return {}
    rank_of_code = np.empty(len(names), dtype=np.int64)
    rank_of_code[sorted(range(len(names)), key=names.__getitem__)] = np.arange(len(names))
    chain_rank = rank_of_code[codes]
    # np.lexsort's last key is the most significant.
    order = np.lexsort((*reversed(tiebreak), chain_rank))
    cuts = np.flatnonzero(chain_rank[order][1:] != chain_rank[order][:-1]) + 1
    bounds = list(zip([0, *cuts.tolist()], [*cuts.tolist(), n], strict=True))

    codes = codes[order]
    t_ms, price, size, spot = t_ms[order], price[order], size[order], spot[order]
    iv, delta, oi, side, ask = iv[order], delta[order], oi[order], side[order], ask[order]
    volume = None if volume is None else volume[order]

    chains: dict[str, ChainDay] = {}
    for start, end in bounds:
        code = int(codes[start])
        rows = slice(start, end)
        chain_root = root[code]
        chains[names[code]] = ChainDay(
            chain=names[code],
            root=chain_root,
            option_type=option_type[code],  # type: ignore[arg-type]
            strike=float(strike[code]),
            expiry=day + timedelta(days=dte[code]),
            dte=int(dte[code]),
            group='index' if chain_root in INDEX_ROOTS else 'main',
            t_ms=t_ms[rows],
            price=price[rows],
            size=size[rows],
            spot=spot[rows],
            iv=iv[rows],
            delta=delta[rows],
            oi=oi[rows],
            side=side[rows],
            ask=ask[rows],
            day_cum=np.cumsum(size[rows], dtype=np.int64),
            uw_cum=np.zeros(end - start) if volume is None else _forward_fill(volume[rows]),
        )
    return chains


# ── the Full Tape ────────────────────────────────────────────────────────────


def _literal(text: str) -> str:
    """`text` as a DuckDB string literal."""
    return "'" + text.replace("'", "''") + "'"


def _tape_connection(temp_dir: Path) -> duckdb.DuckDBPyConnection:
    """An in-memory DuckDB connection for one tape day: UTC, 4 threads, a 4 GB memory limit
    and `temp_dir` to spill to (a 1.7 GB day must not take the machine's memory)."""
    con = duckdb.connect()
    try:
        con.execute("SET TimeZone = 'UTC'")
        con.execute('SET threads = 4')
        con.execute("SET memory_limit = '4GB'")
        con.execute(f'SET temp_directory = {_literal(str(temp_dir))}')
    except BaseException:
        con.close()
        raise
    return con


# `left(x, length(x) - 15)` is the root. DuckDB's `x[:-15]` slice is inclusive and keeps one
# character too many (`SPXW3`), so it would match no root.
_ROOT_SQL = f'left(option_chain_id, length(option_chain_id) - {OCC_SUFFIX_LEN})'


def _tape_sql(day: date) -> str:
    dte = f"date_diff('day', DATE '{day.isoformat()}', CAST(expiry AS DATE))"
    roots = ', '.join(_literal(root) for root in _CUT_ROOTS)
    return f"""
SELECT
    id,
    option_chain_id,
    {dte} AS dte,
    CAST(strike AS DOUBLE) AS strike,
    option_type,
    epoch_us(executed_at) AS t_us,
    CAST(price AS DOUBLE) AS price,
    CAST(size AS BIGINT) AS size,
    CAST(underlying_price AS DOUBLE) AS spot,
    tags,
    CAST(implied_volatility AS DOUBLE) AS iv,
    CAST(delta AS DOUBLE) AS delta,
    CAST(open_interest AS DOUBLE) AS oi,
    CAST(volume AS DOUBLE) AS volume,
    CAST(nbbo_ask AS DOUBLE) AS ask,
    -- canceled is a BOOLEAN, or 't' / 'f' text on some days; an empty or NULL one is not canceled
    coalesce(try_cast(canceled AS BOOLEAN), false) AS canceled,
    file_row_number AS frn
FROM read_parquet($tape, file_row_number = true)
WHERE {_ROOT_SQL} IN ({roots})
  AND {dte} BETWEEN 0 AND {_MAX_DTE}
  AND price > 0
ORDER BY frn
"""


# A caller that compares the tape with a source that cuts times to the millisecond needs the prints a
# second either side of its window: a time rounded up can sit just inside the window while its print sits
# just outside.
TAPE_SAMPLE_PAD_US = 1_000_000


def _tape_sample_sql(roots: Sequence[str]) -> str:
    roots_sql = ', '.join(_literal(root) for root in roots)
    return f"""
SELECT
    CAST(id AS VARCHAR) AS id,
    option_chain_id AS chain,
    epoch_us(executed_at) AS t_us,
    CAST(price AS DOUBLE) AS price,
    CAST(size AS DOUBLE) AS size,
    tags,
    CAST(implied_volatility AS DOUBLE) AS iv,
    CAST(delta AS DOUBLE) AS delta,
    CAST(open_interest AS DOUBLE) AS oi,
    CAST(underlying_price AS DOUBLE) AS spot,
    CAST(volume AS DOUBLE) AS volume
FROM read_parquet($tape)
WHERE {_ROOT_SQL} IN ({roots_sql})
  AND date_diff('day', CAST($day AS DATE), CAST(expiry AS DATE)) = 0
  AND price > 0
  AND NOT coalesce(try_cast(canceled AS BOOLEAN), false)
  AND epoch_us(executed_at) >= $lo
  AND epoch_us(executed_at) < $hi
"""


def read_tape_sample(parquet: Path, day: date, lo_us: int, hi_us: int, roots: Sequence[str]) -> pd.DataFrame:
    """A sample of one Full Tape day: the prints of the contracts of `roots` (the OCC root, not the
    label) that expire on `day`, priced above 0 and not canceled, with a time in
    [lo_us - TAPE_SAMPLE_PAD_US, hi_us + TAPE_SAMPLE_PAD_US) (epoch microseconds). One row each: id,
    chain, t_us, price, size, tags, iv, delta, oi, spot, volume. An unreadable tape raises (a DuckDB
    error); it is never an empty sample."""
    con = _tape_connection(parquet.parent / _TAPE_SPILL_DIR)
    try:
        return con.execute(
            _tape_sample_sql(roots),
            {
                'tape': str(parquet),
                'day': day.isoformat(),
                'lo': lo_us - TAPE_SAMPLE_PAD_US,
                'hi': hi_us + TAPE_SAMPLE_PAD_US,
            },
        ).df()
    finally:
        con.close()


def _plain(column: np.ndarray) -> np.ndarray:
    """A fetched column as a plain array: a NULL becomes None in text, NaN in a float and 0 in
    an integer. (`np.ma.filled` would put the dtype's default, '?' in text, where None is meant.)"""
    if not isinstance(column, np.ma.MaskedArray):
        return column
    null = np.ma.getmaskarray(column)
    data = np.ma.getdata(column).copy()
    kind = data.dtype.kind
    data[null] = None if kind == 'O' else np.nan if kind == 'f' else 0
    return data


_OPTION_TYPE = {'call': 'C', 'put': 'P'}


def _option_type(value: str | None) -> str:
    """The tape's `option_type` (`call` / `put`) as `C` / `P`. Anything else raises: it would
    otherwise read as a put. The message names no row content."""
    code = _OPTION_TYPE.get(value)  # type: ignore[arg-type]
    if code is None:
        raise ValueError('tape option_type is not call or put')
    return code


def _fetch_tape(parquet: Path, day: date) -> dict[str, np.ndarray]:
    """The query's rows as plain arrays in file order, a column each."""
    con = _tape_connection(parquet.parent / _TAPE_SPILL_DIR)
    try:
        fetched = con.execute(_tape_sql(day), {'tape': str(parquet)}).fetchnumpy()
    finally:
        con.close()
    return {name: _plain(column) for name, column in fetched.items()}


def load_tape_day(parquet: Path, day: date, *, ms_mode: Literal['truncate', 'round'], ids_match: bool) -> DayFrame:
    """One Full Tape day as a `DayFrame`.

    The query cuts to the root list, 0-3 DTE and a price above 0, and returns the rows in file
    order; `in_cut` then applies the exact per-root DTE rule. A canceled row, a row with no size
    above 0, a repeat of an `id` (the first in the file stays) and a row not on `day` in New York
    are dropped (the module docstring has the counters).

    A chain's prints sort by (millisecond, lower-case `id`, row in the file) when `ids_match`,
    else by (millisecond, microsecond, UW `volume`, row in the file): the counter orders the
    prints of one microsecond. A null `volume` sorts after a number.
    """
    cols = _fetch_tape(parquet, day)
    rows_read = len(cols['frn'])

    # The universe, decided once per chain.
    chain_codes, chain_uniques = pd.factorize(cols['option_chain_id'])
    names = [str(name) for name in chain_uniques]
    first_row = np.unique(chain_codes, return_index=True)[1]  # codes run 0..k-1, so this indexes by code
    chain_dte = cols['dte'][first_row].tolist()
    chain_root = [occ_root(name) for name in names]
    in_universe = np.array([in_cut(r, d) for r, d in zip(chain_root, chain_dte, strict=True)], dtype=bool)

    alive = np.flatnonzero(in_universe[chain_codes] & ~cols['canceled'])

    bad_size = cols['size'][alive] <= 0  # a NULL size reads as 0
    bad_size_rows = int(bad_size.sum())
    alive = alive[~bad_size]

    ids = cols['id'][alive]
    duplicate = pd.Series(ids).duplicated(keep='first').to_numpy() & ~pd.isna(ids)
    dup_id_rows = int(duplicate.sum())
    alive = alive[~duplicate]

    day_start_us, day_end_us = _eastern_day_bounds_us(day)
    t_us = cols['t_us'][alive]
    off_date = (t_us < day_start_us) | (t_us >= day_end_us)
    off_date_rows = int(off_date.sum())
    alive = alive[~off_date]

    frame = DayFrame(
        day=day,
        chains={},
        rows_read=rows_read,
        rows_kept=len(alive),
        null_volume=0,
        off_date_rows=off_date_rows,
        bad_size_rows=bad_size_rows,
        dup_id_rows=dup_id_rows,
    )
    if len(alive) == 0:
        return frame

    t_us = cols['t_us'][alive]
    t_ms = ms_time(t_us, ms_mode)
    volume = cols['volume'][alive]
    # The rows are in file order and the sort is stable, so a full tie keeps the row in the file
    # first: the last key of each order, the row in the file, needs no column.
    if ids_match:
        lowered = np.array([i.lower() if i else '' for i in cols['id'][alive]], dtype=object)
        tiebreak = [t_ms, pd.factorize(lowered, sort=True)[0]]
    else:
        tiebreak = [t_ms, t_us, volume]

    tag_codes, tag_uniques = pd.factorize(cols['tags'])  # a NULL gets code -1: the last entry
    side_of_code = np.array([*(side_from_tags(str(tags)) for tags in tag_uniques), 'no_side'], dtype=object)

    # A chain's option type is read from its first kept row; a chain with no kept row is not built.
    option_type = [''] * len(names)
    kept_chains, first_kept = np.unique(chain_codes[alive], return_index=True)
    for code, row in zip(kept_chains.tolist(), alive[first_kept].tolist(), strict=True):
        option_type[code] = _option_type(cols['option_type'][row])

    frame.chains = _assemble(
        day,
        codes=chain_codes[alive],
        names=names,
        root=chain_root,
        option_type=option_type,
        strike=cols['strike'][first_row].tolist(),
        dte=chain_dte,
        tiebreak=tiebreak,
        t_ms=t_ms,
        price=cols['price'][alive],
        size=cols['size'][alive],
        spot=cols['spot'][alive],
        iv=cols['iv'][alive],
        delta=cols['delta'][alive],
        oi=cols['oi'][alive],
        side=side_of_code[tag_codes[alive]],
        ask=cols['ask'][alive],
        volume=volume,
    )
    frame.null_volume = int(np.isnan(volume).sum())
    return frame


# ── the websocket tape ───────────────────────────────────────────────────────


def _as_numpy(buffer: array, dtype) -> np.ndarray:
    """An `array.array` as a numpy array of `dtype` (empty-safe)."""
    return np.frombuffer(buffer, dtype=dtype) if len(buffer) else np.empty(0, dtype=dtype)


def load_ws_jsonl_day(path: Path, day: date) -> DayFrame:
    """One saved websocket tape (`replay-day.ts`'s jsonl.gz) as a `DayFrame`: the port-parity source.

    A line is one array, `[ticker, chain, type, strike, expiry, execMs, price, size, und, side,
    iv, delta, gamma, oi]`; a JSON null in a numeric slot reads as NaN. The ticker is the root, and
    the cut keeps every root, RUTW included (`excluded=frozenset()`), as the TS replay does. A
    chain's prints sort by execMs with ties in file order, as the TS replay's stable sort leaves
    them. `ask` is all NaN and `uw_cum` all 0: the websocket tape has neither.

    The query that cut the tape already took canceled rows and prices at 0 or below; a price that
    is null or not above 0 is dropped here too. A size that is null or not above 0 is dropped and
    counted in `bad_size_rows`, a print not on `day` in New York in `off_date_rows`.
    Raises ValueError, naming the line, for a line that is not a 14-slot JSON array.
    """
    day_start_us, day_end_us = _eastern_day_bounds_us(day)
    day_start_ms, day_end_ms = day_start_us // 1000, day_end_us // 1000

    # One entry a chain, in the order the chains first appear.
    chain_code: dict[str, int] = {}
    names: list[str] = []
    root: list[str] = []
    option_type: list[str] = []
    strike: list[float] = []
    chain_dte: list[int] = []
    # Small caches, one entry per expiry text and per (ticker, dte).
    dte_of_expiry: dict[str, int] = {}
    cut_of: dict[tuple[str, int], bool] = {}

    # One entry a kept row, in compact buffers: a day is millions of rows.
    codes, t_ms, size = array('q'), array('q'), array('q')
    price, spot, iv, delta, oi = array('d'), array('d'), array('d'), array('d'), array('d')
    side = array('b')
    rows_read = bad_size_rows = off_date_rows = 0

    with gzip.open(path, 'rt', encoding='utf-8') as lines:
        for line_no, line in enumerate(lines, start=1):
            text = line.strip()
            if not text:
                continue
            try:
                row = json.loads(text)
            except ValueError:
                raise ValueError(f'ws tape line {line_no}: not JSON') from None
            if not isinstance(row, list) or len(row) != _WS_SLOTS:
                raise ValueError(f'ws tape line {line_no}: expected {_WS_SLOTS} slots')
            rows_read += 1
            ticker, chain, cp, k, expiry_text, exec_ms, px, sz, und, side_text, row_iv, dlt, _gamma, open_int = row
            if cp not in ('C', 'P') or exec_ms is None:
                raise ValueError(f'ws tape line {line_no}: no option type or time')
            dte = dte_of_expiry.get(expiry_text)
            if dte is None:
                try:
                    dte = (date.fromisoformat(expiry_text) - day).days
                except (TypeError, ValueError):
                    raise ValueError(f'ws tape line {line_no}: bad expiry') from None
                dte_of_expiry[expiry_text] = dte
            cut = cut_of.get((ticker, dte))
            if cut is None:
                cut = cut_of[(ticker, dte)] = in_cut(ticker, dte, frozenset())
            if not cut or px is None or not px > 0:
                continue
            if sz is None or not sz > 0:
                bad_size_rows += 1
                continue
            exec_ms = int(exec_ms)
            if not day_start_ms <= exec_ms < day_end_ms:
                off_date_rows += 1
                continue
            code = chain_code.get(chain)
            if code is None:
                code = chain_code[chain] = len(names)
                names.append(chain)
                root.append(ticker)
                option_type.append(cp)
                strike.append(_NAN if k is None else float(k))
                chain_dte.append(dte)
            codes.append(code)
            t_ms.append(exec_ms)
            size.append(int(sz))
            price.append(px)
            spot.append(_NAN if und is None else und)
            iv.append(_NAN if row_iv is None else row_iv)
            delta.append(_NAN if dlt is None else dlt)
            oi.append(_NAN if open_int is None else open_int)
            side.append(_SIDE_CODE.get(side_text, _NO_SIDE_CODE))

    kept = len(codes)
    kept_t_ms = _as_numpy(t_ms, np.int64)
    chains = _assemble(
        day,
        codes=_as_numpy(codes, np.int64),
        names=names,
        root=root,
        option_type=option_type,
        strike=strike,
        dte=chain_dte,
        tiebreak=[kept_t_ms],
        t_ms=kept_t_ms,
        price=_as_numpy(price, np.float64),
        size=_as_numpy(size, np.int64),
        spot=_as_numpy(spot, np.float64),
        iv=_as_numpy(iv, np.float64),
        delta=_as_numpy(delta, np.float64),
        oi=_as_numpy(oi, np.float64),
        side=np.array(_SIDES, dtype=object)[_as_numpy(side, np.int8)],
        ask=np.full(kept, _NAN),
        volume=None,
    )
    return DayFrame(
        day=day,
        chains=chains,
        rows_read=rows_read,
        rows_kept=kept,
        null_volume=0,
        off_date_rows=off_date_rows,
        bad_size_rows=bad_size_rows,
        dup_id_rows=0,
    )


# ── the cron walk of the windowed versions ───────────────────────────────────


def _nullable(value: float) -> float | None:
    """`value`, or None for NaN (the frame's null)."""
    return None if value != value else value


def ticks_for(chain: ChainDay, lo: int, hi: int) -> list[OptionTradeTick]:
    """The chain's prints `lo` up to `hi` as the detector's ticks, `cum_volume` unset.

    `executed_at` is the UTC instant of `t_ms`, `expiry` the chain's expiry at UTC midnight (as the
    cron builds it), and a NaN spot, IV, delta or open interest becomes None.
    """
    expiry = datetime.combine(chain.expiry, time(0), tzinfo=UTC)
    rows = zip(
        chain.t_ms[lo:hi].tolist(),
        chain.price[lo:hi].tolist(),
        chain.size[lo:hi].tolist(),
        chain.spot[lo:hi].tolist(),
        chain.side[lo:hi].tolist(),
        chain.iv[lo:hi].tolist(),
        chain.delta[lo:hi].tolist(),
        chain.oi[lo:hi].tolist(),
        strict=True,
    )
    return [
        OptionTradeTick(
            executed_at=EPOCH + timedelta(milliseconds=t),
            option_chain=chain.chain,
            option_type=chain.option_type,
            strike=chain.strike,
            expiry=expiry,
            price=price,
            size=size,
            underlying_price=_nullable(spot),
            side=side,
            implied_volatility=_nullable(iv),
            delta=_nullable(delta),
            open_interest=None if oi != oi else int(oi),
        )
        for t, price, size, spot, side, iv, delta, oi in rows
    ]


def _slice_open_interest(chain: ChainDay, lo: int, hi: int) -> int:
    """The slice's open interest as the cron reads it: the largest value on any print of the slice
    (a print after the trigger included), a null ignored. 0 when no print gives a positive one.

    The detector would let a NaN through `oi <= 0` and then both volume gates.
    """
    top = float(np.fmax.reduce(chain.oi[lo:hi]))  # fmax skips NaN; an all-NaN slice gives NaN, no warning
    return int(top) if math.isfinite(top) and top > 0 else 0


def _can_pass_window_gate(chain: ChainDay, lo: int, hi: int, oi: int) -> bool:
    """False when no 5-minute window inside the slice can reach the detector's window gate.

    A window holds part of the slice's volume, so when the whole slice is under the gate no window
    passes it, and the detector would find nothing. Exact, so skipping changes no fire.
    """
    return bool(chain.size[lo:hi].sum() / oi >= VOL_TO_OI_WINDOW_MIN)


# The `ChainDay` array each version reads its `cum_volume` from (None: the detector's own sum).
_COUNTER_FIELD = {'window7': 'day_cum', 'uw-volume': 'uw_cum', 'day-sum': 'day_cum'}


def prior_fire_lookback_ms(day: date) -> int:
    """How far back the cron's seed query read a chain's stored fires in the session `day`."""
    return PRIOR_FIRE_LOOKBACK_MS_BEFORE_FIX if day < LOOKBACK_FIX_DAY else PRIOR_FIRE_LOOKBACK_MS


def _require_ascending(scan_ends: list[int]) -> None:
    if any(later <= earlier for earlier, later in itertools.pairwise(scan_ends)):
        raise ValueError('scan_ends must ascend')


def _require_finite(day: DayFrame, fields: list[str]) -> None:
    """Raise ValueError, naming the field and no chain, when a counter holds NaN or an infinity: NaN
    passes the detector's `is not None` check and then its cumulative gate."""
    for chain in day.chains.values():
        for field in fields:
            if not np.isfinite(getattr(chain, field)).all():
                raise ValueError(f'{field} holds a non-finite value')


def _counter_values(chain: ChainDay, version: str, lo: int, hi: int) -> list[int] | None:
    """The `cum_volume` of each print `lo` up to `hi` for `version`, whole numbers; None for window7."""
    if version == 'window7':
        return None
    return [int(v) for v in getattr(chain, _COUNTER_FIELD[version])[lo:hi].tolist()]


def walk_windowed(
    day: DayFrame, scan_ends: list[int], versions: Sequence[str] = WINDOWED
) -> dict[str, list[Fire]]:
    """Replay the cron over `day` for the windowed `versions`: the fires each would have stored.

    At each `scan_end` (ascending), each chain's slice is its prints with
    `scan_end - SCAN_WINDOW_MS <= t_ms <= scan_end` (both ends closed: zero ingest lag). A slice is
    skipped when it holds fewer than `PER_CHAIN_MIN_PRINTS` prints or no usable open interest, or when
    its volume cannot reach the window gate. Otherwise each version runs the detector on the slice
    with its own `cum_volume` (window7: none, so the slice's sizes; uw-volume: UW's counter; day-sum:
    the day's count) and the cron's seed: that version's last stored trigger on the chain, if no
    older than `prior_fire_lookback_ms(day.day)`, what the cron looked back that session (10 minutes
    before `LOOKBACK_FIX_DAY`, 12 from it). A fire that `classify_mode` puts out of the universe is
    dropped, as live drops it before the INSERT, and seeds nothing. A (chain, trigger) not stored
    yet is stored with this `scan_end`; one already stored is not stored again (live's ON CONFLICT).

    A version's state (its seed and what it has stored) is per chain, so the loop goes chain by
    chain over every scan; the fires come back ordered by scan, then in the order of `day.chains`
    (chain id, for a loaded day). Raises ValueError for a version that is not windowed, `scan_ends`
    that do not ascend, and a counter that holds NaN or an infinity.
    """
    for version in versions:
        if version not in WINDOWED:
            raise ValueError(f'not a windowed version: {version!r}')
    _require_ascending(scan_ends)
    _require_finite(day, sorted({_COUNTER_FIELD[version] for version in versions}))

    ends = np.asarray(scan_ends, dtype=np.int64)
    lookback_ms = prior_fire_lookback_ms(day.day)
    found: dict[str, list[tuple[int, Fire]]] = {version: [] for version in versions}
    for chain in day.chains.values():
        # Every scan's slice at once: prints [lo, hi) of the chain.
        los = np.searchsorted(chain.t_ms, ends - SCAN_WINDOW_MS, side='left')
        his = np.searchsorted(chain.t_ms, ends, side='right')
        last_trigger: dict[str, int | None] = dict.fromkeys(versions)
        stored: dict[str, set[int]] = {version: set() for version in versions}
        for scan in np.flatnonzero(his - los >= PER_CHAIN_MIN_PRINTS).tolist():
            scan_end = int(scan_ends[scan])
            lo, hi = int(los[scan]), int(his[scan])
            oi = _slice_open_interest(chain, lo, hi)
            if oi <= 0 or not _can_pass_window_gate(chain, lo, hi, oi):
                continue
            ticks = ticks_for(chain, lo, hi)
            for version in versions:
                last = last_trigger[version]
                seed = last if last is not None and last >= scan_end - lookback_ms else None
                counter = _counter_values(chain, version, lo, hi)
                for k, tick in enumerate(ticks):
                    tick.cum_volume = None if counter is None else counter[k]
                for f in detect_chain_fires(ticks, oi, chain.dte, seed):
                    mode = classify_mode(chain.root, chain.dte, f.trigger_ask_pct, chain.strike, f.spot_at_first)
                    if mode == 'OUT_OF_UNIVERSE':
                        continue
                    trigger_idx, entry_idx = lo + f.trigger_index, lo + f.entry_index
                    trigger_ms = int(chain.t_ms[trigger_idx])
                    last_trigger[version] = trigger_ms if last is None else max(last, trigger_ms)
                    last = last_trigger[version]
                    if trigger_ms in stored[version]:
                        continue
                    stored[version].add(trigger_ms)
                    if counter is None:  # window7: the slice's own sizes up to the trigger
                        before = int(chain.day_cum[lo - 1]) if lo > 0 else 0
                        cum_used = float(chain.day_cum[trigger_idx] - before)
                    else:
                        cum_used = float(counter[f.trigger_index])
                    found[version].append(
                        (
                            scan_end,
                            Fire(
                                version=version,
                                chain=chain.chain,
                                trigger_idx=trigger_idx,
                                entry_idx=entry_idx,
                                trigger_ms=trigger_ms,
                                entry_ms=int(chain.t_ms[entry_idx]),
                                entry_price=f.entry_price,
                                oi=f.open_interest,
                                dte=chain.dte,
                                mode=mode,
                                cum_used=cum_used,
                                vol_to_oi_cum=f.trigger_vol_to_oi_cum,
                                scan_end_ms=scan_end,
                                cron_scan_end_ms=None,
                                lag_ms=scan_end - trigger_ms,
                            ),
                        )
                    )
    # Stable by scan: the chains were walked in chain order, so a scan's fires keep it.
    return {
        version: [fire for _, fire in sorted(fires, key=operator.itemgetter(0))]
        for version, fires in found.items()
    }


# ── streaming, the full-window re-check and a priced day ─────────────────────

STREAMING = 'streaming'
ALL_VERSIONS = (*WINDOWED, STREAMING)
# The entry rules each version is priced under. `known_at` enters on the first print at or after
# (seen + KNOWN_AT_DELAY_MS), where `seen` is the moment the alert could have been seen: the emitting scan
# for a windowed version, the trigger for streaming. `cron` (streaming only) waits the same delay from the
# first scan at or after the trigger. `detector` is the print the detector names as its entry.
RULES = {
    'window7': ('known_at', 'detector'),
    'uw-volume': ('known_at', 'detector'),
    'day-sum': ('known_at', 'detector'),
    'streaming': ('known_at', 'cron', 'detector'),
}
PRICING_RULES = ('known_at', 'cron', 'detector')  # the frame's column order; the rules RULES names
# What a priced fire records under each rule, as `{rule}_{field}`. `ask` is `Priced.entry_ask`; the rest
# are the `Priced` fields of the same name.
PRICE_FIELDS = ('status', 'entry_ms', 'ask', 'delay_ms', 'ret_pct', 'stopped', 'stopped_on_entry', 'peak_pct')
# The feed shows no alert whose entry is priced under this: MIN_ALERT_ENTRY_PRICE in
# api/_lib/constants.ts (a test reads that file).
MIN_ALERT_ENTRY_PRICE = 0.1
_RECHECK_WINDOW_MS = LOTTERY_WINDOW_MIN * 60_000

_FRAME_DTYPES = {
    'version': 'str',
    'group': 'str',
    'date': 'str',
    'root': 'str',
    'option_chain_id': 'str',
    'option_type': 'str',
    'strike': 'float64',
    'expiry': 'str',
    'dte': 'int64',
    'mode': 'str',
    'trigger_ms': 'int64',
    'trigger_idx': 'int64',
    'entry_idx': 'int64',
    'entry_ms': 'int64',
    'entry_price': 'float64',
    'open_interest': 'int64',
    'cum_used': 'float64',
    'vol_to_oi_cum': 'float64',
    'scan_end_ms': 'Int64',
    'cron_scan_end_ms': 'Int64',
    'lag_s': 'float64',
    'recheck': 'boolean',
    'is_first': 'bool',
    'n_fires_contract_day': 'int64',
}
_PRICE_DTYPES = {
    'status': 'str',
    'entry_ms': 'Int64',
    'ask': 'float64',
    'delay_ms': 'Int64',
    'ret_pct': 'float64',
    'stopped': 'boolean',
    'stopped_on_entry': 'boolean',
    'peak_pct': 'float64',
}
# One schema whatever the day holds, so the days concatenate and write to Parquet alike. A null is NaN in a
# `float64` or `str` column and <NA> in an `Int64` or `boolean` one.
FRAME_DTYPES = {
    **_FRAME_DTYPES,
    **{f'{rule}_{field}': _PRICE_DTYPES[field] for rule in PRICING_RULES for field in PRICE_FIELDS},
}


def _can_pass_cum_gate(top: int, oi: int) -> bool:
    """False when the largest count the detector will be handed is under the cumulative gate, so no tick
    can clear it and the detector would find nothing. Exact, so skipping changes no fire."""
    return top / oi >= VOL_TO_OI_CUM_MIN


def streaming_fires(day: DayFrame, scan_ends: list[int]) -> list[Fire]:
    """The fires a streaming detector would give over `day`: one `detect_chain_fires` pass over each chain's
    day of prints, with its own cooldown and no seed.

    The array runs from the chain's first print with a spot above 0 to the end of the day. A tick's
    `cum_volume` is the day's count so far when the tick lies in the cron's reach, `scan_ends[0]` less
    `SCAN_WINDOW_MS` through `scan_ends[-1]`, else 0: a trigger outside the reach fails the cumulative gate,
    so it cannot fire or start a cooldown, while its size still counts in every window and in the day's
    count. The open interest is the chain-day's largest (a chain with none above 0 gives no fire). A fire's
    `cron_scan_end_ms` is the first scan at or after its trigger and `lag_ms` the wait to it;
    `scan_end_ms` is None. Its mode is classified against the spot of the chain's first print at or after
    `cron_scan_end_ms - SCAN_WINDOW_MS` with a usable spot, which is what live's first tick of the emitting
    slice is (never past the trigger tick); a fire out of the universe is dropped, though in this one pass
    it has already held the detector's cooldown (the windowed walk drops it before it can seed anything).

    The fires come ordered by `cron_scan_end_ms`, then by chain. Indexes are the chain-day's. Raises
    ValueError for `scan_ends` that do not ascend and for a day count that holds NaN or an infinity.
    """
    _require_ascending(scan_ends)
    _require_finite(day, ['day_cum'])
    if not scan_ends:
        return []
    reach_lo, reach_hi = scan_ends[0] - SCAN_WINDOW_MS, scan_ends[-1]
    found: list[tuple[int, Fire]] = []
    for chain in day.chains.values():
        usable = np.flatnonzero(chain.spot > 0)  # NaN compares false
        if len(usable) == 0:
            continue
        oi = _slice_open_interest(chain, 0, len(chain.t_ms))
        if oi <= 0:
            continue
        first = int(usable[0])
        t_ms = chain.t_ms[first:]
        cum = np.where((t_ms >= reach_lo) & (t_ms <= reach_hi), chain.day_cum[first:], 0)
        if not _can_pass_cum_gate(int(cum.max()), oi):
            continue
        ticks = ticks_for(chain, first, len(chain.t_ms))
        for tick, count in zip(ticks, cum.tolist(), strict=True):
            tick.cum_volume = int(count)
        for f in detect_chain_fires(ticks, oi, chain.dte, None):
            trigger_idx, entry_idx = first + f.trigger_index, first + f.entry_index
            trigger_ms = int(chain.t_ms[trigger_idx])
            cron_scan_end = int(scan_ends[bisect.bisect_left(scan_ends, trigger_ms)])
            # The anchor never runs past the trigger tick, which has a usable spot of its own.
            start = min(int(np.searchsorted(chain.t_ms, cron_scan_end - SCAN_WINDOW_MS, side='left')), trigger_idx)
            anchor = float(chain.spot[usable[np.searchsorted(usable, start, side='left')]])
            mode = classify_mode(chain.root, chain.dte, f.trigger_ask_pct, chain.strike, anchor)
            if mode == 'OUT_OF_UNIVERSE':
                continue
            fire = Fire(
                version=STREAMING,
                chain=chain.chain,
                trigger_idx=trigger_idx,
                entry_idx=entry_idx,
                trigger_ms=trigger_ms,
                entry_ms=int(chain.t_ms[entry_idx]),
                entry_price=f.entry_price,
                oi=f.open_interest,
                dte=chain.dte,
                mode=mode,
                cum_used=float(cum[f.trigger_index]),
                vol_to_oi_cum=f.trigger_vol_to_oi_cum,
                scan_end_ms=None,
                cron_scan_end_ms=cron_scan_end,
                lag_ms=cron_scan_end - trigger_ms,
            )
            found.append((cron_scan_end, fire))
    # Stable by scan: the chains were walked in chain order, so a scan's fires keep it.
    return [fire for _, fire in sorted(found, key=operator.itemgetter(0))]


def full_window_recheck(chain: ChainDay, fire: Fire) -> bool | None:
    """Whether `fire` still fires with nothing clipped: True when the detector, run over the chain's prints
    in (trigger - 5 minutes, trigger], up to the trigger's own index, fires on the trigger tick.

    The run has no cooldown seed and the fire's own `oi` and `dte`. Only the last tick carries a
    cumulative count (the fire's `cum_used`; the rest 0), so an earlier tick cannot fire and block it with a
    cooldown. None when the array's first tick has no spot above 0 (the detector would refuse it, which
    says nothing about the fire). Raises ValueError for a `cum_used` that is NaN or an infinity.
    """
    if not math.isfinite(fire.cum_used):
        raise ValueError('cum_used is not finite')
    lo = int(np.searchsorted(chain.t_ms, fire.trigger_ms - _RECHECK_WINDOW_MS, side='right'))
    if not chain.spot[lo] > 0:  # NaN, or 0 or below
        return None
    ticks = ticks_for(chain, lo, fire.trigger_idx + 1)
    for tick in ticks[:-1]:
        tick.cum_volume = 0
    ticks[-1].cum_volume = int(fire.cum_used)
    return any(f.trigger_index == len(ticks) - 1 for f in detect_chain_fires(ticks, fire.oi, fire.dte, None))


def _alert_seen_ms(fire: Fire, rule: str) -> int:
    """The moment a `known_at` or `cron` entry waits from: the first scan at or after the trigger for
    `cron`; for `known_at` the trigger itself when streaming, else the scan that stored the fire."""
    if rule == 'cron':
        return fire.cron_scan_end_ms  # type: ignore[return-value]
    return fire.trigger_ms if fire.version == STREAMING else fire.scan_end_ms  # type: ignore[return-value]


def _price_first(chain: ChainDay, fire: Fire, end_ms: int) -> dict[str, Priced]:
    """A first fire priced under each of its version's rules, to the path end `end_ms`."""
    priced: dict[str, Priced] = {}
    for rule in RULES[fire.version]:
        if rule == 'detector':
            priced[rule] = price_at_index(chain.t_ms, chain.price, chain.ask, fire.entry_idx, end_ms)
        else:
            known_ms = _alert_seen_ms(fire, rule) + KNOWN_AT_DELAY_MS
            priced[rule] = price_known_at(chain.t_ms, chain.price, chain.ask, known_ms, end_ms)
    return priced


def _version_rows(day: DayFrame, fires: list[Fire], end_ms: int) -> list[dict]:
    """One row per fire of one version. Each fire's re-check is filled in here, re-fires too. The first
    fire of a chain is its earliest trigger among those whose entry price clears MIN_ALERT_ENTRY_PRICE
    (none, when none does); it alone is priced. Every fire carries the chain's count of this version's fires."""
    for fire in fires:
        fire.recheck = full_window_recheck(day.chains[fire.chain], fire)
    count: dict[str, int] = {}
    first_of: dict[str, Fire] = {}
    for fire in fires:
        count[fire.chain] = count.get(fire.chain, 0) + 1
        if fire.entry_price >= MIN_ALERT_ENTRY_PRICE:
            best = first_of.get(fire.chain)
            if best is None or (fire.trigger_ms, fire.trigger_idx) < (best.trigger_ms, best.trigger_idx):
                first_of[fire.chain] = fire
    rows = []
    for fire in fires:
        chain = day.chains[fire.chain]
        is_first = first_of.get(fire.chain) is fire
        priced = _price_first(chain, fire, end_ms) if is_first else {}
        row = {
            'version': fire.version,
            'group': chain.group,
            'date': day.day.isoformat(),
            'root': chain.root,
            'option_chain_id': fire.chain,
            'option_type': chain.option_type,
            'strike': chain.strike,
            'expiry': chain.expiry.isoformat(),
            'dte': fire.dte,
            'mode': fire.mode,
            'trigger_ms': fire.trigger_ms,
            'trigger_idx': fire.trigger_idx,
            'entry_idx': fire.entry_idx,
            'entry_ms': fire.entry_ms,
            'entry_price': fire.entry_price,
            'open_interest': fire.oi,
            'cum_used': fire.cum_used,
            'vol_to_oi_cum': fire.vol_to_oi_cum,
            'scan_end_ms': fire.scan_end_ms,
            'cron_scan_end_ms': fire.cron_scan_end_ms,
            'lag_s': fire.lag_ms / 1000,
            'recheck': fire.recheck,
            'is_first': is_first,
            'n_fires_contract_day': count[fire.chain],
        }
        for rule in PRICING_RULES:
            result = priced.get(rule)
            for field in PRICE_FIELDS:
                row[f'{rule}_{field}'] = None if result is None else getattr(result, 'entry_ask' if field == 'ask' else field)
        rows.append(row)
    return rows


def replay_day(day: DayFrame, scan_ends: list[int], versions: Sequence[str] = ALL_VERSIONS) -> pd.DataFrame:
    """Replay one day for `versions` and price its first fires: a frame with one row per fire.

    The windowed versions among `versions` go through `walk_windowed`, and streaming runs only when it is
    named. Each fire gets its full-window re-check. A chain's first fire in a version is its earliest
    trigger among the fires whose entry price clears MIN_ALERT_ENTRY_PRICE; it alone is priced, under each
    of its version's RULES, to 16:15 ET on the day. `n_fires_contract_day` counts every fire of the version
    on the chain, at any entry price. The rows come in `versions` order, then in each version's fire order.
    Every column holds one dtype whatever the day holds (`FRAME_DTYPES`); a rule the version does not use
    and a row that is not a first fire hold null. Raises ValueError for a version not in `ALL_VERSIONS`
    and for one named twice.
    """
    unknown = [version for version in versions if version not in ALL_VERSIONS]
    if unknown or len(set(versions)) != len(versions):
        raise ValueError(f'versions must be distinct members of {ALL_VERSIONS}')
    windowed = [version for version in versions if version in WINDOWED]
    walked = walk_windowed(day, scan_ends, windowed) if windowed else {}
    streamed = streaming_fires(day, scan_ends) if STREAMING in versions else []
    end_ms = path_end_ms(day.day)
    rows: list[dict] = []
    for version in versions:
        rows.extend(_version_rows(day, streamed if version == STREAMING else walked[version], end_ms))
    return pd.DataFrame(rows, columns=list(FRAME_DTYPES)).astype(FRAME_DTYPES)
