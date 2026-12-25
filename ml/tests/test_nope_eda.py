"""
Tests for ml/src/nope_eda.py.

Because most EDA functions produce plots and require a DB-shaped
DataFrame, tests use seeded synthetic data and check that functions
run end-to-end without crashing, and that they return findings dicts
with the expected shape.

Run:
    cd ml && .venv/Scripts/python -m pytest tests/test_nope_eda.py -v
"""

from __future__ import annotations

import ledger_fakes
import numpy as np
import pandas as pd
import pytest

import nope_eda  # type: ignore[import-not-found]
from nope_eda import (  # type: ignore[import-not-found]
    _has_nope_data,
    q1_direction_by_sign,
    q2_mt_agreement,
    q3_flips_vs_range,
    q4_cumdelta_vs_move,
    q5_magnitude_vs_move,
)

# ── Helpers ─────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def plot_dir(tmp_path, monkeypatch):
    """Send every q* plot to tmp_path instead of the tracked ml/plots/.

    The q* functions savefig into the module-level PLOT_DIR, so patching it
    there redirects them all.
    """
    monkeypatch.setattr(nope_eda, "PLOT_DIR", tmp_path)
    return tmp_path


def _make_nope_df(n: int = 40, seed: int = 42) -> pd.DataFrame:
    """Seeded synthetic DataFrame mirroring load_data_nope() output."""
    rng = np.random.default_rng(seed)
    dates = pd.date_range("2026-01-15", periods=n, freq="B")

    nope_t1 = rng.normal(0, 0.0004, n)
    day_open = 5000 + rng.normal(0, 20, n)
    # Settlement weakly correlated with nope_t1 so Q1 has some signal.
    settlement = day_open + np.sign(nope_t1) * rng.uniform(0, 40, n)
    close_vs_open = settlement - day_open
    day_range_pts = np.abs(close_vs_open) + rng.uniform(10, 50, n)

    return pd.DataFrame(
        {
            "nope_t1": nope_t1,
            "nope_t2": rng.normal(0, 0.0004, n),
            "nope_t3": rng.normal(0, 0.0004, n),
            "nope_t4": rng.normal(0, 0.0004, n),
            "nope_am_mean": rng.normal(0, 0.0003, n),
            "nope_am_sign_flips": rng.integers(0, 5, n),
            "nope_am_cum_delta": rng.normal(0, 5000, n),
            "mt_ncp_t1": rng.normal(0, 100_000_000, n),
            "mt_npp_t1": rng.normal(0, 100_000_000, n),
            "day_open": day_open,
            "settlement": settlement,
            "day_range_pts": day_range_pts,
            "close_vs_open": close_vs_open,
        },
        index=dates,
    )


def _make_empty_nope_df() -> pd.DataFrame:
    """DataFrame with NOPE columns but all null — simulates pre-backfill."""
    dates = pd.date_range("2026-01-15", periods=5, freq="B")
    return pd.DataFrame(
        {
            "nope_t1": [np.nan] * 5,
            "nope_t2": [np.nan] * 5,
            "nope_t3": [np.nan] * 5,
            "nope_t4": [np.nan] * 5,
            "nope_am_mean": [np.nan] * 5,
            "nope_am_sign_flips": [np.nan] * 5,
            "nope_am_cum_delta": [np.nan] * 5,
            "mt_ncp_t1": [1.0, 2.0, 3.0, 4.0, 5.0],
            "mt_npp_t1": [1.0, 2.0, 3.0, 4.0, 5.0],
            "day_open": [5000.0] * 5,
            "settlement": [5010.0] * 5,
            "day_range_pts": [40.0] * 5,
            "close_vs_open": [10.0] * 5,
        },
        index=dates,
    )


# ── _has_nope_data ──────────────────────────────────────────


def test_has_nope_data_subsets_populated_rows() -> None:
    df = _make_nope_df(20)
    result = _has_nope_data(df)
    assert len(result) == 20


