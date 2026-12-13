"""Phase 3 of the credit-spread backtest: price the morning spreads.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Definitions" and "Phase 3: spread simulation"). The Task 3a and 3b rulings that
settle the spec's gaps are folded into the rules below and into manage.py, which
holds the per-minute marks, MAE, the 2x stop and the H3 rule.

Input: Phase 1's extracts (`<data-dir>/spxw/YYYY-MM-DD.parquet`) for the days
marked `ok` in `<data-dir>/manifest.csv`, and Phase 2's `day_features.parquet`
(`early_close`, `close_ct`, `settle_s`, and `r_fires` / `i_known_at` for H3).
Output: `<data-dir>/trades.parquet`, one row per (date, entry, structure,
exit_policy), columns in `TRADE_COLUMNS`.

Run from `ml/`:

    .venv/Scripts/python -m src.spread_regime.simulate run
    .venv/Scripts/python -m src.spread_regime.simulate run --data-dir <dir>

It reads local files only, one day at a time, in one process.

All times are CT wall clock (`ct_ts`). "Before m" means `ct_ts` < m:00, so a
trade at exactly 10:00:00 is not before 10:00.

  Spot        the last spot print before the minute (`features.spot_rows`: not
              canceled, underlying_price > 0, any expiry). None: `no_spot`.
  Quote       a contract's `nbbo_bid` / `nbbo_ask` on its last 0DTE, non-canceled
              trade before the minute; its age is the minutes since that trade.
              Stale when the age is over 5 minutes; unusable when ask <= 0 or
              bid > ask (or either is missing).
  Delta       the last non-null `delta` on those trades before the minute, with
              its own age.
  Alignment   every price used at minute m is moved to S_m, the minute's spot
              (`align`, spec "Spot alignment"). For the quote's trade q, bid and
              ask each move by d x (S_m - s_q) and are floored at 0. s_q is q's
              underlying_price when > 0, else the last spot print at or before
              q; d is q's delta, else the contract's last non-null delta at or
              before q. With no S_m, s_q or d the leg is not shifted, and counted
              (`entry_unshifted_legs`, `exit_unshifted_legs`); a shift over 0.5
              points is counted too (`*_large_shift_legs`). Stale, unusable and
              the strike choice use the raw quote and the raw delta.
  Short       among the strikes below spot (puts) or above it (calls) whose
              quote is neither stale nor unusable and whose delta is at most 5
              minutes old, the one whose delta is closest to -0.10 / +0.10. An
              exact tie (to 12 decimals, so float noise cannot break it) goes to
              the strike farther from spot. Strikes dropped only for an old delta
              are counted (`put_old_delta_drops`, `call_old_delta_drops`).
  Wing        exactly 10 points farther out: short - 10 (puts), short + 10 (calls).
  Skips       first match wins: no_spot, no_short, no_wing_quote, stale_leg,
              unusable_quote, credit_le_0 (aligned mid credit <= 0). A condor
              takes the earliest reason of its two sides, named for the side
              (`put:stale_leg`); on the same reason the put side is named. The
              settlement row of a traded entry with no settlement spot is skipped
              as `no_settlement`.
  Credit      on the aligned quotes: mid: mid(short) - mid(long); natural:
              bid(short) - ask(long).
  hold_1430   each leg closes on its latest usable raw quote before 14:30:00,
              however old, aligned to the spot before 14:30; a leg over 5 minutes
              old is counted in `exit_stale_legs`. Debit mid: mid(short) -
              mid(long); natural: ask(short) - bid(long). Each spread's debit is
              clipped to [0, 10] under each pricing and flagged; a condor's total
              is clipped to [0, 10] again, and flagged when either clip bites.
  Unaligned   `credit_mid_unaligned`, `debit_mid_unaligned` and
              `pnl_net_mid_unaligned`: the same mid prices with no alignment, on
              traded hold_1430 rows only (NaN elsewhere). A sensitivity column.
  settlement  the intrinsic value at S = `settle_s` (put: max(0, Ks - S) -
              max(0, Kl - S); call: max(0, S - Ks) - max(0, S - Kl)); a condor
              is the sum of both. No exit fee, and no alignment.
  Fees        $1.30 a contract each time it is opened or closed: a spread pays
              4 contracts held to 14:30 ($5.20) and 2 to settlement ($2.60); a
              condor twice that.
  P&L         gross = (credit - debit) x 100; net = gross - fees; max risk =
              1,000 - credit x 100 in the same pricing; % of risk = net / max
              risk x 100 (NaN when max risk is not positive).

A skipped row keeps what the search found before the skip: spot, strikes, the
short's delta, quote ages, the entry shift counts, and real credit values
wherever both quotes exist (a `credit_le_0` skip, for one). Its P&L, fees and %
of risk are 0, so a day's P&L is a plain sum over its rows, but a consumer that
averages credits or anything else must filter on `skipped` first.

Days: only manifest `ok` days, minus early-close days (11-27 closes before the
14:30 exit). Each skipped day is logged with its reason and gets no rows. The
IS/OOS split belongs to Phase 4.

  stop_2x     each spread (each side of a condor too) closes at the first marked
              minute whose mid debit is >= 2 x its mid entry credit, else as
              hold_1430. Fees as hold_1430. A condor whose sides close at
              different minutes keeps each side's own clip, with no total clip.
  h3_managed  put spreads only, on every day: the hold_1430 row on a day H3 does
              not fire; otherwise closed at the firing time t, or skipped as
              `h3_skip` when entered at or after t. Fees as hold_1430.
  Marks       `mae_mid`, `marked_minutes`, `unmarked_minutes` and
              `mark_unshifted_legs` over each hold_1430, stop_2x and h3_managed
              row's own minutes (NaN / 0 on settlement and skipped rows).
              `put_exit_time` / `call_exit_time` and `put_stopped` /
              `call_stopped` are each side's close on those traded rows;
              `exit_time` is the last side's. `h3_fire_time` / `h3_fire_reason`
              are on every h3_managed row (null when H3 does not fire). The
              `clips_*` columns count the clips by direction: a condor counts each
              side and its total. manage.py has the rules.

Every price at a minute goes through `align`, by way of `close_legs` for a close.

Exit codes: 0 ok; 1 a missing or inconsistent input; 2 a bad argument.
"""

