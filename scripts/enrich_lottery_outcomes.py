#!/usr/bin/env python
"""Local enrichment for lottery_finder_fires using the EOD parquet tape.

Replaces api/cron/enrich-lottery-outcomes.ts for the realized exit-policy
columns. The Vercel cron reads ws_option_trades, which is incomplete
relative to the EOD parquet that `make ingest` writes as
`{DATE}-trades.parquet` in the Bot-EOD archive. Running this locally
after ingest gives full coverage. The tape comes from one of two places,
and exactly one is required: `--parquet-dir` names a local archive (no
default; the Makefile passes its PARQUET_DIR; `--parquet-format fulltape`
reads `{DATE}-fulltape.parquet` instead of the trades files), and `--r2`
reads the Full Tape lake in R2 (the four R2_* variables, from the
environment or .env.local), one day at a time through a temp directory
that is deleted when the run ends.

Computes:
  - realized_trail30_10_pct
  - realized_hard30m_pct
  - realized_tier50_holdeod_pct
  - realized_eod_pct
  - peak_ceiling_pct
  - minutes_to_peak
  - realized_flow_inversion_pct (second pass — the causal rollover exit,
    simulate_rollover_exit with EXIT_SETTINGS. It waits for
    net_flow_per_ticker_history, which the fetch-net-flow-history cron fills; a
    day with no flow is not listed by list_work_dates)

The Vercel enrich cron writes the same rows, so every write here is
conditional and tagged, and every count is what the database says it wrote.
outcome_source / inversion_source name the archive ('bot_eod' for
`--parquet-format trades`, 'fulltape' for fulltape) and the version says
which computation.

The Full Tape has the final say over outcomes (owner, 2026-11-06). The
websocket feed drops and cannot replay, so a cron outcome may be missing
prints. With `--parquet-format fulltape`, `--select all` re-derives every
outcome the tape has not yet examined at the current OUTCOME_VERSION
(outcome_tape_version is NULL or older), the crons' and untagged history
included, and replaces it when the tape can price the fire. A fire it cannot
price (no chain, no print at or after entry, an entry price that is not a
usable number, or an outcome that is not finite) keeps any value another
writer left ("keep the feed's values for now"): the row is only marked
examined, so it is not picked again until the version changes; the one thing
the keep adds is an enriched_at when the row has none, so it leaves the
cron's `enriched_at IS NULL` pool. With no prior outcome it is also tagged 'fulltape'
with the outcomes left NULL. Bumping OUTCOME_VERSION re-derives the history.
The crons write only
`enriched_at IS NULL` rows and the tape sets enriched_at, so no cron can
overwrite the tape. The Bot-EOD archive (`trades`) only fills: it writes fires
nobody has filled, never replaces a value and never sets the marker.

A fire whose matched-side net flow does not exist yet is left as it is until it
does.

The flow-inversion pass has its own work set (see INVERSION_WORK_ALL). With
`--parquet-format fulltape` it works the fires dated NEW_RULE_FROM or later that
are below INVERSION_VERSION, the ones holding a value of the old rule included,
and a fire the tape cannot price loses its old value and is tagged. A fire dated
before NEW_RULE_FROM is never in it: by the owner's decision it keeps the value
it holds, the old rule's or none, and a version bump does not redo it. A day
whose pass would blank more than MAX_LOST_VALUE_SHARE of the values it holds is
refused with a LostValuesError and nothing of that pass is written; a dry run
prints the share and goes on. Bot-EOD only fills a fire nobody has valued or
tagged, whatever its date.

`--select {pending,empty,all}` (default pending) picks the fires the outcome
pass works on and, with --all-unenriched, the dates (see OUTCOME_WORK). It
does not touch the flow-inversion pass, which keeps its own work set.
`--dry-run` computes everything and writes nothing: no UPDATE, no refit (it
writes a simulation CSV), and every summary line says "would".

Usage
-----
    ml/.venv/Scripts/python scripts/enrich_lottery_outcomes.py --parquet-dir <bot-eod-dir>
    ml/.venv/Scripts/python scripts/enrich_lottery_outcomes.py \\
        --parquet-dir <bot-eod-dir> --date 2026-05-05
    ml/.venv/Scripts/python scripts/enrich_lottery_outcomes.py \\
        --r2 --all-unenriched --select all --dry-run
"""

from __future__ import annotations

import argparse
import csv
import math
import os
import re
import shutil
import statistics
import sys
import tempfile
import time
from collections import Counter, defaultdict
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date as DateType, datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, NamedTuple
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
from psycopg2.extras import execute_values

from _cli_paths import existing_dir, format_dates, load_env_file, warn_missing_archive
from _pipeline_retry import connect_with_retry


# ============================================================
# Ticker inversion-quality refit (Phase 2 of the inversion-quality filter)
# ============================================================

INVERSION_WIN_THRESHOLD = 50.0  # realized_flow_inversion_pct >= 50 = "win"
SAMPLE_SIZE_FLOOR = 10
WILSON_Z = 1.96  # 95% CI
WINDOW_WEIGHT_21D = 0.6
WINDOW_WEIGHT_90D = 0.4
INVERSION_BONUS_BY_QUINTILE = {1: -5, 2: -2, 3: 0, 4: 3, 5: 5}


def wilson_lcb(wins: int, n: int) -> float | None:
    """Wilson 95% lower confidence bound on P(win | n trials).

    Returns None when n < SAMPLE_SIZE_FLOOR.
    """
    if n < SAMPLE_SIZE_FLOOR:
        return None
    if n == 0:
        return None
    p = wins / n
    z = WILSON_Z
    denom = 1 + z * z / n
    center = p + z * z / (2 * n)
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return max(0.0, (center - margin) / denom)


def inversion_blend(
    lcb_21d: float | None,
    lcb_90d: float | None,
) -> float | None:
    """Weighted blend of the 21d and 90d Wilson LCBs.

    Both present  -> 0.6 * 21d + 0.4 * 90d
    Only one      -> that one
    Neither       -> None
    """
    if lcb_21d is not None and lcb_90d is not None:
        return WINDOW_WEIGHT_21D * lcb_21d + WINDOW_WEIGHT_90D * lcb_90d
    if lcb_21d is not None:
        return lcb_21d
    if lcb_90d is not None:
        return lcb_90d
    return None


def quintile_cuts(
    blends: dict[str, float | None],
) -> dict[str, int]:
    """Map each ticker's non-NULL blend to a quintile (1..5).

    Quintile 1 = worst (smallest blend), Quintile 5 = best. Tickers with
    NULL blends are omitted from the output. Rank-based: sort the valid
    blends ascending, then assign quintile by sorted rank so every group
    gets an equal share (vs. pandas qcut's duplicates='drop' behavior
    which can shrink the output, or boundary-based comparisons which
    miscount at exact-boundary ties).
    """
    valid = {t: b for t, b in blends.items() if b is not None}
    if not valid:
        return {}
    # Stable sort by (value, ticker) so ties don't reshuffle across runs.
    ordered = sorted(valid.items(), key=lambda kv: (kv[1], kv[0]))
    n = len(ordered)
    out: dict[str, int] = {}
    if n == 1:
        out[ordered[0][0]] = 1
        return out
    for rank, (ticker, _b) in enumerate(ordered):
        # rank in [0..n-1]; map to quintile in [1..5].
        q = int(rank * 5 / (n - 1)) + 1 if rank < n - 1 else 5
        if q > 5:
            q = 5
        out[ticker] = q
    return out

PARQUET_FORMATS = {
    'trades': '{date}-trades.parquet',
    'fulltape': '{date}-fulltape.parquet',
}
# Which archive a format reads, as outcome_source / inversion_source name it
# (migration #201's CHECKs allow only these two for the inversion column).
ARCHIVE_SOURCES = {
    'trades': 'bot_eod',
    'fulltape': 'fulltape',
}
# OUTCOME_VERSION is also the value of outcome_tape_version, the marker the
# Full Tape sets on every row it examines: the version of the pass that
# examined it (NULL: none has). The tape's work and guards re-examine a row
# whose marker is older than OUTCOME_VERSION, so a version bump re-derives
# history. Bumping it is a deliberate backfill: the nightly then re-reads every
# tape day, newest first, over several nights.
OUTCOME_VERSION = 1
# The version of the flow-inversion exit rule, written beside every value or tag
# of the pass. 1 is the old rule (hindsight peak, minute mid); 2 is the causal
# rollover exit at the bid. The Full Tape redoes the fires from NEW_RULE_FROM on
# that are below it, so a bump recomputes those and nothing earlier; it is also
# what the nightly's "fresh day" test counts.
INVERSION_VERSION = 2
# The first session the version 2 rule prices. By the owner's decision older
# fires keep the value they hold (the old rule's, or none) and are not redone,
# so a version bump redoes nothing before this date. Clearing this limit is what
# would redo history, and it needs a backup first (scripts/lottery_exit_backup.py
# export-fires, which refuses to run once any fire holds version 2).
# ml/src/lottery_scoring.py holds a copy of this date, which keeps the weights
# refit (training and shadow evaluation) to the same sessions: it counts no fire
# dated before it. The two move together, and test_enrich_lottery_outcomes.py
# fails when they differ.
NEW_RULE_FROM = '2026-12-11'
# The most values a day may lose to a recompute, as a share of the values the
# day holds. A day above it is refused (LostValuesError), nothing written.
MAX_LOST_VALUE_SHARE = 0.05
# The source with the final say over outcomes (the Full Tape).
TAPE_SOURCE = ARCHIVE_SOURCES['fulltape']