def test_has_nope_data_returns_empty_for_all_null() -> None:
    df = _make_empty_nope_df()
    result = _has_nope_data(df)
    assert result.empty


# ── Insufficient-data paths ─────────────────────────────────


@pytest.mark.parametrize(
    "func",
    [
        q1_direction_by_sign,
        q2_mt_agreement,
        q3_flips_vs_range,
        q4_cumdelta_vs_move,
        q5_magnitude_vs_move,
    ],
)
def test_question_returns_insufficient_when_empty(func) -> None:
    df = _make_empty_nope_df()
    result = func(df)
    assert result.get("status") == "insufficient_data"
    assert result.get("n") == 0


# ── Successful runs ─────────────────────────────────────────


def test_q1_returns_expected_keys_on_sufficient_data(plot_dir) -> None:
    df = _make_nope_df(40)
    result = q1_direction_by_sign(df)
    assert "baseline_up_rate" in result
    assert "positive_nope_up_rate" in result
    assert "negative_nope_up_rate" in result
    assert 0 <= result["baseline_up_rate"] <= 1
    assert (plot_dir / "nope_direction_by_sign.png").exists()


def test_q2_returns_expected_counts(plot_dir) -> None:
    df = _make_nope_df(40)
    result = q2_mt_agreement(df)
    assert result["n"] > 0
    assert (
        result["agree_bull_n"] + result["agree_bear_n"] + result["disagree_n"]
        == result["n"]
    )
    assert (plot_dir / "nope_mt_agreement.png").exists()


def test_q3_returns_spearman_correlation(plot_dir) -> None:
    df = _make_nope_df(40)
    result = q3_flips_vs_range(df)
    assert "spearman_rho" in result
    assert -1.0 <= result["spearman_rho"] <= 1.0
    assert 0.0 <= result["p_value"] <= 1.0
    assert (plot_dir / "nope_flips_vs_range.png").exists()


def test_q4_returns_pearson_correlation(plot_dir) -> None:
    df = _make_nope_df(40)
    result = q4_cumdelta_vs_move(df)
    assert "pearson_r" in result
    assert -1.0 <= result["pearson_r"] <= 1.0
    assert (plot_dir / "nope_cumdelta_vs_move.png").exists()


def test_q5_returns_bucket_means(plot_dir) -> None:
    df = _make_nope_df(40)
    result = q5_magnitude_vs_move(df)
    assert "bucket_means" in result
    assert len(result["bucket_means"]) > 0
    for bucket in result["bucket_means"].values():
        assert bucket["mean_abs_move"] >= 0
        assert bucket["n"] >= 0
    assert (plot_dir / "nope_magnitude_vs_move.png").exists()


# ── Market Tide leans on NCP - NPP ──────────────────────────
#
# Q2 calls the day up when Market Tide's net call premium beats its net put
# premium (mt_ncp_t1 - mt_npp_t1 > 0), down when it is below 0. A day with no
# difference, or with either premium missing, makes no call: it is not in n and
# not in any group.


def _q2_frame(ncp, npp, nope_t1, up) -> pd.DataFrame:
    """One row a day: Market Tide NCP and NPP, NOPE @ T1, and whether it was up.

    Each argument is a list with one entry per day, or one value for all days.
    """
    days = 0
    for value in (ncp, npp, nope_t1, up):
        if isinstance(value, list):
            days = len(value)
    n = days or 12

    def column(value) -> list:
        return value if isinstance(value, list) else [value] * n

    day_open = 5000.0
    return pd.DataFrame(
        {
            "nope_t1": column(nope_t1),
            "mt_ncp_t1": column(ncp),
            "mt_npp_t1": column(npp),
            "day_open": [day_open] * n,
            "settlement": [day_open + (10.0 if u else -10.0) for u in column(up)],
        },
        index=pd.date_range("2026-03-02", periods=n, freq="B"),
    )