from __future__ import annotations

import argparse
import math
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path
from time import monotonic

import numpy as np
import pandas as pd

from src.spread_regime import manage
from src.spread_regime.extract import (
    DEFAULT_DATA_DIR,
    STATUS_OK,
    extract_path,
    load_manifest,
    write_atomic,
)
from src.spread_regime.features import FEATURES_FILE, spot_rows

NAN = float("nan")

TRADES_FILE = "trades.parquet"

EXIT_ERROR = 1

# The extract columns the simulator reads (Phase 1 writes more).
QUOTE_COLUMNS = (
    "ct_ts",
    "is_0dte",
    "canceled",
    "option_type",
    "strike",
    "nbbo_bid",
    "nbbo_ask",
    "delta",
    "underlying_price",
)
# The day_features columns it reads.
DAY_READ_COLUMNS = [
    "date",
    "early_close",
    "close_ct",
    "settle_s",
    "r_fires",
    "i_known_at",
]

# ── The trade (spec "Thresholds and constants") ─────────────────────────────

ENTRIES = ("09:00", "10:00", "11:00")
EXIT_CLOCK = "14:30"
TARGET_DELTA = 0.10
TIE_DECIMALS = 12  # |delta - target| is compared after rounding to this
WIDTH = 10.0  # points
STALE_MINUTES = 5.0  # a quote or delta older than this is stale
POINT_DOLLARS = 100.0
FEE_PER_CONTRACT = 1.30  # dollars, per open and per close
LARGE_SHIFT_POINTS = 0.5  # an alignment shift above this is counted (diagnostic)

PUT = "put"
CALL = "call"
SIDES = (PUT, CALL)
STRUCTURES: dict[str, tuple[str, ...]] = {
    "put_spread": (PUT,),
    "call_spread": (CALL,),
    "condor": (PUT, CALL),
}
HOLD_1430 = "hold_1430"
SETTLEMENT = "settlement"
H3_STRUCTURE = "put_spread"  # H3 manages the put side only

SKIP_ORDER = (
    "no_spot",
    "no_short",
    "no_wing_quote",
    "stale_leg",
    "unusable_quote",
    "credit_le_0",
)
NO_SETTLEMENT = "no_settlement"

# ── trades.parquet ──────────────────────────────────────────────────────────

_LEG_COLUMNS = [
    f"{side}_{column}"
    for side in SIDES
    for column in (
        "short",
        "long",
        "short_delta",
        "short_age_min",
        "long_age_min",
        "short_exit_age_min",
        "long_exit_age_min",
    )
]
TRADE_COLUMNS = [
    "date",
    "entry",
    "structure",
    "exit_policy",
    "skipped",
    "skip_reason",
    "spot_entry",
    *_LEG_COLUMNS,
    "put_old_delta_drops",
    "call_old_delta_drops",
    "credit_mid",
    "credit_nat",
    "debit_mid",
    "debit_nat",
    "clipped_mid",
    "clipped_nat",
    "exit_stale_legs",
    "entry_unshifted_legs",
    "entry_large_shift_legs",
    "exit_unshifted_legs",
    "exit_large_shift_legs",
    "exit_time",
    "fees",
    "pnl_gross_mid",
    "pnl_net_mid",
    "pnl_gross_nat",
    "pnl_net_nat",
    "max_risk_mid",
    "max_risk_nat",
    "pnl_pct_risk_mid",
    "pnl_pct_risk_nat",
    "credit_mid_unaligned",
    "debit_mid_unaligned",
    "pnl_net_mid_unaligned",
    # Task 3b (manage.py): the marks, each side's exit, and H3.
    "mae_mid",
    "marked_minutes",
    "unmarked_minutes",
    "mark_unshifted_legs",
    "put_exit_time",
    "call_exit_time",
    "put_stopped",
    "call_stopped",
    "h3_fire_time",
    "h3_fire_reason",
    "clips_below_0_mid",
    "clips_above_10_mid",
    "clips_below_0_nat",
    "clips_above_10_nat",
]
_STR_COLUMNS = (
    "date",
    "entry",
    "structure",
    "exit_policy",
    "skip_reason",
    "exit_time",
    "put_exit_time",
    "call_exit_time",
    "h3_fire_time",
    "h3_fire_reason",
)
_BOOL_COLUMNS = ("skipped", "clipped_mid", "clipped_nat", "put_stopped", "call_stopped")
_INT_COLUMNS = (
    "put_old_delta_drops",
    "call_old_delta_drops",
    "exit_stale_legs",
    "entry_unshifted_legs",
    "entry_large_shift_legs",
    "exit_unshifted_legs",
    "exit_large_shift_legs",
    "marked_minutes",
    "unmarked_minutes",
    "mark_unshifted_legs",
    "clips_below_0_mid",
    "clips_above_10_mid",
    "clips_below_0_nat",
    "clips_above_10_nat",
)
_NO_UNALIGNED = {
    "credit_mid_unaligned": NAN,
    "debit_mid_unaligned": NAN,
    "pnl_net_mid_unaligned": NAN,
}
_DTYPES = {
    name: (
        "str"
        if name in _STR_COLUMNS
        else bool
        if name in _BOOL_COLUMNS
        else "int64"
        if name in _INT_COLUMNS
        else "float64"
    )
    for name in TRADE_COLUMNS
}

