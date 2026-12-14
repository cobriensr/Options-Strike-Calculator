"""Tests for src.spread_regime.report_companion: the local-only companion's
per-day tables."""

from __future__ import annotations

from spread_regime_report_fixtures import study

from src.spread_regime import (
    report_analysis,
    report_companion,
    report_format,
    report_rules,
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
