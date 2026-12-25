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
import ledger_fakes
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
    # The NPP columns come from their own generator, so every other column
    # keeps the value it had before they were added.
    npp_rng = np.random.default_rng(43)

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
            "mt_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
            "spx_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
            "spy_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
            "qqq_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
            "spy_etf_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
            "qqq_etf_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
            "zero_dte_npp_t1": npp_rng.uniform(-5e6, 5e6, n),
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

    def test_leaves_no_figure_open_when_it_skips_for_too_few_rows(self):
        """The early return must not strand the figure it would have drawn on."""
        from visualize import plot_stationarity

        plt.close("all")
        before = len(plt.get_fignums())

        assert plot_stationarity(_make_viz_df(5)) is None

        assert len(plt.get_fignums()) == before

    def test_leaves_no_figure_open_when_it_skips_for_too_few_features(self):
        from visualize import plot_stationarity

        plt.close("all")
        before = len(plt.get_fignums())

        assert plot_stationarity(_make_viz_df(20)[["vix"]]) is None

        assert len(plt.get_fignums()) == before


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
            "yticks": [[t.get_text() for t in ax.get_yticklabels()] for ax in fig.axes],
            "texts": [[t.get_text() for t in ax.texts] for ax in fig.axes],
            "fig_texts": [t.get_text() for t in fig.texts],
            # What each panel draws: the bars (height, fill, and width, which
            # is the value of a horizontal bar), the scatters (points, fills)
            # and the legend entries.
            "artists": [
                {
                    "widths": [
                        round(float(p.get_width()), 6)
                        for p in ax.patches
                        if hasattr(p, "get_width")
                    ],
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
        return original(fig, name)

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


# ── Flow sources are scored on NCP - NPP ──────────────────────
#
# A premium source calls the day up when net call premium beats net put
# premium (NCP - NPP > 0) and down when it is below 0. A day with no
# difference, or with either premium missing, makes no call and leaves the
# denominator. plot_flow_reliability and plot_flow_by_vix both read it that way.

_FLOW_LABELS = {
    "mt": "Market Tide",
    "spx": "SPX Net Flow",
    "spy": "SPY Net Flow",
    "qqq": "QQQ Net Flow",
    "spy_etf": "SPY ETF Tide",
    "qqq_etf": "QQQ ETF Tide",
    "zero_dte": "0DTE Index",
}


def _with_flow(ncp, npp, direction, vix=None, days: int = 10) -> pd.DataFrame:
    """_make_viz_df with the same T1 NCP, NPP and settlement on every source.

    Each argument is a list with one entry per day, or one value for all `days`
    days. `vix` is left as it was unless it is given.
    """
    for value in (ncp, npp, direction, vix):
        if isinstance(value, list):
            days = len(value)
    df = _make_viz_df(days)
    for prefix in _FLOW_LABELS:
        df[f"{prefix}_ncp_t1"] = ncp
        df[f"{prefix}_npp_t1"] = npp
    df["settlement_direction"] = direction
    if vix is not None:
        df["vix"] = vix
    return df


def _mixed_flow_df() -> pd.DataFrame:
    """13 days, 8 of them scored, 6 of those called right.

    days 0-5   NCP 4, NPP 1: up, settled UP (right)
    days 6-7   NCP 4, NPP 9: down, settled UP (wrong)
    days 8-9   NCP 0, NPP 0: no call (the old NCP > 0 rule called these down,
               right on a DOWN day)
    day 10     NCP missing; day 11 NPP missing: no call
    day 12     up, but no settlement direction: not scored
    """
    ncp = [4.0] * 8 + [0.0, 0.0, np.nan, 2.0, 4.0]
    npp = [1.0] * 6 + [9.0, 9.0, 0.0, 0.0, 1.0, np.nan, 1.0]
    direction = ["UP"] * 8 + ["DOWN", "DOWN", "UP", "UP", None]
    return _with_flow(ncp, npp, direction)


def _reliability_counts(saved) -> dict[str, tuple[int, int]]:
    """(days called right, days scored) per label, read off flow_reliability.png.

    The bar's width is the rate and the text beside it prints n, so the count
    is the width times n.
    """
    info = saved["flow_reliability.png"]
    scored = [
        int(match.group(1))
        for text in info["texts"][0]
        if (match := re.search(r"\(n=(\d+)\)", text))
    ]
    widths = info["artists"][0]["widths"]
    return {
        label: (round(width * n), n)
        for label, width, n in zip(info["yticks"][0], widths, scored, strict=True)
    }


class TestFlowReliabilityScoresNcpMinusNpp:
    def test_a_put_heavy_day_is_a_right_down_call(self, saved):
        from visualize import plot_flow_reliability

        # NCP +1M but NPP +3M: calls bought, puts bought three times as hard.
        # NCP alone calls it up; NCP - NPP calls it down. It settled DOWN.
        plot_flow_reliability(_with_flow(1e6, 3e6, "DOWN"))

        assert _reliability_counts(saved) == {
            label: (10, 10) for label in _FLOW_LABELS.values()
        }

    def test_a_call_heavy_day_that_settled_down_is_a_wrong_call(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_with_flow(3e6, 1e6, "DOWN"))

        assert _reliability_counts(saved) == {
            label: (0, 10) for label in _FLOW_LABELS.values()
        }

    def test_no_difference_or_a_missing_value_leaves_the_denominator(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_mixed_flow_df())

        assert _reliability_counts(saved) == {
            label: (6, 8) for label in _FLOW_LABELS.values()
        }

    @pytest.mark.parametrize(
        ("days", "scored"), [(7, 5), (6, 4)], ids=["five-scored", "four-scored"]
    )
    def test_the_minimum_of_five_counts_scored_days(self, tmp_path, days, scored):
        from visualize import plot_flow_reliability

        # The last two days have no difference, so they are not scored. Six
        # rows would pass a minimum on rows; four scored days do not pass it.
        ncp = [4.0] * (days - 2) + [0.0, 0.0]
        npp = [1.0] * (days - 2) + [0.0, 0.0]

        plot_flow_reliability(_with_flow(ncp, npp, "UP"))

        assert (tmp_path / "flow_reliability.png").exists() == (scored >= 5)

    @pytest.mark.parametrize(
        "dropped",
        [["qqq_etf_ncp_t1"], ["qqq_etf_ncp_t1", "qqq_etf_npp_t1"]],
        ids=["ncp-only", "ncp-and-npp"],
    )
    def test_a_source_with_no_ncp_column_is_skipped(self, saved, dropped):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_with_flow(1e6, 3e6, "DOWN").drop(columns=dropped))

        counts = _reliability_counts(saved)
        assert "QQQ ETF Tide" not in counts
        assert len(counts) == 6

    def test_an_ncp_column_without_its_npp_column_raises(self):
        from visualize import plot_flow_reliability

        df = _with_flow(1e6, 3e6, "DOWN").drop(columns=["spx_npp_t1"])

        with pytest.raises(KeyError, match="spx_npp_t1"):
            plot_flow_reliability(df)


# ── flow_reliability: a colour is not a verdict ──────────────
#
# The bars are coloured by the point estimate alone (green at 55% or more, gray
# 45-55%, red under 45%). Only the star says a source differs from chance, so
# the legend and the footer speak of chance and of the interval, and never say
# "useful", "anti-signal", "Trust" or "Fade".

_STAR_NOTE = (
    "* = 95% interval excludes 50%. A bar without * is within chance, "
    "whatever its color."
)


def _flow_with_hits(right: dict[str, int], days: int = 50) -> pd.DataFrame:
    """`days` days that all settled UP, with each source's calls set by `right`.

    A source in `right` called up on that many days and down on the rest, so
    that many were right; a source not in it called up every day (all right).
    """
    df = _with_flow([4.0] * days, [1.0] * days, ["UP"] * days)
    for prefix, hits in right.items():
        df[f"{prefix}_ncp_t1"] = [4.0] * hits + [1.0] * (days - hits)
        df[f"{prefix}_npp_t1"] = [1.0] * hits + [4.0] * (days - hits)
    return df


def _mixed_chance_df() -> pd.DataFrame:
    """50 days: one source clearly below 50%, two inside chance, four clearly above.

    SPX Net Flow 5/50 = 10% (interval wholly below 50%: starred, red)
    QQQ Net Flow 21/50 = 42% (interval 29-56%: inside chance, red)
    SPY Net Flow 30/50 = 60% (interval 46-72%: inside chance, green)
    the other four 50/50 = 100% (interval wholly above 50%: starred, green)
    """
    return _flow_with_hits({"spx": 5, "qqq": 21, "spy": 30})


def _inside_chance_df() -> pd.DataFrame:
    """10 days, every source right on 5 of them: 50%, nothing starred."""
    return _with_flow([4.0] * 5 + [1.0] * 5, [1.0] * 5 + [4.0] * 5, "UP")


class TestFlowReliabilityDoesNotCallChanceAFade:
    def test_the_legend_names_the_colours_by_chance(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_mixed_chance_df())

        assert saved["flow_reliability.png"]["artists"][0]["legend"] == [
            "Above chance (55%+)",
            "Near chance (45–55%)",
            "Below chance (under 45%)",
        ]

    @pytest.mark.parametrize(
        "make_df", [_mixed_chance_df, _inside_chance_df], ids=["mixed", "inside"]
    )
    def test_nothing_the_chart_shows_says_trust_fade_or_anti_signal(
        self, saved, make_df
    ):
        from visualize import plot_flow_reliability

        plot_flow_reliability(make_df())

        shown = " ".join(_all_text(saved["flow_reliability.png"]))
        assert not re.search(r"trust|fade|anti-signal|useful", shown, re.I)

    def test_a_footer_with_no_starred_source_is_only_the_star_note(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_inside_chance_df())

        assert saved["flow_reliability.png"]["fig_texts"] == [_STAR_NOTE]

    def test_the_footer_names_each_starred_source_under_its_side(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_mixed_chance_df())

        # Bars run from the lowest accuracy up, ties in source order.
        assert saved["flow_reliability.png"]["fig_texts"] == [
            "95% interval above 50%: SPY ETF Tide, QQQ ETF Tide, Market Tide, "
            "0DTE Index  |  95% interval below 50%: SPX Net Flow  |  " + _STAR_NOTE
        ]

    def test_a_source_inside_chance_is_not_named_whatever_its_colour(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_mixed_chance_df())

        (footer,) = saved["flow_reliability.png"]["fig_texts"]
        # QQQ Net Flow is red at 42% and SPY Net Flow green at 60%, and neither
        # interval excludes 50%.
        assert "QQQ Net Flow" not in footer
        assert "SPY Net Flow" not in footer

    def test_a_starred_source_below_50_is_named_after_the_below_label(self, saved):
        from visualize import plot_flow_reliability

        plot_flow_reliability(_flow_with_hits({"spx": 5}))

        (footer,) = saved["flow_reliability.png"]["fig_texts"]
        assert "  |  95% interval below 50%: SPX Net Flow  |  " in footer
        assert footer.startswith("95% interval above 50%: ")
        assert footer.endswith(_STAR_NOTE)

    def test_the_colour_follows_the_point_estimate_and_only_the_star_marks_chance(
        self, saved
    ):
        from matplotlib.colors import to_hex

        from visualize import COLORS, plot_flow_reliability

        plot_flow_reliability(_mixed_chance_df())

        info = saved["flow_reliability.png"]
        fills = [fill for _height, fill in info["artists"][0]["bars"]]
        bar_labels = [text for text in info["texts"][0] if "(n=" in text]
        seen = dict(zip(info["yticks"][0], zip(fills, bar_labels, strict=True)))

        assert seen["SPX Net Flow"] == (to_hex(COLORS["red"]), " 10% (n=50)*")
        assert seen["QQQ Net Flow"] == (to_hex(COLORS["red"]), " 42% (n=50)")
        assert seen["SPY Net Flow"] == (to_hex(COLORS["green"]), " 60% (n=50)")
        assert seen["Market Tide"] == (to_hex(COLORS["green"]), " 100% (n=50)*")

    # The legend says "55%+" and "45-55%", and a reader sees the printed whole
    # percent, so the colour compares that percent: a bar that prints "55%" is
    # green and one that prints "45%" is gray, whatever the decimals behind it.
    @pytest.mark.parametrize(
        ("right", "printed", "colour"),
        [
            (273, "55%", "green"),  # 54.6%
            (272, "54%", "gray"),  # 54.4%
            (223, "45%", "gray"),  # 44.6%
            (222, "44%", "red"),  # 44.4%
        ],
        ids=["54.6%", "54.4%", "44.6%", "44.4%"],
    )
    def test_the_colour_follows_the_percent_as_printed(
        self, saved, right, printed, colour
    ):
        from matplotlib.colors import to_hex

        from visualize import COLORS, plot_flow_reliability

        plot_flow_reliability(_flow_with_hits({"spx": right}, days=500))

        info = saved["flow_reliability.png"]
        fills = [fill for _height, fill in info["artists"][0]["bars"]]
        bar_labels = [text for text in info["texts"][0] if "(n=" in text]
        fill, text = dict(zip(info["yticks"][0], zip(fills, bar_labels, strict=True)))[
            "SPX Net Flow"
        ]

        assert text.startswith(f" {printed} (n=500)")
        assert fill == to_hex(COLORS[colour])


class TestFlowReliabilityChartMatchesTheSavedFindings:
    """Claude's plot analysis reads flow_reliability.png next to the findings
    eda.save_findings stores, so the two must count the same days."""

    @staticmethod
    def _noisy_flow_df(n: int = 60) -> pd.DataFrame:
        """_make_viz_df with NCP or NPP missing on some days, NCP equal to NPP
        on others and no settlement direction on a few."""
        df = _make_viz_df(n)
        rng = np.random.default_rng(5)
        for prefix in _FLOW_LABELS:
            ncp, npp = f"{prefix}_ncp_t1", f"{prefix}_npp_t1"
            df.loc[rng.random(n) < 0.15, ncp] = np.nan
            df.loc[rng.random(n) < 0.15, npp] = np.nan
            tie = rng.random(n) < 0.10
            df.loc[tie, npp] = df.loc[tie, ncp]
        df.loc[rng.random(n) < 0.10, "settlement_direction"] = None
        return df

    def test_the_chart_and_the_saved_flow_reliability_agree(self, saved, monkeypatch):
        import eda
        from visualize import plot_flow_reliability

        sections: dict[str, dict] = {}
        monkeypatch.setattr(
            eda,
            "save_section_findings",
            lambda name, data: sections.update({name: data}),
        )
        df = self._noisy_flow_df()

        eda.save_findings(df)
        plot_flow_reliability(df)

        saved_counts = {
            label: (entry["correct"], entry["total"])
            for label, entry in sections["eda"]["flow_reliability"].items()
        }
        assert len(saved_counts) == len(_FLOW_LABELS)
        assert _reliability_counts(saved) == saved_counts

    @pytest.mark.parametrize(
        ("make_df", "expected"),
        [
            # label: (starred, saved rate, printed percent). The other four
            # sources are 50/50, starred at 100%.
            (
                _mixed_chance_df,
                {
                    "SPX Net Flow": (True, 0.1, 10),
                    "QQQ Net Flow": (False, 0.42, 42),
                    "SPY Net Flow": (False, 0.6, 60),
                },
            ),
            # 22 days: a star needs 16 or more right, or 6 or fewer, so these
            # bars sit on the thresholds. SPY ETF Tide 10/22 is 45.45%: it
            # prints 45%, not the 46% a reader might round it to.
            (
                lambda: _flow_with_hits(
                    {"spx": 16, "qqq": 15, "spy": 6, "mt": 7, "spy_etf": 10}, days=22
                ),
                {
                    "SPX Net Flow": (True, 0.727, 73),
                    "SPY Net Flow": (True, 0.273, 27),
                    "QQQ Net Flow": (False, 0.682, 68),
                    "Market Tide": (False, 0.318, 32),
                    "SPY ETF Tide": (False, 0.455, 45),
                },
            ),
        ],
        ids=["mixed-50-days", "22-days-on-the-thresholds"],
    )
    def test_the_chart_stars_and_percents_match_the_saved_figures(
        self, saved, monkeypatch, make_df, expected
    ):
        import eda
        from visualize import plot_flow_reliability

        sections: dict[str, dict] = {}
        monkeypatch.setattr(
            eda,
            "save_section_findings",
            lambda name, data: sections.update({name: data}),
        )
        df = make_df()

        eda.save_findings(df)
        plot_flow_reliability(df)

        info = saved["flow_reliability.png"]
        # A bar prints f" {pct}% (n={n}){sig}", sig being "*" or nothing. Match
        # that shape whole, so no other text on the chart can be taken for a bar.
        bar_labels = [
            text
            for text in info["texts"][0]
            if re.fullmatch(r" \d+% \(n=\d+\)\*?", text)
        ]
        drawn = dict(zip(info["yticks"][0], bar_labels, strict=True))
        stored = sections["eda"]["flow_reliability"]
        assert drawn.keys() == stored.keys()
        for label, entry in stored.items():
            starred_on_chart = drawn[label].endswith("*")
            starred_by_saved = (
                entry["correct"] >= entry["star_at_or_above"]
                or entry["correct"] <= entry["star_at_or_below"]
            )
            assert drawn[label].startswith(
                f" {entry['printed_pct']}% (n={entry['total']})"
            ), label
            assert starred_on_chart == starred_by_saved, label
        for label, (starred, rate, printed_pct) in expected.items():
            assert drawn[label].endswith("*") == starred, label
            assert stored[label]["rate"] == rate, label
            assert stored[label]["printed_pct"] == printed_pct, label


_VIX_BUCKETS = ["<15", "15-20", "20-25", "25+"]
_VIX_SOURCES = ["Mkt Tide", "QQQ Flow", "SPY ETF", "SPX Flow"]
#: Four days in each VIX bucket.
_VIX_FOUR_EACH = [12.0] * 4 + [17.0] * 4 + [22.0] * 4 + [30.0] * 4


def _vix_heights(saved) -> dict[tuple[str, str], float]:
    """The bar height (accuracy in %) per (VIX bucket, source) on flow_by_vix.png."""
    bars = saved["flow_by_vix.png"]["artists"][0]["bars"]
    cells = [(bucket, source) for bucket in _VIX_BUCKETS for source in _VIX_SOURCES]
    return dict(zip(cells, [height for height, _fill in bars], strict=True))


def _vix_labels(saved) -> list[str]:
    """The accuracy labels flow_by_vix.png prints, one per scored bar."""
    return saved["flow_by_vix.png"]["texts"][0]


@pytest.fixture()
def drawn(monkeypatch):
    """The figure each plot handed to `save`, with the renderer that drew it,
    by file name.

    Drawing gives every artist a window extent. `save` closes the figure and
    drops its canvas, but the artists and the renderer stay usable, so a test
    can measure them after the call. The real `save` still runs, into the tmp
    PLOT_DIR.
    """
    import visualize

    figures: dict[str, tuple[plt.Figure, Any]] = {}
    original = visualize.save

    def spy(fig, name):
        fig.canvas.draw()
        figures[name] = (fig, fig.canvas.get_renderer())
        return original(fig, name)

    monkeypatch.setattr(visualize, "save", spy)
    return figures


def _vix_today_df() -> pd.DataFrame:
    """Shaped like the 2026-12-16 render: "25+" has too few days to draw a bar,
    and in "20-25" SPX Flow, the right-most source, has a tall bar (7 of 9 days
    right, 78%) beside three short ones (4 of 9, 44%). The other buckets are
    100%."""
    vix = [12.0] * 4 + [17.0] * 4 + [22.0] * 9 + [30.0] * 2
    df = _with_flow(4.0, 1.0, "UP", vix=vix)
    # "20-25" is days 8-16, all settled UP. A put-heavy day is a wrong down call.
    for prefix, wrong in (("mt", 5), ("qqq", 5), ("spy_etf", 5), ("spx", 2)):
        df.loc[df.index[8 : 8 + wrong], f"{prefix}_npp_t1"] = 9.0
    return df


class TestFlowByVixLegendClearsTheChart:
    """The legend must not cover a bar or the accuracy printed above it,
    whatever the bars are: a tall bar can sit in any corner of the axes."""

    @pytest.mark.parametrize(
        ("df", "drawn_bars"),
        [
            (_vix_today_df(), 12),
            (_with_flow(4.0, 1.0, "UP", vix=_VIX_FOUR_EACH), 16),
        ],
        ids=["tall-spx-20-25-bar", "every-bar-at-100"],
    )
    def test_the_legend_overlaps_no_bar_and_no_accuracy_label(
        self, drawn, df, drawn_bars
    ):
        from visualize import plot_flow_by_vix

        plot_flow_by_vix(df)

        fig, renderer = drawn["flow_by_vix.png"]
        (ax,) = fig.axes
        legend = ax.get_legend()
        assert [text.get_text() for text in legend.get_texts()] == [
            "Coin flip (50%)",
            *_VIX_BUCKETS,
        ]
        # Every scored bar is drawn with its label, so the check below is not
        # looking at nothing. A bar of zero height is an empty bucket.
        bars = [patch for patch in ax.patches if patch.get_height() > 0]
        assert len(bars) == len(ax.texts) == drawn_bars

        box = legend.get_window_extent(renderer)
        covered = [
            artist.get_text()
            if hasattr(artist, "get_text")
            else f"bar at {artist.get_height():.0f}%"
            for artist in [*bars, *ax.texts]
            if box.overlaps(artist.get_window_extent(renderer))
        ]
        assert covered == []


class TestPlotFlowByVix:
    def test_creates_png(self, tmp_path):
        from visualize import plot_flow_by_vix

        plot_flow_by_vix(_make_viz_df(40))

        assert (tmp_path / "flow_by_vix.png").exists()

    def test_skips_when_vix_is_all_missing(self, tmp_path):
        from visualize import plot_flow_by_vix

        df = _make_viz_df(40)
        df["vix"] = np.nan
        plot_flow_by_vix(df)

        assert not (tmp_path / "flow_by_vix.png").exists()

    def test_a_put_heavy_day_is_a_right_down_call(self, saved):
        from visualize import plot_flow_by_vix

        plot_flow_by_vix(_with_flow(1e6, 3e6, "DOWN", vix=_VIX_FOUR_EACH))

        assert set(_vix_heights(saved).values()) == {100.0}
        assert _vix_labels(saved) == ["100%"] * 16

    def test_no_difference_or_a_missing_value_leaves_the_bucket_count(self, saved):
        from visualize import plot_flow_by_vix

        # Six days in "<15". Days 0-3 are right up calls, day 4 is a wrong up
        # call, day 5 has no difference (the old NCP > 0 rule called it down,
        # right on a DOWN day). Five days are scored and four are right: 80%,
        # not 5/6 = 83%.
        ncp = [4.0] * 5 + [0.0]
        npp = [1.0] * 5 + [0.0]
        direction = ["UP"] * 4 + ["DOWN", "DOWN"]

        plot_flow_by_vix(_with_flow(ncp, npp, direction, vix=12.0))

        heights = _vix_heights(saved)
        assert [heights[("<15", source)] for source in _VIX_SOURCES] == [80.0] * 4
        assert _vix_labels(saved) == ["80%"] * 4

    def test_the_minimum_of_three_counts_scored_days(self, saved):
        from visualize import plot_flow_by_vix

        # "<15" has four days but two lack NPP, so two are scored: no bar.
        # "15-20" has three days, all scored: a bar.
        ncp = [4.0] * 7
        npp = [1.0, 1.0, np.nan, np.nan, 1.0, 1.0, 1.0]
        vix = [12.0] * 4 + [17.0] * 3

        plot_flow_by_vix(_with_flow(ncp, npp, "UP", vix=vix))

        heights = _vix_heights(saved)
        assert [heights[("<15", source)] for source in _VIX_SOURCES] == [0.0] * 4
        assert [heights[("15-20", source)] for source in _VIX_SOURCES] == [100.0] * 4
        assert _vix_labels(saved) == ["100%"] * 4

    @pytest.mark.parametrize(
        "dropped",
        [["spx_ncp_t1"], ["spx_ncp_t1", "spx_npp_t1"]],
        ids=["ncp-only", "ncp-and-npp"],
    )
    def test_a_source_with_no_ncp_column_draws_a_zero_height_bar(self, saved, dropped):
        from visualize import plot_flow_by_vix

        df = _with_flow(1e6, 3e6, "DOWN", vix=_VIX_FOUR_EACH).drop(columns=dropped)

        plot_flow_by_vix(df)

        heights = _vix_heights(saved)
        for (_bucket, source), height in heights.items():
            assert height == (0.0 if source == "SPX Flow" else 100.0), source
        assert _vix_labels(saved) == ["100%"] * 12

    def test_an_ncp_column_without_its_npp_column_raises(self):
        from visualize import plot_flow_by_vix

        df = _with_flow(1e6, 3e6, "DOWN", vix=_VIX_FOUR_EACH).drop(
            columns=["mt_npp_t1"]
        )

        with pytest.raises(KeyError, match="mt_npp_t1"):
            plot_flow_by_vix(df)


class TestFlowByVixChartMatchesTheSavedFindings:
    """Claude's write-up of flow_by_vix.png quotes the figures eda.save_findings
    stores as `flow_by_vix`, so each stored bar must be the bar that is drawn."""

    def test_the_chart_and_the_saved_flow_by_vix_agree(self, saved, monkeypatch):
        import eda
        from visualize import plot_flow_by_vix

        sections: dict[str, dict] = {}
        monkeypatch.setattr(
            eda,
            "save_section_findings",
            lambda name, data: sections.update({name: data}),
        )
        # 150 noisy days: VIX on each edge, none on three days, and only four
        # days at "25+", so most bars are drawn and three "25+" ones are not
        # (QQQ Flow's has 4 scored days and is drawn; the others have 1, 2 and 2).
        df = TestFlowReliabilityChartMatchesTheSavedFindings._noisy_flow_df(150)
        df["vix"] = np.random.default_rng(6).uniform(11, 24, len(df))
        vix = df.columns.get_loc("vix")
        df.iloc[:3, vix] = [15.0, 20.0, 25.0]
        df.iloc[3:6, vix] = np.nan
        df.iloc[6:10, vix] = 30.0

        eda.save_findings(df)
        plot_flow_by_vix(df)

        stored = {
            (bucket, source): entry
            for source, by_bucket in sections["eda"]["flow_by_vix"].items()
            for bucket, entry in by_bucket.items()
        }
        heights = _vix_heights(saved)
        # Some bars drawn and some left out, so neither check is vacuous.
        assert 8 <= len(stored) < len(heights)
        # Every stored bar is the drawn bar, and every drawn bar has an entry
        # (a bar with no entry would have a label the stored figures lack).
        assert len(_vix_labels(saved)) == len(stored)
        for cell, height in heights.items():
            if cell in stored:
                assert abs(stored[cell]["rate"] * 100 - height) <= 0.05, cell
            else:
                assert height == 0.0, cell
        # The printed label is the stored rate, rounded to a whole percent.
        printed = [
            f"{stored[cell]['correct'] / stored[cell]['total']:.0%}"
            for cell in heights
            if cell in stored
        ]
        assert _vix_labels(saved) == printed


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
    def test_every_plot_gets_the_filtered_frame(self, monkeypatch, ledger_store):
        import visualize

        frame = _viz_with_completeness([0.08, 0.23])
        monkeypatch.setattr(visualize, "load_data", lambda query: frame)
        monkeypatch.setattr(visualize, "save_section_findings", lambda *a, **k: None)
        seen: dict[str, pd.DataFrame] = {}
        for name in _MAIN_PLOTS:
            monkeypatch.setattr(
                visualize, name, lambda df, _name=name: seen.__setitem__(_name, df)
            )
        declared = ledger_fakes.spy_on_observe_all_history(monkeypatch)

        visualize.main()

        assert set(seen) == set(_MAIN_PLOTS)
        for name, df in seen.items():
            assert len(df) == len(frame) - 2, name
            assert not df.index.isin(frame.index[:2]).any(), name
        # The run: a plot that wrote nothing (here every stub returns None) keeps
        # no file, there are no variants, and no metric: the saved manifest lists
        # the folder's PNGs, not what this run drew.
        assert len(declared) == 1
        [(start, finish)] = ledger_fakes.runs(ledger_store.client, "visualize")
        assert start["mode"] == "exploratory"
        assert start["params"] == {}
        assert start["seeds"] is None
        assert start["declared_window"] == {"start": None, "end": None}
        assert finish["status"] == "ok"
        assert finish["error"] is None
        assert finish["observed_window"] is None
        assert finish["variants"] == []
        assert finish["metrics"] == {}
        assert finish["attachments"] == []

    def test_exits_cleanly_when_no_day_is_complete(
        self, monkeypatch, capsys, ledger_store
    ):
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
        # The exit is a failed run, and it drew nothing to keep.
        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "visualize")
        assert finish["status"] == "error"
        assert finish["error"] == {"type": "SystemExit", "message": "1"}
        assert finish["attachments"] == []