_CONTRACT = ["option_type", "strike"]
_MINUTE = pd.Timedelta(minutes=1)


def _log(line: str = "") -> None:
    print(line, flush=True)


def _at(day: str, clock: str) -> pd.Timestamp:
    return pd.Timestamp(f"{day} {clock}:00")


# ── Reading a day ───────────────────────────────────────────────────────────


def read_day(path: Path) -> pd.DataFrame:
    """The simulator's columns of one extract, in time order (a stable sort)."""
    frame = pd.read_parquet(path, columns=list(QUOTE_COLUMNS), engine="pyarrow")
    return frame.sort_values("ct_ts", kind="stable", ignore_index=True)


def _before(frame: pd.DataFrame, at: pd.Timestamp) -> pd.DataFrame:
    """The rows with `ct_ts` strictly before `at`; `frame` is in time order."""
    return frame.iloc[: int(frame["ct_ts"].searchsorted(at, side="left"))]


def spot_at(spots: pd.DataFrame, at: pd.Timestamp) -> float:
    """The last spot print before `at` (from `spot_rows`); NaN when there is none."""
    before = _before(spots, at)
    return float(before["underlying_price"].iloc[-1]) if len(before) else NAN


def is_usable(bid, ask):
    """Whether a quote can be priced: ask > 0 and bid <= ask (NaN is not usable)."""
    return (ask > 0) & (bid <= ask)


def quote_context(trades: pd.DataFrame, spots: pd.DataFrame) -> pd.DataFrame:
    """`trades` plus each trade's alignment inputs, `d_q` and `s_q`.

    `trades` holds the day's 0DTE, non-canceled trades and `spots` its spot
    prints, both in time order. d_q is the trade's own delta, else its contract's
    last non-null delta at or before it (in tape order). s_q is the trade's own
    underlying_price when above 0, else the last spot print at or before it.
    Either is NaN when there is none.
    """
    d_q = trades.groupby(_CONTRACT, sort=False)["delta"].ffill()
    printed = spots["ct_ts"].searchsorted(trades["ct_ts"].to_numpy(), side="right")
    # Index 0 is "no print yet": a NaN in front of the prices.
    last_print = np.concatenate([[NAN], spots["underlying_price"].to_numpy()])[printed]
    own = trades["underlying_price"]
    return trades.assign(d_q=d_q, s_q=own.where(own > 0, last_print))


def _last_quotes(before: pd.DataFrame, at: pd.Timestamp) -> pd.DataFrame:
    """Each contract's last row of `before`: its quote, age and alignment inputs."""
    last = before.drop_duplicates(_CONTRACT, keep="last")
    return pd.DataFrame(
        {
            "option_type": last["option_type"],
            "strike": last["strike"],
            "bid": last["nbbo_bid"],
            "ask": last["nbbo_ask"],
            "age": (at - last["ct_ts"]) / _MINUTE,
            "d_q": last["d_q"],
            "s_q": last["s_q"],
        }
    )


def book_at(trades: pd.DataFrame, at: pd.Timestamp) -> pd.DataFrame:
    """Each contract's quote and delta before `at`, indexed by (option_type, strike).

    `trades` is `quote_context`'s frame. Columns: bid, ask, age (minutes since the
    quote's trade), d_q and s_q (that trade's alignment inputs), and delta and
    delta_age (both NaN when no trade before `at` carried a delta).
    """
    before = _before(trades, at)
    dated = before.loc[before["delta"].notna()].drop_duplicates(_CONTRACT, keep="last")
    deltas = pd.DataFrame(
        {
            "option_type": dated["option_type"],
            "strike": dated["strike"],
            "delta": dated["delta"],
            "delta_age": (at - dated["ct_ts"]) / _MINUTE,
        }
    )
    book = _last_quotes(before, at).merge(
        deltas, on=_CONTRACT, how="left", validate="1:1"
    )
    return book.set_index(_CONTRACT).sort_index()


def exit_book(trades: pd.DataFrame, at: pd.Timestamp) -> pd.DataFrame:
    """Each contract's latest usable raw quote before `at`, however old.

    Indexed by (option_type, strike); columns bid, ask, age, d_q, s_q. A 0/0 or
    crossed quote is passed over for the one before it.
    """
    before = _before(trades, at)
    good = before.loc[is_usable(before["nbbo_bid"], before["nbbo_ask"])]
    return _last_quotes(good, at).set_index(_CONTRACT).sort_index()


# ── Legs, alignment and sides ───────────────────────────────────────────────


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
    on this one. Every priced leg goes through here: the entry credits, the 14:30
    exit, and through `close_legs` manage.py's marks, stop fill and H3 close.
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


