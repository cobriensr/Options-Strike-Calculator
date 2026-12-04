"""
Unit tests for ml/visualize.py — smoke tests for all plot functions.

Each test calls a plot function with valid synthetic data, verifies no
exception is raised, and checks that the expected .png file was created.
PLOT_DIR is monkeypatched to a tmp_path so the real plots/ dir is untouched.

Run:
    cd ml && .venv/Scripts/python -m pytest test_visualize.py -v
"""

from typing import Any

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import pytest

# ── Helpers ───────────────────────────────────────────────────


def _make_viz_df(n: int = 20) -> pd.DataFrame:
    """Build a DataFrame with all columns the visualize.py plot functions need."""
    dates = pd.date_range("2026-03-01", periods=n, freq="B")
    rng = np.random.default_rng(42)

    structures = ["PUT CREDIT SPREAD", "CALL CREDIT SPREAD", "IRON CONDOR"]
    charm_patterns = [
        "all_negative",
        "all_positive",
        "mixed",
        "pcs_confirming",
        "ccs_confirming",
    ]
    range_cats = ["NARROW", "NORMAL", "WIDE", "EXTREME"]
    confidences = ["HIGH", "MODERATE", "LOW"]
    settlement_dirs = ["UP", "DOWN"]

    return pd.DataFrame(
        {
            # Volatility features
            "vix": rng.uniform(14, 28, n),
            "vix1d": rng.uniform(12, 30, n),
            "vix1d_vix_ratio": rng.uniform(0.8, 1.2, n),
            # GEX features
            "gex_oi_t1": rng.uniform(-50e9, 50e9, n),
            "gex_dir_t1": rng.uniform(-1, 1, n),
            "gex_vol_t1": rng.uniform(0, 1e9, n),
            # Greek features
            "agg_net_gamma": rng.uniform(-1e6, 1e6, n),
            "charm_slope": rng.uniform(-0.5, 0.5, n),
            "dte0_charm_pct": rng.uniform(-0.1, 0.1, n),
            # Flow features
            "flow_agreement_t1": rng.integers(0, 9, n).astype(float),
            "mt_ncp_t1": rng.uniform(-5e6, 5e6, n),
            "spx_ncp_t1": rng.uniform(-5e6, 5e6, n),
            "spy_ncp_t1": rng.uniform(-5e6, 5e6, n),
            "qqq_ncp_t1": rng.uniform(-5e6, 5e6, n),
            "spy_etf_ncp_t1": rng.uniform(-5e6, 5e6, n),
            "qqq_etf_ncp_t1": rng.uniform(-5e6, 5e6, n),
            "zero_dte_ncp_t1": rng.uniform(-5e6, 5e6, n),
            # Outcome columns
            "day_range_pts": rng.uniform(15, 80, n),
            "day_range_pct": rng.uniform(0.3, 1.5, n),
            "settlement": rng.uniform(5700, 5750, n),
            "day_open": rng.uniform(5700, 5750, n),
            "day_high": rng.uniform(5740, 5780, n),
            "day_low": rng.uniform(5670, 5710, n),
            "close_vs_open": rng.uniform(-30, 30, n),
            # Label columns
            "recommended_structure": rng.choice(structures, n),
            "structure_correct": rng.choice([True, False], n),
            "label_confidence": rng.choice(confidences, n),
            "charm_pattern": rng.choice(charm_patterns, n),
            "range_category": rng.choice(range_cats, n),
            "settlement_direction": rng.choice(settlement_dirs, n),
            # Day of week
            "day_of_week": [d.isoweekday() for d in dates],
        },
        index=dates,
    )


@pytest.fixture(autouse=True)
def _redirect_plot_dir(tmp_path, monkeypatch):
    """Redirect PLOT_DIR to a temporary directory for every test."""
    import visualize

    monkeypatch.setattr(visualize, "PLOT_DIR", tmp_path)


@pytest.fixture(autouse=True)
def _close_figures():
    """Close all matplotlib figures after each test to prevent memory leaks."""
    yield
    plt.close("all")


# ── Plot smoke tests ─────────────────────────────────────────


