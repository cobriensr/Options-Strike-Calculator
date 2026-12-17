"""Phase 2 of the credit-spread backtest: one row of morning readings per day.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Phase 2: day readings and the validation against the old study").

Input: Phase 1's per-day extracts, `<data-dir>/spxw/YYYY-MM-DD.parquet`, for the
days marked `ok` in `<data-dir>/manifest.csv`. Output: `<data-dir>/day_features.parquet`,
one row per day (columns in `DAY_COLUMNS`; Phase 3 reads them by name).

Run from `ml/`:

    .venv/Scripts/python -m src.spread_regime.features build
    .venv/Scripts/python -m src.spread_regime.features validate
    .venv/Scripts/python -m src.spread_regime.features compare-live   # daytime only

Every command takes `--data-dir` (default: the one Phase 1 writes to).
`validate` skips scorecard days with no built row; `validate --require-all`, run
after a full build, is the Phase 2 gate on all 106 scorecard days.

The readings follow the live panel's rules (api/_lib/regime-0dte.ts) and are
point-in-time. Canceled trades are dropped, and spot is `underlying_price` where
it is non-null and above 0:

  S0   the last spot before 08:50 CT.
  G    SPXW 0DTE trades 08:30-08:49 with open_interest > 0 and gamma > 0. Per
       contract (strike, call/put) the last trade's gamma x OI. Per strike,
       net = calls - puts. Over the strikes within 1% of S0 (5 needed):
       g_raw = sum x S0^2 x 0.01 / 1e9 (scorecard.py's scale),
       g_norm = sum of net / sum of |gamma x OI|, in [-1, 1]. Known at 08:50.
  R    The five 30-minute candles 08:30-11:00 (floor-aligned), from every SPXW
       expiry: a candle's open is its first print, its close its last. Fires when
       at most 1 is green and at least 4 are red. Known at 11:00. Missing (not
       False) when fewer than 5 candles hold a spot print; `r_candles` is the
       count of those that do. A candle with one print, or with first == last, is
       flat but still counts.
  I    A per-minute series of the median IV of 0DTE put trades within 5 points
       of their own spot, 0 < IV < 3, carried forward at most 5 minutes. The
       reference high is the series maximum over minutes 08:30-10:00; the break
       is the first minute in 10:00-12:30 above 1.02 x it. On an early-close day
       (EARLY_CLOSE_CT) the window ends 150 minutes before the 12:00 CT close,
       ahead of its 10:00 start: there is none and no break, and the reference
       high is still reported. A value labeled m covers [m:00, m+1:00), so a
       break at m is known at m+1:00. Missing for the day when the reference
       window holds no value.
  V    The Cboe VIX1D daily OPEN, downloaded once to `<data-dir>/vix1d.csv`.

G buckets, terciles and the frozen cuts belong to Phase 4: this file stores G_raw
and G_norm only.

The old-study port (`port_*` columns) reproduces `analyze()` in
docs/tmp/crash-autopsy/scorecard.py as DuckDB SQL over the extract, copying its
expressions, so DuckDB's own rounding and tie behavior apply. It keeps canceled
trades, as the scorecard did, and it never splits a result: `validate` compares it
to master_scorecard.csv, which proves the extraction.

`compare-live` is an optional, read-only look at `flow_regime_0dte_daily`. It
refuses to run between 18:00 and 05:00 CT, because Neon sleeps overnight.

Exit codes: 0 ok; 1 an error or an unexplained mismatch; 2 a bad argument;
3 `compare-live` refused to run overnight.
"""

from __future__ import annotations

import argparse
import csv
import io
import itertools
import math
import os
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, time
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd
import requests
from scipy import stats

from src.spread_regime.extract import (
    CHICAGO,
    DEFAULT_DATA_DIR,
    EARLY_CLOSE_CT,
    FULL_DAY_CLOSE_CT,
    REPO_ROOT,
    STATUS_OK,
    extract_path,
    load_manifest,
    utc_now,
    write_atomic,
)
from src.utils import get_connection

NAN = float("nan")

DEFAULT_SCORECARD = (
    REPO_ROOT / "docs" / "tmp" / "crash-autopsy" / "master_scorecard.csv"
)
FEATURES_FILE = "day_features.parquet"
VIX1D_FILE = "vix1d.csv"
LIVE_COMPARE_FILE = "live_compare.csv"

# One DuckDB thread: it is a fraction of a second a day, and with one thread a
# tie in `arg_min` / `arg_max` resolves the same way on every run.
DUCKDB_THREADS = 1

# ── Reading rules (api/_lib/regime-0dte.ts REGIME_0DTE; a test pins them) ───

# Minutes from CT midnight.
OPEN_MIN = 510  # 08:30
G_START_MIN = OPEN_MIN
G_END_MIN = 530  # G uses trades before 08:50:00
G_BAND_PCT = 0.01
G_MIN_STRIKES = 5
G_RAW_SCALE = 0.01 / 1e9

R_START_MIN = OPEN_MIN
R_END_MIN = 660  # 11:00: candles starting at or after it do not count
R_CANDLE_MIN = 30
R_CANDLES = (R_END_MIN - R_START_MIN) // R_CANDLE_MIN  # 5: R needs all of them
R_MAX_GREEN = 1
R_MIN_RED = 4

I_REF = (510, 600)  # reference window, minute labels 08:30-10:00 inclusive
I_WINDOW = (600, 750)  # full-day break window, minute labels 10:00-12:30 inclusive
# The live window ends this many minutes before the day's real close, so a half
# day (12:00 CT) ends at 09:30, before the 10:00 start: no window, no break.
I_WIN_END_BEFORE_CLOSE = 150
I_REL = 1.02
I_STRIKE_POINTS = 5.0  # strikes within 5 points of the trade's own spot
I_IV_MAX = 3.0  # keep 0 < IV < 3
I_CARRY_MINUTES = 5  # a quiet minute carries the last value up to 5 minutes

OUTAGE_START = "2026-07-23"  # UW outage: gex_strike_0dte rebuilt from EOD data only
OUTAGE_END = "2026-09-04"