# Which fires a run picks up for the outcome pass. {a} is a column prefix
# (e.g. 'f.') for a statement that joins the table to itself; {v} is where the
# version comes from (a %s parameter, or v.version in the priced UPDATE, which
# carries it in its VALUES row).
#   pending: enriched_at IS NULL (what a nightly run needs).
#   empty:   marked enriched (before tagging existed) with no outcome and no
#            tag.
#   all:     depends on the source, see OUTCOME_WORK_ALL. list_work_dates also
#            adds the inversion work for this select.
Select = Literal['pending', 'empty', 'all']
OUTCOME_WORK = {
    'pending': '{a}enriched_at IS NULL',
    'empty': (
        '{a}enriched_at IS NOT NULL AND {a}peak_ceiling_pct IS NULL '
        'AND {a}outcome_source IS NULL'
    ),
}
# The 'all' work, by source. It is also the guard on that source's writes.
#   fulltape: every row the tape has not examined at this version, whatever
#             another writer left in it (the parentheses matter: it is ANDed
#             with other tests). Never a row examined at the current version,
#             so the work set shrinks to zero and the nightly drains the
#             history from TAPE_START.
#   bot_eod:  fill only: a fire with no outcome and no tag. A fire a writer
#             tagged (outcome_source set, even with the outcome NULL) is
#             tried, not pending.
OUTCOME_WORK_ALL = {
    'fulltape': (
        '({a}outcome_tape_version IS NULL OR {a}outcome_tape_version < {v})'
    ),
    'bot_eod': '{a}peak_ceiling_pct IS NULL AND {a}outcome_source IS NULL',
}
# The flow-inversion work, by source. It is also the guard on that source's
# writes, and it is always ANDed with other tests.
#   fulltape: every fire dated NEW_RULE_FROM or later and below INVERSION_VERSION,
#             valued or not. A fire dated earlier is never work, whatever it
#             holds. Both pairs of parentheses matter: the inner keeps the OR
#             from taking in the date test (`a AND b OR c` would pick up every
#             old fire in the table), the outer keeps the two tests together
#             where the text is negated or joined to others. The version and the
#             date are written into the text, never passed:
#             nightly/src/enrich_step.py embeds this text in its own query.
#   bot_eod:  fill only: a fire with no value and no tag, of any date (the
#             limit is the Full Tape's; a hand-run Bot-EOD pass is unchanged).
INVERSION_WORK_ALL = {
    'fulltape': (
        "({a}date >= '{since}' "
        'AND ({a}inversion_version IS NULL OR {a}inversion_version < {v}))'
    ),
    'bot_eod': (
        '{a}realized_flow_inversion_pct IS NULL AND {a}inversion_source IS NULL'
    ),
}
# Rows written per statement: execute_values page size and stamp id chunk.
WRITE_BATCH = 500

# Module-level mutable so functions can read without threading args
# through every call. Populated by configure_archive (main() routes
# --parquet-dir / --parquet-format through it, no default);
# scripts/recompute_peak_from_parquet.py assigns PARQUET_DIR and
# PARQUET_FILE_PATTERN directly when it reuses the loaders (it never writes).
PARQUET_DIR: Path | None = None
PARQUET_FILE_PATTERN = PARQUET_FORMATS['trades']
SOURCE_TAG = ARCHIVE_SOURCES['trades']
ENV_FILE = Path(__file__).resolve().parent.parent / '.env.local'


def configure_archive(parquet_dir: Path, parquet_format: str) -> None:
    """Point the loaders at an archive and tag every write with its source."""
    global PARQUET_DIR, PARQUET_FILE_PATTERN, SOURCE_TAG
    PARQUET_DIR = parquet_dir
    PARQUET_FILE_PATTERN = PARQUET_FORMATS[parquet_format]
    SOURCE_TAG = ARCHIVE_SOURCES[parquet_format]


def outcome_work_all(source: str, alias: str = '', version: str = '%s') -> str:
    """The 'all' outcome work for `source`, with `alias` (e.g. 'f.') in front
    of its columns and `version` where the tape's gate compares against
    OUTCOME_VERSION. It doubles as that source's write guard."""
    return OUTCOME_WORK_ALL[source].format(a=alias, v=version)


def inversion_work_all(source: str, alias: str = '') -> str:
    """The flow-inversion work for `source`, with `alias` (e.g. 'f.') in front
    of its columns and INVERSION_VERSION and NEW_RULE_FROM written in. It
    doubles as that source's write guard: the Full Tape's writes reach no fire
    dated before NEW_RULE_FROM. Read at call time, so a changed
    INVERSION_VERSION or NEW_RULE_FROM is seen. The text has no placeholder
    and no percent sign, so a statement that carries it takes no parameter
    for either."""
    return INVERSION_WORK_ALL[source].format(
        a=alias, v=INVERSION_VERSION, since=NEW_RULE_FROM
    )


def write_guard() -> tuple[str, tuple]:
    """SOURCE_TAG's write guard (the text its priced UPDATE and its stamp
    carry) and the parameters its placeholders take, in order. SOURCE_TAG is
    read at call time, so callers run configure_archive first; only the
    tape's guard carries a parameter (the version)."""
    params = (OUTCOME_VERSION,) if SOURCE_TAG == TAPE_SOURCE else ()
    return outcome_work_all(SOURCE_TAG), params


def outcome_work(select: Select) -> tuple[str, tuple]:
    """The WHERE predicate for `select` and the parameters its placeholders
    take, in order. 'all' is the write guard of SOURCE_TAG's source."""
    if select == 'all':
        return write_guard()
    return OUTCOME_WORK[select].format(a=''), ()


# ============================================================
# Pure exit-policy functions — direct port of
# api/_lib/lottery-exit-policies.ts. Tested for parity in
# scripts/test_enrich_lottery_outcomes.py.
# ============================================================


def realized_trail_act30_trail10(prices: list[float], entry: float) -> float:
    return _trail_pp(prices, entry, act=30.0, drop_pp=10.0)


def realized_hard_stop_30m(
    prices: list[float],
    entry: float,
    minutes_since_entry: list[float],
    stop_min: float = 30.0,
) -> float:
    if entry <= 0 or len(prices) == 0:
        return 0.0
    last_in = -1
    for i, m in enumerate(minutes_since_entry):
        if m <= stop_min:
            last_in = i
        else:
            break
    if last_in == -1:
        return 0.0
    return ((prices[last_in] - entry) / entry) * 100.0


def realized_tier50_hold_eod(prices: list[float], entry: float) -> float:
    if entry <= 0 or len(prices) == 0:
        return 0.0
    last = prices[-1]
    tier1_idx = -1
    for i, px in enumerate(prices):
        r = ((px - entry) / entry) * 100.0
        if r >= 50.0:
            tier1_idx = i
            break
    if tier1_idx == -1:
        return ((last - entry) / entry) * 100.0
    tier1_ret = ((prices[tier1_idx] - entry) / entry) * 100.0
    tier2_ret = ((last - entry) / entry) * 100.0
    return (tier1_ret + tier2_ret) / 2.0


def peak_ceiling(prices: list[float], entry: float) -> float:
    if entry <= 0 or len(prices) == 0:
        return 0.0
    mx = max(prices)
    return ((mx - entry) / entry) * 100.0


def minutes_to_peak(
    prices: list[float], minutes_since_entry: list[float]
) -> float:
    """The minutes-since-entry offset of the first maximum price. It is never
    None: a peak at the first post-entry print is 0.0 (that offset, not a
    missing value), and so is an empty list."""
    if len(prices) == 0:
        return 0.0
    max_idx = 0
    max_px = prices[0]
    for i in range(1, len(prices)):
        if prices[i] > max_px:
            max_px = prices[i]
            max_idx = i
    return minutes_since_entry[max_idx] if max_idx < len(minutes_since_entry) else 0.0


def _trail_pp(
    prices: list[float], entry: float, act: float, drop_pp: float
) -> float:
    if entry <= 0 or len(prices) == 0:
        return 0.0
    activated = False
    peak = float('-inf')
    for px in prices:
        r = ((px - entry) / entry) * 100.0
        if not activated:
            if r >= act:
                activated = True
                peak = r
        else:
            if r > peak:
                peak = r
            elif r <= peak - drop_pp:
                return r
    return ((prices[-1] - entry) / entry) * 100.0


# ============================================================
# The flow-inversion exit: sell at the bid once the flow has rolled over
#
# This is the only implementation, and the nightly tape pass is the sole writer
# of realized_flow_inversion_pct (the TypeScript port and the Vercel cron's
# inversion pass are gone). The rule reads only the flow minutes that have ended
# and sells at the bid. Spec: docs/superpowers/specs/
# 2026-12-09-lottery-exit-fix-design.md, "The new rule". The old rule (a peak
# found with hindsight, sold at the minute mid) lives on in
# scripts/lottery_exit_study.py, which still replays it against the values it
# wrote (INVERSION_VERSION 1). Tested in scripts/test_enrich_lottery_outcomes.py.
#
# Every datetime argument is tz-aware; a naive one raises TypeError. Quotes.at
# is naive UTC datetime64[us]: this section owns the conversion.
# ============================================================

EOD_CT_HOUR = 15

_CT_TZ = ZoneInfo('America/Chicago')


def eod_ct_for_trigger(trigger_ts: datetime) -> datetime:
    """15:00 CT on the trigger's CT day, returned as UTC."""
    if trigger_ts.tzinfo is None:
        trigger_ts = trigger_ts.replace(tzinfo=timezone.utc)
    ct_date = trigger_ts.astimezone(_CT_TZ).date()
    eod_ct = datetime(
        ct_date.year, ct_date.month, ct_date.day,
        EOD_CT_HOUR, 0, 0, tzinfo=_CT_TZ,
    )
    return eod_ct.astimezone(timezone.utc)


# A fire inserted more than this after its trigger was rebuilt from history:
# nobody saw its alert when it fired.
LIVE_MAX_LAG = timedelta(minutes=30)
# A zero bid on a print of at least this price is a missing quote, not a bid.
MISSING_BID_FROM_PRICE = 0.10

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_ONE_US = timedelta(microseconds=1)
_US_PER_MIN = 60_000_000


@dataclass(frozen=True)
class ExitSettings:
    """The rule's knobs. The field defaults are the spec's table and stay
    fixed (the tests and the study's grid rely on them); the tuned values
    live in EXIT_SETTINGS. window_min and persist_min count minutes,
    grace_min is minutes after the alert, drop_ratio is a share of the
    flow's range so far."""

    window_min: int = 5
    persist_min: int = 3
    drop_ratio: float = 0.05
    grace_min: int = 0
    trigger_is_peak: bool = True


# The best of the 96 settings tried on the live fires of 2026-05-01 to
# 2026-07-22. Spec: docs/superpowers/specs/2026-12-09-lottery-exit-fix-design.md.
# Each setting is named: a change to a default above must not move this rule.
# The feed's tooltip (EXIT_POLICY_TOOLTIPS.realizedFlowInversionPct in
# src/components/LotteryFinder/types.ts) repeats these numbers and the study's
# averages, so a retune updates both.
EXIT_SETTINGS = ExitSettings(
    window_min=5,
    persist_min=5,
    drop_ratio=0.3,
    grace_min=30,
    trigger_is_peak=True,
)