class TestPlotCorrelationHeatmap:
    """Smoke tests for plot_correlation_heatmap."""

    def test_creates_png(self, tmp_path):
        """Should create correlations.png without error."""
        from visualize import plot_correlation_heatmap

        df = _make_viz_df(20)
        plot_correlation_heatmap(df)

        assert (tmp_path / "correlations.png").exists()

    def test_skips_with_few_rows(self, tmp_path):
        """Should silently skip when fewer than 5 valid rows."""
        from visualize import plot_correlation_heatmap

        df = _make_viz_df(3)
        plot_correlation_heatmap(df)

        # File should NOT be created since we have < 5 rows
        assert not (tmp_path / "correlations.png").exists()


class TestPlotRangeByRegime:
    """Smoke tests for plot_range_by_regime."""

    def test_creates_png(self, tmp_path):
        """Should create range_by_regime.png without error."""
        from visualize import plot_range_by_regime

        df = _make_viz_df(20)
        plot_range_by_regime(df)

        assert (tmp_path / "range_by_regime.png").exists()


class TestPlotFlowReliability:
    """Smoke tests for plot_flow_reliability."""

    def test_creates_png(self, tmp_path):
        """Should create flow_reliability.png without error."""
        from visualize import plot_flow_reliability

        df = _make_viz_df(20)
        plot_flow_reliability(df)

        assert (tmp_path / "flow_reliability.png").exists()

    def test_skips_without_settlement_direction(self, tmp_path):
        """Should silently skip when settlement_direction is all NaN."""
        from visualize import plot_flow_reliability

        df = _make_viz_df(20)
        df["settlement_direction"] = np.nan
        plot_flow_reliability(df)

        assert not (tmp_path / "flow_reliability.png").exists()


class TestPlotGexVsRange:
    """Smoke tests for plot_gex_vs_range."""

    def test_creates_png(self, tmp_path):
        """Should create gex_vs_range.png without error."""
        from visualize import plot_gex_vs_range

        df = _make_viz_df(20)
        plot_gex_vs_range(df)

        assert (tmp_path / "gex_vs_range.png").exists()

    def test_raises_on_missing_columns(self, tmp_path):
        """Should raise KeyError when a required column is missing."""
        from visualize import plot_gex_vs_range

        df = _make_viz_df(20)
        df = df.drop(columns=["charm_pattern"])

        with pytest.raises(KeyError):
            plot_gex_vs_range(df)


class TestPlotTimeline:
    """Smoke tests for plot_timeline."""

    def test_creates_png(self, tmp_path):
        """Should create timeline.png without error."""
        from visualize import plot_timeline

        df = _make_viz_df(20)
        plot_timeline(df)

        assert (tmp_path / "timeline.png").exists()


class TestPlotStructureConfidence:
    """Smoke tests for plot_structure_confidence."""

    def test_creates_png(self, tmp_path):
        """Should create structure_confidence.png without error."""
        from visualize import plot_structure_confidence

        df = _make_viz_df(20)
        plot_structure_confidence(df)

        assert (tmp_path / "structure_confidence.png").exists()

    def test_skips_with_no_labels(self, tmp_path):
        """Should silently skip when structure_correct is all NaN."""
        from visualize import plot_structure_confidence

        df = _make_viz_df(20)
        df["structure_correct"] = np.nan
        plot_structure_confidence(df)

        assert not (tmp_path / "structure_confidence.png").exists()


class TestPlotDayOfWeek:
    """Smoke tests for plot_day_of_week."""

    def test_creates_png(self, tmp_path):
        """Should create day_of_week.png without error."""
        from visualize import plot_day_of_week

        df = _make_viz_df(20)
        plot_day_of_week(df)

        assert (tmp_path / "day_of_week.png").exists()


class TestPlotStationarity:
    """Smoke tests for plot_stationarity."""

    def test_creates_png(self, tmp_path):
        """Should create stationarity.png without error."""
        from visualize import plot_stationarity

        df = _make_viz_df(20)
        plot_stationarity(df)

        assert (tmp_path / "stationarity.png").exists()

    def test_skips_with_too_few_rows(self, tmp_path):
        """Should silently skip when window calculation yields < 3."""
        from visualize import plot_stationarity

        df = _make_viz_df(5)
        plot_stationarity(df)

        # window = min(10, 5 // 3) = 1, which is < 3, so it returns early
        assert not (tmp_path / "stationarity.png").exists()


# ── End-of-day labels ─────────────────────────────────────────