def test_q2_a_put_heavy_down_day_is_a_bearish_market_tide_day() -> None:
    # NCP +1M but NPP +3M: calls bought, puts bought three times as hard. NCP
    # alone calls Market Tide bullish; NCP - NPP calls it bearish. With a
    # bearish NOPE the two agree bearish, and the day settled down.
    df = _q2_frame(ncp=1e6, npp=3e6, nope_t1=-0.0004, up=False)

    result = q2_mt_agreement(df)

    assert result["n"] == 12
    assert result["agree_bear_n"] == 12
    assert result["agree_bull_n"] == 0
    assert result["disagree_n"] == 0
    assert result["agree_bear_correct_rate"] == 1.0


def test_q2_a_call_heavy_up_day_is_a_bullish_market_tide_day() -> None:
    df = _q2_frame(ncp=3e6, npp=1e6, nope_t1=0.0004, up=True)

    result = q2_mt_agreement(df)

    assert result["agree_bull_n"] == 12
    assert result["agree_bull_correct_rate"] == 1.0


def test_q2_negative_ncp_with_more_negative_npp_is_bullish() -> None:
    # NCP -1M and NPP -3M: net call premium is below zero, but net put premium
    # is further below, so calls lead. NCP alone calls it bearish.
    df = _q2_frame(ncp=-1e6, npp=-3e6, nope_t1=0.0004, up=True)

    result = q2_mt_agreement(df)

    assert result["agree_bull_n"] == 12
    assert result["agree_bull_correct_rate"] == 1.0


@pytest.mark.parametrize(
    ("ncp", "npp"),
    [(4e6, 4e6), (np.nan, 1e6), (4e6, np.nan)],
    ids=["no-difference", "ncp-missing", "npp-missing"],
)
def test_q2_a_day_with_no_call_is_in_no_group_and_not_in_n(ncp, npp) -> None:
    # Fifteen days; the last three have no Market Tide call. The old rule kept
    # the zero-difference and the NPP-missing days (it read NCP alone).
    n = 15
    df = _q2_frame(
        ncp=[3e6] * (n - 3) + [ncp] * 3,
        npp=[1e6] * (n - 3) + [npp] * 3,
        nope_t1=0.0004,
        up=True,
    )

    result = q2_mt_agreement(df)

    assert result["n"] == n - 3
    assert result["agree_bull_n"] == n - 3
    assert (
        result["agree_bull_n"] + result["agree_bear_n"] + result["disagree_n"]
        == result["n"]
    )


def test_q2_days_with_no_call_leave_the_denominator_before_the_minimum() -> None:
    # Twelve rows would pass the minimum of 10; nine days with a call do not.
    df = _q2_frame(
        ncp=[3e6] * 9 + [4e6] * 3,
        npp=[1e6] * 9 + [4e6] * 3,
        nope_t1=0.0004,
        up=True,
    )

    result = q2_mt_agreement(df)

    assert result["status"] == "insufficient_data"
    assert result["n"] == 9


def test_q2_ten_days_with_a_call_are_enough() -> None:
    df = _q2_frame(
        ncp=[3e6] * 10 + [4e6] * 2,
        npp=[1e6] * 10 + [4e6] * 2,
        nope_t1=0.0004,
        up=True,
    )

    result = q2_mt_agreement(df)

    assert result.get("status") is None
    assert result["n"] == 10


def test_q2_a_missing_npp_column_raises() -> None:
    df = _make_nope_df(40).drop(columns=["mt_npp_t1"])

    with pytest.raises(KeyError, match="mt_npp_t1"):
        q2_mt_agreement(df)


# ── End-of-day labels ───────────────────────────────────────
#
# nope_am_sign_flips and nope_am_cum_delta are aggregates of the 09:30-11:30 ET
# window (to 10:30 CT), so no 10:00 CT model may read them. Q3 and Q4 still
# test them against the day's outcome, as research, and say so.

EOD_TIMING = "end of day (research)"
EOD_TITLE_SUFFIX = " (end of day, research)"

