"""Phase 3 of the credit-spread backtest, part 2: marks, MAE, the 2x stop, H3.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Marks for MAE and the stop", "MAE", "Comparison exits", "The H3 management
rule"), with the Task 3b rulings folded into the rules below. simulate.py builds
the rows; this module follows each traded spread minute by minute after its
entry, and prices every minute through pricing.py's close (`close_legs`, which
aligns each leg with `align` and clips with `clip_debit`), the same one the
14:30 exit uses. Of this package's modules it imports pricing.py only, never
simulate.py, so the two never import each other.

  Minutes     each minute m with entry < m <= 14:30. S_m is the last spot print
              before m:00 (NaN when there is none).
  Leg quote   at m, the leg's latest usable raw quote before m:00 (a 0/0 or
              crossed quote is passed over, as at the 14:30 exit), found for every
              minute with one searchsorted per leg (`last_before`). Its age is the
              minutes since that trade.
  Mark        a spread is marked at m when both legs have a quote at most 5
              minutes old; the mark is the close it would get there, each leg
              aligned to S_m, the mid debit clipped to [0, 10]. A condor is marked
              only when all four legs are fresh, and its debit is the sum of its
              sides clipped again. Mark P&L = (mid entry credit - mark debit) x
              100, gross, no fees. Every unmarked minute is counted.
  MAE         the lowest mark P&L over the row's own minutes, from its entry to
              its exit, with the row's own gross mid P&L as the last point, so it
              is never above that P&L. After one side of a condor has closed, the
              condor's mark is that side's close plus the open side's mark, and
              only the open side needs fresh legs.
  stop_2x     each spread on its own, each side of a condor included, closes at
              the first marked minute whose mid debit is >= 2 x its aligned mid
              entry credit, at that minute's close, mid and natural. Otherwise it
              closes at 14:30 as hold_1430 does.
  H3          the firing time t is the earlier of 11:00 when R fires and
              `i_known_at` when I breaks (`h3_fire`). On a firing day a put spread
              entered before t closes at t on each leg's latest usable quote before
              t:00, however old (a leg over 5 minutes old is counted as stale, as
              at 14:30); a put entry at or after t is skipped.

A traded spread's legs always have a usable quote before every minute after its
entry, because both entry quotes were usable and came before it. t is at most
12:31 (I breaks in 10:00-12:30, R at 11:00), so it falls before the 14:30 exit;
`h3_fire` rejects an `i_known_at` that is not an "HH:MM" minute by then.
"""

from __future__ import annotations

import re
from bisect import bisect_right
from dataclasses import dataclass

import numpy as np
import pandas as pd

from src.spread_regime.pricing import (
    CONTRACT,
    EXIT_CLOCK,
    MINUTE,
    NAN,
    POINT_DOLLARS,
    STALE_MINUTES,
    Close,
    Leg,
    Side,
    clip_debit,
    close_legs,
    is_usable,
)

STOP_2X = "stop_2x"
H3_MANAGED = "h3_managed"
H3_SKIP = "h3_skip"

STOP_MULTIPLE = 2.0  # the stop: a mid debit of 2 x the mid entry credit
R_KNOWN_AT = "11:00"  # R reads the five candles before 11:00

# A zero-padded "HH:MM" in ASCII digits ([0-9], since \d also matches other
# scripts' digits). The hour needs no range here: `_known_at` also bounds the
# value at 14:30, and as zero-padded strings compare in clock order.
_HHMM = re.compile(r"[0-9]{2}:[0-5][0-9]")


# ── The H3 firing time ──────────────────────────────────────────────────────


@dataclass(frozen=True)
class Fire:
    """When H3 fires on a day, and which reading set that time."""

    clock: str  # t, "HH:MM"
    reason: str  # "R", "I", or "R+I" when both give the same t


def h3_fire(day: str, r_fires, i_known_at) -> Fire | None:
    """`day`'s H3 firing time from its day_features readings; None when neither fires.

    R gives 11:00 when `r_fires` is True. A missing R (NA, or None as `to_dict`
    hands it over) gives nothing: R simply does not fire that day. I gives
    `i_known_at` ("HH:MM") when that is not null. t is the earlier of the two.

    Raises ValueError, naming `day` and the value, when `i_known_at` is not a
    zero-padded "HH:MM" minute at or before 14:30. H3 closes the open put spreads
    at t on their path minutes, which run "HH:MM" through 14:30, so any other
    value has no minute to close at.
    """
    found = []
    if not pd.isna(r_fires) and bool(r_fires):
        found.append(("R", R_KNOWN_AT))
    if not pd.isna(i_known_at):
        found.append(("I", _known_at(day, i_known_at)))
    if not found:
        return None
    clock = min(known for _, known in found)
    return Fire(clock, "+".join(name for name, known in found if known == clock))