# ── Output and input columns ────────────────────────────────────────────────

# Phase 3 reads the first group by name. The `day_*` columns are the day's range
# under the live rules (the port's open/high/low/close are the scorecard's).
DAY_COLUMNS = [
    "date",
    "early_close",
    "close_ct",
    "s0",
    "g_raw",
    "g_norm",
    "g_strikes",
    "r_green",
    "r_red",
    "r_candles",
    "r_fires",
    "i_ref_hi",
    "i_break_minute",
    "i_known_at",
    "i_missing",
    "settle_s",
    "day_open",
    "day_high",
    "day_low",
    "vix1d_open",
    "port_open",
    "port_close",
    "port_hi",
    "port_lo",
    "port_green_pre11",
    "port_red_pre11",
    "port_iv_break_up",
    "port_iv_break_clock",
    "port_g_whole_day",
]
PORT_COLUMNS = [name for name in DAY_COLUMNS if name.startswith("port_")]
_DTYPES = {
    "early_close": bool,
    "g_strikes": "int64",
    "r_green": "int64",
    "r_red": "int64",
    "r_candles": "int64",
    "r_fires": "boolean",  # missing when a candle has no spot print
    "i_missing": bool,
    "port_green_pre11": "Int64",
    "port_red_pre11": "Int64",
    "port_iv_break_up": "boolean",
    **{
        name: "float64"
        for name in (
            "s0",
            "g_raw",
            "g_norm",
            "i_ref_hi",
            "settle_s",
            "day_open",
            "day_high",
            "day_low",
            "vix1d_open",
            "port_open",
            "port_close",
            "port_hi",
            "port_lo",
            "port_g_whole_day",
        )
    },
    **{
        name: "str"
        for name in (
            "date",
            "close_ct",
            "i_break_minute",
            "i_known_at",
            "port_iv_break_clock",
        )
    },
}

# The extract columns the readings use (Phase 1 writes more).
READ_COLUMNS = (
    "ct_ts",
    "underlying_symbol",
    "is_0dte",
    "canceled",
    "option_type",
    "strike",
    "gamma",
    "implied_volatility",
    "open_interest",
    "underlying_price",
)

# ── VIX1D ───────────────────────────────────────────────────────────────────

VIX1D_URL = "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX1D_History.csv"
# A generic browser-style agent; nothing that identifies this project or its owner.
HTTP_USER_AGENT = "Mozilla/5.0"
HTTP_TIMEOUT_SECS = 60

# ── Validation against master_scorecard.csv ─────────────────────────────────

OHLC_TOLERANCE = 0.1  # points, on the scorecard's 1-decimal values
G_TOLERANCE = 0.001  # on the scorecard's 3-decimal values
_EPS = 1e-9
VALIDATION_FIELDS = (
    "open",
    "close",
    "hi",
    "lo",
    "green_pre11",
    "red_pre11",
    "iv_break_up",
    "iv_break_clock",
    "gex_pm1pct_b",
)

# ── compare-live ────────────────────────────────────────────────────────────

LIVE_TABLE = "flow_regime_0dte_daily"
# Columns of migration 189 in api/_lib/db-migrations.ts (a test pins them).
LIVE_COLUMNS = (
    "date",
    "gate",
    "gex_open",
    "mostly_red",
    "mostly_red_at",
    "iv_break",
    "iv_break_at",
)
# Built from LIVE_COLUMNS, so the query and the tuple cannot drift apart. gex_open is
# NUMERIC (a string through psycopg2): cast it so it arrives as a float.
_LIVE_QUERY = (
    "SELECT "
    + ", ".join(f"{c}::float8 AS {c}" if c == "gex_open" else c for c in LIVE_COLUMNS)
    + f" FROM {LIVE_TABLE} WHERE date BETWEEN %s AND %s ORDER BY date"
)
NEON_SLEEP_FROM_HOUR = 18  # Neon sleeps 18:00-05:00 CT
NEON_WAKE_HOUR = 5

EXIT_ERROR = 1
EXIT_NEON_ASLEEP = 3

MAX_LISTED_DAYS = 10  # how many days a log line names before it says "..."


def _log(line: str = "") -> None:
    print(line, flush=True)


def _hhmm(minute_of_day: int) -> str:
    return f"{minute_of_day // 60:02d}:{minute_of_day % 60:02d}"


def _is_missing(value) -> bool:
    return value is None or bool(pd.isna(value))


# ── Reading a day ───────────────────────────────────────────────────────────


def read_extract(path: Path) -> pd.DataFrame:
    """The readings' columns of one extract, in time order (a stable sort)."""
    frame = pd.read_parquet(path, columns=list(READ_COLUMNS), engine="pyarrow")
    return frame.sort_values("ct_ts", kind="stable", ignore_index=True)


def _minute_of_day(frame: pd.DataFrame) -> pd.Series:
    """CT minute of the day of each trade: the minute it falls in, seconds dropped."""
    return frame["ct_ts"].dt.hour * 60 + frame["ct_ts"].dt.minute


def spot_rows(day: pd.DataFrame) -> pd.DataFrame:
    """Non-canceled trades whose `underlying_price` is non-null and above 0."""
    live = day.loc[~day["canceled"]]
    return live.loc[live["underlying_price"] > 0]


def opening_spot(day: pd.DataFrame) -> float:
    """S0: the last spot before 08:50; NaN when there is none."""
    spots = spot_rows(day)
    before = spots.loc[_minute_of_day(spots) < G_END_MIN]
    return float(before["underlying_price"].iloc[-1]) if len(before) else NAN