class Quotes(NamedTuple):
    """One contract's usable quotes, in time order (see usable_quotes)."""

    at: np.ndarray  # datetime64[us], naive UTC, ascending
    bid: np.ndarray  # float64
    ask: np.ndarray  # float64


class RolloverExit(NamedTuple):
    pct: float | None  # return from the entry price, in percent
    exit_ts: datetime | None  # the quote the price came from (UTC)
    # 'sold': the bid after the signal. 'held_no_signal': no signal, the
    # last bid to the close. 'held_no_quote': a signal with no sellable
    # quote after it, the last bid to the close. 'no_usable_quote': none
    # from the entry to the close, so no value.
    status: str
    signal_ts: datetime | None  # the end of the minute that gave the signal (UTC)


def _us(ts: datetime) -> int:
    """Whole microseconds from the UTC epoch to an aware datetime. Naive minus
    aware raises TypeError, so a naive argument is never read as local time."""
    return (ts - _EPOCH) // _ONE_US


def _utc(us: int) -> datetime:
    return _EPOCH + timedelta(microseconds=us)


def is_live_fire(trigger_ts: datetime, inserted_at: datetime) -> bool:
    """True when the alert could have been seen as it fired."""
    return inserted_at - trigger_ts <= LIVE_MAX_LAG


def on_screen_at(
    trigger_ts: datetime, entry_ts: datetime, inserted_at: datetime
) -> datetime:
    """The spec's S: when the alert reached the screen. The later of the entry
    and the row's insert time for a live fire, the entry for a rebuilt one."""
    if is_live_fire(trigger_ts, inserted_at):
        return max(entry_ts, inserted_at)
    return entry_ts


def usable_quotes(chain_df: pd.DataFrame) -> Quotes:
    """The prints of one contract that carry a quote you could sell into.

    `chain_df` is one value of load_parquet_chain_index(..., include_nbbo=True),
    which has already dropped canceled and zero-price prints. A print is
    usable when its bid and ask are finite, the ask is above zero and the bid
    runs from zero up to the ask. A zero bid on a print of
    MISSING_BID_FROM_PRICE or more is a missing quote and is dropped; a zero
    bid on a cheaper print is real.
    """
    if chain_df.empty:
        return Quotes(
            np.empty(0, dtype='datetime64[us]'), np.empty(0), np.empty(0)
        )
    at = chain_df['executed_at']
    if at.dt.tz is None:  # an old tape stores naive UTC
        at = at.dt.tz_localize('UTC')
    # Parquet keeps its own unit (us or ns): convert the values, never astype
    # to int64, which would read the unit's ticks as microseconds.
    at64 = at.dt.tz_convert('UTC').dt.tz_localize(None).to_numpy('datetime64[us]')
    bid = chain_df['nbbo_bid'].to_numpy('float64', na_value=np.nan)
    ask = chain_df['nbbo_ask'].to_numpy('float64', na_value=np.nan)
    price = chain_df['price'].to_numpy('float64', na_value=np.nan)
    keep = (
        np.isfinite(bid)
        & np.isfinite(ask)
        & (ask > 0)
        & (bid >= 0)
        & (bid <= ask)
        & ~((bid == 0) & (price >= MISSING_BID_FROM_PRICE))
    )
    at64, bid, ask = at64[keep], bid[keep], ask[keep]
    if (at64[1:] < at64[:-1]).any():  # the loader sorts; a hand-built frame may not
        order = np.argsort(at64, kind='stable')
        at64, bid, ask = at64[order], bid[order], ask[order]
    return Quotes(at64, bid, ask)


