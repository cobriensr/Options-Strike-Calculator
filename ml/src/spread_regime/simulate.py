"""Phase 3 of the credit-spread backtest, part 1: price the morning spreads.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Definitions" and "Phase 3: spread simulation"). The Task 3a rulings that settle
the spec's gaps are folded into the rules below.

Input: Phase 1's extracts (`<data-dir>/spxw/YYYY-MM-DD.parquet`) for the days
marked `ok` in `<data-dir>/manifest.csv`, and Phase 2's `day_features.parquet`
(`early_close`, `close_ct`, `settle_s`). Output: `<data-dir>/trades.parquet`, one
row per (date, entry, structure, exit_policy), columns in `TRADE_COLUMNS`.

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
  Short       among the strikes below spot (puts) or above it (calls) whose
              quote is neither stale nor unusable and whose delta is at most 5
              minutes old, the one whose delta is closest to -0.10 / +0.10. An
              exact tie (to 12 decimals, so float noise cannot break it) goes to
              the strike farther from spot. Strikes dropped only for an old delta
              are counted (`put_old_delta_drops`, `call_old_delta_drops`).
  Wing        exactly 10 points farther out: short - 10 (puts), short + 10 (calls).
  Skips       first match wins: no_spot, no_short, no_wing_quote, stale_leg,
              unusable_quote, credit_le_0 (mid credit <= 0). A condor takes the
              earliest reason of its two sides, named for the side
              (`put:stale_leg`); on the same reason the put side is named. The
              settlement row of a traded entry with no settlement spot is skipped
              as `no_settlement`.
  Credit      mid: mid(short) - mid(long); natural: bid(short) - ask(long).
  hold_1430   each leg closes on its latest usable quote before 14:30:00, however
              old; a leg over 5 minutes old is counted in `exit_stale_legs`.
              Debit mid: mid(short) - mid(long); natural: ask(short) - bid(long).
              Each spread's debit is clipped to [0, 10] under each pricing and
              flagged; a condor's is the sum of its two clipped sides.
  settlement  the intrinsic value at S = `settle_s` (put: max(0, Ks - S) -
              max(0, Kl - S); call: max(0, S - Ks) - max(0, S - Kl)); a condor
              is the sum of both. No exit fee.
  Fees        $1.30 a contract each time it is opened or closed: a spread pays
              4 contracts held to 14:30 ($5.20) and 2 to settlement ($2.60); a
              condor twice that.
  P&L         gross = (credit - debit) x 100; net = gross - fees; max risk =
              1,000 - credit x 100 in the same pricing; % of risk = net / max
              risk x 100 (NaN when max risk is not positive).

A skipped row keeps what the search found before the skip (spot, strikes, the
short's delta, quote ages, and credits where both quotes exist), and its P&L,
fees and % of risk are 0, so a day's P&L is a plain sum over its rows.

Days: only manifest `ok` days, minus early-close days (11-27 closes before the
14:30 exit). Each skipped day is logged with its reason and gets no rows. The
IS/OOS split belongs to Phase 4.

Task 3b adds exit policies (the stop, the H3 rule) beside `hold_1430` and
`settlement`, and per-minute marks.

Exit codes: 0 ok; 1 a missing or inconsistent input; 2 a bad argument.
"""

from __future__ import annotations

import argparse
import math
import sys
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from time import monotonic

import pandas as pd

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
DAY_READ_COLUMNS = ["date", "early_close", "close_ct", "settle_s"]

# ── The trade (spec "Thresholds and constants") ─────────────────────────────

ENTRIES = ("09:00", "10:00", "11:00")
EXIT_CLOCK = "14:30"
TARGET_DELTA = 0.10
TIE_DECIMALS = 12  # |delta - target| is compared after rounding to this
WIDTH = 10.0  # points
STALE_MINUTES = 5.0  # a quote or delta older than this is stale
POINT_DOLLARS = 100.0
FEE_PER_CONTRACT = 1.30  # dollars, per open and per close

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
]
_STR_COLUMNS = ("date", "entry", "structure", "exit_policy", "skip_reason", "exit_time")
_BOOL_COLUMNS = ("skipped", "clipped_mid", "clipped_nat")
_INT_COLUMNS = ("put_old_delta_drops", "call_old_delta_drops", "exit_stale_legs")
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