def gamma_at_open(day: pd.DataFrame, s0: float) -> dict:
    """G_raw, G_norm and the band's strike count, from trades 08:30-08:49.

    G is NaN when fewer than 5 strikes sit within the band. A NaN S0 puts no
    strike in the band, so it lands here too.
    """
    minute = _minute_of_day(day)
    inputs = day.loc[
        ~day["canceled"]
        & day["is_0dte"]
        & (minute >= G_START_MIN)
        & (minute < G_END_MIN)
        & (day["open_interest"] > 0)
        & (day["gamma"] > 0)
    ]
    # Rows are in time order, so keeping the last of each contract keeps the
    # last trade's gamma and its OI.
    last = inputs.drop_duplicates(["strike", "option_type"], keep="last")
    band = last.loc[(last["strike"] - s0).abs() <= G_BAND_PCT * s0]
    strikes = int(band["strike"].nunique())
    if strikes < G_MIN_STRIKES:
        return {"g_raw": NAN, "g_norm": NAN, "g_strikes": strikes}
    exposure = band["gamma"] * band["open_interest"]
    net = float(exposure.where(band["option_type"] == "call", -exposure).sum())
    return {
        "g_raw": net * s0**2 * G_RAW_SCALE,
        "g_norm": net / float(exposure.sum()),
        "g_strikes": strikes,
    }


def mostly_red(day: pd.DataFrame) -> dict:
    """R: green and red counts of the 30-minute candles before 11:00, and the verdict.

    `r_candles` counts the candles that hold at least one spot print. A candle with
    no print was not seen, which is not the same as a candle that failed to turn
    red, so with fewer than 5 candles `r_fires` is missing (pd.NA), not False.
    A flat candle (first == last print) still counts as a candle.
    """
    spots = spot_rows(day)
    minute = _minute_of_day(spots)
    inside = spots.loc[(minute >= R_START_MIN) & (minute < R_END_MIN)]
    candle = _minute_of_day(inside) // R_CANDLE_MIN
    ends = inside.groupby(candle)["underlying_price"].agg(["first", "last"])
    green = int((ends["last"] > ends["first"]).sum())
    red = int((ends["last"] < ends["first"]).sum())
    seen = len(ends)
    fires = (
        pd.NA if seen < R_CANDLES else bool(green <= R_MAX_GREEN and red >= R_MIN_RED)
    )
    return {"r_green": green, "r_red": red, "r_candles": seen, "r_fires": fires}


def put_iv_series(day: pd.DataFrame) -> pd.Series:
    """The per-minute put IV, indexed by minute of day from 08:30 to 12:30.

    The value labeled m is the median IV of the qualifying put trades in
    [m:00, m+1:00). A minute with none carries the previous value forward for up
    to 5 minutes, then stays NaN. Minutes outside 08:30-12:30 are dropped by the
    reindex below.
    """
    minute = _minute_of_day(day)
    spot = day["underlying_price"]
    iv = day["implied_volatility"]
    keep = (
        ~day["canceled"]
        & day["is_0dte"]
        & (day["option_type"] == "put")
        & (spot > 0)
        & ((day["strike"] - spot).abs() <= I_STRIKE_POINTS)
        & (iv > 0)
        & (iv < I_IV_MAX)
    )
    per_minute = iv[keep].groupby(minute[keep]).median()
    per_minute.index = per_minute.index.astype("int64")
    series = per_minute.reindex(range(I_REF[0], I_WINDOW[1] + 1))
    series.index.name = "minute"
    return series.ffill(limit=I_CARRY_MINUTES)


def _close_ct(day_str: str) -> time:
    """The day's real close, CT: 12:00 on an early-close day, else 15:00."""
    return EARLY_CLOSE_CT.get(day_str, FULL_DAY_CLOSE_CT)


def put_iv_break(series: pd.Series, day_str: str) -> dict:
    """I: the reference high and the first break minute, from `put_iv_series`.

    The break window ends `I_WIN_END_BEFORE_CLOSE` minutes before `day_str`'s
    close, as the live panel does. A day whose close leaves that end before the
    window start (an early close) has no window and so no break; its reference
    high is still read from the session.
    """
    ref_hi = series.loc[I_REF[0] : I_REF[1]].max()
    if pd.isna(ref_hi):
        return {
            "i_ref_hi": NAN,
            "i_break_minute": None,
            "i_known_at": None,
            "i_missing": True,
        }
    close = _close_ct(day_str)
    window_end = close.hour * 60 + close.minute - I_WIN_END_BEFORE_CLOSE
    window = series.loc[I_WINDOW[0] : window_end]
    hits = window.index[(window > ref_hi * I_REL).to_numpy()]
    first = int(hits[0]) if len(hits) else None
    return {
        "i_ref_hi": float(ref_hi),
        "i_break_minute": None if first is None else _hhmm(first),
        "i_known_at": None if first is None else _hhmm(first + 1),
        "i_missing": False,
    }


def settlement(day: pd.DataFrame, day_str: str) -> dict:
    """The close, the settlement spot S and the day's range (live rules).

    S is the last spot before the close: 15:00, or the early close. The day's
    open, high and low cover the session up to the same moment.
    """
    close = _close_ct(day_str)
    spots = spot_rows(day)
    before = spots.loc[_minute_of_day(spots) < close.hour * 60 + close.minute]
    prices = before["underlying_price"]
    has_spot = len(prices) > 0
    return {
        "early_close": day_str in EARLY_CLOSE_CT,
        "close_ct": f"{close:%H:%M}",
        "settle_s": float(prices.iloc[-1]) if has_spot else NAN,
        "day_open": float(prices.iloc[0]) if has_spot else NAN,
        "day_high": float(prices.max()) if has_spot else NAN,
        "day_low": float(prices.min()) if has_spot else NAN,
    }


# ── The old-study port ──────────────────────────────────────────────────────

