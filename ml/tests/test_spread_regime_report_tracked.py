"""Tests for src.spread_regime.report_tracked: the tracked report carries no
date-level value, hides cells over too few days and names its setup."""

from __future__ import annotations

import dataclasses
import re

import numpy as np
from spread_regime_report_fixtures import (
    EARLY_DAY,
    HOLD,
    MISSING_G_DAY,
    OOS_DATES,
    study,
)

from src.spread_regime import (
    report_analysis,
    report_companion,
    report_format,
    report_rules,
    report_stats,
    report_tracked,
)

# ── The tracked report ──────────────────────────────────────────────────────

ALLOWED_DATES = {
    report_rules.IS_SAMPLE.start,
    report_rules.IS_SAMPLE.end,
    report_rules.OOS_SAMPLE.start,
    report_rules.OOS_SAMPLE.end,
}
FULL_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
MONTH_DAY = re.compile(r"(?<![\d-])(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?!\d)")


def test_the_tracked_report_carries_no_date_level_string():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    run_date = "2026-12-13"
    text = report_tracked.tracked_report(analysis, run_date)
    assert set(FULL_DATE.findall(text)) <= ALLOWED_DATES | {run_date}
    stripped = FULL_DATE.sub("", text)
    assert MONTH_DAY.findall(stripped) == []
    # The fixture's dates are there to leak: the companion carries them.
    companion = report_companion.companion_report(analysis, run_date)
    assert EARLY_DAY in companion
    assert MISSING_G_DAY in companion
    assert all(day in companion for day in OOS_DATES)


def test_the_leak_check_would_catch_a_day_in_either_form():
    leaked = "deep days: 2026-07-14 (-120.5), and 07-15 -80.0"
    assert FULL_DATE.findall(leaked) == ["2026-07-14"]
    assert MONTH_DAY.findall(FULL_DATE.sub("", leaked)) == [("07", "15")]
    assert MONTH_DAY.findall("08:30–08:49, 5-day blocks, IQR 10.5–20.0") == []


def test_a_descriptive_cell_over_two_days_shows_its_day_count_only():
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10:12]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    day_features.loc[oos, "g_raw"] = day_features.loc[oos, "g_norm"] * 2.0
    analysis = report_analysis.analyze(trades, day_features, manifest)
    oos_days = analysis.days.loc[
        analysis.days["sample"] == report_rules.OOS_SAMPLE.name
    ]
    assert (oos_days["bucket"] == report_rules.DEEP).sum() == 2
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in text.splitlines()
        if line.startswith("|") and "deep negative" in line
    ]
    small = [cells for cells in rows if "2" in cells]
    # Section 1's 12 OOS rows, plus sections 3 and 6.
    assert len(small) >= 12 + 3 + 3
    for cells in small:
        after = " ".join(cells[cells.index("2") + 1 :])
        assert not re.search(r"\d\.\d", after), cells
    two_days = report_analysis.Cell(2, 10.5, 10.5, 12.25, 1.5, 5, 6)
    assert report_format.cell_values(two_days) == ["2", "–", "–", "–", "–"]
    assert report_format.cell_values(two_days, risk=True) == ["2", *["–"] * 5]
    three = report_analysis.Cell(3, 10.5, 10.5, 15.7, 1.25, 6, 9)
    assert report_format.cell_values(three) == [
        "3",
        "10.50",
        "10.50",
        "15.70",
        "66.7% of 9",
    ]
    assert report_format.cell_values(three, risk=True) == [
        "3",
        "10.50",
        "10.50",
        "15.70",
        "1.25%",
        "66.7% of 9",
    ]


def test_hypothesis_values_over_two_days_stay_out_of_the_text():
    # H1a out of sample compares 2 deep days with the rest, and H1b pairs the
    # same 2: no value over them may reach the table, a line or the headline.
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10:12]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    oos_name = report_rules.OOS_SAMPLE.name
    h1a = analysis.results[(oos_name, "H1a")]
    h1b = analysis.results[(oos_name, "H1b")]
    assert (h1a.n, h1b.n) == (2, 2)
    hidden = [h1a.diff, h1a.gross_diff, h1a.mean_a, h1a.sensitivity, h1a.sd]
    hidden += [h1b.diff, h1b.gross_diff, h1b.mean_a, h1b.mean_b, h1b.sd]
    for value in hidden:
        for form in (report_format.money(value), report_format.dollars(value)):
            assert form not in text, form
    for key in ("H1a", "H1b"):
        row = next(line for line in text.splitlines() if line.startswith(f"| {key} |"))
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        assert cells[4:6] == ["–", "–"], cells  # OOS net and gross mean diff
    # The other days' mean is over 37 days: it stays.
    assert report_format.money(h1a.mean_b) in text
    assert report_format.money(analysis.results[("IS", "H1a")].diff) in text