def _known_at(day: str, value) -> str:
    """`value` when it is an "HH:MM" minute at or before 14:30, else ValueError."""
    if isinstance(value, str) and _HHMM.fullmatch(value) and value <= EXIT_CLOCK:
        return value
    raise ValueError(
        f"{day}: i_known_at {value!r} is not an HH:MM minute at or before "
        f"{EXIT_CLOCK}, the last minute a spread is open"
    )


# ── Quotes before each minute ───────────────────────────────────────────────


def last_before(times: np.ndarray, minutes: np.ndarray) -> np.ndarray:
    """For each minute, the position of the last of `times` strictly before it, or
    -1 when there is none. `times` is sorted."""
    return np.searchsorted(times, minutes, side="left") - 1


def _pick(values: np.ndarray, at: np.ndarray) -> np.ndarray:
    """`values[at]`, with NaN where `at` is -1 (nothing before the minute)."""
    return np.concatenate([[NAN], values.astype("float64")])[at + 1]


@dataclass(frozen=True)
class Grid:
    """The day's mark minutes and the spot before each."""

    at: np.ndarray  # datetime64[us]: the minute after the first entry, to 14:30
    clock: list[str]  # each minute as "HH:MM"
    spot: list[float]  # S_m: the last spot print before m:00; NaN when none


def minute_grid(
    spots: pd.DataFrame, first_entry: pd.Timestamp, exit_at: pd.Timestamp
) -> Grid:
    """Every minute after `first_entry` through `exit_at`, with S_m.

    `spots` is `features.spot_rows` of the day, in time order.
    """
    minutes = pd.date_range(first_entry + pd.Timedelta(minutes=1), exit_at, freq="min")
    at = minutes.to_numpy().astype("datetime64[us]")
    printed = last_before(spots["ct_ts"].to_numpy().astype("datetime64[us]"), at)
    spot = _pick(spots["underlying_price"].to_numpy(), printed)
    return Grid(at, list(minutes.strftime("%H:%M")), spot.tolist())


@dataclass(frozen=True)
class LegPath:
    """A leg's latest usable quote before each minute of a path (NaN when none)."""

    strike: float
    bid: list[float]
    ask: list[float]
    age: list[float]
    delta_q: list[float]
    spot_q: list[float]
    fresh: np.ndarray  # bool: a quote at most 5 minutes old

    def leg(self, i: int) -> Leg:
        return Leg(
            self.strike,
            self.bid[i],
            self.ask[i],
            self.age[i],
            self.delta_q[i],
            self.spot_q[i],
        )


@dataclass(frozen=True)
class Quotes:
    """The day's usable 0DTE quotes, by contract, in time order."""

    rows: dict[tuple[str, float], np.ndarray]  # contract -> positions below
    times: np.ndarray  # datetime64[us]
    bid: np.ndarray
    ask: np.ndarray
    delta_q: np.ndarray
    spot_q: np.ndarray

    def leg_path(self, kind: str, strike: float, minutes: np.ndarray) -> LegPath:
        """The leg's latest usable quote before each of `minutes`.

        Raises KeyError for a contract with no usable quote all day, which a
        traded leg always has.
        """
        rows = self.rows[(kind, strike)]
        before = last_before(self.times[rows], minutes)
        positions = np.concatenate([[-1], rows])[before + 1]  # -1: no quote yet

        def take(values: np.ndarray) -> np.ndarray:
            return np.where(positions >= 0, values[positions], NAN)

        quoted = self.times[np.maximum(positions, 0)]
        age = np.where(positions >= 0, (minutes - quoted) / MINUTE, NAN)
        return LegPath(
            strike,
            take(self.bid).tolist(),
            take(self.ask).tolist(),
            age.tolist(),
            take(self.delta_q).tolist(),
            take(self.spot_q).tolist(),
            age <= STALE_MINUTES,  # NaN (no quote) is not fresh
        )


def usable_quotes(trades: pd.DataFrame) -> Quotes:
    """`Quotes` from `simulate.quote_context`'s frame of the day's 0DTE trades."""
    good = trades.loc[is_usable(trades["nbbo_bid"], trades["nbbo_ask"])]
    return Quotes(
        good.groupby(CONTRACT, sort=False).indices,
        good["ct_ts"].to_numpy().astype("datetime64[us]"),
        good["nbbo_bid"].to_numpy(),
        good["nbbo_ask"].to_numpy(),
        good["d_q"].to_numpy(),
        good["s_q"].to_numpy(),
    )