# scorecard.py's view `t`, over the extract. `ct_ts` is the CT wall clock the
# scorecard's `tcol` was, so `mfo` (minutes from 08:30) is its expression.
_PORT_COLUMNS_IN = (
    "ct_ts",
    "underlying_symbol",
    "option_type",
    "strike",
    "gamma",
    "implied_volatility",
    "open_interest",
    "underlying_price",
    "is_0dte",
)
_PORT_VIEW = """
CREATE VIEW t AS
SELECT underlying_symbol sym, option_type otype,
  (hour(ct_ts)*60 + minute(ct_ts) - 510) mfo,
  CAST(gamma AS DOUBLE) gamma, CAST(implied_volatility AS DOUBLE) iv,
  CAST(underlying_price AS DOUBLE) spot, CAST(strike AS DOUBLE) strike,
  CAST(open_interest AS DOUBLE) oi, is_0dte is0
FROM tape
"""
_PORT_OUTCOME = """
SELECT
  avg(CASE WHEN mfo BETWEEN 0 AND 5 THEN spot END) o_open,
  avg(CASE WHEN mfo BETWEEN 380 AND 392 THEN spot END) o_close,
  max(CASE WHEN mfo BETWEEN 0 AND 392 THEN spot END) o_hi,
  min(CASE WHEN mfo BETWEEN 0 AND 392 THEN spot END) o_lo
FROM t WHERE sym='SPXW' AND spot>0
"""
_PORT_BLOCKS = """
SELECT (mfo/30)::int blk, arg_min(spot, mfo) bo, arg_max(spot, mfo) bc
FROM t WHERE sym='SPXW' AND spot>0 AND mfo BETWEEN 0 AND 149 GROUP BY 1
"""
_PORT_GAMMA = """
WITH s AS (
  SELECT strike, otype, max(oi) oi, avg(gamma) g
  FROM t WHERE sym='SPXW' AND is0 AND oi>0 AND gamma>0 GROUP BY 1,2
)
SELECT strike, sum(CASE WHEN otype='call' THEN g*oi ELSE -g*oi END) gex
FROM s GROUP BY 1 ORDER BY 1
"""
_PORT_IV = """
SELECT otype, (mfo/15)::int b15, min(mfo) mn, avg(iv) aiv
FROM t WHERE sym='SPXW' AND is0 AND iv>0 AND iv<3 AND mfo BETWEEN 0 AND 390
GROUP BY 1,2 ORDER BY 1,2
"""


def old_study_port(day: pd.DataFrame) -> dict:
    """The scorecard's readings of one day, as `analyze()` computes them.

    Canceled trades stay in. The result has the keys in `PORT_COLUMNS`; all of
    them are missing when the day has no open, close, high or low spot, where the
    scorecard returned nothing.
    """
    con = duckdb.connect(config={"threads": DUCKDB_THREADS})
    try:
        con.register("tape", day.loc[:, list(_PORT_COLUMNS_IN)])
        con.execute(_PORT_VIEW)
        return _port_readings(con)
    finally:
        con.close()


def _port_readings(con) -> dict:
    empty = dict.fromkeys(PORT_COLUMNS)
    open_, close_, hi, lo = con.execute(_PORT_OUTCOME).fetchone()
    if not open_ or not close_ or not hi or not lo:
        return empty

    blocks = con.execute(_PORT_BLOCKS).fetchall()
    green = sum(
        1 for _, bo, bc in blocks if bo is not None and bc is not None and bc > bo
    )
    red = sum(
        1 for _, bo, bc in blocks if bo is not None and bc is not None and bc < bo
    )

    gx = con.execute(_PORT_GAMMA).fetchall()
    scale = open_ * open_ * 0.01 / 1e9
    band = 0.01 * open_
    gex_pm1 = sum(g for k, g in gx if abs(k - open_) <= band) * scale

    # iv_break("put") of the scorecard: buckets with their first trade minute.
    series = [
        (mn, avg)
        for (otype, _, mn, avg) in con.execute(_PORT_IV).fetchall()
        if otype == "put" and mn is not None
    ]
    ref_hi = max((avg for mn, avg in series if mn <= 90), default=None)
    break_mfo = None
    if ref_hi:
        for mn, avg in series:
            if 90 <= mn <= 240 and avg > ref_hi * 1.02:
                break_mfo = mn
                break
    clock = _hhmm(510 + break_mfo) if break_mfo is not None else None

    return {
        "port_open": float(open_),
        "port_close": float(close_),
        "port_hi": float(hi),
        "port_lo": float(lo),
        "port_green_pre11": int(green),
        "port_red_pre11": int(red),
        "port_iv_break_up": break_mfo is not None,
        "port_iv_break_clock": clock,
        "port_g_whole_day": float(gex_pm1),
    }


# ── Tie-break evidence for the port's rounded blocks ────────────────────────


@dataclass(frozen=True)
class BlockEvidence:
    """One rounded 30-minute block, and whether its color depends on a tie.

    The scorecard takes a block's open as `arg_min(spot, mfo)` and its close as
    `arg_max(spot, mfo)` on the integer minute. Among the trades in the block's
    first (last) minute DuckDB returns one of them, unspecified. `colors` is
    every color some such choice gives. The spec accepts a count mismatch only
    when it traces to a block whose color depends on that choice: `tie_break` is
    true when the block's first- and last-minute prints allow more than one color.
    The spreads are evidence for the log, not part of the rule.
    """

    block: int
    first_mfo: int
    last_mfo: int
    open_spot: float  # the first print of the first minute
    close_spot: float  # the last print of the last minute
    spread_first: float
    spread_last: float
    colors: frozenset[str]

    @property
    def tie_break(self) -> bool:
        return len(self.colors) > 1

    @property
    def color(self) -> str:
        return _color(self.open_spot, self.close_spot)


def _color(opened: float, closed: float) -> str:
    if closed > opened:
        return "green"
    return "red" if closed < opened else "flat"


def _block_of_mfo() -> dict[int, int]:
    """DuckDB's own `(mfo/30)::int` for every minute 0-149."""
    con = duckdb.connect()
    try:
        rows = con.execute("SELECT mfo, (mfo/30)::int FROM range(0, 150) t(mfo)")
        return dict(rows.fetchall())
    finally:
        con.close()


