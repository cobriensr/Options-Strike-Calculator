"""Tests for src.spread_regime.report_plots: each plot's file, that the tracked
plots read the tracked days and draw no group under 3 days, nor a bar without a
mean, and that the local day curve draws every day."""

from __future__ import annotations

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import pytest
from spread_regime_report_fixtures import MISSING_G_DAY, NAN, OOS_DATES, study

from src.spread_regime import (
    report_analysis,
    report_plots,
    report_rules,
    simulate,
)

DEEP_LABEL = report_rules.BUCKET_LABELS[report_rules.DEEP]


@pytest.fixture
def saved(monkeypatch):
    """The figures the plots would save, by file name, kept open to look at."""
    figures = {}

    def keep(fig, path):
        figures[path.name] = fig
        return path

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


def test_write_plots_returns_the_paths_it_saved(tmp_path, monkeypatch):
    # The caller keeps what it is handed, so the paths come from the saves, in the
    # order of the plots, and each is a file on disk.
    plots = tmp_path / "plots"
    monkeypatch.setattr(report_plots, "PLOT_DIR", plots)
    trades, day_features, manifest = study()

    written = report_plots.write_plots(
        report_analysis.analyze(trades, day_features, manifest)
    )

    assert written == [plots / name for name in report_rules.PLOT_FILES]
    assert all(path.stat().st_size > 0 for path in written)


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


def study_analysis() -> report_analysis.Analysis:
    """The study, whose one missing-G day is held out of the tracked days."""
    analysis = report_analysis.analyze(*study())
    assert MISSING_G_DAY in analysis.held_out
    return analysis


def drawn_lines(ax) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """Each labelled line's x and y; the 0 rule is unlabelled."""
    return {
        line.get_label(): (np.asarray(line.get_xdata()), np.asarray(line.get_ydata()))
        for line in ax.get_lines()
        if not line.get_label().startswith("_")
    }


def sample_axes(figure, sample_row: int):
    """The three axes, one per structure, of one sample's row."""
    return figure.axes[3 * sample_row : 3 * sample_row + 3]


def test_the_cumulative_plot_steps_each_bucket_over_its_own_days_only(saved):
    analysis = study_analysis()
    report_plots.write_plots(analysis)
    view = report_analysis.tracked(analysis).days
    shorter = False
    for r, sample in enumerate(report_rules.SAMPLES):
        here = view.loc[view["sample"] == sample.name].sort_index()
        axes = sample_axes(saved[report_rules.CUMULATIVE_PLOT], r)
        for ax, structure in zip(axes, simulate.STRUCTURES):
            expected = {}
            for bucket in report_rules.G_BUCKETS:
                pnl = here.loc[
                    here["bucket"] == bucket,
                    report_rules.col(structure, simulate.HOLD_1430),
                ].to_numpy(dtype=float)
                if len(pnl) >= report_rules.MIN_TRACKED_DAYS:
                    label = f"{report_rules.BUCKET_LABELS[bucket]} (n={len(pnl)})"
                    expected[label] = (np.arange(1, len(pnl) + 1), np.cumsum(pnl))
                    shorter |= len(pnl) < len(here)
            lines = drawn_lines(ax)
            assert sorted(lines) == sorted(expected)
            for label, (x, y) in expected.items():
                np.testing.assert_array_equal(lines[label][0], x)
                np.testing.assert_allclose(lines[label][1], y)
    # Some bucket has fewer days than its sample, so its own count is tested.
    assert shorter


def test_the_settlement_plots_all_days_bars_read_the_tracked_days(saved):
    analysis = study_analysis()
    report_plots.write_plots(analysis)
    view = report_analysis.tracked(analysis).days
    for r, sample in enumerate(report_rules.SAMPLES):
        here = view.loc[view["sample"] == sample.name]
        axes = sample_axes(saved[report_rules.SETTLEMENT_PLOT], r)
        for ax, structure in zip(axes, simulate.STRUCTURES):
            ticks = [label.get_text() for label in ax.get_xticklabels()]
            assert ticks[-1] == f"all days\nn={len(here)}"
            # The 14:30 bars come first, then the settlement bars: the last of
            # each is its all-days bar.
            half = len(ax.patches) // 2
            for bar, exit_policy in (
                (ax.patches[half - 1], simulate.HOLD_1430),
                (ax.patches[-1], simulate.SETTLEMENT),
            ):
                pnl = here[report_rules.col(structure, exit_policy)]
                assert bar.get_height() == pytest.approx(pnl.mean())
    every = analysis.days.loc[analysis.days["sample"] == "OOS"]
    kept = view.loc[view["sample"] == "OOS"]
    # The held-out day moves the mean, so the bars above tell the two apart.
    for structure in simulate.STRUCTURES:
        pnl = report_rules.col(structure, simulate.HOLD_1430)
        assert every[pnl].mean() != pytest.approx(kept[pnl].mean())


def test_the_day_curve_steps_over_every_day_in_date_order(saved, tmp_path):
    analysis = study_analysis()
    report_plots.write_day_curve(analysis, tmp_path / "curve.png")
    for r, sample in enumerate(report_rules.SAMPLES):
        here = analysis.days.loc[analysis.days["sample"] == sample.name].sort_index()
        axes = sample_axes(saved["curve.png"], r)
        for ax, structure in zip(axes, simulate.STRUCTURES):
            ((label, (x, y)),) = drawn_lines(ax).items()
            assert label == f"all days (n={len(here)})"
            assert list(pd.to_datetime(x)) == list(pd.to_datetime(here.index))
            pnl = here[report_rules.col(structure, simulate.HOLD_1430)]
            np.testing.assert_allclose(y, np.cumsum(pnl.to_numpy(dtype=float)))
    # The local curve keeps the day the tracked plots hold out.
    assert MISSING_G_DAY in analysis.days.index


def test_a_plot_saves_to_its_path_and_makes_the_folder(tmp_path, capsys):
    fig, _ = plt.subplots()
    path = tmp_path / "new" / "folder" / "plot.png"
    assert report_plots.save(fig, path) == path
    assert path.stat().st_size > 0
    assert str(path) in capsys.readouterr().out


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
