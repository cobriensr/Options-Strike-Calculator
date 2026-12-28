"""Price a Lottery Finder fire for the volume-gate study: enter at the ask,
exit by a trail plus a stop.

Pure numpy, no I/O. Every function reads one chain-day's arrays, sorted by
time and already filtered to kept prints (not canceled, price > 0):

    t_ms   int64 epoch ms
    price  float64 print price
    ask    float64 the print's NBBO ask at the time, NaN when null

The exit is `stop_check.exit_r(series, entry, stop=True, trail=True)` from the
11-06 payoff study (docs/tmp/multileg-gap/stop_check.py): the trail arms once
the running max return is +30%, then exits when the return falls 10 points
below that max; a return of -30% or worse exits at once. A gap through either
counts at the print's real price. The path runs from the entry print, included,
through the last print at or before 16:15 ET, so a wide spread can stop a fire
on its entry print.

An unpriced fire (no print, no timely entry, no ask) carries its status and
every other field None.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date, datetime
from typing import Literal
from zoneinfo import ZoneInfo

import numpy as np

STOP_PCT = -30.0
TRAIL_ARM_PCT = 30.0
TRAIL_GIVEBACK_PTS = 10.0
# The scan result is known at its scanEnd; the entry waits this long after it.
KNOWN_AT_DELAY_MS = 5_000
# A fire with no print within this long after its known-at time is unpriced.
ENTRY_WAIT_CAP_MS = 300_000

_ET = ZoneInfo("America/New_York")

Status = Literal["priced", "no_print", "no_timely_entry", "no_ask"]


@dataclass(frozen=True)
class ExitResult:
    ret_pct: float
    exit_offset: int
    stopped: bool
    peak_pct: float


@dataclass(frozen=True)
class Priced:
    status: Status
    entry_idx: int | None
    entry_ms: int | None
    entry_ask: float | None
    delay_ms: int | None
    ret_pct: float | None
    stopped: bool | None
    stopped_on_entry: bool | None
    peak_pct: float | None


def _unpriced(status: Status) -> Priced:
    return Priced(
        status=status,
        entry_idx=None,
        entry_ms=None,
        entry_ask=None,
        delay_ms=None,
        ret_pct=None,
        stopped=None,
        stopped_on_entry=None,
        peak_pct=None,
    )


def _usable_ask(ask: float) -> bool:
    """True for a positive, finite ask; NaN, zero, negative and infinite fail."""
    return 0.0 < ask < math.inf


def exit_return(prices: np.ndarray, entry_ask: float) -> ExitResult:
    """The exit of one path entered at `entry_ask`.

    `prices` starts with the entry print. `ret_pct` is the return at the exit
    print, `exit_offset` its position in `prices`, `stopped` whether the stop
    (not the trail) ended it, and `peak_pct` the best return over the whole
    path, past the exit too.
    """
    path = np.asarray(prices, dtype=np.float64)
    if path.size == 0:
        raise ValueError("empty path")
    if not _usable_ask(entry_ask):
        raise ValueError("entry ask must be positive and finite")
    ret = (path - entry_ask) / entry_ask * 100.0
    runmax = np.maximum.accumulate(ret)
    hit = ((runmax >= TRAIL_ARM_PCT) & (ret <= runmax - TRAIL_GIVEBACK_PTS)) | (
        ret <= STOP_PCT
    )
    exit_offset = int(hit.argmax()) if hit.any() else len(ret) - 1
    stopped = bool(
        ret[exit_offset] <= STOP_PCT and not runmax[exit_offset] >= TRAIL_ARM_PCT
    )
    return ExitResult(
        ret_pct=float(ret[exit_offset]),
        exit_offset=exit_offset,
        stopped=stopped,
        peak_pct=float(runmax[-1]),
    )


def path_end_ms(day: date) -> int:
    """16:15 America/New_York on `day`, as epoch ms. Half days end at 16:15 too."""
    end = datetime(day.year, day.month, day.day, 16, 15, tzinfo=_ET)
    return int(end.timestamp()) * 1000


def _price_entry(
    t_ms: np.ndarray,
    price: np.ndarray,
    ask: np.ndarray,
    idx: int,
    end_ms: int,
    delay_ms: int | None,
) -> Priced:
    """Price the entry at `idx`, which exists: the checks from the path end on."""
    entry_ms = int(t_ms[idx])
    if entry_ms > end_ms:
        return _unpriced("no_print")
    entry_ask = float(ask[idx])
    if not _usable_ask(entry_ask):
        return _unpriced("no_ask")
    # One past the last print at or before the path end; entry_ms <= end_ms,
    # so this is past idx.
    stop = int(np.searchsorted(t_ms, end_ms, side="right"))
    res = exit_return(price[idx:stop], entry_ask)
    return Priced(
        status="priced",
        entry_idx=idx,
        entry_ms=entry_ms,
        entry_ask=entry_ask,
        delay_ms=delay_ms,
        ret_pct=res.ret_pct,
        stopped=res.stopped,
        stopped_on_entry=res.stopped and res.exit_offset == 0,
        peak_pct=res.peak_pct,
    )


def price_at_index(
    t_ms: np.ndarray, price: np.ndarray, ask: np.ndarray, idx: int, end_ms: int
) -> Priced:
    """The detector entry: the print at `idx`, at its own ask, with no wait cap.

    `idx` past the last print (the trigger was the day's last print) is
    `no_print`. `delay_ms` is None: there is no known-at time.
    """
    idx = int(idx)  # a numpy integer would leak into the result
    if idx < 0:
        raise ValueError("entry index must not be negative")
    if idx >= len(t_ms):
        return _unpriced("no_print")
    return _price_entry(t_ms, price, ask, idx, end_ms, None)


def price_known_at(
    t_ms: np.ndarray, price: np.ndarray, ask: np.ndarray, known_ms: int, end_ms: int
) -> Priced:
    """The known-at entry: the first print at or after `known_ms`, at its ask.

    Checked in this order: no print at or after `known_ms` is `no_print`; an
    entry more than `ENTRY_WAIT_CAP_MS` after it is `no_timely_entry`; an
    entry after `end_ms` is `no_print`; a NaN, non-positive or infinite ask is
    `no_ask`.
    `delay_ms` is the entry time minus `known_ms`.
    """
    idx = int(np.searchsorted(t_ms, known_ms, side="left"))
    if idx >= len(t_ms):
        return _unpriced("no_print")
    delay_ms = int(t_ms[idx]) - int(known_ms)  # plain ints: json.dumps-safe
    if delay_ms > ENTRY_WAIT_CAP_MS:
        return _unpriced("no_timely_entry")
    return _price_entry(t_ms, price, ask, idx, end_ms, delay_ms)