def choose_short(
    book: pd.DataFrame, spot: float, kind: str
) -> tuple[pd.Series | None, int]:
    """The short strike's book row (None when no strike qualifies), and the count
    of strikes dropped only because their delta was over 5 minutes old."""
    sign = -1.0 if kind == PUT else 1.0
    kinds = book.index.get_level_values("option_type")
    side = book.loc[kinds == kind].droplevel("option_type")
    far = side.loc[(side.index.to_series() - spot) * sign > 0]
    quoted = far.loc[is_usable(far["bid"], far["ask"]) & (far["age"] <= STALE_MINUTES)]
    has_delta = quoted["delta"].notna()
    fresh = has_delta & (quoted["delta_age"] <= STALE_MINUTES)
    drops = int((has_delta & ~fresh).sum())
    candidates = quoted.loc[fresh]
    if candidates.empty:
        return None, drops
    ranked = pd.DataFrame(
        {
            "miss": (candidates["delta"] - sign * TARGET_DELTA)
            .abs()
            .round(TIE_DECIMALS),
            "away": (candidates.index.to_series() - spot).abs(),
        }
    ).sort_values(["miss", "away"], ascending=[True, False], kind="stable")
    strike = ranked.index[0]
    return candidates.loc[strike], drops


def _entry_reason(
    short: Leg, long: Leg | None, short_px: Aligned, long_px: Aligned | None
) -> str | None:
    """Stale and unusable on the raw quotes; the credit on the aligned ones
    (`short_px` / `long_px`, as `price_side` aligned them; None without a wing)."""
    if long is None or long_px is None:
        return "no_wing_quote"
    legs = (short, long)
    if any(leg.stale for leg in legs):
        return "stale_leg"
    if not all(leg.usable for leg in legs):
        return "unusable_quote"
    if short_px.mid - long_px.mid <= 0:
        return "credit_le_0"
    return None


def price_side(book: pd.DataFrame, spot: float, kind: str) -> Side:
    """One side's entry at a minute, from that minute's book and spot."""
    if math.isnan(spot):
        return Side(kind, "no_spot")
    row, drops = choose_short(book, spot, kind)
    if row is None:
        return Side(kind, "no_short", old_delta_drops=drops)
    short_strike = float(row.name)
    short = Leg.from_row(short_strike, row)
    long_strike = short_strike - WIDTH if kind == PUT else short_strike + WIDTH
    long = (
        Leg.from_book(book, kind, long_strike)
        if (kind, long_strike) in book.index
        else None
    )
    short_px = align(short, spot)
    long_px = None if long is None else align(long, spot)
    return Side(
        kind,
        _entry_reason(short, long, short_px, long_px),
        short_strike=short_strike,
        long_strike=long_strike,
        short_delta=float(row["delta"]),
        short=short,
        long=long,
        short_px=short_px,
        long_px=long_px,
        old_delta_drops=drops,
    )


def skip_reason(sides: list[Side]) -> str | None:
    """A structure's reason: its one side's, or for a condor the earliest of the
    two in SKIP_ORDER, named for the side (the put side on the same reason)."""
    if len(sides) == 1:
        return sides[0].reason
    failed = [
        (SKIP_ORDER.index(side.reason), order, side)
        for order, side in enumerate(sides)
        if side.reason is not None
    ]
    if not failed:
        return None
    side = min(failed, key=lambda item: item[:2])[2]
    return f"{side.kind}:{side.reason}"


# ── Exits ───────────────────────────────────────────────────────────────────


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


def close_at_exit(side: Side, book: pd.DataFrame, spot: float) -> Close:
    """Buy the spread back on each leg's latest usable quote in `exit_book`,
    aligned to `spot`, the last spot before the exit.

    Every traded leg has one: its entry quote was usable and came before the exit.
    """
    return close_legs(
        Leg.from_book(book, side.kind, side.short_strike),
        Leg.from_book(book, side.kind, side.long_strike),
        spot,
    )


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


def intrinsic(kind: str, short_strike: float, long_strike: float, s: float) -> float:
    """A 10-wide spread's value at expiry with the index at `s`."""
    if kind == PUT:
        return max(0.0, short_strike - s) - max(0.0, long_strike - s)
    return max(0.0, s - short_strike) - max(0.0, s - long_strike)


def close_at_settlement(side: Side, settle_s: float) -> Close:
    value = intrinsic(side.kind, side.short_strike, side.long_strike, settle_s)
    return Close(value, value, False, False)


def fees(sides: int, exit_policy: str) -> float:
    """Fees for a structure of `sides` spreads: 2 contracts a side, opened and,
    unless held to settlement, closed."""
    tickets = 1 if exit_policy == SETTLEMENT else 2
    return FEE_PER_CONTRACT * 2 * sides * tickets


# ── Rows ────────────────────────────────────────────────────────────────────