def _make_viz_df_with_eod_options(n: int = 20) -> pd.DataFrame:
    """_make_viz_df plus the two same-day options-volume columns the plots show."""
    df = _make_viz_df(n)
    rng = np.random.default_rng(11)
    df["opt_vol_pcr"] = rng.uniform(0.6, 1.6, n)
    df["opt_premium_ratio"] = rng.uniform(0.3, 0.7, n)
    return df


@pytest.fixture()
def saved(monkeypatch):
    """What each plot's text was when `save` got it, by file name.

    `save` closes the figure, so the text is read off the open one first. The
    real `save` still runs, into the tmp PLOT_DIR.
    """
    from matplotlib.colors import to_hex

    import visualize

    seen: dict[str, dict[str, Any]] = {}
    original = visualize.save

    def spy(fig, name):
        seen[name] = {
            "titles": [
                " ".join(
                    ax.get_title(loc=loc) for loc in ("left", "center", "right")
                ).strip()
                for ax in fig.axes
            ],
            "suptitle": fig.get_suptitle(),
            "xlabels": [ax.get_xlabel() for ax in fig.axes],
            "ylabels": [ax.get_ylabel() for ax in fig.axes],
            "ticks": [
                tick.get_text()
                for ax in fig.axes
                for tick in ax.get_xticklabels() + ax.get_yticklabels()
            ],
            # Per axis, for the plots with one panel per source.
            "yticklabels": [
                [t.get_text() for t in ax.get_yticklabels()] for ax in fig.axes
            ],
            "texts": [[t.get_text() for t in ax.texts] for ax in fig.axes],
            "bar_counts": [len(ax.patches) for ax in fig.axes],
            "fig_texts": [t.get_text() for t in fig.texts],
            # The bars drawn with the cyan "in both lists" border, by tick label.
            "cyan_bars": [
                [
                    label.get_text()
                    for label, bar in zip(ax.get_yticklabels(), ax.patches)
                    if to_hex(bar.get_edgecolor()) == "#1abc9c"
                ]
                for ax in fig.axes
            ],
        }
        original(fig, name)

    monkeypatch.setattr(visualize, "save", spy)
    return seen


class TestEndOfDayLabels:
    """opt_vol_pcr and opt_premium_ratio are the same day's totals, which are
    known only after the close. The research plots may show them against that
    day's outcome, but each says end of day."""

    def test_correlation_heatmap_labels_the_two_columns_eod(self, saved):
        from visualize import plot_correlation_heatmap

        plot_correlation_heatmap(_make_viz_df_with_eod_options())

        info = saved["correlations.png"]
        assert "Opt PCR (EOD)" in info["ticks"]
        assert "Prem Ratio (EOD)" in info["ticks"]
        assert "Opt PCR" not in info["ticks"]
        assert "Prem Ratio" not in info["ticks"]
        assert "End-of-Day" in info["titles"][0]

    def test_stationarity_panel_for_the_pcr_says_end_of_day(self, saved):
        from visualize import plot_stationarity

        plot_stationarity(_make_viz_df_with_eod_options())

        info = saved["stationarity.png"]
        panel = next(
            i for i, label in enumerate(info["ylabels"]) if "Options PCR" in label
        )
        assert info["ylabels"][panel] == "Options PCR (end of day)"
        assert "End-of-day" in info["titles"][panel]
        assert "10:00 CT" in info["titles"][panel]

    def test_stationarity_titles_only_the_end_of_day_panel(self, saved):
        from visualize import plot_stationarity

        plot_stationarity(_make_viz_df_with_eod_options())

        info = saved["stationarity.png"]
        titled = [
            label
            for label, title in zip(info["ylabels"], info["titles"], strict=True)
            if title
        ]
        assert titled == ["Options PCR (end of day)"]


# ── Dark pool, charm and IV labels ────────────────────────────


def _make_viz_df_with_dark_pool_and_iv(n: int = 20) -> pd.DataFrame:
    """_make_viz_df plus the dark-pool and IV columns the research plots show."""
    df = _make_viz_df(n)
    rng = np.random.default_rng(13)
    df["dp_total_premium"] = rng.uniform(1e8, 9e8, n)
    df["dp_support_resistance_ratio"] = np.where(np.arange(n) % 2 == 0, 1.5, 0.6)
    df["dp_concentration"] = rng.uniform(0.1, 0.9, n)
    df["iv_open"] = rng.uniform(10, 30, n)
    df["iv_crush_rate"] = rng.uniform(-1, 1, n)
    return df