# ── One spread's minutes ────────────────────────────────────────────────────


@dataclass(frozen=True)
class SidePath:
    """One traded spread's minutes after its entry, through 14:30."""

    credit_mid: float  # its aligned mid entry credit
    clock: list[str]
    spot: list[float]  # S_m
    short: LegPath
    long: LegPath
    marks: list[Close | None]  # the close at each marked minute; None unmarked

    def close_at(self, i: int) -> Close:
        """The close at path minute `i` on the legs' latest usable quotes, however
        old; a leg over 5 minutes old is counted in `stale_legs`."""
        return close_legs(self.short.leg(i), self.long.leg(i), self.spot[i])


def side_path(quotes: Quotes, side: Side, grid: Grid, entry: str) -> SidePath:
    """A traded side's marks from its entry ("HH:MM") to 14:30."""
    start = bisect_right(grid.clock, entry)
    minutes = grid.at[start:]
    short = quotes.leg_path(side.kind, side.short_strike, minutes)
    long = quotes.leg_path(side.kind, side.long_strike, minutes)
    spot = grid.spot[start:]
    marked = short.fresh & long.fresh
    marks = [
        close_legs(short.leg(i), long.leg(i), spot[i]) if marked[i] else None
        for i in range(len(minutes))
    ]
    return SidePath(side.credit_mid, grid.clock[start:], spot, short, long, marks)


# ── Exits ───────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Exit:
    """Where one spread of a row closes: the path minute, and the close there."""

    end: int  # the path minute it closes at; it is marked through this minute
    clock: str  # that minute, "HH:MM"
    close: Close
    stopped: bool = False


def hold_exit(path: SidePath, held: Close) -> Exit:
    """The 14:30 exit: `held` is the spread's close in simulate's exit book."""
    end = len(path.clock) - 1
    return Exit(end, path.clock[end], held)


def stop_exit(path: SidePath, held: Close) -> Exit:
    """The 2x stop: the first marked minute whose mid debit is >= 2 x the mid
    entry credit, closed at that minute's mark; otherwise the 14:30 exit."""
    trigger = STOP_MULTIPLE * path.credit_mid
    for i, mark in enumerate(path.marks):
        if mark is not None and mark.debit_mid >= trigger:
            return Exit(i, path.clock[i], mark, stopped=True)
    return hold_exit(path, held)


def h3_skips(entry: str, fire: Fire) -> bool:
    """Whether H3 skips a put entry: one at or after the firing time."""
    return entry >= fire.clock


def h3_exit(path: SidePath, fire: Fire) -> Exit:
    """The H3 close at t of a put spread entered before t."""
    end = path.clock.index(fire.clock)
    return Exit(end, fire.clock, path.close_at(end))


# ── A row's marks and its MAE ───────────────────────────────────────────────


@dataclass(frozen=True)
class Marks:
    """A row's marks over its own minutes (the trades.parquet columns)."""

    mae_mid: float
    marked_minutes: int
    unmarked_minutes: int
    mark_unshifted_legs: int  # leg marks align could not shift, over marked minutes


def path_marks(
    paths: list[SidePath], exits: list[Exit], credit_mid: float, exit_gross: float
) -> Marks:
    """The marks of a row whose spreads (`paths`, one per side) close at `exits`,
    and its MAE, with `exit_gross` (the row's gross mid P&L) as the last point.

    A minute up to a side's exit takes that side's mark; after it, its close. While
    no side has closed the sum is clipped again (a condor's total). The minute is
    unmarked when any open side is unmarked.
    """
    lowest = exit_gross
    marked = unshifted = 0
    last = max(done.end for done in exits)
    for i in range(last + 1):
        debit, whole, shifts = 0.0, True, 0
        for path, done in zip(paths, exits):
            if i > done.end:
                debit += done.close.debit_mid
                whole = False
                continue
            mark = path.marks[i]
            if mark is None:
                break
            debit += mark.debit_mid
            shifts += mark.unshifted_legs
        else:
            if whole:
                debit = clip_debit(debit)[0]
            lowest = min(lowest, (credit_mid - debit) * POINT_DOLLARS)
            marked += 1
            unshifted += shifts
    return Marks(lowest, marked, last + 1 - marked, unshifted)