def book_at(trades: pd.DataFrame, at: pd.Timestamp) -> pd.DataFrame:
    """Each contract's quote and delta before `at`, indexed by (option_type, strike).

    `trades` holds the day's 0DTE, non-canceled trades in time order. Columns:
    bid, ask, age (minutes since the quote's trade), delta and delta_age (both
    NaN when no trade before `at` carried a delta).
    """
    before = _before(trades, at)
    last = before.drop_duplicates(_CONTRACT, keep="last")
    quotes = pd.DataFrame(
        {
            "option_type": last["option_type"],
            "strike": last["strike"],
            "bid": last["nbbo_bid"],
            "ask": last["nbbo_ask"],
            "age": (at - last["ct_ts"]) / _MINUTE,
        }
    )
    dated = before.loc[before["delta"].notna()].drop_duplicates(_CONTRACT, keep="last")
    deltas = pd.DataFrame(
        {
            "option_type": dated["option_type"],
            "strike": dated["strike"],
            "delta": dated["delta"],
            "delta_age": (at - dated["ct_ts"]) / _MINUTE,
        }
    )
    book = quotes.merge(deltas, on=_CONTRACT, how="left", validate="1:1")
    return book.set_index(_CONTRACT).sort_index()


def exit_book(trades: pd.DataFrame, at: pd.Timestamp) -> pd.DataFrame:
    """Each contract's latest usable quote before `at`, however old.

    Indexed by (option_type, strike); columns bid, ask, age. A 0/0 or crossed
    quote is passed over for the one before it.
    """
    before = _before(trades, at)
    good = before.loc[is_usable(before["nbbo_bid"], before["nbbo_ask"])]
    last = good.drop_duplicates(_CONTRACT, keep="last")
    return (
        pd.DataFrame(
            {
                "option_type": last["option_type"],
                "strike": last["strike"],
                "bid": last["nbbo_bid"],
                "ask": last["nbbo_ask"],
                "age": (at - last["ct_ts"]) / _MINUTE,
            }
        )
        .set_index(_CONTRACT)
        .sort_index()
    )


# ── Legs and sides ──────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Leg:
    strike: float
    bid: float
    ask: float
    age: float

    @classmethod
    def from_book(cls, book: pd.DataFrame, kind: str, strike: float) -> Leg:
        """The leg's row of a book. Raises KeyError when the book has none."""
        quote = book.loc[(kind, strike)]
        return cls(
            strike, float(quote["bid"]), float(quote["ask"]), float(quote["age"])
        )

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
class Side:
    """One side's entry: the strikes found, the legs' quotes and why it skips."""

    kind: str
    reason: str | None
    short_strike: float = NAN
    long_strike: float = NAN
    short_delta: float = NAN
    short: Leg | None = None
    long: Leg | None = None
    old_delta_drops: int = 0

    @property
    def credit_mid(self) -> float:
        if self.short is None or self.long is None:
            return NAN
        return self.short.mid - self.long.mid

    @property
    def credit_nat(self) -> float:
        if self.short is None or self.long is None:
            return NAN
        return self.short.bid - self.long.ask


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