class TestEndOfDayAndRetiredLabels:
    """The dark-pool prints, the charm pattern and slope, and the IV crush rate
    are built from the whole day, and iv_open comes from a monitor that stopped
    on 2026-04-30. The research plots may show them against the day's outcome,
    but each says so."""

    def test_correlation_heatmap_labels_each_column(self, saved):
        from visualize import plot_correlation_heatmap

        plot_correlation_heatmap(_make_viz_df_with_dark_pool_and_iv())

        ticks = saved["correlations.png"]["ticks"]
        for label in (
            "Charm Slope (EOD)",
            "DP Premium (EOD)",
            "DP S/R Ratio (EOD)",
            "DP Conc. (EOD)",
            "IV Crush (EOD, retired)",
            "IV Open (retired)",
        ):
            assert label in ticks
        for bare in (
            "Charm Slope",
            "DP Premium",
            "DP S/R Ratio",
            "DP Conc.",
            "IV Open",
        ):
            assert bare not in ticks

    def test_range_by_regime_says_the_charm_pattern_is_eod(self, saved):
        from visualize import plot_range_by_regime

        plot_range_by_regime(_make_viz_df(20))

        assert "Range by Charm Pattern (EOD)" in saved["range_by_regime.png"]["titles"]

    def test_gex_vs_range_says_the_charm_pattern_is_eod(self, saved):
        from visualize import plot_gex_vs_range

        plot_gex_vs_range(_make_viz_df(20))

        titles = saved["gex_vs_range.png"]["titles"]
        assert "GEX vs Range, by Charm Pattern (EOD)" in titles

    def test_stationarity_panels_for_the_dark_pool_and_iv_say_so(self, saved):
        from visualize import plot_stationarity

        plot_stationarity(_make_viz_df_with_dark_pool_and_iv())

        info = saved["stationarity.png"]
        panels = dict(zip(info["ylabels"], info["titles"], strict=True))
        assert "End-of-day total" in panels["DP Premium (EOD)"]
        assert "10:00 CT" in panels["DP Premium (EOD)"]
        assert "2026-04-30" in panels["IV Open (retired)"]
        assert panels["VIX"] == ""

    def test_dark_pool_plot_says_end_of_day_on_every_axis_and_title(self, saved):
        from visualize import plot_dark_pool_vs_range

        plot_dark_pool_vs_range(_make_viz_df_with_dark_pool_and_iv())

        info = saved["dark_pool_vs_range.png"]
        assert "End of Day" in info["suptitle"]
        assert len(info["titles"]) == 2
        assert all("EOD" in title for title in info["titles"])
        assert all("end of day" in label for label in info["xlabels"])


# ── Feature importance comparison ─────────────────────────────

_ABSENT = object()
_PLACEHOLDER = "No morning-safe model run yet"
_FOOTNOTE = "Cyan border = feature appears in both top lists (high-signal agreement)"
_STAMP = "2026-12-05T15:00:00+00:00"


def _write_run(
    root,
    name: str,
    timestamp: object,
    features: list[str],
    *,
    morning_safe: object = True,
    feature_count: int = 100,
) -> None:
    """Write one phase2_early experiment file under root/experiments."""
    import json

    exp_dir = root / "experiments"
    exp_dir.mkdir(exist_ok=True)
    run: dict[str, Any] = {
        "phase": "phase2_early",
        "timestamp": timestamp,
        "data": {"feature_count": feature_count},
        "feature_importance_top10": [
            [feat, round(0.5 - 0.05 * i, 4)] for i, feat in enumerate(features)
        ],
    }
    if morning_safe is not _ABSENT:
        run["morning_safe"] = morning_safe
    (exp_dir / name).write_text(json.dumps(run))