def _complete_stripped_df(n: int = 30) -> pd.DataFrame:
    """A frame every plot draws from, with every day complete."""
    df = _make_stripped_df(n)
    df["feature_completeness"] = 0.95
    return df


#: The PNG each plot function writes.
_PLOT_FILES = {
    "plot_correlation_heatmap": "correlations.png",
    "plot_range_by_regime": "range_by_regime.png",
    "plot_flow_reliability": "flow_reliability.png",
    "plot_flow_by_vix": "flow_by_vix.png",
    "plot_gex_vs_range": "gex_vs_range.png",
    "plot_timeline": "timeline.png",
    "plot_day_of_week": "day_of_week.png",
    "plot_stationarity": "stationarity.png",
    "plot_dark_pool_vs_range": "dark_pool_vs_range.png",
    "plot_cone_consumption": "cone_consumption.png",
    "plot_prev_day_transition": "prev_day_transition.png",
}


class TestMainKeepsThePlotsItDrew:
    def test_every_png_it_wrote_and_not_an_older_one_in_the_folder(
        self, monkeypatch, tmp_path, ledger_store
    ):
        import visualize

        (tmp_path / "an_older_plot.png").write_bytes(b"an older run's plot")
        monkeypatch.setattr(
            visualize, "load_data", lambda query: _complete_stripped_df()
        )
        monkeypatch.setattr(visualize, "save_section_findings", lambda *a, **k: None)

        visualize.main()

        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "visualize")
        assert finish["status"] == "ok"
        kept = {item["name"] for item in finish["attachments"]}
        assert kept == set(_PLOT_FILES.values())
        for item in finish["attachments"]:
            assert item["size"] == (tmp_path / item["name"]).stat().st_size

    def test_a_plot_that_skips_keeps_no_file_even_if_an_older_one_is_there(
        self, monkeypatch, tmp_path, ledger_store
    ):
        import visualize

        # No cone figure on any day: plot_cone_consumption returns before it draws.
        frame = _complete_stripped_df().drop(columns=["opening_range_pct_consumed"])
        (tmp_path / "cone_consumption.png").write_bytes(b"an older run's plot")
        monkeypatch.setattr(visualize, "load_data", lambda query: frame)
        monkeypatch.setattr(visualize, "save_section_findings", lambda *a, **k: None)

        visualize.main()

        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "visualize")
        kept = {item["name"] for item in finish["attachments"]}
        assert kept == set(_PLOT_FILES.values()) - {"cone_consumption.png"}

    def test_a_failed_plot_records_the_error_and_keeps_the_ones_drawn_before_it(
        self, monkeypatch, tmp_path, ledger_store
    ):
        import visualize

        monkeypatch.setattr(
            visualize, "load_data", lambda query: _complete_stripped_df()
        )
        monkeypatch.setattr(visualize, "save_section_findings", lambda *a, **k: None)

        def fail(df):
            raise ValueError("no panel to draw")

        monkeypatch.setattr(visualize, "plot_gex_vs_range", fail)

        with pytest.raises(ValueError, match="no panel to draw"):
            visualize.main()

        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "visualize")
        assert finish["status"] == "error"
        assert finish["error"] == {
            "type": "ValueError",
            "message": "no panel to draw",
        }
        # The four plots before plot_gex_vs_range were drawn and are kept.
        assert {item["name"] for item in finish["attachments"]} == {
            "correlations.png",
            "range_by_regime.png",
            "flow_reliability.png",
            "flow_by_vix.png",
        }
        assert finish["metrics"] == {}