def block_evidence(day: pd.DataFrame) -> list[BlockEvidence]:
    """The port's rounded blocks of one day, with their tie-break evidence.

    Reads the same rows the port does: SPXW, spot above 0, canceled trades kept.
    A block's `colors` come from its actual first-minute and last-minute prints:
    green if some close is above some open, red if some close is below some open,
    flat if a close equals an open.
    """
    block_of = _block_of_mfo()
    spots = day.loc[
        (day["underlying_symbol"] == "SPXW") & (day["underlying_price"] > 0)
    ]
    mfo = _minute_of_day(spots) - OPEN_MIN
    spots = spots.assign(mfo=mfo).loc[(mfo >= 0) & (mfo <= 149)]
    spots = spots.assign(block=spots["mfo"].map(block_of))
    out = []
    for block, rows in spots.groupby("block", sort=True):
        first_mfo, last_mfo = int(rows["mfo"].min()), int(rows["mfo"].max())
        opens = rows.loc[rows["mfo"] == first_mfo, "underlying_price"]
        closes = rows.loc[rows["mfo"] == last_mfo, "underlying_price"]
        opened, closed = float(opens.iloc[0]), float(closes.iloc[-1])
        colors = set()
        if closes.max() > opens.min():
            colors.add("green")
        if closes.min() < opens.max():
            colors.add("red")
        if set(opens) & set(closes):
            colors.add("flat")
        spread_first = float(opens.max() - opens.min())
        spread_last = float(closes.max() - closes.min())
        out.append(
            BlockEvidence(
                block=int(block),
                first_mfo=first_mfo,
                last_mfo=last_mfo,
                open_spot=opened,
                close_spot=closed,
                spread_first=spread_first,
                spread_last=spread_last,
                colors=frozenset(colors),
            )
        )
    return out


def counts_explained(blocks: list[BlockEvidence], counts: tuple[int, int]) -> bool:
    """Whether (green, red) is reachable by recoloring only the tie-break blocks."""
    options = [sorted(b.colors) if b.tie_break else [b.color] for b in blocks]
    reachable = {
        (combo.count("green"), combo.count("red"))
        for combo in itertools.product(*options)
    }
    return (int(counts[0]), int(counts[1])) in reachable


# ── One row per day ─────────────────────────────────────────────────────────


def day_row(day_str: str, frame: pd.DataFrame) -> dict:
    """Every reading of one day, keyed by `DAY_COLUMNS`. `vix1d_open` is filled later."""
    s0 = opening_spot(frame)
    row = {
        "date": day_str,
        "s0": s0,
        **gamma_at_open(frame, s0),
        **mostly_red(frame),
        **put_iv_break(put_iv_series(frame), day_str),
        **settlement(frame, day_str),
        "vix1d_open": NAN,
        **old_study_port(frame),
    }
    return {name: row[name] for name in DAY_COLUMNS}


def day_frame(rows: list[dict]) -> pd.DataFrame:
    """The `day_features.parquet` frame: `DAY_COLUMNS` in their stored types."""
    out = pd.DataFrame(rows, columns=DAY_COLUMNS)
    return out.astype(_DTYPES)


# ── VIX1D ───────────────────────────────────────────────────────────────────


def parse_vix1d(content: bytes) -> dict[str, float]:
    """The OPEN column of Cboe's VIX1D history, by ISO date.

    Raises ValueError, naming VIX1D, for anything that is not that file (an HTML
    error page, a missing column, a repeated or unreadable date).
    """
    try:
        table = pd.read_csv(io.BytesIO(content))
    except (
        pd.errors.ParserError,
        pd.errors.EmptyDataError,
        UnicodeDecodeError,
    ) as error:
        raise ValueError(f"VIX1D file is not a CSV: {error}") from error
    if not {"DATE", "OPEN"} <= set(table.columns):
        raise ValueError(
            f"VIX1D file has no DATE and OPEN columns (found {list(table.columns)[:5]})"
        )
    try:
        dates = pd.to_datetime(table["DATE"], format="%m/%d/%Y")
        opens = pd.to_numeric(table["OPEN"], errors="raise").astype("float64")
    except (ValueError, TypeError) as error:
        raise ValueError(
            f"VIX1D file has an unreadable DATE or OPEN: {error}"
        ) from error
    if dates.duplicated().any():
        raise ValueError("VIX1D file repeats a date")
    return dict(zip(dates.dt.strftime("%Y-%m-%d"), opens, strict=True))


def ensure_vix1d(data_dir: Path) -> dict[str, float]:
    """Cboe's VIX1D OPEN by date, downloading the file once to the data dir.

    Nothing is saved unless the response parses as the Cboe history, and the
    file lands through a temp file and a rename.
    """
    target = data_dir / VIX1D_FILE
    if target.exists():
        return parse_vix1d(target.read_bytes())
    response = requests.get(
        VIX1D_URL,
        headers={"User-Agent": HTTP_USER_AGENT},
        timeout=HTTP_TIMEOUT_SECS,
        allow_redirects=True,
    )
    response.raise_for_status()
    values = parse_vix1d(response.content)
    data_dir.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    try:
        tmp.write_bytes(response.content)
        os.replace(tmp, target)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    return values


def vix_coverage_lines(vix: dict[str, float], days: list[str]) -> list[str]:
    """What the VIX1D file covers, and the days it has no open for.

    A cached `vix1d.csv` is reused as is, so a file saved before the latest days
    leaves them without a VIX1D open. Delete the file to download a fresh one.
    """
    lines = [f"VIX1D file: {len(vix)} dates, last {max(vix, default='none')}"]
    absent = [day for day in days if day not in vix]
    if absent:
        shown = ", ".join(absent[:MAX_LISTED_DAYS])
        more = " ..." if len(absent) > MAX_LISTED_DAYS else ""
        lines.append(
            f"VIX1D has no open for {len(absent)} built day(s): {shown}{more} "
            "(delete the file to download a fresh one)"
        )
    return lines


# ── build ───────────────────────────────────────────────────────────────────