def _make_importance_df(n: int = 20) -> pd.DataFrame:
    """_make_viz_df plus one morning column and three leaky ones, each tracking
    structure_correct closely enough to top the ranking if it were allowed in."""
    df = _make_viz_df(n)
    rng = np.random.default_rng(5)
    signal = df["structure_correct"].astype(float).to_numpy()
    df["vix"] = signal * 3 + rng.normal(0, 0.1, n)
    df["gex_oi_slope"] = signal * 2 + rng.normal(0, 0.1, n)  # POST_CUT
    df["iv_open"] = signal * 2 + rng.normal(0, 0.1, n)  # RETIRED
    df["vix_close"] = signal * 2 + rng.normal(0, 0.1, n)  # OUTCOME
    return df


@pytest.fixture()
def ml_root(tmp_path, monkeypatch):
    """A scratch ML_ROOT, so no run is read from the real ml/experiments."""
    import visualize

    root = tmp_path / "ml"
    root.mkdir()
    monkeypatch.setattr(visualize, "ML_ROOT", root)
    return root


class TestFeatureImportanceComparison:
    """The left panel ranks morning columns only. The right panel shows the
    newest model run saved as morning-safe, or says there is none."""

    @staticmethod
    def _draw(saved) -> dict[str, Any]:
        from visualize import plot_feature_importance_comparison

        plot_feature_importance_comparison(_make_importance_df())
        return saved["feature_importance_comparison.png"]

    def test_left_panel_ranks_no_column_from_the_three_sets(self, saved, ml_root):
        from utils import OUTCOME_COLUMNS, POST_CUT_COLUMNS, RETIRED_COLUMNS

        left = self._draw(saved)["yticklabels"][0]

        assert left[0] == "vix"
        for leaky in ("gex_oi_slope", "iv_open", "vix_close"):
            assert leaky not in left
        barred = POST_CUT_COLUMNS | RETIRED_COLUMNS | OUTCOME_COLUMNS
        assert not barred.intersection(left)

    def test_right_panel_says_no_run_when_there_is_no_experiments_folder(
        self, saved, ml_root
    ):
        info = self._draw(saved)

        assert _PLACEHOLDER in info["texts"][1]
        assert info["bar_counts"][1] == 0
        assert info["bar_counts"][0] > 0

    def test_right_panel_ignores_runs_that_are_not_marked_morning_safe(
        self, saved, ml_root
    ):
        """Today's state: the newest run predates the flag."""
        stamp = "2026-04-13T00:44:02+00:00"
        _write_run(
            ml_root, "phase2_early_a.json", stamp, ["num__x"], morning_safe=_ABSENT
        )
        _write_run(
            ml_root, "phase2_early_b.json", stamp, ["num__y"], morning_safe=False
        )
        _write_run(
            ml_root, "phase2_early_c.json", stamp, ["num__z"], morning_safe="true"
        )

        info = self._draw(saved)

        assert _PLACEHOLDER in info["texts"][1]
        assert info["bar_counts"][1] == 0
        assert info["yticklabels"][1] == []

    def test_right_panel_takes_the_newest_morning_safe_run(self, saved, ml_root):
        # The older safe run has the most features and sorts last by file name:
        # neither may decide the pick. The newest run overall is not safe.
        _write_run(
            ml_root,
            "phase2_early_2026-12-09_v2.json",
            "2026-12-05T15:00:00+00:00",
            ["num__old_safe"],
            feature_count=119,
        )
        _write_run(
            ml_root,
            "phase2_early_2026-12-01_v2.json",
            "2026-12-08T15:00:00+00:00",
            ["num__new_safe_a", "num__new_safe_b"],
            feature_count=108,
        )
        _write_run(
            ml_root,
            "phase2_early_2026-12-05_v2.json",
            "2026-12-10T15:00:00+00:00",
            ["num__newer_but_leaky"],
            morning_safe=False,
            feature_count=120,
        )

        info = self._draw(saved)

        assert info["yticklabels"][1] == ["new_safe_a", "new_safe_b"]
        assert info["bar_counts"][1] == 2
        assert _PLACEHOLDER not in info["texts"][1]

    def test_newest_is_decided_by_the_instant_not_the_text_of_the_timestamp(
        self, saved, ml_root
    ):
        # 22:00 at -05:00 is 03:00 UTC on the 6th: later than 01:00 UTC on the 6th
        # although the text sorts earlier.
        _write_run(
            ml_root, "phase2_early_a.json", "2026-12-06T01:00:00+00:00", ["num__early"]
        )
        _write_run(
            ml_root, "phase2_early_b.json", "2026-12-05T22:00:00-05:00", ["num__late"]
        )

        assert self._draw(saved)["yticklabels"][1] == ["late"]

    def test_a_corrupt_experiment_file_is_skipped_not_fatal(
        self, saved, ml_root, capsys
    ):
        _write_run(
            ml_root, "phase2_early_good.json", "2026-12-05T15:00:00+00:00", ["num__ok"]
        )
        (ml_root / "experiments" / "phase2_early_bad.json").write_text("{not json")

        info = self._draw(saved)

        assert info["yticklabels"][1] == ["ok"]
        assert "phase2_early_bad.json" in capsys.readouterr().out

    @pytest.mark.parametrize("stamp", ["not a time", "", None, 20261205])
    def test_a_morning_safe_run_without_a_usable_timestamp_is_not_picked(
        self, saved, ml_root, capsys, stamp
    ):
        _write_run(ml_root, "phase2_early_a.json", stamp, ["num__x"])

        info = self._draw(saved)

        assert _PLACEHOLDER in info["texts"][1]
        assert "phase2_early_a.json" in capsys.readouterr().out

    def test_a_timestamp_without_an_offset_is_read_as_utc(self, saved, ml_root):
        # The naive 04:00 is 04:00 UTC, an hour after the aware 03:00 UTC.
        _write_run(
            ml_root, "phase2_early_a.json", "2026-12-06T03:00:00+00:00", ["num__aware"]
        )
        _write_run(
            ml_root, "phase2_early_b.json", "2026-12-06T04:00:00", ["num__naive"]
        )

        assert self._draw(saved)["yticklabels"][1] == ["naive"]

    def test_only_a_corrupt_file_leaves_the_placeholder(self, saved, ml_root):
        (ml_root / "experiments").mkdir()
        (ml_root / "experiments" / "phase2_early_bad.json").write_text("[1, 2")

        assert _PLACEHOLDER in self._draw(saved)["texts"][1]

    # phase2_early.py saves the names its ColumnTransformer writes: `num__<col>`
    # for a numeric column, `cat__<col>_<value>` for a one-hot column, and `f<j>`
    # when get_feature_names_out fails. No feature name contains "__" itself.
    @pytest.mark.parametrize(
        ("saved_name", "shown"),
        [
            ("num__qqq_ncp_t1", "qqq_ncp_t1"),
            ("cat__regime_zone_NORMAL", "regime_zone_NORMAL"),
            ("f3", "f3"),
            ("vix", "vix"),
            ("num__a__b", "a__b"),  # only the first "__" ends the prefix
            ("num__", "num__"),  # nothing after the prefix: keep the name
        ],
    )
    def test_right_panel_shows_the_name_without_its_transformer_prefix(
        self, saved, ml_root, saved_name, shown
    ):
        _write_run(ml_root, "phase2_early_a.json", _STAMP, [saved_name])

        assert self._draw(saved)["yticklabels"][1] == [shown]

    @pytest.mark.parametrize("saved_name", ["num__vix", "cat__vix", "vix"])
    def test_a_saved_name_that_is_a_ranked_column_gets_the_cyan_border(
        self, saved, ml_root, saved_name
    ):
        # vix tops the left panel. The other bars match nothing there.
        _write_run(
            ml_root,
            "phase2_early_a.json",
            _STAMP,
            [saved_name, "num__not_ranked", "f3"],
        )

        info = self._draw(saved)

        assert info["yticklabels"][1] == ["vix", "not_ranked", "f3"]
        assert info["cyan_bars"] == [[], ["vix"]]

    def test_the_footnote_is_drawn_when_the_right_panel_has_bars(self, saved, ml_root):
        _write_run(ml_root, "phase2_early_a.json", _STAMP, ["num__vix"])

        assert _FOOTNOTE in self._draw(saved)["fig_texts"]

    def test_the_footnote_is_left_out_with_no_morning_safe_run(self, saved, ml_root):
        info = self._draw(saved)

        assert _PLACEHOLDER in info["texts"][1]
        assert _FOOTNOTE not in info["fig_texts"]

    def test_the_footnote_is_left_out_when_only_unflagged_runs_exist(
        self, saved, ml_root
    ):
        _write_run(
            ml_root, "phase2_early_a.json", _STAMP, ["num__vix"], morning_safe=False
        )

        info = self._draw(saved)

        assert _PLACEHOLDER in info["texts"][1]
        assert _FOOTNOTE not in info["fig_texts"]