def _entry_columns(
    day: str,
    entry: str,
    structure: str,
    spot: float,
    sides: dict[str, Side],
) -> dict:
    kinds = STRUCTURES[structure]
    used = [sides[kind] for kind in kinds]
    row = {
        "date": day,
        "entry": entry,
        "structure": structure,
        "skip_reason": skip_reason(used),
        "spot_entry": spot,
        "put_old_delta_drops": sides[PUT].old_delta_drops,
        "call_old_delta_drops": sides[CALL].old_delta_drops,
        "credit_mid": sum(side.credit_mid for side in used),
        "credit_nat": sum(side.credit_nat for side in used),
        "entry_unshifted_legs": sum(side.unshifted_legs for side in used),
        "entry_large_shift_legs": sum(side.large_shift_legs for side in used),
        "exit_unshifted_legs": 0,
        "exit_large_shift_legs": 0,
        **_NO_UNALIGNED,
        "mae_mid": NAN,
        "marked_minutes": 0,
        "unmarked_minutes": 0,
        "mark_unshifted_legs": 0,
        "h3_fire_time": None,
        "h3_fire_reason": None,
        "clips_below_0_mid": 0,
        "clips_above_10_mid": 0,
        "clips_below_0_nat": 0,
        "clips_above_10_nat": 0,
    }
    for kind in SIDES:
        side = sides[kind] if kind in kinds else Side(kind, None)
        row[f"{kind}_short"] = side.short_strike
        row[f"{kind}_long"] = side.long_strike
        row[f"{kind}_short_delta"] = side.short_delta
        row[f"{kind}_short_age_min"] = NAN if side.short is None else side.short.age
        row[f"{kind}_long_age_min"] = NAN if side.long is None else side.long.age
        row[f"{kind}_short_exit_age_min"] = NAN
        row[f"{kind}_long_exit_age_min"] = NAN
        row[f"{kind}_exit_time"] = None
        row[f"{kind}_stopped"] = False
    return row


def _skipped(row: dict) -> dict:
    return {
        **row,
        "skipped": True,
        "debit_mid": NAN,
        "debit_nat": NAN,
        "clipped_mid": False,
        "clipped_nat": False,
        "exit_stale_legs": 0,
        "fees": 0.0,
        "pnl_gross_mid": 0.0,
        "pnl_net_mid": 0.0,
        "pnl_gross_nat": 0.0,
        "pnl_net_nat": 0.0,
        "max_risk_mid": NAN,
        "max_risk_nat": NAN,
        "pnl_pct_risk_mid": 0.0,
        "pnl_pct_risk_nat": 0.0,
    }


def _pct(net: float, max_risk: float) -> float:
    return net / max_risk * 100 if max_risk > 0 else NAN


def _total_debit(debits: list[float]) -> tuple[float, bool]:
    """A structure's debit: the sum of its sides' clipped debits, clipped again
    (a condor is never worth more than the width: one side at most finishes in)."""
    return clip_debit(sum(debits))


def _priced(
    row: dict,
    used: list[Side],
    closes: dict[str, Close],
    cost: float,
    *,
    clip_total: bool = True,
) -> dict:
    """A traded row from its sides' closes. The summed debit is clipped again
    unless `clip_total` is off (a condor whose sides closed at different minutes).

    The clip counts: a clipped side sits exactly at 0 or at the width. The sum of
    clipped sides is never below 0, so the total clip only bites above the width.
    """
    out = {**row, "skipped": False, "fees": cost}
    for kind, close in closes.items():
        out[f"{kind}_short_exit_age_min"] = close.short_age
        out[f"{kind}_long_exit_age_min"] = close.long_age
    for pricing in ("mid", "nat"):
        debits = [getattr(close, f"debit_{pricing}") for close in closes.values()]
        debit, total_clipped = (
            _total_debit(debits) if clip_total else (sum(debits), False)
        )
        clipped = [
            value
            for value, close in zip(debits, closes.values())
            if getattr(close, f"clipped_{pricing}")
        ]
        out[f"debit_{pricing}"] = debit
        out[f"clipped_{pricing}"] = total_clipped or bool(clipped)
        out[f"clips_below_0_{pricing}"] = sum(value == 0.0 for value in clipped)
        out[f"clips_above_10_{pricing}"] = sum(
            value == WIDTH for value in clipped
        ) + int(total_clipped)
    out["exit_stale_legs"] = sum(close.stale_legs for close in closes.values())
    out["exit_unshifted_legs"] = sum(close.unshifted_legs for close in closes.values())
    out["exit_large_shift_legs"] = sum(
        close.large_shift_legs for close in closes.values()
    )
    for pricing in ("mid", "nat"):
        credit = row[f"credit_{pricing}"]
        gross = (credit - out[f"debit_{pricing}"]) * POINT_DOLLARS
        max_risk = (WIDTH - credit) * POINT_DOLLARS
        out[f"pnl_gross_{pricing}"] = gross
        out[f"pnl_net_{pricing}"] = gross - cost
        out[f"max_risk_{pricing}"] = max_risk
        out[f"pnl_pct_risk_{pricing}"] = _pct(gross - cost, max_risk)
    if row["exit_policy"] == HOLD_1430:
        credit = sum(side.credit_mid_unaligned for side in used)
        unaligned = [close.debit_mid_unaligned for close in closes.values()]
        debit, _ = _total_debit(unaligned)
        out["credit_mid_unaligned"] = credit
        out["debit_mid_unaligned"] = debit
        out["pnl_net_mid_unaligned"] = (credit - debit) * POINT_DOLLARS - cost
    return out


def _path_row(
    row: dict,
    used: list[Side],
    paths: dict[str, manage.SidePath],
    exits: dict[str, manage.Exit],
) -> dict:
    """A traded row that closes along its minutes (hold_1430, stop_2x or
    h3_managed): its sides' closes at `exits`, each side's exit time and stop
    flag, the row's exit time (its last side's), and its marks and MAE."""
    clocks = {kind: done.clock for kind, done in exits.items()}
    out = _priced(
        row,
        used,
        {kind: done.close for kind, done in exits.items()},
        fees(len(used), row["exit_policy"]),
        clip_total=len(set(clocks.values())) == 1,
    )
    out["exit_time"] = max(clocks.values())
    for kind, done in exits.items():
        out[f"{kind}_exit_time"] = done.clock
        out[f"{kind}_stopped"] = done.stopped
    marks = manage.path_marks(
        [paths[kind] for kind in exits],
        list(exits.values()),
        row["credit_mid"],
        out["pnl_gross_mid"],
    )
    return {**out, **asdict(marks)}