_LABELLED = [
    (q3_flips_vs_range, "nope_flips_vs_range.png"),
    (q4_cumdelta_vs_move, "nope_cumdelta_vs_move.png"),
]
_MORNING = [
    (q1_direction_by_sign, "nope_direction_by_sign.png"),
    (q2_mt_agreement, "nope_mt_agreement.png"),
    (q5_magnitude_vs_move, "nope_magnitude_vs_move.png"),
]


@pytest.fixture()
def titles(monkeypatch) -> dict[str, str]:
    """The title of each plot, by file name, as it was when the plot was saved.

    The q* functions close the figure right after savefig, so the title is read
    off the open one. The real savefig still runs, into the tmp PLOT_DIR.
    """
    import matplotlib.pyplot as plt

    seen: dict[str, str] = {}
    original = plt.savefig

    def spy(fname, *args, **kwargs):
        seen[str(fname).replace("\\", "/").rsplit("/", 1)[-1]] = (
            plt.gcf().axes[0].get_title()
        )
        return original(fname, *args, **kwargs)

    monkeypatch.setattr(plt, "savefig", spy)
    return seen


@pytest.mark.parametrize(("func", "png"), _LABELLED)
def test_end_of_day_plots_say_so_in_the_title(func, png, titles) -> None:
    func(_make_nope_df(40))

    assert titles[png].endswith(EOD_TITLE_SUFFIX)


@pytest.mark.parametrize(("func", "png"), _MORNING)
def test_morning_plots_carry_no_end_of_day_label(func, png, titles) -> None:
    func(_make_nope_df(40))

    assert "end of day" not in titles[png]


@pytest.mark.parametrize(("func", "png"), _LABELLED)
def test_end_of_day_results_carry_the_timing(func, png) -> None:
    result = func(_make_nope_df(40))

    assert result["timing"] == EOD_TIMING


@pytest.mark.parametrize(("func", "png"), _LABELLED)
def test_end_of_day_questions_carry_it_when_skipped_too(func, png) -> None:
    result = func(_make_empty_nope_df())

    assert result["status"] == "insufficient_data"
    assert result["timing"] == EOD_TIMING


@pytest.mark.parametrize(("func", "png"), _MORNING)
def test_morning_results_carry_no_timing(func, png) -> None:
    assert func(_make_nope_df(40)).get("timing") is None
    assert func(_make_empty_nope_df()).get("timing") is None


_ALL_PLOTS = {
    "nope_direction_by_sign.png",
    "nope_mt_agreement.png",
    "nope_flips_vs_range.png",
    "nope_cumdelta_vs_move.png",
    "nope_magnitude_vs_move.png",
}

_QUESTIONS = [
    ("q1", q1_direction_by_sign),
    ("q2", q2_mt_agreement),
    ("q3", q3_flips_vs_range),
    ("q4", q4_cumdelta_vs_move),
    ("q5", q5_magnitude_vs_move),
]

# What the ledger holds for them: a name each and no params.
_QUESTION_VARIANTS = [{"name": name, "params": {}} for name, _ in _QUESTIONS]