# ── Data loading keeps only complete days ───────────────────────────

#: Every plot main() draws from the loaded frame, in order.
_MAIN_PLOTS = [
    "plot_correlation_heatmap",
    "plot_range_by_regime",
    "plot_flow_reliability",
    "plot_structure_by_vix",
    "plot_rolling_accuracy",
    "plot_flow_by_vix",
    "plot_gex_vs_range",
    "plot_timeline",
    "plot_structure_confidence",
    "plot_day_of_week",
    "plot_stationarity",
    "plot_failure_heatmap",
    "plot_dark_pool_vs_range",
    "plot_cone_consumption",
    "plot_prev_day_transition",
    "plot_confidence_over_time",
    "plot_feature_importance_comparison",
]


def _viz_with_completeness(values: list[float], n: int = 20) -> pd.DataFrame:
    """A plot frame whose first rows carry the given completeness."""
    df = _make_viz_df(n)
    df["feature_completeness"] = 0.95
    df.iloc[: len(values), df.columns.get_loc("feature_completeness")] = values
    return df


class TestLoadDataVizKeepsCompleteDays:
    """The plots draw days at 80% completeness or more, like every other reader."""

    def test_drops_rows_below_080_and_keeps_080(self, monkeypatch, capsys):
        import visualize

        frame = _viz_with_completeness([0.08, 0.23, 0.79, 0.80])
        queries: list[str] = []
        monkeypatch.setattr(
            visualize, "load_data", lambda query: queries.append(query) or frame
        )

        loaded = visualize.load_data_viz()

        # 0.08, 0.23 and 0.79 go; 0.80 stays (the threshold is inclusive).
        assert list(loaded.index) == list(frame.index[3:])
        assert loaded["feature_completeness"].min() >= 0.80
        assert len(queries) == 1
        assert "FROM training_features" in queries[0]
        out = capsys.readouterr().out
        assert "Dropped 3 day(s) below 80% completeness" in out
        for day in frame.index[:3]:
            assert f"{day:%Y-%m-%d}" in out
        assert f"{frame.index[3]:%Y-%m-%d}" not in out

    def test_keeps_every_row_when_all_are_complete(self, monkeypatch, capsys):
        import visualize

        frame = _viz_with_completeness([])
        monkeypatch.setattr(visualize, "load_data", lambda query: frame)

        loaded = visualize.load_data_viz()

        assert len(loaded) == len(frame)
        assert "Dropped" not in capsys.readouterr().out

    def test_uses_the_shared_filter_not_a_copy_of_it(self):
        import utils
        import visualize

        assert visualize.filter_by_completeness is utils.filter_by_completeness