def _h3_row(
    hold: dict,
    base: dict,
    used: list[Side],
    paths: dict[str, manage.SidePath],
    fire: manage.Fire | None,
) -> dict:
    """The put spread under H3. With no firing it is the hold_1430 row; on a
    firing day an entry before t closes at t, and one at or after t is skipped
    (an entry already skipped keeps its reason)."""
    if fire is None:
        return {**hold, "exit_policy": manage.H3_MANAGED, **_NO_UNALIGNED}
    row = {
        **base,
        "exit_policy": manage.H3_MANAGED,
        "exit_time": fire.clock,
        "h3_fire_time": fire.clock,
        "h3_fire_reason": fire.reason,
    }
    if row["skip_reason"] is None and manage.h3_skips(row["entry"], fire):
        row["skip_reason"] = manage.H3_SKIP
    if row["skip_reason"] is not None:
        return _skipped(row)
    return _path_row(row, used, paths, {PUT: manage.h3_exit(paths[PUT], fire)})


def simulate_day(
    day: str,
    frame: pd.DataFrame,
    *,
    settle_s: float,
    close_ct: str,
    fire: manage.Fire | None,
) -> list[dict]:
    """Every (entry, structure, exit_policy) row of one day.

    `frame` is the day's extract in time order (`read_day`); `settle_s` and
    `close_ct` are the day's readings from day_features, and `fire` its H3 firing
    time (`manage.h3_fire`; None on a day H3 does not fire).
    """
    spots = spot_rows(frame)
    trades = quote_context(frame.loc[frame["is_0dte"] & ~frame["canceled"]], spots)
    exit_at = _at(day, EXIT_CLOCK)
    exits = exit_book(trades, exit_at)
    exit_spot = spot_at(spots, exit_at)
    quotes = manage.usable_quotes(trades)
    grid = manage.minute_grid(spots, _at(day, ENTRIES[0]), exit_at)
    rows = []
    for entry in ENTRIES:
        at = _at(day, entry)
        spot = spot_at(spots, at)
        book = book_at(trades, at)
        sides = {kind: price_side(book, spot, kind) for kind in SIDES}
        traded = [side for side in sides.values() if side.reason is None]
        paths = {
            side.kind: manage.side_path(quotes, side, grid, entry) for side in traded
        }
        held = {side.kind: close_at_exit(side, exits, exit_spot) for side in traded}
        for structure, kinds in STRUCTURES.items():
            base = _entry_columns(day, entry, structure, spot, sides)
            used = [sides[kind] for kind in kinds]

            hold = {**base, "exit_policy": HOLD_1430, "exit_time": EXIT_CLOCK}
            stop = {**base, "exit_policy": manage.STOP_2X, "exit_time": EXIT_CLOCK}
            if base["skip_reason"] is not None:
                hold, stop = _skipped(hold), _skipped(stop)
            else:
                hold = _path_row(
                    hold,
                    used,
                    paths,
                    {
                        s.kind: manage.hold_exit(paths[s.kind], held[s.kind])
                        for s in used
                    },
                )
                stop = _path_row(
                    stop,
                    used,
                    paths,
                    {
                        s.kind: manage.stop_exit(paths[s.kind], held[s.kind])
                        for s in used
                    },
                )
            rows.append(hold)

            settle = {**base, "exit_policy": SETTLEMENT, "exit_time": close_ct}
            if settle["skip_reason"] is None and math.isnan(settle_s):
                settle["skip_reason"] = NO_SETTLEMENT
            if settle["skip_reason"] is not None:
                rows.append(_skipped(settle))
            else:
                closes = {
                    side.kind: close_at_settlement(side, settle_s) for side in used
                }
                rows.append(_priced(settle, used, closes, fees(len(used), SETTLEMENT)))

            rows.append(stop)
            if structure == H3_STRUCTURE:
                rows.append(_h3_row(hold, base, used, paths, fire))
    return rows


def trades_frame(rows: list[dict]) -> pd.DataFrame:
    """The `trades.parquet` frame: `TRADE_COLUMNS` in their stored types."""
    return pd.DataFrame(rows, columns=TRADE_COLUMNS).astype(_DTYPES)


# ── The run ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class SkippedDay:
    date: str
    key: str  # counted in the summary
    detail: str  # logged with the day


def _counts(counter: Counter) -> str:
    return ", ".join(f"{key} {counter[key]}" for key in sorted(counter))


def _day_line(day: str, rows: list[dict]) -> str:
    hold = [row for row in rows if row["exit_policy"] == HOLD_1430]
    traded = ", ".join(
        f"{structure} {sum(not r['skipped'] for r in hold if r['structure'] == structure)}"
        f"/{len(ENTRIES)}"
        for structure in STRUCTURES
    )
    return f"{day} entries traded: {traded}"


def _pairs(table: pd.DataFrame, first: str, second: str, number: str = "d") -> str:
    """'structure a / b' for every structure, from two columns of a per-structure sum."""
    return ", ".join(
        f"{s} {table.loc[s, first]:{number}} / {table.loc[s, second]:{number}}"
        for s in STRUCTURES
    )