def build(data_dir: Path) -> int:
    """Write `day_features.parquet` for every `ok` day in the manifest."""
    manifest_path = data_dir / "manifest.csv"
    if not manifest_path.exists():
        _log(f"no manifest at {manifest_path}: run extract first")
        return EXIT_ERROR
    manifest = load_manifest(manifest_path)
    ok_days = sorted(d for d, row in manifest.items() if row["status"] == STATUS_OK)
    if not ok_days:
        _log("no ok day in the manifest")
        return EXIT_ERROR
    absent = [d for d in ok_days if not extract_path(data_dir, d).exists()]
    if absent:
        for day in absent:
            _log(
                f"{day}: the manifest says ok but {extract_path(data_dir, day)} is missing"
            )
        return EXIT_ERROR
    try:
        vix = ensure_vix1d(data_dir)
    except (requests.RequestException, ValueError) as error:
        _log(f"VIX1D unavailable: {error}")
        return EXIT_ERROR
    for line in vix_coverage_lines(vix, ok_days):
        _log(line)

    rows = []
    for day in ok_days:
        row = day_row(day, read_extract(extract_path(data_dir, day)))
        row["vix1d_open"] = vix.get(day, NAN)
        rows.append(row)
        _log(_day_line(row))
    out = day_frame(rows)
    write_atomic(out, data_dir / FEATURES_FILE)

    _log(_build_summary(out))
    for day in sorted(manifest):
        if manifest[day]["status"] != STATUS_OK:
            _log(
                f"  not built, {manifest[day]['status']} {day}: {manifest[day]['reason']}"
            )
    return 0


def _day_line(row: dict) -> str:
    g = "missing" if math.isnan(row["g_norm"]) else f"{row['g_norm']:+.3f}"
    if row["i_missing"]:
        i = "missing"
    else:
        i = row["i_break_minute"] or "none"
    port = (
        "empty"
        if row["port_green_pre11"] is None
        else (f"{row['port_green_pre11']}g/{row['port_red_pre11']}r")
    )
    fires = "missing" if _is_missing(row["r_fires"]) else bool(row["r_fires"])
    return (
        f"{row['date']} s0={row['s0']:.1f} g_norm={g} g_strikes={row['g_strikes']} "
        f"R={row['r_green']}g/{row['r_red']}r candles={row['r_candles']} "
        f"fires={fires} I={i} port_blocks={port}"
    )


def _build_summary(out: pd.DataFrame) -> str:
    return (
        f"built {len(out)} days: G missing {int(out['g_norm'].isna().sum())}, "
        f"R fires {int(out['r_fires'].sum())}, "
        f"R missing {int(out['r_fires'].isna().sum())}, "
        f"I missing {int(out['i_missing'].sum())}, "
        f"I fires {int(out['i_break_minute'].notna().sum())}, "
        f"VIX1D missing {int(out['vix1d_open'].isna().sum())}"
    )


# ── validate ────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Check:
    ok: bool
    port: str
    scorecard: str


def _parse_float(text: str | None) -> float | None:
    return None if text is None or text.strip() == "" else float(text)


def _numeric_check(port_value, scorecard_text, digits: int, tolerance: float) -> Check:
    master = _parse_float(scorecard_text)
    port = None if _is_missing(port_value) else float(port_value)
    shown = (str(port), str(master))
    if port is None or master is None:
        return Check(port is None and master is None, *shown)
    return Check(abs(round(port, digits) - master) <= tolerance + _EPS, *shown)


def _int_check(port_value, scorecard_text) -> Check:
    master = _parse_float(scorecard_text)
    port = None if _is_missing(port_value) else int(port_value)
    shown = (str(port), str(None if master is None else int(master)))
    return Check(
        port is not None and master is not None and port == int(master), *shown
    )


def _bool_check(port_value, scorecard_text) -> Check:
    text = (scorecard_text or "").strip().lower()
    master = None if text == "" else text == "true"
    port = None if _is_missing(port_value) else bool(port_value)
    return Check(port is not None and port == master, str(port), str(master))


def _clock_check(port_value, scorecard_text) -> Check:
    master = (scorecard_text or "").strip() or None
    port = None if _is_missing(port_value) else str(port_value)
    return Check(port == master, str(port), str(master))


def compare_day(port: Mapping, scorecard: Mapping[str, str]) -> dict[str, Check]:
    """Each validated field of one day: the port's value against the scorecard's."""
    return {
        "open": _numeric_check(port["port_open"], scorecard["open"], 1, OHLC_TOLERANCE),
        "close": _numeric_check(
            port["port_close"], scorecard["close"], 1, OHLC_TOLERANCE
        ),
        "hi": _numeric_check(port["port_hi"], scorecard["hi"], 1, OHLC_TOLERANCE),
        "lo": _numeric_check(port["port_lo"], scorecard["lo"], 1, OHLC_TOLERANCE),
        "green_pre11": _int_check(port["port_green_pre11"], scorecard["green_pre11"]),
        "red_pre11": _int_check(port["port_red_pre11"], scorecard["red_pre11"]),
        "iv_break_up": _bool_check(port["port_iv_break_up"], scorecard["iv_break_up"]),
        "iv_break_clock": _clock_check(
            port["port_iv_break_clock"], scorecard["iv_break_clock"]
        ),
        "gex_pm1pct_b": _numeric_check(
            port["port_g_whole_day"], scorecard["gex_pm1pct_b"], 3, G_TOLERANCE
        ),
    }


@dataclass
class ValidationReport:
    scorecard_days: int
    compared_days: list[str]
    missing_days: list[str]
    compared: dict[str, int]
    mismatched: dict[str, int]
    unexplained: list[str]
    exceptions: list[str]


def load_scorecard(path: Path) -> dict[str, dict[str, str]]:
    """master_scorecard.csv by date. Raises if a field the validation reads is absent."""
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        absent = [
            c
            for c in ("date", *VALIDATION_FIELDS)
            if c not in (reader.fieldnames or ())
        ]
        if absent:
            raise ValueError(f"{path} lacks the columns: {', '.join(absent)}")
        return {row["date"]: dict(row) for row in reader}