def _entry_reason(short: Leg, long: Leg | None) -> str | None:
    if long is None:
        return "no_wing_quote"
    legs = (short, long)
    if any(leg.stale for leg in legs):
        return "stale_leg"
    if not all(leg.usable for leg in legs):
        return "unusable_quote"
    if short.mid - long.mid <= 0:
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
    short = Leg(short_strike, float(row["bid"]), float(row["ask"]), float(row["age"]))
    long_strike = short_strike - WIDTH if kind == PUT else short_strike + WIDTH
    long = (
        Leg.from_book(book, kind, long_strike)
        if (kind, long_strike) in book.index
        else None
    )
    return Side(
        kind,
        _entry_reason(short, long),
        short_strike=short_strike,
        long_strike=long_strike,
        short_delta=float(row["delta"]),
        short=short,
        long=long,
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
    debit_mid: float
    debit_nat: float
    clipped_mid: bool
    clipped_nat: bool
    stale_legs: int
    short_age: float = NAN
    long_age: float = NAN


def clip_debit(debit: float) -> tuple[float, bool]:
    """The debit clipped to [0, WIDTH], and whether clipping changed it."""
    value = min(max(debit, 0.0), WIDTH)
    return value, value != debit


def close_at_exit(side: Side, book: pd.DataFrame) -> Close:
    """Buy the spread back on each leg's latest usable quote in `exit_book`.

    Every traded leg has one: its entry quote was usable and came before the exit.
    """
    short = Leg.from_book(book, side.kind, side.short_strike)
    long = Leg.from_book(book, side.kind, side.long_strike)
    debit_mid, clipped_mid = clip_debit(short.mid - long.mid)
    debit_nat, clipped_nat = clip_debit(short.ask - long.bid)
    return Close(
        debit_mid,
        debit_nat,
        clipped_mid,
        clipped_nat,
        sum(leg.stale for leg in (short, long)),
        short.age,
        long.age,
    )


def intrinsic(kind: str, short_strike: float, long_strike: float, s: float) -> float:
    """A 10-wide spread's value at expiry with the index at `s`."""
    if kind == PUT:
        return max(0.0, short_strike - s) - max(0.0, long_strike - s)
    return max(0.0, s - short_strike) - max(0.0, s - long_strike)


def close_at_settlement(side: Side, settle_s: float) -> Close:
    value = intrinsic(side.kind, side.short_strike, side.long_strike, settle_s)
    return Close(value, value, False, False, 0)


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


def _priced(row: dict, closes: dict[str, Close], cost: float) -> dict:
    out = {**row, "skipped": False, "fees": cost}
    for kind, close in closes.items():
        out[f"{kind}_short_exit_age_min"] = close.short_age
        out[f"{kind}_long_exit_age_min"] = close.long_age
    out["debit_mid"] = sum(close.debit_mid for close in closes.values())
    out["debit_nat"] = sum(close.debit_nat for close in closes.values())
    out["clipped_mid"] = any(close.clipped_mid for close in closes.values())
    out["clipped_nat"] = any(close.clipped_nat for close in closes.values())
    out["exit_stale_legs"] = sum(close.stale_legs for close in closes.values())
    for pricing in ("mid", "nat"):
        credit = row[f"credit_{pricing}"]
        gross = (credit - out[f"debit_{pricing}"]) * POINT_DOLLARS
        max_risk = (WIDTH - credit) * POINT_DOLLARS
        out[f"pnl_gross_{pricing}"] = gross
        out[f"pnl_net_{pricing}"] = gross - cost
        out[f"max_risk_{pricing}"] = max_risk
        out[f"pnl_pct_risk_{pricing}"] = _pct(gross - cost, max_risk)
    return out


def simulate_day(
    day: str, frame: pd.DataFrame, *, settle_s: float, close_ct: str
) -> list[dict]:
    """Every (entry, structure, exit_policy) row of one day.

    `frame` is the day's extract in time order (`read_day`); `settle_s` and
    `close_ct` are the day's readings from day_features.
    """
    trades = frame.loc[frame["is_0dte"] & ~frame["canceled"]]
    spots = spot_rows(frame)
    exits = exit_book(trades, _at(day, EXIT_CLOCK))
    rows = []
    for entry in ENTRIES:
        at = _at(day, entry)
        spot = spot_at(spots, at)
        book = book_at(trades, at)
        sides = {kind: price_side(book, spot, kind) for kind in SIDES}
        for structure, kinds in STRUCTURES.items():
            base = _entry_columns(day, entry, structure, spot, sides)
            used = [sides[kind] for kind in kinds]

            hold = {**base, "exit_policy": HOLD_1430, "exit_time": EXIT_CLOCK}
            if base["skip_reason"] is not None:
                rows.append(_skipped(hold))
            else:
                closes = {side.kind: close_at_exit(side, exits) for side in used}
                rows.append(_priced(hold, closes, fees(len(used), HOLD_1430)))

            settle = {**base, "exit_policy": SETTLEMENT, "exit_time": close_ct}
            if settle["skip_reason"] is None and math.isnan(settle_s):
                settle["skip_reason"] = NO_SETTLEMENT
            if settle["skip_reason"] is not None:
                rows.append(_skipped(settle))
            else:
                closes = {
                    side.kind: close_at_settlement(side, settle_s) for side in used
                }
                rows.append(_priced(settle, closes, fees(len(used), SETTLEMENT)))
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
    per_structure = hold.groupby("structure", sort=False)
    clipped = per_structure[["clipped_mid", "clipped_nat"]].sum()
    lines.append(
        "clipped closes at 14:30, mid / natural: "
        + ", ".join(
            f"{s} {int(clipped.loc[s, 'clipped_mid'])} / {int(clipped.loc[s, 'clipped_nat'])}"
            for s in STRUCTURES
        )
    )
    stale = per_structure["exit_stale_legs"].sum()
    lines.append(
        "exit_stale_legs at 14:30: "
        + ", ".join(f"{s} {int(stale.loc[s])}" for s in STRUCTURES)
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
        day_rows = simulate_day(
            day,
            read_day(extract_path(data_dir, day)),
            settle_s=float(readings[day]["settle_s"]),
            close_ct=str(readings[day]["close_ct"]),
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
    sys.exit(main())
