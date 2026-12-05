"""
Unit tests for ml/visualize.py — smoke tests for all plot functions.

Each test calls a plot function with valid synthetic data, verifies no
exception is raised, and checks that the expected .png file was created.
PLOT_DIR is monkeypatched to a tmp_path so the real plots/ dir is untouched.

Run:
    cd ml && .venv/Scripts/python -m pytest test_visualize.py -v
"""

import re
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
            "texts": [[t.get_text() for t in ax.texts] for ax in fig.axes],
            "fig_texts": [t.get_text() for t in fig.texts],
            # What each panel draws: the bars (height, fill), the scatters
            # (points, fills) and the legend entries.
            "artists": [
                {
                    "bars": [
                        (
                            round(float(p.get_height()), 6)
                            if hasattr(p, "get_height")
                            else None,
                            to_hex(p.get_facecolor()),
                        )
                        for p in ax.patches
                    ],
                    "points": [
                        (
                            np.asarray(c.get_offsets()).round(6).tolist(),
                            [to_hex(fill) for fill in c.get_facecolor()],
                        )
                        for c in ax.collections
                    ],
                    "legend": [
                        t.get_text()
                        for t in (
                            ax.get_legend().get_texts() if ax.get_legend() else []
                        )
                    ],
                }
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
        assert len(info["titles"]) == 1
        assert all("EOD" in title for title in info["titles"])
        assert all("end of day" in label for label in info["xlabels"])


# ── The review grade is not drawn ─────────────────────────────

#: The day_labels columns from a review-mode analysis. The review prompt asks
#: for the best trade "with perfect hindsight", so they carry hindsight and no
#: public chart draws them. The loader still selects them, to keep its query
#: text (and the cache keyed on it) as it was.
GRADE_COLUMNS = ["recommended_structure", "structure_correct", "label_confidence"]

#: Words a chart has only when it shows the grade.
_GRADE_WORDS = re.compile(r"correct|miss|accura|failure|confidence|structure", re.I)

#: The charts that showed the grade and now draw without it: each one's PNG and
#: the number of panels it keeps.
_STRIPPED = {
    "plot_gex_vs_range": ("gex_vs_range.png", 1),
    "plot_timeline": ("timeline.png", 4),
    "plot_dark_pool_vs_range": ("dark_pool_vs_range.png", 1),
    "plot_cone_consumption": ("cone_consumption.png", 1),
    "plot_prev_day_transition": ("prev_day_transition.png", 2),
}

_BLUE = "#3498db"
_ORANGE = "#f39c12"


def _make_stripped_df(n: int = 20) -> pd.DataFrame:
    """_make_viz_df plus every non-grade column the five stripped charts read."""
    df = _make_viz_df_with_dark_pool_and_iv(n)
    rng = np.random.default_rng(17)
    df["opening_range_pct_consumed"] = rng.uniform(0.05, 0.95, n)
    df["prev_day_range_pts"] = rng.uniform(15, 80, n)
    df["prev_day_vix_change"] = rng.uniform(-3, 3, n)
    return df


def _flip_grade(df: pd.DataFrame) -> pd.DataFrame:
    """The same days with every grade column changed."""
    flipped = df.copy()
    flipped["structure_correct"] = ~flipped["structure_correct"].astype(bool)
    flipped["recommended_structure"] = "IRON CONDOR"
    flipped["label_confidence"] = "LOW"
    return flipped


def _all_text(info: dict[str, Any]) -> list[str]:
    """Every string a saved chart shows: titles, labels, ticks, notes, legend."""
    return [
        *info["titles"],
        info["suptitle"],
        *info["xlabels"],
        *info["ylabels"],
        *info["ticks"],
        *(text for panel in info["texts"] for text in panel),
        *info["fig_texts"],
        *(text for panel in info["artists"] for text in panel["legend"]),
    ]


class TestTheReviewGradeIsNotDrawn:
    """Each chart that showed the grade draws the same days the same way whatever
    the grade says, and with no grade column at all."""

    @pytest.mark.parametrize("name", list(_STRIPPED))
    def test_draws_the_same_for_any_grade_and_for_no_grade_columns(self, saved, name):
        import visualize

        plot = getattr(visualize, name)
        png, _panels = _STRIPPED[name]
        df = _make_stripped_df()

        plot(df)
        graded = saved[png]
        plot(_flip_grade(df))
        flipped = saved[png]
        plot(df.drop(columns=GRADE_COLUMNS))
        bare = saved[png]

        assert flipped == graded
        assert bare == graded

    @pytest.mark.parametrize("name", list(_STRIPPED))
    def test_shows_no_word_of_the_grade(self, saved, name):
        import visualize

        png, _panels = _STRIPPED[name]
        getattr(visualize, name)(_make_stripped_df())

        assert [t for t in _all_text(saved[png]) if _GRADE_WORDS.search(t)] == []

    @pytest.mark.parametrize("name", list(_STRIPPED))
    def test_keeps_only_the_panels_that_carry_no_grade(self, saved, name):
        import visualize

        png, panels = _STRIPPED[name]
        getattr(visualize, name)(_make_stripped_df())

        assert len(saved[png]["titles"]) == panels

    def test_prev_day_transition_keeps_both_scatters_and_marks_nothing(self, saved):
        from visualize import plot_prev_day_transition

        plot_prev_day_transition(_make_stripped_df())

        left, right = saved["prev_day_transition.png"]["artists"]
        assert [len(points) for points, _fills in left["points"]] == [20]
        assert [len(points) for points, _fills in right["points"]] == [20]
        assert left["legend"] == [] and right["legend"] == []


class TestTimelineColoursExtremeDaysByRange:
    """A bar is orange when the day's range is 100 points or more, the cut
    build-features-labels.ts uses for EXTREME. range_category is NULL on every
    day after 2026-04-20, so the colour comes from day_range_pts."""

    @staticmethod
    def _bar_fills(saved) -> list[str]:
        return [fill for _height, fill in saved["timeline.png"]["artists"][0]["bars"]]

    def test_a_day_of_100_points_or_more_is_orange_with_no_range_category(self, saved):
        from visualize import plot_timeline

        df = _make_stripped_df(5)
        df["day_range_pts"] = [99.9, 100.0, 150.0, 40.0, 100.1]
        df["range_category"] = None

        plot_timeline(df)

        assert self._bar_fills(saved) == [_BLUE, _ORANGE, _ORANGE, _BLUE, _ORANGE]

    def test_the_range_category_label_does_not_decide_the_colour(self, saved):
        from visualize import plot_timeline

        df = _make_stripped_df(5)
        df["day_range_pts"] = [20.0, 150.0, 100.0, 30.0, 60.0]
        df["range_category"] = ["EXTREME", "NARROW", "NORMAL", "EXTREME", "WIDE"]

        plot_timeline(df)

        assert self._bar_fills(saved) == [_BLUE, _ORANGE, _ORANGE, _BLUE, _BLUE]

    def test_the_footer_says_what_orange_means_and_counts_the_days(self, saved):
        from visualize import plot_timeline

        plot_timeline(_make_stripped_df(5))

        footer = saved["timeline.png"]["fig_texts"]
        assert len(footer) == 1
        assert footer[0].startswith("5 days")
        assert "orange" in footer[0] and "100" in footer[0]


class TestConeConsumptionCoversEveryDay:
    """The distribution counts each day with a cone figure, graded or not."""

    def test_draws_days_that_have_no_grade(self, saved, tmp_path):
        from visualize import plot_cone_consumption

        df = _make_stripped_df(20)
        df[GRADE_COLUMNS] = np.nan

        plot_cone_consumption(df)

        assert (tmp_path / "cone_consumption.png").exists()
        bars = saved["cone_consumption.png"]["artists"][0]["bars"]
        assert sum(height for height, _fill in bars) == 20

    def test_leaves_out_a_day_with_no_cone_figure(self, saved):
        from visualize import plot_cone_consumption

        df = _make_stripped_df(20)
        df.iloc[0, df.columns.get_loc("opening_range_pct_consumed")] = np.nan

        plot_cone_consumption(df)

        bars = saved["cone_consumption.png"]["artists"][0]["bars"]
        assert sum(height for height, _fill in bars) == 19

    def test_skips_with_too_few_days(self, tmp_path):
        from visualize import plot_cone_consumption

        plot_cone_consumption(_make_stripped_df(4))

        assert not (tmp_path / "cone_consumption.png").exists()


class TestPulledChartsAreGone:
    """Six charts and the helpers only they used are deleted, not hidden."""

    @pytest.mark.parametrize(
        "name",
        [
            "plot_structure_by_vix",
            "plot_rolling_accuracy",
            "plot_structure_confidence",
            "plot_failure_heatmap",
            "plot_confidence_over_time",
            "plot_feature_importance_comparison",
            "newest_morning_safe_experiment",
            "plain_feature_name",
            "NO_MORNING_SAFE_RUN",
            "STRUCTURE_COLORS",
        ],
    )
    def test_is_removed(self, name):
        import visualize

        assert not hasattr(visualize, name)


# ── Data loading keeps only complete days ───────────────────────────

#: Every plot main() draws from the loaded frame, in order.
_MAIN_PLOTS = [
    "plot_correlation_heatmap",
    "plot_range_by_regime",
    "plot_flow_reliability",
    "plot_flow_by_vix",
    "plot_gex_vs_range",
    "plot_timeline",
    "plot_day_of_week",
    "plot_stationarity",
    "plot_dark_pool_vs_range",
    "plot_cone_consumption",
    "plot_prev_day_transition",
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