def validate_days(
    built: pd.DataFrame, scorecard: dict[str, dict[str, str]], data_dir: Path
) -> ValidationReport:
    """Compare the port with the scorecard on every day both have.

    A (green_pre11, red_pre11) mismatch is accepted only as a tie-break exception:
    both counts must be reachable by recoloring blocks whose first- and last-minute
    prints allow more than one color, so the color depends on which trade DuckDB
    picked (`block_evidence`). Anything else is unexplained.
    """
    by_day = built.set_index("date")
    report = ValidationReport(
        scorecard_days=len(scorecard),
        compared_days=[],
        missing_days=[],
        compared=dict.fromkeys(VALIDATION_FIELDS, 0),
        mismatched=dict.fromkeys(VALIDATION_FIELDS, 0),
        unexplained=[],
        exceptions=[],
    )
    for day in sorted(scorecard):
        if day not in by_day.index:
            report.missing_days.append(day)
            continue
        report.compared_days.append(day)
        port = by_day.loc[day].to_dict()
        checks = compare_day(port, scorecard[day])
        for field, check in checks.items():
            report.compared[field] += 1
            report.mismatched[field] += 0 if check.ok else 1
        for field, check in checks.items():
            if not check.ok and field not in ("green_pre11", "red_pre11"):
                report.unexplained.append(
                    f"{day} {field}: port {check.port}, scorecard {check.scorecard}"
                )
        if not (checks["green_pre11"].ok and checks["red_pre11"].ok):
            _judge_counts(day, checks, data_dir, report)
    return report


def _judge_counts(day, checks, data_dir, report) -> None:
    """Accept a (green_pre11, red_pre11) mismatch only as a tie-break exception."""
    green, red = checks["green_pre11"], checks["red_pre11"]
    summary = (
        f"{day} green_pre11/red_pre11: port {green.port}/{red.port}, "
        f"scorecard {green.scorecard}/{red.scorecard}"
    )
    try:
        port_counts = (int(green.port), int(red.port))
        master_counts = (int(green.scorecard), int(red.scorecard))
    except ValueError:  # the port has no readings, or the scorecard cell is blank
        report.unexplained.append(f"{summary} (a count is missing)")
        return
    path = extract_path(data_dir, day)
    if not path.exists():
        report.unexplained.append(f"{summary} (extract missing: cannot check ties)")
        return
    blocks = block_evidence(read_extract(path))
    if counts_explained(blocks, port_counts) and counts_explained(
        blocks, master_counts
    ):
        lines = [f"tie-break exception {summary}"]
        for b in blocks:
            if b.tie_break:
                lines.append(
                    f"  block {b.block}: first print {b.open_spot} (first minute mfo "
                    f"{b.first_mfo}, spread {b.spread_first:.3f}), last print "
                    f"{b.close_spot} (last minute mfo {b.last_mfo}, spread "
                    f"{b.spread_last:.3f}); these are extract order, and DuckDB's "
                    f"arg_min/arg_max may pick another print of the same minute, "
                    f"colors possible {sorted(b.colors)}"
                )
        report.exceptions.append("\n".join(lines))
    else:
        report.unexplained.append(f"{summary} (no tie-break block explains it)")


def validate(data_dir: Path, scorecard_path: Path, *, require_all: bool = False) -> int:
    features_path = data_dir / FEATURES_FILE
    if not features_path.exists():
        _log(f"{features_path} does not exist: run build first")
        return EXIT_ERROR
    if not scorecard_path.exists():
        _log(f"scorecard not found: {scorecard_path} (pass --scorecard)")
        return EXIT_ERROR
    try:
        scorecard = load_scorecard(scorecard_path)
    except ValueError as error:
        _log(str(error))
        return EXIT_ERROR

    report = validate_days(pd.read_parquet(features_path), scorecard, data_dir)

    _log(
        f"validated {len(report.compared_days)} of {report.scorecard_days} scorecard "
        f"days against {features_path.name}"
    )
    _log(f"{'field':<16}{'compared':>10}{'mismatched':>12}")
    for field in VALIDATION_FIELDS:
        _log(f"{field:<16}{report.compared[field]:>10}{report.mismatched[field]:>12}")
    _log(f"scorecard days with no built row: {len(report.missing_days)}")
    if report.missing_days:
        shown = ", ".join(report.missing_days[:MAX_LISTED_DAYS])
        more = " ..." if len(report.missing_days) > MAX_LISTED_DAYS else ""
        _log(f"  {shown}{more}")
    _log(f"tie-break exceptions: {len(report.exceptions)}")
    for block in report.exceptions:
        _log(block)
    _log(f"unexplained mismatches: {len(report.unexplained)}")
    for line in report.unexplained:
        _log(f"UNEXPLAINED {line}")

    if not report.compared_days:
        _log("no scorecard day has a built row: nothing was validated")
        return EXIT_ERROR
    if report.unexplained:
        return EXIT_ERROR
    if require_all and report.missing_days:
        _log("--require-all: some scorecard days have no built row")
        return EXIT_ERROR
    _log("validation passed")
    return 0


# ── compare-live ────────────────────────────────────────────────────────────


def neon_asleep(moment: datetime) -> bool:
    """Whether it is 18:00-05:00 in Chicago, when Neon sleeps."""
    hour = moment.astimezone(CHICAGO).hour
    return hour >= NEON_SLEEP_FROM_HOUR or hour < NEON_WAKE_HOUR


def join_live(tape: pd.DataFrame, live: pd.DataFrame) -> pd.DataFrame:
    """The days on both the tape and the live table, with the G bucket and the flag.

    The G bucket is the sign of G_norm (the study's frozen buckets are Phase 4's):
    positive, negative (zero counts here) or missing.
    """
    merged = tape.merge(live, on="date", how="inner", validate="1:1")
    merged["outage"] = (merged["date"] >= OUTAGE_START) & (merged["date"] <= OUTAGE_END)
    merged["g_bucket"] = np.select(
        [merged["g_norm"].isna(), merged["g_norm"] > 0],
        ["missing", "positive"],
        "negative",
    )
    return merged


