"""Tests for src.spread_regime.report_tracked: the tracked report carries no
date-level value, hides cells over too few days and names its setup."""

from __future__ import annotations

import re

import numpy as np
from spread_regime_report_fixtures import (
    EARLY_DAY,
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
    assert report_format.cell_values(report_analysis.Cell(2, 10.5, 10.5, 5, 6)) == [
        "2",
        "–",
        "–",
        "–",
    ]
    assert report_format.cell_values(report_analysis.Cell(3, 10.5, 10.5, 6, 9)) == [
        "3",
        "10.50",
        "10.50",
        "66.7% of 9",
    ]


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