class TestPlotsReturnWhatTheyWrote:
    """`save` and every plot function return the PNG's path, or None when the plot
    drew nothing: `main` keeps what they return, never the folder's glob."""

    def test_save_returns_the_path_it_wrote(self, tmp_path):
        import visualize

        fig, ax = plt.subplots()
        ax.plot([1, 2, 3])

        path = visualize.save(fig, "one.png")

        assert path == tmp_path / "one.png"
        assert path.read_bytes().startswith(b"\x89PNG")

    def test_the_file_table_lists_the_plots_of_the_mains_test_list_in_its_order(self):
        # Both are this file's own lists. That main calls exactly the plots of
        # _MAIN_PLOTS is checked by test_every_plot_gets_the_filtered_frame.
        assert list(_PLOT_FILES) == _MAIN_PLOTS

    @pytest.mark.parametrize(("name", "png"), _PLOT_FILES.items())
    def test_a_plot_returns_the_path_it_saved(self, name, png, tmp_path):
        import visualize

        path = getattr(visualize, name)(_make_stripped_df(30))

        assert path == tmp_path / png
        assert path.read_bytes().startswith(b"\x89PNG")

    @pytest.mark.parametrize(
        ("name", "frame"),
        [
            ("plot_correlation_heatmap", lambda: _make_viz_df(3)),
            (
                "plot_flow_reliability",
                lambda: _make_viz_df(20).assign(settlement_direction=np.nan),
            ),
            ("plot_flow_by_vix", lambda: _make_viz_df(40).assign(vix=np.nan)),
            ("plot_gex_vs_range", lambda: _make_viz_df(3)),
            ("plot_day_of_week", lambda: _make_viz_df(3)),
            ("plot_stationarity", lambda: _make_viz_df(20)[["vix"]]),
            ("plot_stationarity", lambda: _make_viz_df(5)),
            ("plot_dark_pool_vs_range", lambda: _make_stripped_df(3)),
            ("plot_cone_consumption", lambda: _make_viz_df(20)),
            ("plot_cone_consumption", lambda: _make_stripped_df(4)),
            ("plot_prev_day_transition", lambda: _make_viz_df(20)),
        ],
        ids=[
            "heatmap-too-few-days",
            "flow-reliability-no-direction",
            "flow-by-vix-no-vix",
            "gex-too-few-days",
            "day-of-week-too-few-days",
            "stationarity-one-feature",
            "stationarity-short-window",
            "dark-pool-too-few-days",
            "cone-no-column",
            "cone-too-few-days",
            "prev-day-no-columns",
        ],
    )
    def test_a_plot_that_skips_returns_none_and_writes_nothing(
        self, name, frame, tmp_path
    ):
        import visualize

        assert getattr(visualize, name)(frame()) is None

        assert list(tmp_path.iterdir()) == []
