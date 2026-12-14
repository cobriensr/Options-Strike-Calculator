"""The spread-regime report's companion: every per-day table. Local only:
docs/tmp/ is gitignored and the file is never added, since the repo is public.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from src.spread_regime import manage
from src.spread_regime.pricing import EXIT_CLOCK
from src.spread_regime.report_analysis import (
    Analysis,
    day_masks,
    settlement_gap,
)
from src.spread_regime.report_format import (
    dollars,
    md_table,
    money,
    select_rows,
)
from src.spread_regime.report_rules import (
    BUCKET_LABELS,
    MISSING,
    OOS_SAMPLE,
    POLICY_LABELS,
    PORT_DEEP_NEG,
    SAMPLES,
    STRUCTURE_LABELS,
    col,
)
from src.spread_regime.simulate import (
    HOLD_1430,
    SETTLEMENT,
)

# ── The companion (local only) ──────────────────────────────────────────────


def companion_report(analysis: Analysis, run_date: str) -> str:
    """Every per-day table. Never commit this file: it holds per-day values
    computed from Unusual Whales data, and the repo is public."""
    lines = [
        f"# Credit-spread backtest by morning regime: per-day companion, run {run_date}",
        "",
        "**Local only. Never add this file to git**: it holds per-day values "
        "computed from Unusual Whales data, and the repo is public. The tracked "
        "report beside it carries the aggregates.",
        "",
        "## Excluded days",
        "",
    ]
    excluded = analysis.excluded
    if excluded.empty:
        lines += ["None.", ""]
    else:
        lines += md_table(
            ["Date", "Sample", "Reason", "Detail"],
            excluded[["date", "sample", "reason", "detail"]].astype(str).to_numpy(),
        )
    lines += _day_readings(analysis)
    lines += _day_pnl_table(analysis)
    lines += _day_lists(analysis)
    lines += _real_trade(analysis)
    return "\n".join(lines).rstrip() + "\n"


def _fmt(value, digits: int = 4) -> str:
    if value is None or pd.isna(value):
        return ""
    if isinstance(value, (bool, np.bool_)):
        return "yes" if value else "no"
    if isinstance(value, (int, np.integer)):
        return str(value)
    if isinstance(value, (float, np.floating)):
        return f"{value:.{digits}f}"
    return str(value)


def _day_readings(analysis: Analysis) -> list[str]:
    days = analysis.days
    rows = [
        [
            day,
            row["sample"],
            _fmt(row["g_raw"]),
            _fmt(row["g_norm"]),
            BUCKET_LABELS[row["bucket"]],
            _fmt(row["trailing_cut"]),
            BUCKET_LABELS[row["trailing_bucket"]],
            _fmt(row["vix1d_open"], 2),
            row["v_tercile"],
            _fmt(row["r_fires"]),
            _fmt(row["i_known_at"]),
            _fmt(row["h3_fire_time"]),
            _fmt(row["h3_fire_reason"]),
            _fmt(row["settle_s"], 2),
            _fmt(row["port_g_whole_day"], 3),
        ]
        for day, row in days.iterrows()
    ]
    headers = [
        "Date",
        "Sample",
        "G_raw",
        "G_norm",
        "G bucket",
        "Trailing cut",
        "Trailing bucket",
        "VIX1D open",
        "V tercile",
        "R fires",
        "I known at",
        "H3 fire",
        "H3 reason",
        "Settle S",
        "Whole-day G",
    ]
    return ["## Day readings", "", *md_table(headers, rows)]


PNL_COLUMNS = [
    ("put_spread", HOLD_1430, "mid"),
    ("put_spread", HOLD_1430, "nat"),
    ("put_spread", SETTLEMENT, "mid"),
    ("put_spread", manage.STOP_2X, "mid"),
    ("put_spread", manage.H3_MANAGED, "mid"),
    ("call_spread", HOLD_1430, "mid"),
    ("call_spread", HOLD_1430, "nat"),
    ("call_spread", SETTLEMENT, "mid"),
    ("call_spread", manage.STOP_2X, "mid"),
    ("condor", HOLD_1430, "mid"),
    ("condor", HOLD_1430, "nat"),
    ("condor", SETTLEMENT, "mid"),
    ("condor", manage.STOP_2X, "mid"),
]


def _day_pnl_table(analysis: Analysis) -> list[str]:
    days = analysis.days
    present = [spec for spec in PNL_COLUMNS if col(*spec) in days.columns]
    gross = {"mid": "gross", "nat": "gross_nat"}  # each net pricing's twin
    columns = [
        name for s, p, q in present for name in (col(s, p, q), col(s, p, gross[q]))
    ]
    rows = [
        [
            day,
            row["sample"],
            BUCKET_LABELS[row["bucket"]],
            *[money(row[name]) for name in columns],
        ]
        for day, row in days.iterrows()
    ]
    labels = [
        f"{STRUCTURE_LABELS[s]} {POLICY_LABELS[p]}{' natural' if q == 'nat' else ''}"
        for s, p, q in present
    ]
    headers = [
        "Date",
        "Sample",
        "G bucket",
        *[f"{label} {kind}" for label in labels for kind in ("net", "gross")],
    ]
    return [
        "## Day P&L",
        "",
        "Dollars a day, the sum of the three entries (a skip is $0), net and "
        "gross (before fees); mid unless marked natural.",
        "",
        *md_table(headers, rows),
    ]


def _day_lists(analysis: Analysis) -> list[str]:
    days = analysis.days
    lines = ["## Day lists", ""]
    for sample in SAMPLES:
        here = days.loc[days["sample"] == sample.name]
        masks = day_masks(here)
        changed = here.loc[masks.changed]
        lines += [
            f"### {sample.name}",
            "",
            f"- G_norm deep negative: {_dates(here.index[masks.g_deep])}",
            f"- Whole-day G deep (≤ {PORT_DEEP_NEG:g}): "
            f"{_dates(here.index[masks.port_deep])}",
            f"- Both: {_dates(here.index[masks.g_deep & masks.port_deep])}",
            "- G_raw and whole-day G of opposite sign: "
            f"{_dates(here.index[masks.disagree])}",
            f"- G missing: {_dates(here.index[here['bucket'] == MISSING])}",
            "- Bucket changed under the trailing cut: "
            + (
                ", ".join(
                    f"{day} ({BUCKET_LABELS[r['bucket']]} → "
                    f"{BUCKET_LABELS[r['trailing_bucket']]})"
                    for day, r in changed.iterrows()
                )
                or "none"
            ),
            f"- H3 fired: {_dates(here.index[here['h3_fired'].astype(bool)])}",
            "",
        ]
    gap = settlement_gap(analysis.trades)
    lines += ["### Settlement-gap spreads", ""]
    if gap.empty:
        lines += ["None.", ""]
    else:
        lines += md_table(
            ["Date", "Entry", "Structure", "Side", "Short", "Settle S", "Distance"],
            [
                [
                    r["date"],
                    r["entry"],
                    STRUCTURE_LABELS[r["structure"]],
                    r["side"],
                    _fmt(r["short"], 0),
                    _fmt(r["settle_s"], 2),
                    _fmt(r["distance"], 2),
                ]
                for _, r in gap.iterrows()
            ],
        )
    return lines


def _dates(index) -> str:
    values = list(index)
    return ", ".join(values) if values else "none"


def _real_trade(analysis: Analysis) -> list[str]:
    """The worked example on a real trade: the OOS put spread held to 14:30 whose
    mid credit is closest to the OOS median (the earliest on a tie)."""
    trades = analysis.trades
    held = select_rows(
        trades,
        sample=OOS_SAMPLE.name,
        structure="put_spread",
        exit_policy=HOLD_1430,
        skipped=False,
    ).sort_values(["date", "entry"])
    lines = ["## Worked example on a real trade", ""]
    if held.empty:
        return [*lines, "No out-of-sample put spread traded.", ""]
    median = float(held["credit_mid"].median())
    row = held.loc[(held["credit_mid"] - median).abs().idxmin()]
    # report._inconsistencies refuses a traded entry with no settlement row.
    settle = select_rows(
        trades,
        date=row["date"],
        entry=row["entry"],
        structure="put_spread",
        exit_policy=SETTLEMENT,
    ).iloc[0]
    text = (
        f"On {row['date']} at {row['entry']} CT, with SPX at {row['spot_entry']:.2f}, "
        f"the {row['put_short']:.0f}/{row['put_long']:.0f} put spread sold for "
        f"{row['credit_mid']:.2f} at mid ({row['credit_nat']:.2f} natural), the "
        f"closest credit to the OOS median of {median:.2f}. At {EXIT_CLOCK} it was "
        f"bought back for {row['debit_mid']:.2f} at mid ({row['debit_nat']:.2f} "
        f"natural). It grossed {dollars(row['pnl_gross_mid'])} at mid and "
        f"{dollars(row['pnl_gross_nat'])} at natural; fees were "
        f"{dollars(row['fees'])}, so it netted {dollars(row['pnl_net_mid'])} at "
        f"mid and {dollars(row['pnl_net_nat'])} at natural."
    )
    if settle["skipped"]:
        text += f" Held to settlement: no settlement ({settle['skip_reason']})."
    else:
        text += (
            " Held to settlement it would have grossed "
            f"{dollars(settle['pnl_gross_mid'])} and, with no closing fee "
            f"({dollars(settle['fees'])} in fees), netted "
            f"{dollars(settle['pnl_net_mid'])}."
        )
    return [*lines, text, ""]
