"""Tests for src.spread_regime.report_plots: each plot's file, and that no group
under 3 days, and no bar without a mean, is drawn."""

from __future__ import annotations

import matplotlib.pyplot as plt
import numpy as np
import pytest
from spread_regime_report_fixtures import MISSING_G_DAY, NAN, OOS_DATES, study

from src.spread_regime import (
    report_analysis,
    report_plots,
    report_rules,
)

DEEP_LABEL = report_rules.BUCKET_LABELS[report_rules.DEEP]


@pytest.fixture
def saved(monkeypatch):
    """The figures the plots would save, by file name, kept open to look at."""
    figures = {}

    def keep(fig, name):
        figures[name] = fig

    monkeypatch.setattr(report_plots, "save", keep)
    yield figures
    for fig in figures.values():
        plt.close(fig)


def analysis_with_oos_deep_days(count: int) -> report_analysis.Analysis:
    """The study, with exactly `count` deep-negative days out of sample."""
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10 : 10 + count]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    analysis = report_analysis.analyze(trades, day_features, manifest)
    oos_days = analysis.days.loc[analysis.days["sample"] == "OOS"]
    assert (oos_days["bucket"] == report_rules.DEEP).sum() == count
    return analysis


def test_each_plot_saves_under_its_own_name(saved):
    trades, day_features, manifest = study()
    report_plots.write_plots(report_analysis.analyze(trades, day_features, manifest))
    named = (
        report_rules.CUMULATIVE_PLOT,
        report_rules.DISTRIBUTION_PLOT,
        report_rules.SETTLEMENT_PLOT,
    )
    assert tuple(saved) == named
    assert report_rules.PLOT_FILES == named


@pytest.mark.parametrize("deep_days", [0, 2])
def test_a_bucket_under_three_days_is_left_out_of_every_plot(saved, deep_days):
    report_plots.write_plots(analysis_with_oos_deep_days(deep_days))
    # Each figure is 2 x 3: the OOS row first, then IS, which keeps its deep days.
    oos_axes = slice(0, 3)
    is_axes = slice(3, 6)

    def line_labels(ax):
        return " ".join(line.get_label() for line in ax.get_lines())

    def tick_labels(ax):
        return " ".join(label.get_text() for label in ax.get_xticklabels())

    cumulative = saved[report_rules.CUMULATIVE_PLOT].axes
    assert all(DEEP_LABEL not in line_labels(ax) for ax in cumulative[oos_axes])
    assert all(DEEP_LABEL in line_labels(ax) for ax in cumulative[is_axes])

    distribution = saved[report_rules.DISTRIBUTION_PLOT].axes
    assert all(DEEP_LABEL not in tick_labels(ax) for ax in distribution[oos_axes])
    assert all(DEEP_LABEL in tick_labels(ax) for ax in distribution[is_axes])

    # Two bars (14:30 and settlement) for each group drawn. Out of sample every
    # other day is positive, so mild negative is empty: it draws no bar, not a 0
    # bar, and deep negative is left out, which leaves positive and all days.
    # In sample all four groups draw.
    bars = saved[report_rules.SETTLEMENT_PLOT].axes
    assert [len(ax.patches) for ax in bars] == [4, 4, 4, 8, 8, 8]


@pytest.mark.parametrize(
    ("days", "expected"), [(0, False), (1, False), (2, False), (3, True), (40, True)]
)
def test_a_group_is_drawn_from_three_days(days, expected):
    assert report_plots.drawn(days) is expected


def test_a_bar_needs_a_mean_and_three_days():
    # The last group has days but no mean (its column all NaN): no bar either.
    means = [12.0, NAN, 30.0, -8.0, NAN]
    days = [5, 0, 2, 3, 4]
    assert report_plots.bars_drawn(means, days).tolist() == [
        True,
        False,
        False,
        True,
        False,
    ]