class TestSavedFeatureRows:
    """The saved `features` list names every NOPE column, and says which ones no
    10:00 CT model may read."""

    @staticmethod
    def _run_main(monkeypatch, frame: pd.DataFrame) -> dict:
        saved: dict[str, dict] = {}
        monkeypatch.setattr(nope_eda, "load_data_nope", lambda: frame)
        monkeypatch.setattr(
            nope_eda,
            "save_section_findings",
            lambda name, data: saved.update({name: data}),
        )
        nope_eda.main()
        return saved["nope_eda"]

    @staticmethod
    def _timings(rows: list[dict]) -> dict[str, object]:
        return {row["feature"]: row.get("timing") for row in rows}

    def test_every_nope_column_is_a_row_tagged_by_the_post_cut_set(
        self, monkeypatch
    ) -> None:
        from utils import NOPE_FEATURES, POST_CUT_COLUMNS

        findings = self._run_main(monkeypatch, _make_nope_df(40))

        timings = self._timings(findings["features"])
        assert list(timings) == NOPE_FEATURES
        for name, timing in timings.items():
            assert timing == (EOD_TIMING if name in POST_CUT_COLUMNS else None), name

    def test_the_two_columns_behind_q3_and_q4_are_tagged_the_morning_ones_not(
        self, monkeypatch
    ) -> None:
        timings = self._timings(
            self._run_main(monkeypatch, _make_nope_df(40))["features"]
        )

        assert timings["nope_am_sign_flips"] == EOD_TIMING
        assert timings["nope_am_cum_delta"] == EOD_TIMING
        assert timings["nope_t1"] is None
        assert timings["nope_t2"] is None

    def test_the_no_data_save_lists_the_same_rows(self, monkeypatch) -> None:
        findings = self._run_main(monkeypatch, _make_empty_nope_df())

        assert findings["status"] == "no_data"
        timings = self._timings(findings["features"])
        assert timings["nope_am_sign_flips"] == EOD_TIMING
        assert timings["nope_t1"] is None

    def test_the_q3_and_q4_results_are_saved_with_their_timing(
        self, monkeypatch
    ) -> None:
        results = self._run_main(monkeypatch, _make_nope_df(40))["results"]

        assert results["q3"]["timing"] == EOD_TIMING
        assert results["q4"]["timing"] == EOD_TIMING
        assert results["q1"].get("timing") is None

    # ── the research ledger ──────────────────────────────────

    def test_main_records_one_run_with_the_five_plots(
        self, monkeypatch, ledger_store
    ) -> None:
        declared = ledger_fakes.spy_on_observe_all_history(monkeypatch)

        findings = self._run_main(monkeypatch, _make_nope_df(40))

        assert len(declared) == 1
        [(start, finish)] = ledger_fakes.runs(ledger_store.client, "nope-eda")
        assert start["mode"] == "exploratory"
        assert start["params"] == {}
        assert start["seeds"] is None
        assert start["declared_window"] == {"start": None, "end": None}
        assert finish["status"] == "ok"
        assert finish["error"] is None
        assert finish["observed_window"] is None
        # The five questions the run asks, each a hypothesis test (owner decision D2,
        # 2026-12-25), in the order it asks them.
        assert finish["variants"] == _QUESTION_VARIANTS
        # The metrics are the findings the run saves, key for key.
        assert set(finish["metrics"]) == set(findings)
        assert set(finish["metrics"]["results"]) == {"q1", "q2", "q3", "q4", "q5"}
        assert {kept["name"] for kept in finish["attachments"]} == _ALL_PLOTS

    def test_a_question_with_too_few_days_keeps_no_plot_even_if_an_old_one_is_there(
        self, monkeypatch, plot_dir, ledger_store
    ) -> None:
        # No Market Tide call on any day: Q2 returns before it draws.
        frame = _make_nope_df(40).assign(mt_ncp_t1=np.nan)
        (plot_dir / "nope_mt_agreement.png").write_bytes(b"an older run's plot")

        findings = self._run_main(monkeypatch, frame)

        assert findings["results"]["q2"]["status"] == "insufficient_data"
        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "nope-eda")
        assert finish["status"] == "ok"
        kept = {item["name"] for item in finish["attachments"]}
        assert kept == _ALL_PLOTS - {"nope_mt_agreement.png"}

    def test_the_no_data_run_keeps_no_plot_and_records_its_findings(
        self, monkeypatch, plot_dir, ledger_store
    ) -> None:
        (plot_dir / "nope_direction_by_sign.png").write_bytes(b"an older run's plot")

        findings = self._run_main(monkeypatch, _make_empty_nope_df())

        assert findings["status"] == "no_data"
        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "nope-eda")
        assert finish["status"] == "ok"
        assert finish["observed_window"] is None
        assert finish["attachments"] == []
        assert finish["variants"] == []  # no question was asked
        assert set(finish["metrics"]) == set(findings)
        assert finish["metrics"]["status"] == "no_data"

    def test_a_failed_question_records_the_error_and_no_metrics(
        self, monkeypatch, ledger_store
    ) -> None:
        def fail(df):
            raise ValueError("no column to correlate")

        monkeypatch.setattr(nope_eda, "q3_flips_vs_range", fail)

        with pytest.raises(ValueError, match="no column to correlate"):
            self._run_main(monkeypatch, _make_nope_df(40))

        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "nope-eda")
        assert finish["status"] == "error"
        assert finish["error"] == {
            "type": "ValueError",
            "message": "no column to correlate",
        }
        assert finish["metrics"] == {}
        # The questions are declared before the first is asked, so the record names all five
        # though Q3 failed and Q4 and Q5 never ran.
        assert finish["variants"] == _QUESTION_VARIANTS
        # Q1 and Q2 drew their plots before Q3 failed, and those are kept.
        assert {item["name"] for item in finish["attachments"]} == {
            "nope_direction_by_sign.png",
            "nope_mt_agreement.png",
        }