def cumulative_flow(
    flow: list[tuple[datetime, float]], trigger_ts: datetime
) -> tuple[datetime, np.ndarray]:
    """(minute0, C): minute0 is the first minute starting at or after the
    trigger; C[0] = 0 is the alert and C[j] the running total of the j minutes
    from minute0 on. A row stamped m covers m to m + 60 s, so C[j] is known at
    minute0 + j minutes. The series runs through the row stamped 14:59 CT; a
    minute with no row counts as zero; the alert's own minute is left out. The
    flow is net premium of the fire's side, as load_matched_flow returns it."""
    start = -(-_us(trigger_ts) // _US_PER_MIN) * _US_PER_MIN
    minutes = max(0, (_us(eod_ct_for_trigger(trigger_ts)) - start) // _US_PER_MIN)
    per_minute = np.zeros(minutes)
    if minutes and flow:
        at = np.fromiter((_us(t) for t, _ in flow), np.int64, len(flow))
        value = np.fromiter((v for _, v in flow), np.float64, len(flow))
        slot = (at - start) // _US_PER_MIN
        inside = (slot >= 0) & (slot < minutes)
        per_minute = np.bincount(slot[inside], value[inside], minlength=minutes)
    return _utc(start), np.concatenate(([0.0], np.cumsum(per_minute)))


def rollover_minute(
    cum: np.ndarray, settings: ExitSettings, first_minute: int = 0
) -> int | None:
    """The first minute j at which the flow has rolled over, or None.

    At the end of minute j the peak so far is point k, the latest highest point
    of cum[0..j]. The rule holds when, together:
      1. for each of the last persist_min minutes q, cum[q] < cum[q - window_min]
         and q - window_min >= k (sustained, and after the peak);
      2. cum[k] - cum[j] >= drop_ratio * (max - min of cum[0..j]) (big enough);
      3. j >= grace_min, and j >= first_minute (the alert is on screen);
      4. cum[k] > 0 when the trigger does not count as a peak.
    Vectorized: the study calls it millions of times."""
    n = len(cum)
    window, persist = settings.window_min, settings.persist_min
    idx = np.arange(n)
    hi = np.maximum.accumulate(cum)
    lo = np.minimum.accumulate(cum)
    peak = np.maximum.accumulate(np.where(cum == hi, idx, 0))
    below = np.zeros(n, dtype=bool)
    below[window:] = cum[window:] < cum[:-window]  # both empty when n <= window
    run = idx - np.maximum.accumulate(np.where(below, -1, idx))  # minutes in a row
    ok = (
        (run >= persist)
        & (idx - persist + 1 - window >= peak)
        & (hi - cum >= settings.drop_ratio * (hi - lo))
        & (idx >= max(settings.grace_min, first_minute))
    )
    if not settings.trigger_is_peak:
        ok &= hi > 0
    first = int(ok.argmax())
    return first if ok[first] else None


def _return_pct(price: float, entry_price: float) -> float:
    return (float(price) - entry_price) / entry_price * 100.0


def _quote_ts(at: np.datetime64) -> datetime:
    return at.astype('datetime64[us]').item().replace(tzinfo=timezone.utc)


def exit_from_cumulative(
    quotes: Quotes,
    minute0: datetime,
    cum: np.ndarray,
    entry_price: float,
    entry_ts: datetime,
    on_screen_ts: datetime,
    eod_ts: datetime,
    settings: ExitSettings,
) -> RolloverExit:
    """The rule on a cumulative-flow series already built by cumulative_flow.

    The study calls this once per setting, so the flow work is not repeated.
    On a signal: the bid of the first usable quote at or after the end of the
    signal minute and no later than eod_ts, with a bid above zero (a zero bid
    can't be sold into, so the seller waits). No signal, or no such quote:
    hold, at the bid of the last usable quote from entry_ts to eod_ts, where a
    zero bid is a 100% loss. No usable quote in that stretch: no value.

    entry_price must pass usable_entry: the return divides by it.
    """
    # The alert cannot be on screen before it is entered: a signal before the
    # entry would sell something not yet bought.
    screen_us = max(_us(on_screen_ts), _us(entry_ts))
    first_minute = max(0, -(-(screen_us - _us(minute0)) // _US_PER_MIN))
    minute = rollover_minute(cum, settings, first_minute)
    signal_ts = None if minute is None else _utc(_us(minute0) + minute * _US_PER_MIN)

    at = quotes.at
    first = int(np.searchsorted(at, np.datetime64(_us(entry_ts), 'us'), side='left'))
    last = int(np.searchsorted(at, np.datetime64(_us(eod_ts), 'us'), side='right'))
    if last <= first:
        return RolloverExit(None, None, 'no_usable_quote', signal_ts)

    status = 'held_no_signal'
    if signal_ts is not None:
        start = int(
            np.searchsorted(at, np.datetime64(_us(signal_ts), 'us'), side='left')
        )
        sellable = quotes.bid[start:last] > 0
        if sellable.any():
            i = start + int(sellable.argmax())
            return RolloverExit(
                _return_pct(quotes.bid[i], entry_price), _quote_ts(at[i]),
                'sold', signal_ts,
            )
        status = 'held_no_quote'
    i = last - 1
    return RolloverExit(
        _return_pct(quotes.bid[i], entry_price), _quote_ts(at[i]), status, signal_ts
    )


def simulate_rollover_exit(
    quotes: Quotes,
    flow: list[tuple[datetime, float]],
    entry_price: float,
    trigger_ts: datetime,
    entry_ts: datetime,
    inserted_at: datetime,
    settings: ExitSettings = EXIT_SETTINGS,
) -> RolloverExit:
    """The new exit for one fire. See exit_from_cumulative for the sale.

    entry_price must pass usable_entry: the return divides by it."""
    minute0, cum = cumulative_flow(flow, trigger_ts)
    return exit_from_cumulative(
        quotes, minute0, cum, entry_price, entry_ts,
        on_screen_at(trigger_ts, entry_ts, inserted_at),
        eod_ct_for_trigger(trigger_ts), settings,
    )


# ============================================================
# DB + parquet IO
# ============================================================


@dataclass
class Fire:
    id: int
    option_chain_id: str
    entry_time_ct: pd.Timestamp
    entry_price: float
    # The fire held an outcome when it was selected (peak_ceiling_pct IS NOT
    # NULL). Read for the Full Tape only, the one source that replaces or
    # keeps an outcome; it feeds a dry run's replaced and kept counts.
    had_outcome: bool = False
    # SOURCE_TAG's write guard, evaluated on the fire when it was selected: the
    # priced UPDATE and the stamp would touch it. A dry run counts only these,
    # as the guarded statements of a real run would. The default is for the
    # callers that never write (scripts/recompute_peak_from_parquet.py).
    writable: bool = True


@dataclass
class FlowFire:
    id: int
    option_chain_id: str
    underlying_symbol: str
    option_type: str  # 'C' or 'P'
    trigger_time_ct: pd.Timestamp
    entry_price: float
    fire_date: str  # YYYY-MM-DD
    # What the rule needs beside the trigger: the entry, the row's insert time
    # (is_live_fire reads the lag from the trigger) and whether the fire holds a
    # value now, which the guard counts when a recompute cannot price it.
    entry_time_ct: pd.Timestamp
    inserted_at: pd.Timestamp
    had_value: bool = False


def load_env() -> None:
    """Fill the process env from ENV_FILE; a missing file is fine (the
    nightly service has none). ENV_FILE is read at call time because
    scripts/recompute_peak_from_parquet.py assigns it before calling this."""
    load_env_file(ENV_FILE)


def detect_latest_date() -> str:
    suffix = PARQUET_FILE_PATTERN.format(date='')
    files = sorted(PARQUET_DIR.glob(f'*{suffix}'))
    if not files:
        sys.exit(f'No *{suffix} files in {PARQUET_DIR}')
    m = re.match(rf'(\d{{4}}-\d{{2}}-\d{{2}}){re.escape(suffix)}', files[-1].name)
    if not m:
        sys.exit(f'Cannot parse date from {files[-1].name}')
    return m.group(1)


def fetch_unenriched(
    conn, target_date: str, select: Select = 'pending'
) -> list[Fire]:
    """The date's fires that `select` names (see OUTCOME_WORK and
    OUTCOME_WORK_ALL; 'all' follows SOURCE_TAG). Each fire also carries
    whether SOURCE_TAG's write guard lets a write touch it (`writable`: the
    guard evaluated on the row, so a dry run can count what a real run would
    write), and for the Full Tape whether it already holds an outcome."""
    tape = SOURCE_TAG == TAPE_SOURCE
    had_outcome = ', peak_ceiling_pct IS NOT NULL AS had_outcome' if tape else ''
    guard, guard_params = write_guard()
    work, work_params = outcome_work(select)
    cur = conn.cursor()
    # Placeholders in order: the guard's (the select list), the day, the work's.
    cur.execute(
        f"""
        SELECT id, option_chain_id, entry_time_ct, entry_price,
               ({guard}) AS writable{had_outcome}
        FROM lottery_finder_fires
        WHERE date = %s AND {work}
        ORDER BY inserted_at ASC
        """,
        (*guard_params, target_date, *work_params),
    )
    rows = cur.fetchall()
    return [
        Fire(
            id=r[0],
            option_chain_id=r[1],
            entry_time_ct=pd.Timestamp(r[2]),
            entry_price=float(r[3]),
            writable=bool(r[4]),
            had_outcome=bool(r[5]) if tape else False,
        )
        for r in rows
    ]


def day_archive_path(target_date: str) -> Path:
    """The day's parquet in the configured archive (it may not exist)."""
    return PARQUET_DIR / PARQUET_FILE_PATTERN.format(date=target_date)


def load_parquet_chain_index(
    target_date: str,
    fired_chains: set[str],
    include_nbbo: bool = False,
) -> dict[str, pd.DataFrame]:
    """Load the day's parquet, filter to fired chains, return a dict of
    chain_id → sorted DataFrame. Includes nbbo_bid/nbbo_ask columns when
    include_nbbo=True (used by the flow-inversion second pass).

    Exits when the file is missing. enrich_one_date checks for it first and
    skips the day instead; this exit is for direct callers
    (scripts/recompute_peak_from_parquet.py) and a file that vanishes
    between that check and the read."""
    path = day_archive_path(target_date)
    if not path.exists():
        sys.exit(f'Parquet not found: {path}')

    cols = ['executed_at', 'option_chain_id', 'price', 'canceled']
    if include_nbbo:
        cols += ['nbbo_bid', 'nbbo_ask', 'size']

    # `canceled` was bool in older parquets and string ('f'/'t') in
    # newer ones — push only the chain filter, then post-filter
    # canceled in pandas to handle both shapes.
    df = pd.read_parquet(
        path,
        columns=cols,
        filters=[('option_chain_id', 'in', list(fired_chains))],
    )
    # Older fulltape parquets (Jan-Apr 2026) store numeric columns as
    # decimal128 instead of float64; pandas returns those as Python
    # Decimal objects that don't interop with floats in the exit-policy
    # math. Coerce all numerics to float64 at the boundary.
    for col in ('price', 'nbbo_bid', 'nbbo_ask', 'size'):
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors='coerce').astype('float64')
    if df['canceled'].dtype == bool:
        df = df[~df['canceled']]
    else:
        df = df[
            df['canceled'].astype(str).str.lower().isin(['f', 'false', '0', ''])
        ]
    df = df[df['price'] > 0].copy()
    if df['executed_at'].dt.tz is None:
        df['executed_at'] = df['executed_at'].dt.tz_localize('UTC')
    df = df.sort_values(['option_chain_id', 'executed_at'], kind='stable')

    return dict(iter(df.groupby('option_chain_id', sort=False)))


def load_matched_flow(
    conn, target_date: str, ticker: str, option_type: str
) -> list[tuple[datetime, float]]:
    """Per-minute matched-side flow (net_call_prem for C, net_put_prem
    for P) over the UTC day. Cached at the call site by (ticker, option_type).

    The window ends 24 hours after UTC midnight: a '1 day' interval on a
    timestamptz is a calendar day in the session zone, 23 or 25 hours across
    a DST change, and list_work_dates counts exactly 24."""
    cur = conn.cursor()
    col = 'net_call_prem' if option_type == 'C' else 'net_put_prem'
    cur.execute(
        f"""
        SELECT ts, {col}
        FROM net_flow_per_ticker_history
        WHERE ticker = %s
          AND ts >= %s::timestamptz
          AND ts < %s::timestamptz + INTERVAL '24 hours'
        ORDER BY ts ASC
        """,
        (ticker, f'{target_date}T00:00:00Z', f'{target_date}T00:00:00Z'),
    )
    out: list[tuple[datetime, float]] = []
    for ts, val in cur.fetchall():
        if val is None:
            continue
        try:
            v = float(val)
        except (TypeError, ValueError):
            continue
        if not np.isfinite(v):
            continue
        out.append((ts, v))
    return out


def fetch_flow_unfilled(conn, target_date: str) -> list[FlowFire]:
    """Fires for the target date in SOURCE_TAG's flow-inversion work set (see
    INVERSION_WORK_ALL): for the Full Tape every fire below INVERSION_VERSION,
    a value of the old rule included, but none at all when the date is before
    NEW_RULE_FROM; for Bot-EOD the fires with no value and no tag. Independent
    of the main pass's select — even fires we already marked
    enriched-with-NULLs for the trail/peak metrics get a flow-inversion
    attempt here."""
    cur = conn.cursor()
    cur.execute(
        f"""
        SELECT id, option_chain_id, underlying_symbol, option_type,
               trigger_time_ct, entry_price, date, entry_time_ct, inserted_at,
               (realized_flow_inversion_pct IS NOT NULL)
        FROM lottery_finder_fires
        WHERE date = %s AND {inversion_work_all(SOURCE_TAG)}
        ORDER BY id ASC
        """,
        (target_date,),
    )
    rows = cur.fetchall()
    return [
        FlowFire(
            id=r[0],
            option_chain_id=r[1],
            underlying_symbol=r[2],
            option_type=r[3],
            trigger_time_ct=pd.Timestamp(r[4]),
            entry_price=float(r[5]),
            fire_date=r[6].isoformat() if hasattr(r[6], 'isoformat') else str(r[6])[:10],
            entry_time_ct=pd.Timestamp(r[7]),
            inserted_at=pd.Timestamp(r[8]),
            had_value=bool(r[9]),
        )
        for r in rows
    ]


def update_flow_inversion(
    conn, updates: list[tuple[int, float]], source: str
) -> int:
    """Write (fire id, exit pct) pairs tagged with `source`, only onto rows in
    that source's flow-inversion work set (inversion_work_all): the Full Tape
    replaces a value of an older version on a fire dated NEW_RULE_FROM or
    later, and never writes an earlier one; Bot-EOD fills a blank. Returns the
    rows the database says it wrote; fewer than sent means another run got
    there first, or an id was dated before NEW_RULE_FROM."""
    if not updates:
        return 0
    cur = conn.cursor()
    written = execute_values(
        cur,
        f"""
        UPDATE lottery_finder_fires AS f
        SET realized_flow_inversion_pct = v.exit_pct,
            inversion_source = v.source,
            inversion_version = v.version
        FROM (VALUES %s) AS v(id, exit_pct, source, version)
        WHERE f.id = v.id
          AND {inversion_work_all(source, 'f.')}
        RETURNING f.id
        """,
        [(*u, source, INVERSION_VERSION) for u in updates],
        template='(%s::bigint, %s::numeric, %s::text, %s::smallint)',
        page_size=WRITE_BATCH,
        fetch=True,
    )
    conn.commit()
    return len(written)


def stamp_inversion_undefined(conn, fire_ids: list[int], source: str) -> int:
    """Tag fires whose inversion exit is undefined so they are not picked
    again, only those in `source`'s work set (inversion_work_all). The Full
    Tape also blanks the value: a fire it cannot price must not keep the old
    rule's number, but it touches no fire dated before NEW_RULE_FROM, whose
    value stays. Bot-EOD only tags a fire nobody has valued. Counts rows
    changed: fewer than the ids is normal (another run got there first)."""
    if not fire_ids:
        return 0
    blank = 'realized_flow_inversion_pct = NULL, ' if source == TAPE_SOURCE else ''
    sql = f"""
        UPDATE lottery_finder_fires
        SET {blank}inversion_source = %s, inversion_version = %s
        WHERE id = ANY(%s::bigint[])
          AND {inversion_work_all(source)}
        """
    cur = conn.cursor()
    stamped = 0
    for i in range(0, len(fire_ids), WRITE_BATCH):
        cur.execute(
            sql, (source, INVERSION_VERSION, fire_ids[i : i + WRITE_BATCH])
        )
        stamped += cur.rowcount
    conn.commit()
    return stamped


@dataclass
class FlowPassResult:
    written: int = 0
    stamped_undefined: int = 0
    # Fires left as they are: no net flow exists yet for their ticker and side.
    input_missing: int = 0


class LostValuesError(RuntimeError):
    """A day's recompute would blank more of the values it holds than
    MAX_LOST_VALUE_SHARE allows. Nothing of that pass was written."""


# What the guard counts: the day's fires that hold a value.
_VALUED_FIRES_SQL = (
    'SELECT count(*) FROM lottery_finder_fires '
    'WHERE date = %s AND realized_flow_inversion_pct IS NOT NULL'
)


def refuse_if_values_lost(
    conn, target_date: str, lost: int, dry_run: bool
) -> None:
    """The guard on a recompute: `lost` fires of the day hold a value and the
    rule cannot price them. The share is of every value the day holds, not of
    the fires left to do, so a night finishing a day does not trip it. It is
    printed whenever any value would go, a dry run included; above
    MAX_LOST_VALUE_SHARE a real run raises before anything is written."""
    if not lost:
        return
    cur = conn.cursor()
    cur.execute(_VALUED_FIRES_SQL, (target_date,))
    # A count under `lost` means the day changed under us; read it as all lost.
    total = max(cur.fetchone()[0], lost)
    share = lost / total
    print(f'[flow-inv] would lose {lost} of {total} values ({share:.1%})')
    if share > MAX_LOST_VALUE_SHARE and not dry_run:
        raise LostValuesError(
            f'{target_date}: the recompute would blank {lost} of {total} '
            f'values ({share:.1%}), over the {MAX_LOST_VALUE_SHARE:.0%} limit; '
            'nothing of the flow pass was written'
        )


def run_flow_inversion_pass(
    conn,
    target_date: str,
    fires: list[FlowFire],
    source: str,
    dry_run: bool = False,
) -> FlowPassResult:
    """Compute realized_flow_inversion_pct for `fires` (fetch_flow_unfilled's
    rows for the date), tagged with `source`, by simulate_rollover_exit with
    the EXIT_SETTINGS in force when the pass runs.

    - A finite exit is written, replacing a value of an older version the
      Full Tape finds.
    - Any other outcome (no chain in the tape, an entry price that is not a
      usable number, no usable quote from the entry to the close, a non-finite
      exit) is a settled "undefined": the fire is tagged and not picked again.
      The Full Tape blanks its value too, so a fire it cannot price keeps no
      number of the old rule.
    - A fire whose (ticker, side) has no net-flow rows at all is left as it
      is and counted as input_missing: it keeps any old value and version
      until the flow exists (the chip uses realized_eod_pct for it
      meanwhile). It is never counted as a lost value.
    - Before anything is written, the fires that hold a value and came out
      undefined go through refuse_if_values_lost (LostValuesError).

    With dry_run nothing is written and the counts are what would be.
    """
    print(f'[flow-inv] fires in the flow work set: {len(fires):,}')
    if not fires:
        return FlowPassResult()

    chain_index = load_parquet_chain_index(
        target_date, {f.option_chain_id for f in fires}, include_nbbo=True
    )

    # Per (option_chain) cache of the usable quotes.
    quotes_cache: dict[str, Quotes] = {}
    # Per (ticker, option_type) cache of matched-side flow.
    flow_cache: dict[tuple[str, str], list[tuple[datetime, float]]] = {}

    t0 = time.time()
    updates: list[tuple[int, float]] = []
    undefined_ids: list[int] = []
    input_missing = 0
    status_counts: dict[str, int] = {}

    for fire in fires:
        chain_df = chain_index.get(fire.option_chain_id)
        if chain_df is None:
            status_counts['no_chain'] = status_counts.get('no_chain', 0) + 1
            undefined_ids.append(fire.id)
            continue

        # The rule divides by the entry price. An entry that is not a usable
        # number is a settled "undefined" like the cases above: it is decided
        # before the flow lookup, because flow arriving later cannot fix it
        # (an entry of 0 raised ZeroDivisionError here, and a negative one
        # wrote a finite nonsense value).
        if not usable_entry(fire.entry_price):
            status_counts['bad_entry'] = status_counts.get('bad_entry', 0) + 1
            undefined_ids.append(fire.id)
            continue

        flow_key = (fire.underlying_symbol, fire.option_type)
        if flow_key not in flow_cache:
            flow_cache[flow_key] = load_matched_flow(
                conn, target_date, fire.underlying_symbol, fire.option_type
            )
        flow = flow_cache[flow_key]
        if not flow:
            status_counts['input_missing'] = status_counts.get('input_missing', 0) + 1
            input_missing += 1
            continue

        if fire.option_chain_id not in quotes_cache:
            quotes_cache[fire.option_chain_id] = usable_quotes(chain_df)

        # Read at call time, passed on: a default bound in the signature would
        # freeze the value the module had when it was imported.
        outcome = simulate_rollover_exit(
            quotes_cache[fire.option_chain_id],
            flow,
            fire.entry_price,
            _aware(fire.trigger_time_ct),
            _aware(fire.entry_time_ct),
            _aware(fire.inserted_at),
            EXIT_SETTINGS,
        )
        status_counts[outcome.status] = status_counts.get(outcome.status, 0) + 1
        if outcome.pct is not None and np.isfinite(outcome.pct):
            updates.append((fire.id, outcome.pct))
        else:
            undefined_ids.append(fire.id)

    print(
        f'[flow-inv] computed {len(updates):,} exits '
        f'in {time.time() - t0:.1f}s'
    )
    for status, n in sorted(status_counts.items(), key=lambda x: -x[1]):
        print(f'[flow-inv]   {status}: {n}')

    undefined = set(undefined_ids)
    refuse_if_values_lost(
        conn,
        target_date,
        sum(1 for f in fires if f.had_value and f.id in undefined),
        dry_run,
    )

    if dry_run:
        written, stamped = len(updates), len(undefined_ids)
    else:
        written = update_flow_inversion(conn, updates, source)
        stamped = stamp_inversion_undefined(conn, undefined_ids, source)
    print(
        f'[flow-inv] {"DRY RUN would write" if dry_run else "DB updated"}: '
        f'{written:,} rows, {stamped:,} tagged undefined; '
        f'{input_missing:,} left for missing net flow'
    )
    return FlowPassResult(
        written=written, stamped_undefined=stamped, input_missing=input_missing
    )


def _aware(ts: pd.Timestamp) -> datetime:
    """A fetched timestamp as the aware datetime the rule takes: a naive one is
    UTC, as it is everywhere else in this script."""
    if ts.tz is None:
        ts = ts.tz_localize('UTC')
    return ts.to_pydatetime()


def usable_entry(entry_price: float) -> bool:
    """Whether `entry_price` is a price to divide by. It is NUMERIC NOT NULL,
    which can hold NaN or Infinity (float() keeps both), and 0 is a legal
    number; none of those, nor a negative price, gives a meaningful outcome."""
    return math.isfinite(entry_price) and entry_price > 0


def compute_fire_outcomes(
    fire: Fire, chain_df: pd.DataFrame
) -> tuple[float, float, float, float, float, float] | None:
    """The six realized outcomes of `fire` on its chain's prints, or None when
    the fire is unpriced: its entry price is unusable (see usable_entry), no
    print is at or after its entry, or an outcome is not finite. The caller
    stamps such a fire instead of writing it."""
    if not usable_entry(fire.entry_price):
        return None
    entry_ts = fire.entry_time_ct
    if entry_ts.tz is None:
        entry_ts = entry_ts.tz_localize('UTC')
    post = chain_df[chain_df['executed_at'] >= entry_ts]
    if len(post) == 0:
        return None

    prices = post['price'].astype(float).tolist()
    minutes = ((post['executed_at'] - entry_ts).dt.total_seconds() / 60.0).tolist()

    trail = realized_trail_act30_trail10(prices, fire.entry_price)
    hard30 = realized_hard_stop_30m(prices, fire.entry_price, minutes)
    tier50 = realized_tier50_hold_eod(prices, fire.entry_price)
    eod = ((prices[-1] - fire.entry_price) / fire.entry_price) * 100.0
    peak = peak_ceiling(prices, fire.entry_price)
    mtp = minutes_to_peak(prices, minutes)
    outcomes = (trail, hard30, tier50, eod, peak, mtp)
    # `price > 0` in the loader lets an infinite print through. Written, a
    # non-finite value would count as an outcome and the fire would never be
    # picked again, so such a fire is unpriced and goes to the stamp.
    if not all(math.isfinite(v) for v in outcomes):
        return None
    return outcomes


# The priced UPDATE, one whole statement per source (update_fires picks by
# source). execute_values takes exactly one %s, the VALUES list, so the tape's
# version gate reads the version carried in each VALUES row (v.version).
#   - Full Tape: the guard is the marker's version gate alone, so the write
#     replaces whatever outcome another writer left. It joins the table to
#     itself (`prior`) to report the row's outcome as of the statement's
#     snapshot (see update_fires for the one case that differs), and sets the
#     marker.
#   - Bot-EOD: Task 3's fill-only statement: no outcome and no tag, no marker.
_TAPE_UPDATE_SQL = f"""
    UPDATE lottery_finder_fires AS f
    SET realized_trail30_10_pct       = v.trail,
        realized_hard30m_pct          = v.hard30,
        realized_tier50_holdeod_pct   = v.tier50,
        realized_eod_pct              = v.eod,
        peak_ceiling_pct              = v.peak,
        minutes_to_peak               = v.mtp,
        enriched_at                   = NOW(),
        outcome_source                = v.source,
        outcome_version               = v.version,
        outcome_tape_version          = v.version
    FROM (VALUES %s) AS v(id, trail, hard30, tier50, eod, peak, mtp, source, version),
         lottery_finder_fires AS prior
    WHERE f.id = v.id
      AND prior.id = f.id
      AND {outcome_work_all(TAPE_SOURCE, 'f.', 'v.version')}
    RETURNING f.id, prior.peak_ceiling_pct IS NOT NULL AS had_outcome
"""
_FILL_UPDATE_SQL = f"""
    UPDATE lottery_finder_fires AS f
    SET realized_trail30_10_pct       = v.trail,
        realized_hard30m_pct          = v.hard30,
        realized_tier50_holdeod_pct   = v.tier50,
        realized_eod_pct              = v.eod,
        peak_ceiling_pct              = v.peak,
        minutes_to_peak               = v.mtp,
        enriched_at                   = NOW(),
        outcome_source                = v.source,
        outcome_version               = v.version
    FROM (VALUES %s) AS v(id, trail, hard30, tier50, eod, peak, mtp, source, version)
    WHERE f.id = v.id
      AND {outcome_work_all(ARCHIVE_SOURCES['trades'], 'f.')}
    RETURNING f.id
"""


def update_fires(conn, updates: list[tuple], source: str) -> tuple[int, int]:
    """Bulk UPDATE via VALUES + UPDATE FROM, tagged with `source`. Returns
    (written, replaced): the rows the database says it wrote, and how many of
    them already held an outcome.

    - Full Tape (_TAPE_UPDATE_SQL): the guard is the marker's version gate
      (outcome_tape_version IS NULL or older than this pass), so the write
      replaces whatever outcome another writer left, the crons' and untagged
      history included, and sets the marker. The only way to write fewer rows
      than sent is another tape run examining a fire first.
    - Bot-EOD (_FILL_UPDATE_SQL): fill only. The guard is Task 3's (no outcome
      and no tag), so it never replaces a value and never sets the marker;
      replaced is 0.

    Which rows held an outcome is read inside the statement: the tape's UPDATE
    joins the table to itself (`prior`) and RETURNING reports
    `prior.peak_ceiling_pct IS NOT NULL`. `prior` is the row as of the
    statement's snapshot, taken when it started, so the count follows the row
    and not the earlier SELECT: a cron write that committed after the SELECT
    but before the statement started is counted as replaced.

    A cron write that commits while the statement is running is a different
    case. The UPDATE still overwrites it (it waits for the writer, then
    re-checks the guard on the newest row version), but `prior`, a non-target
    relation, is not re-read: it still shows the version it was joined at, from
    the snapshot, so that row is counted as not replaced. That is one count of
    drift per raced row, never data. The nightly (07:15 UTC) and the crons
    (21:40-23:40 UTC) do not overlap, so neither case should occur."""
    if not updates:
        return 0, 0
    tape = source == TAPE_SOURCE
    cur = conn.cursor()
    returned = execute_values(
        cur,
        _TAPE_UPDATE_SQL if tape else _FILL_UPDATE_SQL,
        [(*u, source, OUTCOME_VERSION) for u in updates],
        # Each of the six realized columns is cast: a VALUES column that is
        # NULL in every row of a batch is typed text, and assigning text to a
        # numeric column fails the whole UPDATE.
        template=(
            '(%s::bigint, %s::numeric, %s::numeric, %s::numeric, %s::numeric, '
            '%s::numeric, %s::numeric, %s::text, %s::smallint)'
        ),
        page_size=WRITE_BATCH,
        fetch=True,
    )
    conn.commit()
    replaced = sum(1 for row in returned if row[1]) if tape else 0
    return len(returned), replaced


# The Full Tape's stamp for a fire it cannot price. It decides per row, inside
# the statement, from the row's current peak_ceiling_pct (never from the
# SELECT), so a value written after the SELECT is kept, not erased:
#   - no prior outcome: tag it (source, version, enriched_at) as tried but
#     unpriced, the realized columns staying NULL;
#   - prior outcome: leave the values, outcome_source and outcome_version
#     exactly as they were, and leave enriched_at alone unless it is NULL. The
#     column is nullable and nothing in the schema forbids a value with a NULL
#     enriched_at, so the keep branch fills it defensively: such a row would
#     otherwise stay in the crons' `enriched_at IS NULL` pool, and a cron write
#     there would overwrite a row the tape examined.
# Either way the marker is set to this pass's version, so the row is not
# examined again until the version changes. The realized columns are not in
# the SET at all. RETURNING reports the branch taken: the stamp changes no
# realized column, so the post-update peak_ceiling_pct IS NOT NULL is the
# row's prior outcome. The version gate comes before the ids so the ids stay
# the last parameter.
_TAPE_STAMP_SQL = f"""
    UPDATE lottery_finder_fires AS f
    SET outcome_source  = CASE WHEN f.peak_ceiling_pct IS NULL
                               THEN %s::text ELSE f.outcome_source END,
        outcome_version = CASE WHEN f.peak_ceiling_pct IS NULL
                               THEN %s::smallint ELSE f.outcome_version END,
        enriched_at     = CASE WHEN f.peak_ceiling_pct IS NULL
                               THEN NOW() ELSE COALESCE(f.enriched_at, NOW()) END,
        outcome_tape_version = %s::smallint
    WHERE {outcome_work_all(TAPE_SOURCE, 'f.')}
      AND f.id = ANY(%s::bigint[])
    RETURNING f.peak_ceiling_pct IS NOT NULL AS had_outcome
"""
# Bot-EOD's stamp is fill only: tag a fire nobody has filled, nothing else.
_FILL_STAMP_SQL = f"""
    UPDATE lottery_finder_fires
    SET enriched_at = NOW(), outcome_source = %s, outcome_version = %s
    WHERE id = ANY(%s::bigint[])
      AND {outcome_work_all(ARCHIVE_SOURCES['trades'])}
"""


def stamp_no_outcome(conn, fire_ids: list[int], source: str) -> tuple[int, int]:
    """Stamp fires the tape cannot price (no chain, no print at or after entry,
    an unusable entry price, or an outcome that is not finite). Returns
    (stamped, kept), counted from what the database returned.

    - Full Tape (_TAPE_STAMP_SQL): stamped is a row with no prior outcome, now
      tagged 'fulltape' with its outcomes NULL (tried, not pending). kept is a
      row that held an outcome, which stays as it was ("keep the feed's values
      for now") with the marker set, and an enriched_at if it had none.
    - Bot-EOD (_FILL_STAMP_SQL): tags a fire nobody has filled and counts
      rowcount; kept is 0.

    Fewer rows than ids is normal: another tape run examined them first."""
    if not fire_ids:
        return 0, 0
    cur = conn.cursor()
    stamped = kept = 0
    for i in range(0, len(fire_ids), WRITE_BATCH):
        chunk = fire_ids[i : i + WRITE_BATCH]
        if source == TAPE_SOURCE:
            # (source, outcome version, marker, version gate, ids)
            cur.execute(
                _TAPE_STAMP_SQL,
                (source, OUTCOME_VERSION, OUTCOME_VERSION, OUTCOME_VERSION, chunk),
            )
            returned = cur.fetchall()
            chunk_kept = sum(1 for (had_outcome,) in returned if had_outcome)
            kept += chunk_kept
            stamped += len(returned) - chunk_kept
        else:
            cur.execute(_FILL_STAMP_SQL, (source, OUTCOME_VERSION, chunk))
            stamped += cur.rowcount
    conn.commit()
    return stamped, kept


def refit_ticker_inversion_stats(
    conn,
    sim_csv_path: Path | None = None,
) -> None:
    """Recompute each ticker's inversion quality (Wilson LCB blend and
    quintile) from the rolling 21d / 90d window of
    realized_flow_inversion_pct values, and print the counts.

    Only values of the current rule (inversion_version = INVERSION_VERSION)
    count. The test sits in each FILTER, not the WHERE, so a ticker whose
    values are all of an older rule still comes back, with zero counts.

    Read-only: it never writes lottery_ticker_stats. The live stats come
    from the refit-lottery-ticker-stats cron
    (api/cron/refit-lottery-ticker-stats.ts).

    When sim_csv_path is provided, also writes the tune-before-ship CSV
    (one row per historical fire in the last 90 days) so the operator
    can lock Tier 1/2 cutoffs.
    """
    # NB: the table's fire-time column is `trigger_time_ct` (TIMESTAMPTZ).
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT
              underlying_symbol AS ticker,
              COUNT(*) FILTER (
                WHERE trigger_time_ct >= NOW() - INTERVAL '21 days'
                  AND inversion_version = %s
                  AND realized_flow_inversion_pct IS NOT NULL
              ) AS n_21d,
              COUNT(*) FILTER (
                WHERE trigger_time_ct >= NOW() - INTERVAL '21 days'
                  AND inversion_version = %s
                  AND realized_flow_inversion_pct >= %s
              ) AS w_21d,
              COUNT(*) FILTER (
                WHERE trigger_time_ct >= NOW() - INTERVAL '90 days'
                  AND inversion_version = %s
                  AND realized_flow_inversion_pct IS NOT NULL
              ) AS n_90d,
              COUNT(*) FILTER (
                WHERE trigger_time_ct >= NOW() - INTERVAL '90 days'
                  AND inversion_version = %s
                  AND realized_flow_inversion_pct >= %s
              ) AS w_90d
            FROM lottery_finder_fires
            WHERE trigger_time_ct >= NOW() - INTERVAL '90 days'
            GROUP BY underlying_symbol
            """,
            (
                INVERSION_VERSION,
                INVERSION_VERSION,
                INVERSION_WIN_THRESHOLD,
                INVERSION_VERSION,
                INVERSION_VERSION,
                INVERSION_WIN_THRESHOLD,
            ),
        )
        rows = cur.fetchall()

    blends: dict[str, float | None] = {}
    for ticker, n_21d, w_21d, n_90d, w_90d in rows:
        lcb_21 = wilson_lcb(w_21d, n_21d)
        lcb_90 = wilson_lcb(w_90d, n_90d)
        blends[ticker] = inversion_blend(lcb_21, lcb_90)

    quintiles = quintile_cuts(blends)

    quintile_counts = Counter(quintiles.values())
    print(f'[ticker-quality] {len(blends)} tickers seen in 90d window')
    print(
        f'[ticker-quality] quintile distribution: '
        f'{dict(sorted(quintile_counts.items()))}'
    )
    null_count = sum(1 for b in blends.values() if b is None)
    print(
        f'[ticker-quality] {null_count} tickers had NULL blend '
        f'(no window with N >= {SAMPLE_SIZE_FLOOR})'
    )

    if sim_csv_path is not None:
        _write_tune_csv(conn, quintiles, sim_csv_path)


def _write_tune_csv(
    conn, quintiles: dict[str, int], out_path: Path
) -> None:
    """Simulate quality_adjusted_score for the last 90d of fires and emit a
    CSV that lets the operator pick Tier 1/2 cutoffs hitting the 40-50/day target.
    """
    # NB: the table's fire-time column is `trigger_time_ct` and the score
    # column added in migration #174 is `score` (INTEGER).
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT id, underlying_symbol, date AS fire_date, score
            FROM lottery_finder_fires
            WHERE trigger_time_ct >= NOW() - INTERVAL '90 days'
              AND score IS NOT NULL
            """
        )
        fires = cur.fetchall()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    daily_passes: dict[tuple[int, int], dict] = defaultdict(
        lambda: defaultdict(int)
    )
    all_fire_dates: set = set()
    with out_path.open('w', newline='') as f:
        w = csv.writer(f)
        w.writerow([
            'fire_id', 'ticker', 'fire_date',
            'score', 'quintile', 'bonus',
            'quality_adjusted_score', 'would_be_filtered',
        ])
        for fid, ticker, fire_date, score in fires:
            all_fire_dates.add(fire_date)
            q = quintiles.get(ticker)
            bonus = (
                INVERSION_BONUS_BY_QUINTILE.get(q, 0)
                if q is not None
                else 0
            )
            qas = float(score) + bonus
            filtered = q in (1, 2) if q is not None else False
            w.writerow([
                fid, ticker, fire_date, score, q, bonus, qas, int(filtered)
            ])
            if not filtered:
                for t1 in range(22, 31):
                    for t2 in range(18, 27):
                        if t2 >= t1:
                            continue
                        if qas >= t2:
                            daily_passes[(t1, t2)][fire_date] += 1

    # Median must be computed over ALL trading dates with 0 as default —
    # otherwise stricter thresholds (which exclude low-count days) show
    # inflated medians because the low-count days are silently dropped.
    print(f'[ticker-quality] wrote simulation CSV to {out_path}')
    print(
        f'[ticker-quality] median daily Tier 1+2 count by cutoff '
        f'(over {len(all_fire_dates)} trading days in window):'
    )
    print('  tier1  tier2  median/day')
    for (t1, t2), per_day in sorted(daily_passes.items()):
        values = [per_day.get(d, 0) for d in all_fire_dates]
        med = statistics.median(values) if values else 0
        marker = '  <-- target' if 40 <= med <= 50 else ''
        print(f'  >={t1:>2}   >={t2:>2}     {med:>5.1f}{marker}')


def list_work_dates(
    conn,
    select: Select,
    since: str | None = None,
    through: str | None = None,
) -> list[str]:
    """Distinct YYYY-MM-DD dates with outcome work for `select` (see
    OUTCOME_WORK and OUTCOME_WORK_ALL; 'all' follows SOURCE_TAG), ascending,
    within [since, through] when given.

    'all' also lists the dates with inversion work (inversion_work_all for
    SOURCE_TAG; for the Full Tape none before NEW_RULE_FROM, so a date before
    it is listed for outcome work alone), but only where the matched side's
    net flow exists for the ticker on the same UTC day load_matched_flow reads
    (probed by a LATERAL subquery with a LIMIT 1, see the comment at the
    query): a date whose only work is inversion for flow that has not arrived
    is not listed until it does.

    Used by --all-unenriched so post-nightly manual backfills don't get
    stranded when the per-date enrich-one pass in the nightly loop missed
    them (e.g. alerts inserted by scripts/backfill_lottery_fires_for_ticker.py
    after `make nightly` already ran its per-CSV pipeline).
    """
    bounds = ''
    bound_params: list[str] = []
    if since is not None:
        bounds += ' AND date >= %s::date'
        bound_params.append(since)
    if through is not None:
        bounds += ' AND date <= %s::date'
        bound_params.append(through)

    work, work_params = outcome_work(select)
    cur = conn.cursor()
    if select != 'all':
        cur.execute(
            f"""
            SELECT DISTINCT date::text
            FROM lottery_finder_fires
            WHERE {work}{bounds}
            ORDER BY 1
            """,
            (*work_params, *bound_params),
        )
    else:
        # Placeholders in order: the outcome half's work (the tape's version
        # gate), its bounds, then the inversion half's bounds.
        #
        # The flow half is a LATERAL probe with a LIMIT 1, not an EXISTS, and
        # the LIMIT 1 is the point: Postgres drops a LIMIT inside an EXISTS and
        # then flattens it into a hash semi join on the ticker alone, with the
        # day range as a join filter. With every fire in the flow work set that
        # hashes all of net_flow_per_ticker_history (7.9M rows) and compares
        # each (date, ticker, side) group against about 94,000 of them: over
        # 100 s on production, against a 300 s statement limit. A LATERAL
        # subquery that has a LIMIT is never flattened, so each group makes one
        # index probe (2.5 s, 205 dates). The result is the same: at most one
        # row a group, and the outer query is DISTINCT. Do not turn it back
        # into an EXISTS.
        cur.execute(
            f"""
            SELECT DISTINCT date::text
            FROM (
              SELECT date
              FROM lottery_finder_fires
              WHERE {work}{bounds}
              UNION ALL
              SELECT w.date
              FROM (
                SELECT DISTINCT date, underlying_symbol, option_type
                FROM lottery_finder_fires
                WHERE {inversion_work_all(SOURCE_TAG)}{bounds}
              ) w
              CROSS JOIN LATERAL (SELECT 1
                                  FROM net_flow_per_ticker_history n
                                  WHERE n.ticker = w.underlying_symbol
                                    AND n.ts >= w.date::timestamp AT TIME ZONE 'UTC'
                                    AND n.ts < (w.date + 1)::timestamp AT TIME ZONE 'UTC'
                                    AND CASE WHEN w.option_type = 'C'
                                             THEN n.net_call_prem
                                             ELSE n.net_put_prem END IS NOT NULL
                                  LIMIT 1) has_flow
            ) d
            ORDER BY 1
            """,
            (*work_params, *bound_params, *bound_params),
        )
    return [r[0] for r in cur.fetchall()]


@dataclass
class DayResult:
    """What enrich_one_date did for one date."""

    archive_missing: bool = False
    # Main pass: outcome rows written plus unpriced fires tagged.
    fires_written: int = 0
    flow_written: int = 0
    # Main pass: fires selected; outcome rows written (the database's count,
    # at most the priced fires); of those, how many replaced a prior outcome
    # (Full Tape only); unpriced fires tagged with no prior outcome; unpriced
    # fires that held an outcome, kept with only the marker set (Full Tape
    # only: the feed values the tape could not confirm).
    fires_selected: int = 0
    outcomes_written: int = 0
    outcomes_replaced: int = 0
    stamped_no_outcome: int = 0
    outcomes_kept: int = 0
    # Flow pass: fires selected, tagged undefined, left for missing net flow.
    flow_selected: int = 0
    flow_stamped_undefined: int = 0
    flow_input_missing: int = 0


def enrich_one_date(
    conn,
    target_date: str,
    select: Select = 'pending',
    dry_run: bool = False,
) -> DayResult:
    """Per-date passes: main outcome computation + flow-inversion. Caller
    runs the global ticker-quality refit once after the date loop.

    Every write is tagged with SOURCE_TAG (see configure_archive) and guarded
    by that source's work predicate, so the counts are what the database
    wrote. The Full Tape replaces an outcome it can price and keeps one it
    cannot; Bot-EOD only fills (see the module docstring). With dry_run
    nothing is written and the counts are what would be: the fetch's
    Fire.writable keeps out the fires the source's guard would refuse, and
    Fire.had_outcome gives the replaced and kept ones.

    A day with work to do whose archive file is missing is skipped: one
    line names it (warn_missing_archive) and nothing is written for it, so
    its fires keep enriched_at NULL and realized_flow_inversion_pct as it is
    for a later run with the file in place (a Full Tape backfill, say). Every
    other failure (DB, unreadable parquet, a LostValuesError) still raises.
    """
    fires = fetch_unenriched(conn, target_date, select)
    print(f'[enrich] {target_date} unenriched fires ({select}): {len(fires):,}')
    # The flow pass ignores the main select, and the main pass never writes
    # its columns, so its fires can be fetched before the main pass runs.
    flow_fires = fetch_flow_unfilled(conn, target_date)
    path = day_archive_path(target_date)
    if (fires or flow_fires) and not path.exists():
        warn_missing_archive(
            '[enrich]',
            target_date,
            path,
            f'{len(fires):,} unenriched fires and {len(flow_fires):,} '
            'without flow inversion left as they are',
        )
        return DayResult(archive_missing=True)

    result = DayResult(fires_selected=len(fires), flow_selected=len(flow_fires))
    if not fires:
        print(f'[enrich] {target_date} main pass: nothing to do')
    else:
        chain_index = load_parquet_chain_index(
            target_date, {f.option_chain_id for f in fires}
        )
        print(f'[enrich] {target_date} chains in parquet: {len(chain_index):,}')

        t0 = time.time()
        updates: list[tuple] = []
        unpriced_ids: list[int] = []
        no_chain = 0
        bad_entry = 0
        # From the fetch, for a dry run: what the guarded statements would
        # touch. Only a writable fire counts, as the guard's WHERE would let
        # only it through: a priced one is written (and replaces an outcome it
        # holds), an unpriced one is stamped (and kept if it holds one).
        would_write = would_replace = would_stamp = would_keep = 0
        for fire in fires:
            chain_df = chain_index.get(fire.option_chain_id)
            res = (
                None
                if chain_df is None
                else compute_fire_outcomes(fire, chain_df)
            )
            if res is None:
                if chain_df is None:
                    no_chain += 1
                elif not usable_entry(fire.entry_price):
                    bad_entry += 1
                unpriced_ids.append(fire.id)
                if fire.writable:
                    would_keep += fire.had_outcome
                    would_stamp += not fire.had_outcome
                continue
            trail, hard30, tier50, eod, peak, mtp = res
            updates.append(
                (fire.id, trail, hard30, tier50, eod, peak, mtp)
            )
            if fire.writable:
                would_write += 1
                would_replace += fire.had_outcome

        print(
            f'[enrich] {target_date} computed {len(updates):,} outcomes '
            f'in {time.time() - t0:.1f}s '
            f'(unpriced: {no_chain} no-chain, {bad_entry} bad-entry, '
            f'{len(unpriced_ids) - no_chain - bad_entry} no-usable-prints)'
        )

        if dry_run:
            result.outcomes_written = would_write
            result.outcomes_replaced = would_replace
            result.stamped_no_outcome = would_stamp
            result.outcomes_kept = would_keep
        else:
            result.outcomes_written, result.outcomes_replaced = update_fires(
                conn, updates, SOURCE_TAG
            )
            result.stamped_no_outcome, result.outcomes_kept = stamp_no_outcome(
                conn, unpriced_ids, SOURCE_TAG
            )
        print(
            f'[enrich] {target_date} '
            f'{"DRY RUN would write" if dry_run else "DB updated"}: '
            f'{result.outcomes_written:,} rows '
            f'({result.outcomes_replaced} replaced a prior outcome; '
            f'+ {result.stamped_no_outcome} tagged with no outcome, '
            f'{result.outcomes_kept} unpriced kept their outcome)'
        )
        result.fires_written = result.outcomes_written + result.stamped_no_outcome

    # Second pass — flow-inversion. Works SOURCE_TAG's flow-inversion work set
    # (the Full Tape: every fire dated NEW_RULE_FROM or later below
    # INVERSION_VERSION, so none at all on an earlier date; Bot-EOD: the fires
    # nobody has valued or tagged), regardless of the main select, so it
    # covers both the rows we just enriched and every other fire of the day
    # in the set.
    flow = run_flow_inversion_pass(
        conn, target_date, flow_fires, SOURCE_TAG, dry_run=dry_run
    )
    result.flow_written = flow.written
    result.flow_stamped_undefined = flow.stamped_undefined
    result.flow_input_missing = flow.input_missing
    return result


def print_run_summary(
    results: dict[str, DayResult],
    dry_run: bool = False,
    not_landed: list[str] | None = None,
) -> None:
    """Days enriched, fires written, and the days skipped for a missing
    archive or, with --r2, not landed in the lake (both also on stderr, so
    they can't scroll past unseen). On a dry run nothing was written, so
    every count reads "would"."""
    missing = [d for d, r in results.items() if r.archive_missing]
    done = [r for r in results.values() if not r.archive_missing]
    fires = sum(r.fires_written for r in done)
    flow = sum(r.flow_written for r in done)
    replaced = sum(r.outcomes_replaced for r in done)
    kept = sum(r.outcomes_kept for r in done)
    if dry_run:
        head = '[enrich] summary (dry run, nothing written):'
        print(
            f'{head} {len(done)} day(s) would be enriched, '
            f'{fires:,} fires would be updated, '
            f'{flow:,} flow-inversion rows would be written; '
            f'{len(missing)} day(s) skipped for a missing archive'
        )
        print(
            f'{head} {replaced:,} outcome(s) would replace a prior outcome, '
            f'{kept:,} unpriced fire(s) would keep theirs'
        )
    else:
        print(
            f'[enrich] summary: {len(done)} day(s) enriched, '
            f'{fires:,} fires updated, '
            f'{flow:,} flow-inversion rows written; '
            f'{len(missing)} day(s) skipped for a missing archive'
        )
        print(
            f'[enrich] summary: {replaced:,} '
            'outcome(s) replaced a prior outcome, '
            f'{kept:,} unpriced fire(s) kept theirs'
        )
    if missing:
        line = (
            f'[enrich] skipped (archive missing, fires left unenriched): '
            f'{format_dates(missing)}'
        )
        print(line)
        print(line, file=sys.stderr)
    if not_landed:
        line = (
            f'[enrich] skipped (not landed in R2, fires left unenriched): '
            f'{format_dates(not_landed)}'
        )
        print(line)
        print(line, file=sys.stderr)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        '--date',
        help=(
            'YYYY-MM-DD; defaults to the newest day in the source: the '
            'latest parquet in --parquet-dir, or the newest landed day '
            'with --r2'
        ),
    )
    parser.add_argument(
        '--all-unenriched',
        action='store_true',
        help=(
            'Enumerate every date with outcome work for --select (pending, '
            'the default: enriched_at IS NULL) and process each; with --r2, '
            'only the dates the lake holds (the rest are listed at the '
            'end). Overrides --date. The ticker-quality refit still runs '
            'once at the end (it is global, not per-date). Used by '
            "`make enrich` so post-nightly manual backfills don't get "
            'stranded with enriched_at NULL.'
        ),
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument(
        '--parquet-dir',
        type=existing_dir,
        help=(
            'Directory of day parquets: the Bot-EOD archive for '
            '--parquet-format trades, the Full Tape archive for fulltape.'
        ),
    )
    source.add_argument(
        '--r2',
        action='store_true',
        help=(
            'Read the Full Tape from the R2 lake (R2_ENDPOINT_URL, '
            'R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_FULLTAPE), '
            'one day at a time through a temp directory.'
        ),
    )
    parser.add_argument(
        '--parquet-format',
        choices=sorted(PARQUET_FORMATS.keys()),
        default=None,
        help=(
            'Parquet schema and filename suffix for --parquet-dir (default '
            'trades). --r2 is always fulltape.'
        ),
    )
    parser.add_argument(
        '--select',
        choices=['pending', 'empty', 'all'],
        default='pending',
        help=(
            'Which fires the outcome pass works on: pending = '
            'enriched_at IS NULL (default); empty = marked enriched with no '
            'outcome and no tag; all = every fire the source may still '
            'write (Full Tape: every fire it has not examined at this '
            'version, whatever another writer left; Bot-EOD: fires nobody '
            'has filled). The flow-inversion pass keeps its own work set.'
        ),
    )
    parser.add_argument(
        '--dry-run',
        action='store_true',
        help=(
            'Compute and report what would be written; write nothing (the '
            'ticker-quality refit is skipped too).'
        ),
    )
    args = parser.parse_args(argv)
    if args.r2:
        if args.parquet_format not in (None, 'fulltape'):
            parser.error(
                f'--parquet-format {args.parquet_format} cannot be used '
                'with --r2: the R2 lake holds Full Tape days only'
            )
        args.parquet_format = 'fulltape'
    elif args.parquet_format is None:
        args.parquet_format = 'trades'
    return args


@contextmanager
def r2_reader():
    """A TapeReader on a fresh temp directory, for the length of the run.

    Leaving the block, however it ends, closes the reader (which deletes every
    day it cached) and removes the directory. A TapeReadError from from_env or
    from anything inside the block ends the run with a non-zero exit; its
    message holds a key, a count or a variable name, never a value. Imported
    here, so importing this module never loads boto3.
    """
    from _tape_reader import TapeReader, TapeReadError

    cache_dir = Path(tempfile.mkdtemp(prefix='enrich-'))
    reader = None
    try:
        reader = TapeReader.from_env(cache_dir)
        yield reader
    except TapeReadError as exc:
        sys.exit(f'[enrich] R2 tape read failed: {exc}')
    finally:
        try:
            if reader is not None:
                reader.close()
        finally:
            shutil.rmtree(cache_dir, ignore_errors=True)


def landed_dates(reader) -> set[str]:
    """The days the lake holds, as YYYY-MM-DD."""
    return {day.isoformat() for day in reader.landed_days()}


def newest_landed_day(landed: set[str]) -> str:
    if not landed:
        sys.exit('[enrich] No landed Full Tape days in R2')
    return max(landed)


def enrich_day(conn, target_date: str, args: argparse.Namespace, reader) -> DayResult:
    """One date. With --r2 its tape is fetched into the reader's cache first
    and released afterwards, so one day is on disk at a time."""
    if reader is None:
        return enrich_one_date(conn, target_date, args.select, args.dry_run)
    day = DateType.fromisoformat(target_date)
    # No object (None) leaves no file, so enrich_one_date takes its
    # missing-archive skip: the day is named, counted and left alone.
    reader.fetch_day(day)
    try:
        return enrich_one_date(conn, target_date, args.select, args.dry_run)
    finally:
        reader.release(day)


def run(args: argparse.Namespace, db_url: str, reader) -> None:
    """The date loop, the refit and the summary. `reader` is None for
    --parquet-dir."""
    conn = connect_with_retry(db_url)
    results: dict[str, DayResult] = {}
    not_landed: list[str] = []
    try:
        if args.all_unenriched:
            dates = list_work_dates(conn, args.select)
            if reader is not None:
                landed = landed_dates(reader)
                not_landed = [d for d in dates if d not in landed]
                dates = [d for d in dates if d in landed]
            if not dates:
                # Nothing to process: fall through to the global refit so the
                # caller (make enrich) still gets a stats refresh.
                if reader is not None:
                    latest_date = newest_landed_day(landed)
                    where = f'latest landed day: {latest_date}'
                else:
                    latest_date = detect_latest_date()
                    where = f'latest parquet: {latest_date}'
                what = 'landed dates pending' if not_landed else 'dates pending'
                print(f'[enrich] --all-unenriched: 0 {what} ({where})')
            else:
                print(
                    f'[enrich] --all-unenriched: {len(dates)} dates to process'
                )
                latest_date = dates[-1]
        else:
            if args.date:
                latest_date = args.date
            elif reader is not None:
                latest_date = newest_landed_day(landed_dates(reader))
            else:
                latest_date = detect_latest_date()
            # Validate format.
            DateType.fromisoformat(latest_date)
            print(f'[enrich] target date: {latest_date}')
            dates = [latest_date]

        try:
            for d in dates:
                results[d] = enrich_day(conn, d, args, reader)
        except BaseException:
            # The days already done are committed: summarize them before the
            # run ends, as it ends (a failed read, a database error, Ctrl-C).
            # The refit is skipped; it runs only after a whole run.
            print(
                f'[enrich] stopped after {len(results)} of {len(dates)} '
                'day(s); summary of the days done:'
            )
            print_run_summary(results, args.dry_run, not_landed)
            raise

        # Third pass — per-ticker inversion-quality refit (Phase 2 of the
        # inversion-quality filter). Runs against whatever is in
        # lottery_finder_fires regardless of whether today's main pass ran.
        # Stamp the sim CSV with the most recent date we touched. A dry run
        # writes nothing, and the refit writes that CSV.
        if args.dry_run:
            print(
                '[enrich] dry run: skipping the ticker-quality refit '
                '(it writes a simulation CSV)'
            )
        else:
            sim_csv = Path(f'docs/tmp/lottery-quality-sim-{latest_date}.csv')
            refit_ticker_inversion_stats(conn, sim_csv_path=sim_csv)
        print_run_summary(results, args.dry_run, not_landed)

    finally:
        conn.close()


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)

    load_env()

    db_url = os.environ.get('DATABASE_URL_UNPOOLED') or os.environ.get(
        'DATABASE_URL'
    )
    if not db_url:
        sys.exit('DATABASE_URL_UNPOOLED / DATABASE_URL not set')

    if not args.r2:
        configure_archive(args.parquet_dir, args.parquet_format)
        run(args, db_url, None)
        return
    # load_env came first: the R2_* values are normally in .env.local.
    with r2_reader() as reader:
        configure_archive(reader.cache_dir, args.parquet_format)
        run(args, db_url, reader)


if __name__ == '__main__':
    main()
