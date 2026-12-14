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


def win_text(c: Cell) -> str:
    return f"{share(c.wins, c.trades)} of {c.trades}"


def cell_values(c: Cell) -> list[str]:
    """Days, mean, median and win rate; a cell over fewer than 3 days shows its
    day count only, since its values would be one or two days'."""
    if 0 < c.days < MIN_TRACKED_DAYS:
        return [str(c.days), "–", "–", "–"]
    return [str(c.days), money(c.mean), money(c.median), win_text(c)]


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


DAY_HEADERS = ["Days", "Mean $/day", "Median $/day", "Win (definition 3)"]
WIN_NOTE = (
    "Win is definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit, over the "
    "traded entries. Mean and median are of the day P&L (the sum of the day's "
    "three entries, a skipped entry counting $0)."
)
