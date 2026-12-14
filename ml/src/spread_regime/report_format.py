"""Number and table formatting shared by the spread-regime report writers."""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np
import pandas as pd

from src.spread_regime.report_analysis import Cell
from src.spread_regime.report_rules import (
    MIN_TRACKED_DAYS,
    MISSING,
    TOO_FEW,
    V_HIGH,
    V_LOW,
    V_MIDDLE,
)
from src.spread_regime.report_stats import Result

# ── Formatting ──────────────────────────────────────────────────────────────


def format_interval(interval: tuple[float, float] | None) -> str:
    if interval is None:
        return TOO_FEW
    low, high = interval
    return f"[{money(low)}, {money(high)}]"


def money(value: float) -> str:
    return "n/a" if pd.isna(value) else f"{value:,.2f}"


def dollars(value: float) -> str:
    if pd.isna(value):
        return "n/a"
    return f"{'-' if value < 0 else ''}${abs(value):,.2f}"


def share(part: int, whole: int) -> str:
    return "n/a" if whole == 0 else f"{100 * part / whole:.1f}%"


def pvalue(p: float) -> str:
    if pd.isna(p):
        return "n/a"
    return "<0.001" if p < 0.001 else f"{p:.3f}"


def md_table(headers: Sequence[str], rows: Sequence[Sequence[str]]) -> list[str]:
    lines = [
        "| " + " | ".join(headers) + " |",
        "|" + "|".join("---" for _ in headers) + "|",
    ]
    lines += ["| " + " | ".join(row) + " |" for row in rows]
    return [*lines, ""]


def percent(value: float) -> str:
    return "n/a" if pd.isna(value) else f"{value:.2f}%"


def count(value: int) -> str:
    return f"{int(value):,}"


def win_text(c: Cell) -> str:
    return f"{share(c.wins, c.trades)} of {c.trades}"


# ── Too few days ────────────────────────────────────────────────────────────

HIDDEN = "–"  # a table cell over too few days
HIDDEN_TEXT = f"not shown (under {MIN_TRACKED_DAYS} days)"  # the same, in a line


def hidden(*days: int) -> bool:
    """Whether a value over groups of these day counts stays out of the tracked
    report: any group of 1 or 2 days, whose values would be those days' own."""
    return any(0 < n < MIN_TRACKED_DAYS for n in days)


def result_days(result: Result) -> tuple[int, ...]:
    """The day counts a hypothesis result's values rest on: its pairs, or both
    of its groups."""
    return (result.n,) if result.paired else (result.n, result.n_b)


def cell_values(c: Cell, *, risk: bool = False) -> list[str]:
    """Days, net mean and median, gross mean, the net % of risk (with `risk`)
    and the win rate; a cell over fewer than 3 days shows its day count only."""
    values = [money(c.mean), money(c.median), money(c.gross_mean)]
    if risk:
        values.append(percent(c.risk_pct))
    values.append(win_text(c))
    if hidden(c.days):
        values = [HIDDEN] * len(values)
    return [str(c.days), *values]


def day_headers(*, risk: bool = False) -> list[str]:
    """The headers over `cell_values`."""
    return [
        "Days",
        "Net mean $/day",
        "Net median $/day",
        "Gross mean $/day",
        *([f"Net {RISK_HEADER}"] if risk else []),
        "Win (definition 3)",
    ]


def select_rows(trades: pd.DataFrame, **match) -> pd.DataFrame:
    mask = np.ones(len(trades), dtype=bool)
    for name, value in match.items():
        if isinstance(value, (list, tuple, set)):
            mask &= trades[name].isin(list(value)).to_numpy()
        else:
            mask &= (trades[name] == value).to_numpy()
    return trades.loc[mask]


def v_label(tercile: str, cuts: tuple[float, float]) -> str:
    low, high = cuts
    return {
        V_LOW: f"low (≤ {low:.2f})",
        V_MIDDLE: f"middle ({low:.2f}–{high:.2f}]",
        V_HIGH: f"high (> {high:.2f})",
        MISSING: "missing",
    }[tercile]


RISK_HEADER = "% of risk/trade"  # of the net P&L, at mid
WIN_NOTE = (
    "Win is definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit, over the "
    "traded entries. Mean and median are of the day P&L (the sum of the day's "
    "three entries, a skipped entry counting $0), net of fees unless headed "
    "gross; gross is before fees. % of risk is the traded entries' mean net P&L "
    "as a percentage of each trade's max risk (1,000 − credit × 100)."
)
