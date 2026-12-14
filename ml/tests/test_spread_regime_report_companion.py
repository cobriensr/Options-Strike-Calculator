"""Tests for src.spread_regime.report_companion: the local-only companion's
per-day tables."""

from __future__ import annotations

import re

from spread_regime_report_fixtures import HOLD, study

from src.spread_regime import (
    report_analysis,
    report_companion,
    report_format,
    report_rules,
    simulate,
)

PNL_SUMS = ["pnl_net_mid", "pnl_net_nat", "pnl_gross_mid", "pnl_gross_nat"]


def _table(text: str, heading: str) -> tuple[list[str], list[list[str]]]:
    """The headers and body rows of the first table under `heading`."""
    lines = text.splitlines()
    table = []
    for line in lines[lines.index(heading) + 1 :]:
        if line.startswith("## "):
            break
        if line.startswith("|"):
            table.append([cell.strip() for cell in line.strip("|").split("|")])
    return table[0], table[2:]


def test_the_day_pnl_table_shows_gross_beside_every_net_column():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_companion.companion_report(analysis, "2026-12-13")
    headers, rows = _table(text, "## Day P&L")
    specs = report_companion.PNL_COLUMNS
    expected = ["Date", "Sample", "G bucket"]
    for structure, policy, pricing in specs:
        name = (
            f"{report_rules.STRUCTURE_LABELS[structure]} "
            f"{report_rules.POLICY_LABELS[policy]}"
            f"{' natural' if pricing == 'nat' else ''}"
        )
        expected += [f"{name} net", f"{name} gross"]
    assert headers == expected
    assert "net and gross (before fees)" in text
    # Every cell is the day's sum over its entries, straight from the trades.
    sums = trades.groupby(["date", "structure", "exit_policy"])[PNL_SUMS].sum()
    assert [row[0] for row in rows] == list(analysis.days.index)
    for row in rows:
        for i, (structure, policy, pricing) in enumerate(specs):
            day = sums.loc[(row[0], structure, policy)]
            net, gross = row[3 + 2 * i], row[4 + 2 * i]
            assert net == report_format.money(day[f"pnl_net_{pricing}"])
            assert gross == report_format.money(day[f"pnl_gross_{pricing}"])
    # Fees separate the two in every column, so no column repeats its net.
    for i in range(len(specs)):
        assert any(row[3 + 2 * i] != row[4 + 2 * i] for row in rows), specs[i]


def test_the_worked_example_states_gross_beside_net_at_mid_and_natural():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_companion.companion_report(analysis, "2026-12-13")
    rows = analysis.trades
    held = rows[
        (rows["sample"] == report_rules.OOS_SAMPLE.name)
        & (rows["structure"] == "put_spread")
        & (rows["exit_policy"] == HOLD)
        & ~rows["skipped"]
    ].sort_values(["date", "entry"])
    # The example's rule: the credit closest to the OOS median, earliest on a tie.
    row = held.loc[(held["credit_mid"] - held["credit_mid"].median()).abs().idxmin()]
    settled = rows[
        (rows["date"] == row["date"])
        & (rows["entry"] == row["entry"])
        & (rows["structure"] == "put_spread")
        & (rows["exit_policy"] == simulate.SETTLEMENT)
    ].iloc[0]
    dollars = report_format.dollars
    assert f"On {row['date']} at {row['entry']} CT" in text
    assert (
        f"It grossed {dollars(row['pnl_gross_mid'])} at mid and "
        f"{dollars(row['pnl_gross_nat'])} at natural; fees were "
        f"{dollars(row['fees'])}, so it netted {dollars(row['pnl_net_mid'])} at "
        f"mid and {dollars(row['pnl_net_nat'])} at natural."
    ) in text
    assert (
        f"Held to settlement it would have grossed "
        f"{dollars(settled['pnl_gross_mid'])} and, with no closing fee "
        f"({dollars(settled['fees'])} in fees), netted "
        f"{dollars(settled['pnl_net_mid'])}."
    ) in text
    # Fees separate gross from net, and settlement pays no closing fee, so the
    # check can tell every figure apart.
    assert row["pnl_gross_mid"] != row["pnl_net_mid"]
    assert settled["pnl_gross_mid"] != settled["pnl_net_mid"]
    assert settled["fees"] < row["fees"]


def test_the_worked_example_names_a_skipped_settlement_rather_than_print_zeros():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_companion.companion_report(analysis, "2026-12-13")
    day, entry = re.search(r"On (\S+) at (\S+) CT", text).groups()
    # simulate skips the settlement row of a day with no settlement spot.
    settlement = (
        (trades["date"] == day)
        & (trades["entry"] == entry)
        & (trades["structure"] == "put_spread")
        & (trades["exit_policy"] == simulate.SETTLEMENT)
    )
    assert settlement.sum() == 1
    trades.loc[settlement, "skipped"] = True
    trades.loc[settlement, "skip_reason"] = simulate.NO_SETTLEMENT
    trades.loc[settlement, ["fees", *PNL_SUMS]] = 0.0
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_companion.companion_report(analysis, "2026-12-13")
    assert f"On {day} at {entry} CT" in text
    assert f"Held to settlement: no settlement ({simulate.NO_SETTLEMENT})." in text
    assert "Held to settlement it would have grossed" not in text