class TestPlotFilesNameWhatEachQuestionWrites:
    """`main` attaches `PLOT_FILES[question]` for each question that drew, so the
    table must name the file the question really writes, and a question that
    returns `insufficient_data` must write none."""

    def test_the_table_has_the_five_files(self) -> None:
        assert set(nope_eda.PLOT_FILES) == {"q1", "q2", "q3", "q4", "q5"}
        assert set(nope_eda.PLOT_FILES.values()) == _ALL_PLOTS

    @pytest.mark.parametrize(("question", "func"), _QUESTIONS)
    def test_a_question_with_data_writes_the_file_it_is_listed_under(
        self, question, func, plot_dir
    ) -> None:
        func(_make_nope_df(40))

        assert [path.name for path in plot_dir.iterdir()] == [
            nope_eda.PLOT_FILES[question]
        ]

    @pytest.mark.parametrize(("question", "func"), _QUESTIONS)
    def test_a_question_with_too_few_days_writes_nothing(
        self, question, func, plot_dir
    ) -> None:
        result = func(_make_empty_nope_df())

        assert result["status"] == "insufficient_data"
        assert list(plot_dir.iterdir()) == []


# ── Data loading keeps only complete days ───────────────────────────


class TestLoadDataNopeKeepsCompleteDays:
    """The NOPE EDA reads days at 80% completeness or more, like every reader."""

    def test_drops_rows_below_080_and_keeps_080(self, monkeypatch, capsys):
        frame = _make_nope_df(5)
        frame["feature_completeness"] = [0.08, 0.23, 0.79, 0.80, 0.95]
        queries: list[str] = []
        monkeypatch.setattr(
            nope_eda, "load_data", lambda query: queries.append(query) or frame
        )

        loaded = nope_eda.load_data_nope()

        # 0.08, 0.23 and 0.79 go; 0.80 stays (the threshold is inclusive).
        assert list(loaded.index) == list(frame.index[3:])
        assert len(queries) == 1
        out = capsys.readouterr().out
        assert "Dropped 3 day(s) below 80% completeness" in out
        for day in frame.index[:3]:
            assert f"{day:%Y-%m-%d}" in out

    def test_the_query_selects_the_completeness_it_filters_on(self, monkeypatch):
        """Without the column in the SELECT the filter would do nothing."""
        frame = _make_nope_df(3)
        frame["feature_completeness"] = 0.95
        queries: list[str] = []
        monkeypatch.setattr(
            nope_eda, "load_data", lambda query: queries.append(query) or frame
        )

        nope_eda.load_data_nope()

        assert "f.feature_completeness" in queries[0]

    def test_uses_the_shared_filter_not_a_copy_of_it(self):
        import utils

        assert nope_eda.filter_by_completeness is utils.filter_by_completeness