def _minutes(clock) -> float:
    if _is_missing(clock):
        return NAN
    hours, minutes = str(clock).split(":")
    return int(hours) * 60 + int(minutes)


def live_agreement(merged: pd.DataFrame, *, exclude_outage: bool = False) -> dict:
    """How the tape's R, I and G readings line up with the live panel's record."""
    data = merged.loc[~merged["outage"]] if exclude_outage else merged
    # A day whose tape R is missing has nothing to agree or disagree with.
    r_data = data.loc[data["r_fires"].notna()]
    r_agree = int(
        (r_data["r_fires"].astype(bool) == r_data["mostly_red"].astype(bool)).sum()
    )
    r_days = len(r_data)

    i_data = data.loc[~data["i_missing"].astype(bool)]
    tape_fired = i_data["i_break_minute"].notna()
    live_fired = i_data["iv_break"].astype(bool)
    both = i_data.loc[tape_fired & live_fired]
    gap = (
        both["i_break_minute"].map(_minutes) - both["iv_break_at"].map(_minutes)
    ).abs()

    pairs = data[["g_raw", "gex_open"]].dropna()
    rho = NAN
    if len(pairs) >= 3:
        rho = float(stats.spearmanr(pairs["g_raw"], pairs["gex_open"]).statistic)
    days = len(data)
    i_days = len(i_data)
    i_agree = int((tape_fired == live_fired).sum())
    return {
        "days": days,
        "r_days": r_days,
        "r_missing": days - r_days,
        "r_agree": r_agree,
        "r_rate": r_agree / r_days if r_days else NAN,
        "i_days": i_days,
        "i_agree": i_agree,
        "i_rate": i_agree / i_days if i_days else NAN,
        "i_both_fired": len(both),
        "i_minute_exact": int((gap == 0).sum()),
        "i_minute_within_5": int((gap <= 5).sum()),
        "gate_crosstab": pd.crosstab(data["g_bucket"], data["gate"]),
        "spearman_n": len(pairs),
        "spearman_rho": rho,
    }


def _print_live(merged: pd.DataFrame) -> None:
    flagged = merged.loc[merged["outage"], "date"].tolist()
    _log(f"{len(merged)} tape days are in {LIVE_TABLE}")
    _log(
        f"UW outage window {OUTAGE_START} to {OUTAGE_END}: {len(flagged)} day(s) flagged"
        f" ({', '.join(flagged) or 'none'}); the live gate on those days was rebuilt "
        "from end-of-day data, not read point-in-time"
    )
    for label, exclude in (("all joined days", False), ("flagged days left out", True)):
        m = live_agreement(merged, exclude_outage=exclude)
        _log("")
        _log(f"== {label} ({m['days']} days) ==")
        if m["r_days"]:
            r_missing = (
                f"; {m['r_missing']} day(s) with R missing" if m["r_missing"] else ""
            )
            _log(
                f"R fires vs mostly_red: agree {m['r_agree']} of {m['r_days']} "
                f"({m['r_rate']:.1%}){r_missing}"
            )
        else:
            _log("R: no day with a tape R reading")
        _log(
            f"I fires vs iv_break (days the tape's I is not missing): agree "
            f"{m['i_agree']} of {m['i_days']} ({m['i_rate']:.1%})"
        )
        _log(
            f"I both fired on {m['i_both_fired']} days: same minute on "
            f"{m['i_minute_exact']}, within 5 minutes on {m['i_minute_within_5']}"
        )
        _log("G bucket (sign of G_norm) against the recorded gate:")
        _log(m["gate_crosstab"].to_string())
        _log(
            f"Spearman of g_raw with gex_open: rho {m['spearman_rho']:.3f} "
            f"over {m['spearman_n']} days"
        )


def compare_live(data_dir: Path) -> int:
    """Compare the tape's readings with `flow_regime_0dte_daily` (read-only)."""
    if neon_asleep(utc_now()):
        _log(
            "refusing to query Neon between 18:00 and 05:00 CT: it sleeps overnight. "
            "Run compare-live in daytime."
        )
        return EXIT_NEON_ASLEEP
    features_path = data_dir / FEATURES_FILE
    if not features_path.exists():
        _log(f"{features_path} does not exist: run build first")
        return EXIT_ERROR
    tape = pd.read_parquet(
        features_path,
        columns=["date", "r_fires", "i_break_minute", "i_missing", "g_raw", "g_norm"],
    )

    conn = get_connection()
    try:
        conn.set_session(readonly=True)
        with conn.cursor() as cursor:
            cursor.execute(_LIVE_QUERY, (tape["date"].min(), tape["date"].max()))
            names = [column[0] for column in cursor.description]
            rows = cursor.fetchall()
    finally:
        conn.close()

    live = pd.DataFrame(rows, columns=names)
    live["date"] = live["date"].map(str)
    merged = join_live(tape, live)
    if merged.empty:
        _log(f"no day in {LIVE_TABLE} matches the tape days")
        return EXIT_ERROR

    target = data_dir / LIVE_COMPARE_FILE
    tmp = target.with_name(target.name + ".tmp")
    try:
        merged.to_csv(tmp, index=False)
        os.replace(tmp, target)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    _print_live(merged)
    _log("")
    _log(f"wrote {target}")
    return 0


# ── Command line ────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Day readings and the old-study validation (spread-regime Phase 2)."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (
        ("build", "write day_features.parquet from the Phase 1 extracts"),
        ("validate", "compare the old-study port with master_scorecard.csv"),
        ("compare-live", "compare with flow_regime_0dte_daily (daytime, read-only)"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
        if name == "validate":
            command.add_argument("--scorecard", type=Path, default=DEFAULT_SCORECARD)
            command.add_argument(
                "--require-all",
                action="store_true",
                help="fail when a scorecard day has no built row",
            )
    args = parser.parse_args(argv)
    if args.command == "build":
        return build(args.data_dir)
    if args.command == "validate":
        return validate(args.data_dir, args.scorecard, require_all=args.require_all)
    return compare_live(args.data_dir)


if __name__ == "__main__":
    sys.exit(main())
