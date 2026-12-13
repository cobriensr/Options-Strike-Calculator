"""Phase 3 of the credit-spread backtest: the pricing its two modules share.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Spot alignment" under Quotes, and "Fills and P&L"). simulate.py (the entries,
the 14:30 exit, the rows and the summary) and manage.py (the per-minute marks,
the 2x stop and the H3 close) both price here, so every leg is aligned by one
function and every close is clipped by one. Neither module imports the other's
internals: simulate imports manage and this module, manage imports this one.

  Leg         a leg's raw quote, its age, and the inputs that align it (d, s_q).
  Alignment   `align` moves bid and ask by d x (S_m - s_q), each floored at 0; a
              leg with no S_m, s_q or d, or a NaN bid or ask, is not shifted.
  Side        one side's entry: the strikes found, the legs, the legs aligned to
              the entry spot, and the reason it skips (None when it trades).
  Close       `close_legs` buys a spread back on two raw quotes aligned to one
              spot: debit mid = mid(short) - mid(long), natural = ask(short) -
              bid(long), each clipped to [0, WIDTH] by `clip_debit`.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import pandas as pd

NAN = float("nan")

# ── Shared constants (spec "Thresholds and constants") ──────────────────────

EXIT_CLOCK = "14:30"  # the hold_1430 exit, and the last mark minute
WIDTH = 10.0  # points
STALE_MINUTES = 5.0  # a quote or delta older than this is stale
POINT_DOLLARS = 100.0
LARGE_SHIFT_POINTS = 0.5  # an alignment shift above this is counted (diagnostic)

CONTRACT = ["option_type", "strike"]  # a contract's key in the tape and the books
MINUTE = np.timedelta64(1, "m")


def is_usable(bid, ask):
    """Whether a quote can be priced: ask > 0 and bid <= ask (NaN is not usable)."""
    return (ask > 0) & (bid <= ask)


# ── Legs and alignment ──────────────────────────────────────────────────────


@dataclass(frozen=True)
class Leg:
    """A leg's raw quote, its age, and the inputs that align it to a spot."""

    strike: float
    bid: float
    ask: float
    age: float
    delta_q: float  # d: the quote trade's delta, or its contract's last before it
    spot_q: float  # s_q: the quote trade's spot, or the last print before it

    @classmethod
    def from_row(cls, strike: float, quote: pd.Series) -> Leg:
        return cls(
            strike,
            float(quote["bid"]),
            float(quote["ask"]),
            float(quote["age"]),
            float(quote["d_q"]),
            float(quote["s_q"]),
        )

    @classmethod
    def from_book(cls, book: pd.DataFrame, kind: str, strike: float) -> Leg:
        """The leg's row of a book. Raises KeyError when the book has none."""
        return cls.from_row(strike, book.loc[(kind, strike)])

    @property
    def mid(self) -> float:
        return (self.bid + self.ask) / 2

    @property
    def stale(self) -> bool:
        return self.age > STALE_MINUTES

    @property
    def usable(self) -> bool:
        return bool(is_usable(self.bid, self.ask))


@dataclass(frozen=True)
class Aligned:
    """A leg's quote moved to one spot."""

    bid: float
    ask: float
    shift: float  # d x (S_m - s_q), before the floor; 0 when not shifted
    shifted: bool

    @property
    def mid(self) -> float:
        return (self.bid + self.ask) / 2


def align(leg: Leg, spot: float) -> Aligned:
    """The leg's quote moved to `spot` (S_m) by its own delta, each side floored at 0.

    Spec "Spot alignment": bid and ask both move by d x (S_m - s_q). With no S_m,
    no s_q or no d, or a NaN bid or ask, the quote is returned as it is, with
    `shifted` False (flooring would turn a NaN side into a real 0, since
    max(0.0, nan) is 0.0). Stale and unusable are judged on the raw quote, never
    on this one. Every priced leg goes through here: the entry credits, and
    through `close_legs` the 14:30 exit, the marks, the stop fill and the H3 close.
    """
    inputs = (spot, leg.spot_q, leg.delta_q, leg.bid, leg.ask)
    if any(math.isnan(value) for value in inputs):
        return Aligned(leg.bid, leg.ask, 0.0, False)
    shift = leg.delta_q * (spot - leg.spot_q)
    return Aligned(max(0.0, leg.bid + shift), max(0.0, leg.ask + shift), shift, True)


def _unshifted(quotes: tuple[Aligned, ...]) -> int:
    return sum(not quote.shifted for quote in quotes)


def _large_shifts(quotes: tuple[Aligned, ...]) -> int:
    return sum(abs(quote.shift) > LARGE_SHIFT_POINTS for quote in quotes)


# ── A side's entry ──────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Side:
    """One side's entry: the strikes found, the legs' quotes and why it skips.

    `short_px` / `long_px` are the legs aligned to the entry spot.
    """

    kind: str
    reason: str | None
    short_strike: float = NAN
    long_strike: float = NAN
    short_delta: float = NAN
    short: Leg | None = None
    long: Leg | None = None
    short_px: Aligned | None = None
    long_px: Aligned | None = None
    old_delta_drops: int = 0

    def _legs_px(self) -> tuple[Aligned, Aligned] | None:
        if self.short_px is None or self.long_px is None:
            return None
        return self.short_px, self.long_px

    @property
    def credit_mid(self) -> float:
        priced = self._legs_px()
        return NAN if priced is None else priced[0].mid - priced[1].mid

    @property
    def credit_nat(self) -> float:
        priced = self._legs_px()
        return NAN if priced is None else priced[0].bid - priced[1].ask

    @property
    def credit_mid_unaligned(self) -> float:
        if self.short is None or self.long is None:
            return NAN
        return self.short.mid - self.long.mid

    @property
    def unshifted_legs(self) -> int:
        priced = self._legs_px()
        return 0 if priced is None else _unshifted(priced)

    @property
    def large_shift_legs(self) -> int:
        priced = self._legs_px()
        return 0 if priced is None else _large_shifts(priced)


# ── Closes ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Close:
    """One spread's close: the clipped debits and what the exit quotes looked like."""

    debit_mid: float
    debit_nat: float
    clipped_mid: bool
    clipped_nat: bool
    stale_legs: int = 0
    short_age: float = NAN
    long_age: float = NAN
    debit_mid_unaligned: float = NAN
    unshifted_legs: int = 0
    large_shift_legs: int = 0


def clip_debit(debit: float) -> tuple[float, bool]:
    """The debit clipped to [0, WIDTH], and whether clipping changed it."""
    value = min(max(debit, 0.0), WIDTH)
    return value, value != debit


def close_legs(short: Leg, long: Leg, spot: float) -> Close:
    """Buy a spread back on these two raw quotes, each aligned to `spot`.

    Debit mid: mid(short) - mid(long); natural: ask(short) - bid(long); each
    clipped to [0, WIDTH]. A leg over 5 minutes old is counted in `stale_legs`.
    The 14:30 exit, and manage.py's marks, stop fill and H3 close, all close here.
    """
    moved = (align(short, spot), align(long, spot))
    debit_mid, clipped_mid = clip_debit(moved[0].mid - moved[1].mid)
    debit_nat, clipped_nat = clip_debit(moved[0].ask - moved[1].bid)
    return Close(
        debit_mid,
        debit_nat,
        clipped_mid,
        clipped_nat,
        stale_legs=sum(leg.stale for leg in (short, long)),
        short_age=short.age,
        long_age=long.age,
        debit_mid_unaligned=clip_debit(short.mid - long.mid)[0],
        unshifted_legs=_unshifted(moved),
        large_shift_legs=_large_shifts(moved),
    )