def summary_lines(trades: pd.DataFrame, skipped_days: list[SkippedDay]) -> list[str]:
    """The run's closing summary: aggregates only, no per-day value."""
    by_reason = Counter(day.key for day in skipped_days)
    head = f"days: {trades['date'].nunique()} simulated, {len(skipped_days)} skipped"
    lines = [head + (f" ({_counts(by_reason)})" if by_reason else "")]

    hold = trades.loc[trades["exit_policy"] == HOLD_1430]
    lines.append("entries, held to 14:30 (traded, then skipped by reason):")
    for structure in STRUCTURES:
        for entry in ENTRIES:
            cell = hold.loc[(hold["structure"] == structure) & (hold["entry"] == entry)]
            reasons = Counter(cell.loc[cell["skipped"], "skip_reason"])
            line = (
                f"  {structure} {entry}: traded {int((~cell['skipped']).sum())}, "
                f"skipped {sum(reasons.values())}"
            )
            lines.append(line + (f" ({_counts(reasons)})" if reasons else ""))

    settle = trades.loc[trades["exit_policy"] == SETTLEMENT]
    lines.append(
        "settlement rows skipped for no settlement spot: "
        f"{int((settle['skip_reason'] == NO_SETTLEMENT).sum())}"
    )
    sums = hold.groupby("structure", sort=False)[
        [
            "clipped_mid",
            "clipped_nat",
            "exit_stale_legs",
            "entry_unshifted_legs",
            "exit_unshifted_legs",
            "entry_large_shift_legs",
            "exit_large_shift_legs",
            "pnl_net_mid",
            "pnl_net_mid_unaligned",
            "clips_below_0_mid",
            "clips_above_10_mid",
            "clips_below_0_nat",
            "clips_above_10_nat",
            "marked_minutes",
            "unmarked_minutes",
            "mark_unshifted_legs",
        ]
    ].sum()
    lines.append(
        "clipped closes at 14:30, mid / natural: "
        + _pairs(sums, "clipped_mid", "clipped_nat")
    )
    for pricing, name in (("mid", "mid"), ("nat", "natural")):
        lines.append(
            "clips at 14:30 under hold_1430, below 0 / above 10 (a condor counts "
            f"each side and its total), {name}: "
            + _pairs(sums, f"clips_below_0_{pricing}", f"clips_above_10_{pricing}")
        )
    lines.append(
        "exit_stale_legs at 14:30: "
        + ", ".join(f"{s} {int(sums.loc[s, 'exit_stale_legs'])}" for s in STRUCTURES)
    )
    lines.append(
        "legs not shifted to the spot, entry / exit: "
        + _pairs(sums, "entry_unshifted_legs", "exit_unshifted_legs")
    )
    lines.append(
        f"legs shifted more than {LARGE_SHIFT_POINTS:g} pt, entry / exit: "
        + _pairs(sums, "entry_large_shift_legs", "exit_large_shift_legs")
    )
    lines.append(
        "hold_1430 mid net total, aligned / unaligned: "
        + _pairs(sums, "pnl_net_mid", "pnl_net_mid_unaligned", ".2f")
    )
    # The strike search is per entry, so one structure's rows count it once.
    searches = hold.loc[hold["structure"] == "put_spread"]
    lines.append(
        "candidates dropped for a delta over 5 minutes old: "
        f"put {int(searches['put_old_delta_drops'].sum())}, "
        f"call {int(searches['call_old_delta_drops'].sum())}"
    )
    lines.append("chosen short strike's distance from spot, points:")
    for kind in SIDES:
        rows = hold.loc[hold["structure"] == f"{kind}_spread"]
        for entry in ENTRIES:
            cell = rows.loc[rows["entry"] == entry]
            distance = (cell[f"{kind}_short"] - cell["spot_entry"]).abs().dropna()
            if distance.empty:
                lines.append(f"  {kind} {entry}: none chosen")
                continue
            q1, median, q3 = distance.quantile([0.25, 0.5, 0.75])
            lines.append(
                f"  {kind} {entry}: median {median:.1f}, IQR {q1:.1f}-{q3:.1f} "
                f"(n={len(distance)})"
            )
    return lines + _managed_lines(trades, hold, sums)


def _minute_of(clock: str) -> int:
    hours, minutes = clock.split(":")
    return int(hours) * 60 + int(minutes)


def _clock_of(minute: float) -> str:
    """A minute of the day as "HH:MM"; a median between two minutes ends in ":30"."""
    whole = int(minute)
    return f"{whole // 60:02d}:{whole % 60:02d}" + (":30" if minute != whole else "")