def test_every_pnl_table_shows_gross_beside_net_and_some_percent_of_risk():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    sections = {
        int(part.split(".", 1)[0]): part
        for part in text.split("\n### ")[1:]
        if part[0].isdigit()
    }
    for number in (1, 2, 3, 4, 5, 9, 11):
        header = next(
            line for line in sections[number].splitlines() if line.startswith("|")
        )
        assert "net" in header.lower() and "gross" in header.lower(), number
        assert ("% of risk" in header) is (number in (1, 3, 5)), number
    put = report_analysis.cell(
        report_format.select_rows(
            analysis.trades,
            sample=report_rules.OOS_SAMPLE.name,
            structure="put_spread",
            exit_policy=HOLD,
        )
    )
    headline = next(
        line for line in text.splitlines() if line.startswith("- the put spread")
    )
    for needed in (
        f"{report_format.dollars(put.mean)} a day net",
        f"{report_format.dollars(put.gross_mean)} gross",
        f"{put.risk_pct:.2f}% of its max risk",
    ):
        assert needed in headline, needed
    for sample in ("OOS", "IS"):
        assert f"{sample} gross mean diff $/day (untested)" in text


def test_the_data_quality_section_counts_stale_unshifted_and_dropped_legs():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    assert "### 14. Data-quality counts (descriptive, no test)" in text
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in text.split("### 14.")[1].splitlines()
        if line.startswith("| OOS |")
    ]
    held = report_format.select_rows(
        analysis.trades, sample="OOS", structure="put_spread", exit_policy=HOLD
    )
    traded = held.loc[~held["skipped"]]
    stale = int((traded["exit_stale_legs"] > 0).sum())
    unmarked = int(traded["unmarked_minutes"].sum())
    marked = int(traded["marked_minutes"].sum())
    assert stale > 0 and unmarked > 0
    exits = next(r for r in rows if r[1:3] == ["14:30 exit", "put spread"])
    assert exits[3] == str(len(traded))
    assert exits[4] == f"{stale} ({report_format.share(stale, len(traded))})"
    assert f"{unmarked:,}" in exits and f"{marked:,}" in exits
    assert report_format.share(unmarked, marked + unmarked) in exits
    entries = next(r for r in rows if len(r) == 8 and r[1] == "put spread")
    dropped = int(held["put_old_delta_drops"].sum())
    with_drop = int((held["put_old_delta_drops"] > 0).sum())
    assert entries[2] == str(len(held))
    assert entries[-2:] == [
        f"{with_drop} ({report_format.share(with_drop, len(held))})",
        f"{dropped:,}",
    ]


def test_an_interval_clear_of_zero_whose_ranks_do_not_reject_is_named():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    key = (report_rules.OOS_SAMPLE.name, "H3")
    carried = dataclasses.replace(
        analysis.results[key], interval=(10.62, 338.55), p=0.412
    )
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: carried}),
        "2026-12-13",
    )
    named = "H3 OOS (90% interval [10.62, 338.55], one-sided p 0.412)"
    assert named in text
    assert "carried by a few large days" in text
    assert "the typical day doesn't differ" in text
    # The plain-language line says it too, where the owner reads first.
    plain = next(line for line in text.splitlines() if line.startswith("- **H3**"))
    assert "clears 0 on the claimed side in OOS (p 0.412)" in plain
    assert "a few large days carry the mean" in plain
    rejected = dataclasses.replace(carried, p=0.01)
    text = report_tracked.tracked_report(
        dataclasses.replace(analysis, results={**analysis.results, key: rejected}),
        "2026-12-13",
    )
    assert "H3 OOS (90% interval" not in text


def test_the_tracked_report_names_the_setup_and_every_hypothesis():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    text = report_tracked.tracked_report(analysis, "2026-12-13")
    for needed in (
        "definition 3",
        "14:30",
        "mid",
        "natural",
        "$1.30",
        report_rules.IS_SAMPLE.start,
        report_rules.OOS_SAMPLE.end,
        f"{analysis.deep_cut:.4f}",
        "descriptive, no test",
        "Worked example",
        "Bootstrap check",
        "centre",
        "90% circular-block bootstrap",
        "wraps to its first",
    ):
        assert needed in text, needed
    for key in report_stats.HYPOTHESES:
        assert f"| {key} |" in text, key
    # The circular blocks weight every day alike: no edge effect to explain.
    for gone in ("moving-block", "n − 4", "fewer blocks"):
        assert gone not in text, gone