class TestMainDrawsCompleteDaysOnly:
    def test_every_plot_gets_the_filtered_frame(self, monkeypatch):
        import visualize

        frame = _viz_with_completeness([0.08, 0.23])
        monkeypatch.setattr(visualize, "load_data", lambda query: frame)
        monkeypatch.setattr(visualize, "save_section_findings", lambda *a, **k: None)
        seen: dict[str, pd.DataFrame] = {}
        for name in _MAIN_PLOTS:
            monkeypatch.setattr(
                visualize, name, lambda df, _name=name: seen.__setitem__(_name, df)
            )

        visualize.main()

        assert set(seen) == set(_MAIN_PLOTS)
        for name, df in seen.items():
            assert len(df) == len(frame) - 2, name
            assert not df.index.isin(frame.index[:2]).any(), name

    def test_exits_cleanly_when_no_day_is_complete(self, monkeypatch, capsys):
        import visualize

        frame = _viz_with_completeness([0.08] * 20)
        monkeypatch.setattr(visualize, "load_data", lambda query: frame)
        monkeypatch.setattr(
            visualize,
            "plot_correlation_heatmap",
            lambda df: pytest.fail("a plot was drawn with no complete day"),
        )

        with pytest.raises(SystemExit):
            visualize.main()

        out = capsys.readouterr().out
        assert "Dropped 20 day(s) below 80% completeness" in out
        assert "Only 0 rows loaded" in out