def _managed_lines(
    trades: pd.DataFrame, hold: pd.DataFrame, sums: pd.DataFrame
) -> list:
    """The summary's stop_2x, H3 and mark lines (`hold` and `sums` are the
    hold_1430 rows and their per-structure sums)."""
    stop = trades.loc[(trades["exit_policy"] == manage.STOP_2X) & ~trades["skipped"]]
    lines = [
        "stop_2x, traded entries stopped (a condor when either side stops), and the "
        "median stop minute of the spreads stopped:"
    ]
    for structure, kinds in STRUCTURES.items():
        for entry in ENTRIES:
            cell = stop.loc[(stop["structure"] == structure) & (stop["entry"] == entry)]
            flags = {kind: cell[f"{kind}_stopped"] for kind in kinds}
            stopped = pd.concat(list(flags.values()), axis=1).any(axis=1)
            minutes = [
                _minute_of(clock)
                for kind in kinds
                for clock in cell.loc[flags[kind], f"{kind}_exit_time"]
            ]
            line = f"  {structure} {entry}: stopped {int(stopped.sum())} of {len(cell)}"
            if len(kinds) > 1:
                line += (
                    " (" + ", ".join(f"{k} {int(flags[k].sum())}" for k in kinds) + ")"
                )
            if minutes:
                line += f", median {_clock_of(float(np.median(minutes)))}"
            lines.append(line)

    h3 = trades.loc[trades["exit_policy"] == manage.H3_MANAGED]
    reasons = Counter(h3.drop_duplicates("date")["h3_fire_reason"].dropna())
    lines.append(
        f"H3: days fired {sum(reasons.values())} of {h3['date'].nunique()} "
        f"(R {reasons['R']}, I {reasons['I']}, R+I {reasons['R+I']}); "
        "put entries skipped by h3_skip "
        f"{int((h3['skip_reason'] == manage.H3_SKIP).sum())}; put spreads closed "
        f"early {int((~h3['skipped'] & h3['h3_fire_time'].notna()).sum())}"
    )

    lines.append(
        "marked / unmarked minutes under hold_1430: "
        + _pairs(sums, "marked_minutes", "unmarked_minutes")
    )
    lines.append(
        "leg marks not shifted to the spot under hold_1430: "
        + ", ".join(
            f"{s} {int(sums.loc[s, 'mark_unshifted_legs'])}" for s in STRUCTURES
        )
    )
    mae = hold.loc[~hold["skipped"]].groupby("structure")["mae_mid"].median()
    lines.append(
        "median mae_mid under hold_1430: "
        + ", ".join(f"{s} {mae.get(s, NAN):.2f}" for s in STRUCTURES)
    )

    net = trades.groupby(["structure", "exit_policy"])["pnl_net_mid"].sum()
    policies = (HOLD_1430, manage.STOP_2X, manage.H3_MANAGED)
    lines.append(
        "mid net total, "
        + " / ".join(policies)
        + ": "
        + ", ".join(
            f"{s} "
            + " / ".join(
                f"{net.get((s, policy), 0.0):.2f}"
                for policy in policies
                if policy != manage.H3_MANAGED or s == H3_STRUCTURE
            )
            for s in STRUCTURES
        )
    )
    return lines


def _plan(
    data_dir: Path,
) -> tuple[list[str], list[SkippedDay], dict[str, dict]] | None:
    """The days to simulate, the days skipped and the day readings; None (after
    logging why) when an input is missing or inconsistent."""
    manifest_path = data_dir / "manifest.csv"
    if not manifest_path.exists():
        _log(f"no manifest at {manifest_path}: run extract first")
        return None
    features_path = data_dir / FEATURES_FILE
    if not features_path.exists():
        _log(f"no {FEATURES_FILE} at {features_path}: run features build first")
        return None
    manifest = load_manifest(manifest_path)
    readings = pd.read_parquet(features_path, columns=DAY_READ_COLUMNS)
    by_day = {row["date"]: row for row in readings.to_dict("records")}

    days: list[str] = []
    skipped: list[SkippedDay] = []
    problems: list[str] = []
    for day in sorted(manifest):
        entry = manifest[day]
        if entry["status"] != STATUS_OK:
            detail = f"manifest {entry['status']}" + (
                f" ({entry['reason']})" if entry["reason"] else ""
            )
            skipped.append(SkippedDay(day, f"manifest_{entry['status']}", detail))
            continue
        if day not in by_day:
            problems.append(f"{day}: no row in {FEATURES_FILE}: run features build")
            continue
        if not extract_path(data_dir, day).exists():
            problems.append(
                f"{day}: the manifest says ok but {extract_path(data_dir, day)} is missing"
            )
            continue
        if by_day[day]["early_close"]:
            detail = f"early close at {by_day[day]['close_ct']} CT"
            skipped.append(SkippedDay(day, "early_close", detail))
            continue
        days.append(day)
    for problem in problems:
        _log(problem)
    if problems:
        return None
    if not days:
        _log("no day to simulate")
        return None
    return days, skipped, by_day


def run(data_dir: Path) -> int:
    """Write `trades.parquet` for every simulated day. Returns the exit code."""
    plan = _plan(data_dir)
    if plan is None:
        return EXIT_ERROR
    days, skipped, readings = plan
    started = monotonic()
    rows: list[dict] = []
    for day in days:
        reading = readings[day]
        day_rows = simulate_day(
            day,
            read_day(extract_path(data_dir, day)),
            settle_s=float(reading["settle_s"]),
            close_ct=str(reading["close_ct"]),
            fire=manage.h3_fire(reading["r_fires"], reading["i_known_at"]),
        )
        rows.extend(day_rows)
        _log(_day_line(day, day_rows))
    for day in skipped:
        _log(f"{day.date} skipped: {day.detail}")
    trades = trades_frame(rows)
    target = data_dir / TRADES_FILE
    write_atomic(trades, target)
    _log(f"wrote {target} ({len(trades)} rows, {monotonic() - started:.0f}s)")
    _log("")
    for line in summary_lines(trades, skipped):
        _log(line)
    return 0


# ── Command line ────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Price the morning credit spreads (spread-regime Phase 3)."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser(
        "run", help="write trades.parquet from the extracts and day_features"
    )
    command.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    args = parser.parse_args(argv)
    return run(args.data_dir)


if __name__ == "__main__":
    # manage.py imports this module by its package name, so run that copy: a
    # `python -m` run then works on one set of this module's classes, not two.
    from src.spread_regime import simulate as package_module

    sys.exit(package_module.main())
