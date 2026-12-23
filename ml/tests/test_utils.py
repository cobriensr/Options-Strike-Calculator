"""
Unit tests for ML utility functions: load_env, get_connection, load_data,
and feature group constants.

Run:
    cd ml && .venv/Scripts/python -m pytest test_utils.py -v

Note: validate_dataframe, section, subsection, verdict, and takeaway are
already covered in test_ml.py — those are NOT duplicated here.
"""

import json
import os
import re
import subprocess
import sys
import textwrap
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd
import psycopg2
import pytest
from statsmodels.stats.proportion import proportion_confint

import research_ledger
from conftest import DatabaseAccessBlocked
from research_ledger import registry, research_run
from utils import (
    _MERGE_SECTION_SQL,
    GEX_FEATURES_T1T2,
    GREEK_FEATURES_CORE,
    NO_VIEW_LABEL,
    VOLATILITY_FEATURES,
    filter_by_completeness,
    flow_hits,
    flow_hits_by_vix,
    flow_leans_up,
    get_connection,
    load_data,
    load_env,
    make_engine,
    save_section_findings,
    wilson_star_bounds,
)

# ── Feature group constant tests ──────────────────────────────


class TestFeatureGroupConstants:
    """Verify feature group constants are well-formed lists of strings."""

    def test_volatility_features_is_list_of_strings(self):
        """VOLATILITY_FEATURES should be a non-empty list of strings."""
        assert isinstance(VOLATILITY_FEATURES, list)
        assert len(VOLATILITY_FEATURES) > 0
        for feat in VOLATILITY_FEATURES:
            assert isinstance(feat, str), f"Expected str, got {type(feat)}: {feat}"

    def test_gex_features_t1t2_is_list_of_strings(self):
        """GEX_FEATURES_T1T2 should be a non-empty list of strings."""
        assert isinstance(GEX_FEATURES_T1T2, list)
        assert len(GEX_FEATURES_T1T2) > 0
        for feat in GEX_FEATURES_T1T2:
            assert isinstance(feat, str), f"Expected str, got {type(feat)}: {feat}"

    def test_greek_features_core_is_list_of_strings(self):
        """GREEK_FEATURES_CORE should be a non-empty list of strings."""
        assert isinstance(GREEK_FEATURES_CORE, list)
        assert len(GREEK_FEATURES_CORE) > 0
        for feat in GREEK_FEATURES_CORE:
            assert isinstance(feat, str), f"Expected str, got {type(feat)}: {feat}"

    def test_volatility_features_expected_members(self):
        """VOLATILITY_FEATURES should contain known VIX-related columns."""
        assert "vix" in VOLATILITY_FEATURES
        assert "vix1d" in VOLATILITY_FEATURES

    def test_gex_features_t1t2_expected_members(self):
        """GEX_FEATURES_T1T2 should contain both t1 and t2 variants."""
        t1_cols = [f for f in GEX_FEATURES_T1T2 if f.endswith("_t1")]
        t2_cols = [f for f in GEX_FEATURES_T1T2 if f.endswith("_t2")]
        assert len(t1_cols) > 0, "Should have at least one t1 feature"
        assert len(t2_cols) > 0, "Should have at least one t2 feature"

    def test_greek_features_core_expected_members(self):
        """GREEK_FEATURES_CORE should contain gamma and charm columns."""
        assert "agg_net_gamma" in GREEK_FEATURES_CORE
        assert "charm_slope" in GREEK_FEATURES_CORE

    def test_no_duplicate_features(self):
        """No feature group should contain duplicate entries."""
        for name, group in [
            ("VOLATILITY_FEATURES", VOLATILITY_FEATURES),
            ("GEX_FEATURES_T1T2", GEX_FEATURES_T1T2),
            ("GREEK_FEATURES_CORE", GREEK_FEATURES_CORE),
        ]:
            assert len(group) == len(set(group)), f"Duplicates found in {name}"

    def test_no_empty_string_features(self):
        """No feature group should contain empty strings."""
        all_features = VOLATILITY_FEATURES + GEX_FEATURES_T1T2 + GREEK_FEATURES_CORE
        for feat in all_features:
            assert feat.strip() != "", "Empty string found in feature groups"


# ── NO_VIEW_LABEL ─────────────────────────────────────────────


class TestNoViewLabel:
    """One label for a training_features day at completeness 0, shared by the
    two status readers (health.py and milestone_check.py)."""

    def test_text(self):
        assert NO_VIEW_LABEL == "no 10:00 view (no trusted snapshot row)"

    def test_health_and_milestone_check_use_the_shared_label(self):
        """Their names are the utils object itself, not a copy of its text."""
        import health
        import milestone_check

        assert health.NO_VIEW_LABEL is NO_VIEW_LABEL
        assert milestone_check.NO_VIEW_LABEL is NO_VIEW_LABEL


class TestFilterByCompleteness:
    """The one 80%-completeness filter, shared by clustering, eda and visualize.

    clustering's own cases (a dropped holiday, a missing column, all days
    passing) are in test_clustering.py, through its import of this function.
    """

    def test_clustering_uses_the_shared_function(self):
        """Its name is the utils object itself, not a copy of its code.

        test_eda.py and test_visualize.py say the same of their loaders.
        """
        import clustering

        assert clustering.filter_by_completeness is filter_by_completeness

    def test_keeps_the_threshold_and_drops_below_it_and_null(self, capsys):
        df = pd.DataFrame(
            {"feature_completeness": [0.79, 0.80, None, 1.0, 0.0]},
            index=pd.date_range("2026-01-05", periods=5, freq="B"),
        )

        kept = filter_by_completeness(df)

        assert list(kept["feature_completeness"]) == [0.80, 1.0]
        out = capsys.readouterr().out
        assert "Dropped 3 day(s) below 80% completeness" in out
        assert "2 days remain after completeness filter" in out

    def test_the_threshold_is_a_parameter(self):
        df = pd.DataFrame(
            {"feature_completeness": [0.5, 0.9]},
            index=pd.date_range("2026-01-05", periods=2, freq="B"),
        )

        assert len(filter_by_completeness(df, threshold=0.4)) == 2
        assert len(filter_by_completeness(df, threshold=0.95)) == 0


# ── flow_leans_up ─────────────────────────────────────────────


def _flow_frame(ncp, npp, prefix="spx", checkpoint="t1") -> pd.DataFrame:
    """One day per (ncp, npp) pair, with the columns a training_features frame has."""
    return pd.DataFrame(
        {f"{prefix}_ncp_{checkpoint}": ncp, f"{prefix}_npp_{checkpoint}": npp},
        index=pd.date_range("2026-01-05", periods=len(ncp), freq="B", name="date"),
    )


class TestFlowLeansUp:
    """A premium source leans up when NCP - NPP > 0, down when it is < 0.

    NCP is call premium bought at the ask minus sold at the bid, and NPP is the
    same for puts. The day is bullish when call buying beats put buying.
    """

    @pytest.mark.parametrize(
        ("ncp", "npp", "leans_up"),
        [
            pytest.param(100.0, 20.0, True, id="calls-bought-harder"),
            pytest.param(-100.0, 20.0, False, id="calls-sold-puts-bought"),
            # The reason for the rule: both sides bought, puts three times as hard.
            pytest.param(100.0, 300.0, False, id="ncp-positive-but-puts-harder"),
            pytest.param(-50.0, -200.0, True, id="ncp-negative-but-puts-sold-harder"),
            # Zero NCP used to be a "down" call (ncp > 0 is False). Put selling
            # with no call premium is a bullish day.
            pytest.param(0.0, -1.0, True, id="zero-ncp-puts-sold"),
            pytest.param(0.0, 1.0, False, id="zero-ncp-puts-bought"),
            pytest.param(5.0, 5.0, None, id="equal-premium-is-no-call"),
            pytest.param(0.0, 0.0, None, id="zero-both-is-no-call"),
            pytest.param(np.nan, 5.0, None, id="nan-ncp"),
            pytest.param(5.0, np.nan, None, id="nan-npp"),
            pytest.param(np.nan, np.nan, None, id="nan-both"),
        ],
    )
    def test_the_call_for_one_day(self, ncp, npp, leans_up):
        result = flow_leans_up(_flow_frame([ncp], [npp]), "spx", "t1")

        if leans_up is None:
            assert result.iloc[0] is pd.NA
        else:
            assert not pd.isna(result.iloc[0])
            assert bool(result.iloc[0]) is leans_up

    def test_returns_the_nullable_boolean_dtype(self):
        result = flow_leans_up(
            _flow_frame([1.0, -1.0, np.nan], [0.0, 0.0, 0.0]), "spx", "t1"
        )

        assert result.dtype == "boolean"
        assert result.tolist() == [True, False, pd.NA]

    def test_is_boolean_when_every_day_is_missing_and_when_there_are_no_days(self):
        all_missing = flow_leans_up(_flow_frame([np.nan], [np.nan]), "spx", "t1")
        no_days = flow_leans_up(_flow_frame([], []), "spx", "t1")

        assert all_missing.dtype == "boolean"
        assert no_days.dtype == "boolean"
        assert len(no_days) == 0

    def test_keeps_the_index_of_the_frame(self):
        df = _flow_frame([1.0, -1.0, 3.0], [0.0, 0.0, 9.0])

        result = flow_leans_up(df, "spx", "t1")

        assert result.index.equals(df.index)
        assert result.tolist() == [True, False, False]

    def test_reads_the_prefix_and_checkpoint_it_is_given(self):
        df = _flow_frame([10.0], [1.0], prefix="spy_etf", checkpoint="t2")
        df["spy_etf_ncp_t1"] = -10.0
        df["spy_etf_npp_t1"] = 1.0
        df["spx_ncp_t2"] = -10.0
        df["spx_npp_t2"] = 1.0

        assert flow_leans_up(df, "spy_etf", "t2").tolist() == [True]
        assert flow_leans_up(df, "spy_etf", "t1").tolist() == [False]
        assert flow_leans_up(df, "spx", "t2").tolist() == [False]

    def test_reads_object_columns_with_missing_values(self):
        """A column of Decimal and None (a Postgres NUMERIC read without float
        coercion) is a call or a missing day, never an error."""
        from decimal import Decimal

        df = pd.DataFrame(
            {
                "spx_ncp_t1": pd.Series(
                    [Decimal("5"), None, Decimal("-5")], dtype=object
                ),
                "spx_npp_t1": pd.Series(
                    [Decimal("1"), Decimal("1"), Decimal("-9")], dtype=object
                ),
            }
        )

        assert flow_leans_up(df, "spx", "t1").tolist() == [True, pd.NA, True]

    def test_a_missing_npp_column_raises_key_error(self):
        df = _flow_frame([1.0, 2.0], [1.0, 2.0]).drop(columns=["spx_npp_t1"])

        with pytest.raises(KeyError, match="spx_npp_t1"):
            flow_leans_up(df, "spx", "t1")

    def test_a_missing_ncp_column_raises_key_error(self):
        df = _flow_frame([1.0, 2.0], [1.0, 2.0]).drop(columns=["spx_ncp_t1"])

        with pytest.raises(KeyError, match="spx_ncp_t1"):
            flow_leans_up(df, "spx", "t1")

    def test_does_not_change_the_frame(self):
        df = _flow_frame([1.0, np.nan], [0.0, 1.0])
        before = df.copy()

        flow_leans_up(df, "spx", "t1")

        pd.testing.assert_frame_equal(df, before)


# ── flow_hits ─────────────────────────────────────────────────


def _hits_frame(ncp, npp, direction) -> pd.DataFrame:
    """_flow_frame plus the day's settlement direction."""
    df = _flow_frame(ncp, npp)
    df["settlement_direction"] = direction
    return df


class TestFlowHits:
    """(days the source's T1 call matched the settlement, days scored).

    eda.py's three reports and `plot_flow_reliability` score through it, so
    the chart and findings.json share one denominator rule.
    """

    def test_a_source_with_no_ncp_column_is_none(self):
        df = _hits_frame([4.0] * 6, [1.0] * 6, ["UP"] * 6)

        assert flow_hits(df.drop(columns=["spx_ncp_t1"]), "spx") is None
        assert flow_hits(df.drop(columns=["spx_ncp_t1", "spx_npp_t1"]), "spx") is None

    def test_an_absent_source_is_none_before_settlement_direction_is_read(self):
        assert flow_hits(pd.DataFrame({"x": [1.0, 2.0]}), "spx") is None

    def test_fewer_than_five_scored_days_is_none_whatever_the_row_count(self):
        # 9 rows, 4 scored: 2 up and right, 2 down and right. The rest have no
        # call (equal premium, a missing NCP, a missing NPP) or no settlement.
        ncp = [4.0, 4.0, 4.0, 4.0, 3.0, np.nan, 4.0, 4.0, 5.0]
        npp = [1.0, 1.0, 9.0, 9.0, 3.0, 1.0, np.nan, 1.0, 5.0]
        direction = ["UP", "UP", "DOWN", "DOWN", "UP", "UP", "UP", None, "DOWN"]

        assert flow_hits(_hits_frame(ncp, npp, direction), "spx") is None

    def test_five_scored_days_is_enough(self):
        ncp = [4.0] * 5 + [0.0, np.nan]
        npp = [1.0] * 5 + [0.0, 1.0]
        direction = ["UP"] * 7

        assert flow_hits(_hits_frame(ncp, npp, direction), "spx") == (5, 5)

    def test_counts_the_right_calls_over_the_scored_days_only(self):
        # days 0-2   NCP 4, NPP 1: up, settled UP (right)
        # days 3-4   NCP 100, NPP 300: down, settled DOWN (right; NCP alone
        #            would call these up and be wrong)
        # day 5      NCP 4, NPP 1: up, settled DOWN (wrong)
        # day 6      NCP 0, NPP 0: no call (the NCP-alone rule called it down,
        #            right on a DOWN day)
        # day 7      NCP missing; day 8 NPP missing: no call
        # day 9      up, but no settlement direction
        ncp = [4.0] * 3 + [100.0] * 2 + [4.0, 0.0, np.nan, 4.0, 4.0]
        npp = [1.0] * 3 + [300.0] * 2 + [1.0, 0.0, 1.0, np.nan, 1.0]
        direction = ["UP"] * 3 + ["DOWN"] * 4 + ["UP", "UP", None]

        hits = flow_hits(_hits_frame(ncp, npp, direction), "spx")

        assert hits == (5, 6)
        assert all(type(n) is int for n in hits)

    def test_scores_the_t1_columns_only(self):
        df = _hits_frame([4.0] * 5, [1.0] * 5, ["UP"] * 5)
        df["spx_ncp_t2"] = -4.0
        df["spx_npp_t2"] = 1.0

        assert flow_hits(df, "spx") == (5, 5)

    def test_reads_the_prefix_it_is_given(self):
        df = _hits_frame([4.0] * 5, [1.0] * 5, ["UP"] * 5)
        df["spy_etf_ncp_t1"] = -4.0
        df["spy_etf_npp_t1"] = 1.0

        assert flow_hits(df, "spx") == (5, 5)
        assert flow_hits(df, "spy_etf") == (0, 5)

    def test_an_ncp_column_without_its_npp_column_raises(self):
        df = _hits_frame([4.0] * 6, [1.0] * 6, ["UP"] * 6).drop(columns=["spx_npp_t1"])

        with pytest.raises(KeyError, match="spx_npp_t1"):
            flow_hits(df, "spx")

    def test_an_ncp_column_without_settlement_direction_raises(self):
        df = _hits_frame([4.0] * 6, [1.0] * 6, ["UP"] * 6).drop(
            columns=["settlement_direction"]
        )

        with pytest.raises(KeyError, match="settlement_direction"):
            flow_hits(df, "spx")


# ── flow_hits_by_vix ──────────────────────────────────────────


def _vix_hits_frame(vix, ncp, npp, direction) -> pd.DataFrame:
    """_hits_frame plus the day's VIX."""
    df = _hits_frame(ncp, npp, direction)
    df["vix"] = vix
    return df


_NO_HITS = {"<15": (0, 0), "15-20": (0, 0), "20-25": (0, 0), "25+": (0, 0)}


class TestFlowHitsByVix:
    """{VIX bucket: (days the source's T1 call matched the settlement, days
    scored)}, the counts behind each bar of flow_by_vix.png and each entry of
    the saved flow_by_vix. A bucket with no scored day is (0, 0)."""

    def test_flow_hits_by_vix_counts_each_bucket(self):
        # Days at VIX 12, 17, 22 and 30 are up calls that settled UP (right).
        # A second 22-VIX day is the same up call that settled DOWN (wrong).
        vix = [12.0, 17.0, 22.0, 30.0, 22.0]
        direction = ["UP", "UP", "UP", "UP", "DOWN"]

        hits = flow_hits_by_vix(
            _vix_hits_frame(vix, [4.0] * 5, [1.0] * 5, direction), "spx"
        )

        assert hits == {
            "<15": (1, 1),
            "15-20": (1, 1),
            "20-25": (1, 2),
            "25+": (1, 1),
        }
        assert list(hits) == ["<15", "15-20", "20-25", "25+"]
        assert all(type(n) is int for pair in hits.values() for n in pair)

    def test_flow_hits_by_vix_puts_each_edge_in_the_lower_bucket(self):
        hits = flow_hits_by_vix(
            _vix_hits_frame([15.0, 20.0, 25.0], [4.0] * 3, [1.0] * 3, ["UP"] * 3),
            "spx",
        )

        assert hits == {
            "<15": (1, 1),
            "15-20": (1, 1),
            "20-25": (1, 1),
            "25+": (0, 0),
        }

    def test_flow_hits_by_vix_puts_just_above_each_edge_in_the_next_bucket(self):
        hits = flow_hits_by_vix(
            _vix_hits_frame([15.01, 20.01, 25.01], [4.0] * 3, [1.0] * 3, ["UP"] * 3),
            "spx",
        )

        assert hits == {
            "<15": (0, 0),
            "15-20": (1, 1),
            "20-25": (1, 1),
            "25+": (1, 1),
        }

    def test_flow_hits_by_vix_skips_days_with_no_call_no_vix_or_no_direction(self):
        # Day 0 is scored. Day 1 has NCP == NPP, day 2 a missing NPP, day 3 a
        # missing VIX and day 4 no settlement direction: none adds to a total.
        ncp = [4.0, 3.0, 4.0, 4.0, 4.0]
        npp = [1.0, 3.0, np.nan, 1.0, 1.0]
        vix = [12.0, 12.0, 12.0, np.nan, 12.0]
        direction = ["UP", "UP", "UP", "UP", np.nan]

        hits = flow_hits_by_vix(_vix_hits_frame(vix, ncp, npp, direction), "spx")

        assert hits == {**_NO_HITS, "<15": (1, 1)}

    def test_a_put_heavy_day_is_a_right_down_call(self):
        # NCP 100 but NPP 300: down. It settled DOWN, so the call was right.
        hits = flow_hits_by_vix(
            _vix_hits_frame([12.0], [100.0], [300.0], ["DOWN"]), "spx"
        )

        assert hits == {**_NO_HITS, "<15": (1, 1)}

    def test_a_vix_of_zero_is_in_no_bucket(self):
        hits = flow_hits_by_vix(
            _vix_hits_frame([0.0, 12.0], [4.0] * 2, [1.0] * 2, ["UP"] * 2), "spx"
        )

        assert hits == {**_NO_HITS, "<15": (1, 1)}

    def test_every_bucket_is_present_when_no_day_is_scored(self):
        hits = flow_hits_by_vix(_vix_hits_frame([12.0], [4.0], [1.0], [np.nan]), "spx")

        assert hits == _NO_HITS

    def test_reads_the_prefix_it_is_given(self):
        df = _vix_hits_frame([12.0] * 2, [4.0] * 2, [1.0] * 2, ["UP"] * 2)
        df["spy_etf_ncp_t1"] = -4.0
        df["spy_etf_npp_t1"] = 1.0

        assert flow_hits_by_vix(df, "spx")["<15"] == (2, 2)
        assert flow_hits_by_vix(df, "spy_etf")["<15"] == (0, 2)

    def test_flow_hits_by_vix_is_none_without_the_ncp_column(self):
        df = _vix_hits_frame([12.0] * 2, [4.0] * 2, [1.0] * 2, ["UP"] * 2)

        assert flow_hits_by_vix(df.drop(columns=["spx_ncp_t1"]), "spx") is None
        assert (
            flow_hits_by_vix(df.drop(columns=["spx_ncp_t1", "spx_npp_t1"]), "spx")
            is None
        )

    def test_flow_hits_by_vix_raises_without_the_npp_column(self):
        df = _vix_hits_frame([12.0] * 2, [4.0] * 2, [1.0] * 2, ["UP"] * 2).drop(
            columns=["spx_npp_t1"]
        )

        with pytest.raises(KeyError, match="spx_npp_t1"):
            flow_hits_by_vix(df, "spx")

    def test_does_not_change_the_frame(self):
        df = _vix_hits_frame([12.0, np.nan], [4.0, 4.0], [1.0, 1.0], ["UP", None])
        before = df.copy()

        flow_hits_by_vix(df, "spx")

        pd.testing.assert_frame_equal(df, before)


# ── wilson_star_bounds ────────────────────────────────────────


class TestWilsonStarBounds:
    """The hit counts at which a flow_reliability.png bar gets its star.

    The chart stars a source whose Wilson 95% interval excludes 50%. The
    saved `flow_reliability` stores the two counts that mark it, so a reader
    of findings.json applies the chart's own rule instead of working one out.
    """

    @pytest.mark.parametrize(
        ("total", "expected"),
        [
            (3, (None, None)),
            (4, (4, 0)),
            (5, (5, 0)),
            (8, (7, 1)),
            (9, (8, 1)),
            (10, (9, 1)),
            (18, (14, 4)),
            (22, (16, 6)),
        ],
    )
    def test_wilson_star_bounds_table(self, total, expected):
        bounds = wilson_star_bounds(total)

        assert bounds == expected
        # Plain ints (or None) so the findings JSON holds no numpy scalar.
        assert all(x is None or type(x) is int for x in bounds)

    def test_wilson_star_bounds_match_the_chart_star_rule(self):
        # plot_flow_reliability stars a bar when its interval excludes 0.5.
        for n in range(1, 121):
            above, below = wilson_star_bounds(n)
            for k in range(n + 1):
                lo, hi = proportion_confint(k, n, method="wilson")
                starred = (above is not None and k >= above) or (
                    below is not None and k <= below
                )
                assert starred == (lo > 0.5 or hi < 0.5), (k, n)


# ── load_env tests ─────────────────────────────────────────────


class TestLoadEnv:
    """Tests for the load_env() function that reads .env files."""

    def test_parses_simple_key_value(self, tmp_path):
        """Should parse simple KEY=VALUE lines."""
        env_file = tmp_path / ".env"
        env_file.write_text("DATABASE_URL=postgres://localhost/test\nAPI_KEY=abc123\n")

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert result["DATABASE_URL"] == "postgres://localhost/test"
        assert result["API_KEY"] == "abc123"

    def test_skips_comments(self, tmp_path):
        """Should skip lines starting with #."""
        env_file = tmp_path / ".env"
        env_file.write_text(
            "# This is a comment\nFOO=bar\n# Another comment\nBAZ=qux\n"
        )

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert "#" not in str(result.keys())
        assert "FOO" in result
        assert result["FOO"] == "bar"
        assert "BAZ" in result
        assert result["BAZ"] == "qux"

    def test_skips_blank_lines(self, tmp_path):
        """Should skip empty and whitespace-only lines."""
        env_file = tmp_path / ".env"
        env_file.write_text("FOO=bar\n\n   \n\nBAZ=qux\n")

        with (
            patch("utils.ML_ROOT", tmp_path / "ml"),
            patch.dict("os.environ", {}, clear=True),
        ):
            result = load_env()

        assert len(result) == 2
        assert result["FOO"] == "bar"
        assert result["BAZ"] == "qux"

    def test_strips_double_quotes(self, tmp_path):
        """Should strip surrounding double quotes from values."""
        env_file = tmp_path / ".env"
        env_file.write_text('MY_VAR="hello world"\n')

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert result["MY_VAR"] == "hello world"

    def test_strips_single_quotes(self, tmp_path):
        """Should strip surrounding single quotes from values."""
        env_file = tmp_path / ".env"
        env_file.write_text("MY_VAR='hello world'\n")

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert result["MY_VAR"] == "hello world"

    def test_handles_value_with_equals_sign(self, tmp_path):
        """Should handle values containing = signs (partition splits on first =)."""
        env_file = tmp_path / ".env"
        env_file.write_text(
            "DATABASE_URL=postgres://user:pass@host/db?sslmode=require\n"
        )

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert result["DATABASE_URL"] == "postgres://user:pass@host/db?sslmode=require"

    def test_missing_env_file_returns_os_environ(self, tmp_path):
        """Should return os.environ when .env file does not exist."""
        missing_file = tmp_path / ".env"
        assert not missing_file.exists()

        with (
            patch("utils.ML_ROOT", tmp_path / "ml"),
            patch.dict("os.environ", {"FROM_ENV": "yes"}, clear=True),
        ):
            result = load_env()

        assert result == {"FROM_ENV": "yes"}

    def test_empty_env_file_returns_os_environ(self, tmp_path):
        """Should return os.environ when .env file is empty."""
        env_file = tmp_path / ".env"
        env_file.write_text("")

        with (
            patch("utils.ML_ROOT", tmp_path / "ml"),
            patch.dict("os.environ", {}, clear=True),
        ):
            result = load_env()

        assert result == {}

    def test_strips_whitespace_around_key_and_value(self, tmp_path):
        """Should strip whitespace from both key and value."""
        env_file = tmp_path / ".env"
        env_file.write_text("  MY_KEY  =  my_value  \n")

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert "MY_KEY" in result
        assert result["MY_KEY"] == "my_value"

    def test_key_with_no_value(self, tmp_path):
        """Should handle KEY= with no value (empty string)."""
        env_file = tmp_path / ".env"
        env_file.write_text("EMPTY_VAR=\n")

        with patch("utils.ML_ROOT", tmp_path / "ml"):
            result = load_env()

        assert "EMPTY_VAR" in result
        assert result["EMPTY_VAR"] == ""

    def test_multiple_env_vars_mixed_format(self, tmp_path):
        """Should handle a realistic .env with mixed formatting."""
        env_file = tmp_path / ".env"
        env_file.write_text(
            "# Database config\n"
            "DATABASE_URL=postgres://localhost/mydb\n"
            "\n"
            "# API keys\n"
            'ANTHROPIC_API_KEY="sk-ant-abc123"\n'
            "CRON_SECRET='my-secret'\n"
            "  SPACED_KEY = spaced_value \n"
        )

        with (
            patch("utils.ML_ROOT", tmp_path / "ml"),
            patch.dict("os.environ", {}, clear=True),
        ):
            result = load_env()

        assert len(result) == 4
        assert result["DATABASE_URL"] == "postgres://localhost/mydb"
        assert result["ANTHROPIC_API_KEY"] == "sk-ant-abc123"
        assert result["CRON_SECRET"] == "my-secret"
        assert result["SPACED_KEY"] == "spaced_value"


# ── get_connection tests ───────────────────────────────────────


class TestGetConnection:
    """Tests for the get_connection() function."""

    @patch("utils.psycopg2.connect")
    @patch("utils.load_env")
    def test_returns_connection_on_success(self, mock_load_env, mock_connect):
        """Should return a psycopg2 connection when DATABASE_URL is set."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://localhost/test"}
        mock_conn = MagicMock()
        mock_connect.return_value = mock_conn

        conn = get_connection()

        assert conn is mock_conn
        mock_connect.assert_called_once_with(
            "postgres://localhost/test",
            sslmode="require",
            connect_timeout=10,
        )

    @patch("utils.load_env")
    def test_exits_when_database_url_missing(self, mock_load_env, capsys):
        """Should sys.exit(1) when DATABASE_URL is not in .env."""
        mock_load_env.return_value = {}

        with pytest.raises(SystemExit) as exc_info:
            get_connection()

        assert exc_info.value.code == 1
        captured = capsys.readouterr()
        assert "DATABASE_URL" in captured.out

    @patch("utils.load_env")
    def test_exits_when_database_url_empty(self, mock_load_env, capsys):
        """Should sys.exit(1) when DATABASE_URL is an empty string."""
        mock_load_env.return_value = {"DATABASE_URL": ""}

        with pytest.raises(SystemExit) as exc_info:
            get_connection()

        assert exc_info.value.code == 1
        captured = capsys.readouterr()
        assert "DATABASE_URL" in captured.out

    @patch("utils.psycopg2.connect")
    @patch("utils.load_env")
    def test_exits_on_connection_failure(self, mock_load_env, mock_connect, capsys):
        """Should sys.exit(1) when psycopg2 raises OperationalError."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://bad-host/db"}
        mock_connect.side_effect = psycopg2.OperationalError("connection refused")

        with pytest.raises(SystemExit) as exc_info:
            get_connection()

        assert exc_info.value.code == 1
        captured = capsys.readouterr()
        assert "Could not connect" in captured.out
        assert "connection refused" in captured.out

    @patch("utils.psycopg2.connect")
    @patch("utils.load_env")
    def test_prints_troubleshooting_hint_on_failure(
        self, mock_load_env, mock_connect, capsys
    ):
        """Should print a troubleshooting hint when connection fails."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://bad-host/db"}
        mock_connect.side_effect = psycopg2.OperationalError("timeout")

        with pytest.raises(SystemExit):
            get_connection()

        captured = capsys.readouterr()
        assert "Check DATABASE_URL" in captured.out


# ── load_data tests ────────────────────────────────────────────


class TestLoadData:
    """Tests for the load_data() function."""

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_returns_dataframe_indexed_by_date(self, mock_load_env, mock_engine):
        """Should return a DataFrame with date as the index, sorted."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://localhost/test"}
        mock_eng = MagicMock()
        mock_engine.return_value = mock_eng

        # Build a test DataFrame that read_sql_query would return
        dates = pd.to_datetime(["2026-01-03", "2026-01-01", "2026-01-02"])
        test_df = pd.DataFrame({"date": dates, "vix": [15.0, 12.0, 13.5]})

        with patch("utils.pd.read_sql_query", return_value=test_df):
            result = load_data("SELECT * FROM features")

        assert result.index.name == "date"
        # Should be sorted ascending
        assert list(result.index) == sorted(result.index)
        assert "vix" in result.columns
        mock_eng.dispose.assert_called_once()

    @patch("utils.load_env")
    def test_exits_when_database_url_missing(self, mock_load_env, capsys):
        """Should sys.exit(1) when DATABASE_URL is not set."""
        mock_load_env.return_value = {}

        with pytest.raises(SystemExit) as exc_info:
            load_data("SELECT 1")

        assert exc_info.value.code == 1
        captured = capsys.readouterr()
        assert "DATABASE_URL" in captured.out

    @patch("utils.load_env")
    def test_exits_when_database_url_empty(self, mock_load_env, capsys):
        """Should sys.exit(1) when DATABASE_URL is empty."""
        mock_load_env.return_value = {"DATABASE_URL": ""}

        with pytest.raises(SystemExit) as exc_info:
            load_data("SELECT 1")

        assert exc_info.value.code == 1
        captured = capsys.readouterr()
        assert "DATABASE_URL" in captured.out

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_exits_on_query_failure(self, mock_load_env, mock_engine, capsys):
        """Should sys.exit(1) when the SQL query fails."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://localhost/test"}
        mock_eng = MagicMock()
        mock_engine.return_value = mock_eng

        with patch(
            "utils.pd.read_sql_query",
            side_effect=Exception("relation does not exist"),
        ):
            with pytest.raises(SystemExit) as exc_info:
                load_data("SELECT * FROM nonexistent_table")

        assert exc_info.value.code == 1
        captured = capsys.readouterr()
        assert "Query failed" in captured.out
        assert "relation does not exist" in captured.out
        # Engine should still be disposed in the finally block
        mock_eng.dispose.assert_called_once()

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_disposes_engine_on_success(self, mock_load_env, mock_engine):
        """Should call engine.dispose() after successful query."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://localhost/test"}
        mock_eng = MagicMock()
        mock_engine.return_value = mock_eng

        dates = pd.to_datetime(["2026-01-01"])
        test_df = pd.DataFrame({"date": dates, "vix": [15.0]})

        with patch("utils.pd.read_sql_query", return_value=test_df):
            load_data("SELECT * FROM features")

        mock_eng.dispose.assert_called_once()

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_passes_query_to_read_sql(self, mock_load_env, mock_engine):
        """Should pass the exact query string to pd.read_sql_query."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://localhost/test"}
        mock_eng = MagicMock()
        mock_engine.return_value = mock_eng

        dates = pd.to_datetime(["2026-01-01"])
        test_df = pd.DataFrame({"date": dates, "val": [1.0]})
        query = "SELECT date, val FROM my_table WHERE id > 10"

        with patch("utils.pd.read_sql_query", return_value=test_df) as mock_read:
            load_data(query)

        mock_read.assert_called_once_with(query, mock_eng, parse_dates=["date"])

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_creates_engine_with_database_url(self, mock_load_env, mock_engine):
        """Should build the engine from DATABASE_URL, on the psycopg2 driver."""
        mock_load_env.return_value = {
            "DATABASE_URL": "postgresql://user:pass@host:5432/mydb"
        }
        mock_eng = MagicMock()
        mock_engine.return_value = mock_eng

        dates = pd.to_datetime(["2026-01-01"])
        test_df = pd.DataFrame({"date": dates, "val": [1.0]})

        with patch("utils.pd.read_sql_query", return_value=test_df):
            load_data("SELECT 1")

        mock_engine.assert_called_once_with(
            "postgresql+psycopg2://user:pass@host:5432/mydb"
        )

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_an_engine_that_cannot_be_built_raises_as_itself(
        self, mock_load_env, mock_engine
    ):
        """A missing driver must surface as ModuleNotFoundError, not as the
        UnboundLocalError the `finally: engine.dispose()` used to raise."""
        mock_load_env.return_value = {
            "DATABASE_URL": "postgresql://user:pass@host:5432/mydb"
        }
        mock_engine.side_effect = ModuleNotFoundError("No module named 'psycopg'")

        with pytest.raises(ModuleNotFoundError, match="psycopg"):
            load_data("SELECT 1")

    @patch("utils.create_engine")
    @patch("utils.load_env")
    def test_result_excludes_date_from_columns(self, mock_load_env, mock_engine):
        """After set_index('date'), date should be the index, not a column."""
        mock_load_env.return_value = {"DATABASE_URL": "postgres://localhost/test"}
        mock_eng = MagicMock()
        mock_engine.return_value = mock_eng

        dates = pd.to_datetime(["2026-01-01", "2026-01-02"])
        test_df = pd.DataFrame({"date": dates, "vix": [15.0, 16.0], "spy": [500, 501]})

        with patch("utils.pd.read_sql_query", return_value=test_df):
            result = load_data("SELECT * FROM features")

        assert "date" not in result.columns
        assert "vix" in result.columns
        assert "spy" in result.columns
        assert len(result) == 2


# ── make_engine tests ──────────────────────────────────────────


class TestMakeEngine:
    """make_engine pins the psycopg2 driver for a bare postgres(ql):// URL."""

    @pytest.mark.parametrize(
        ("url", "expected"),
        [
            (
                "postgresql://user:pass@host:5432/mydb?sslmode=require",
                "postgresql+psycopg2://user:pass@host:5432/mydb?sslmode=require",
            ),
            # Heroku-style and older DATABASE_URLs: SQLAlchemy 1.4+ no longer
            # loads a dialect named "postgres", so it needs the rewrite too.
            (
                "postgres://user:pass@host:5432/mydb?sslmode=require",
                "postgresql+psycopg2://user:pass@host:5432/mydb?sslmode=require",
            ),
            # Already names its driver: passed through untouched.
            (
                "postgresql+psycopg2://user:pass@host:5432/mydb",
                "postgresql+psycopg2://user:pass@host:5432/mydb",
            ),
        ],
        ids=["postgresql", "postgres", "driver-named"],
    )
    @patch("utils.create_engine")
    def test_a_bare_url_gets_the_psycopg2_driver(self, mock_create, url, expected):
        make_engine(url)
        mock_create.assert_called_once_with(expected)

    @pytest.mark.parametrize(
        "url",
        [
            "postgresql+psycopg2://user:pass@host/db",
            "postgresql+asyncpg://user:pass@host/db",
            "sqlite:///local.db",
        ],
    )
    @patch("utils.create_engine")
    def test_a_url_that_names_a_driver_is_left_alone(self, mock_create, url):
        make_engine(url)
        mock_create.assert_called_once_with(url)

    @pytest.mark.parametrize("scheme", ["postgresql", "postgres"])
    def test_a_bare_url_builds_a_psycopg2_engine_whatever_sqlalchemy_does(self, scheme):
        # SQLAlchemy 2.1 resolves a bare postgresql:// to psycopg 3, which is
        # not installed: create_engine raised ModuleNotFoundError. A bare
        # postgres:// names no dialect at all (NoSuchModuleError). No connect
        # happens here; create_engine is lazy.
        engine = make_engine(f"{scheme}://user:pass@invalid.invalid/db")
        assert engine.dialect.driver == "psycopg2"
        engine.dispose()

    def test_a_connect_through_the_engine_reaches_the_psycopg2_block(
        self, db_block_attempts
    ):
        engine = make_engine("postgresql://user:pass@invalid.invalid/db")
        with pytest.raises(DatabaseAccessBlocked):
            engine.connect()
        assert db_block_attempts.new == ["psycopg2.connect"]
        db_block_attempts.discard()
        engine.dispose()


# ── save_section_findings tests ────────────────────────────────


def _reject_constant(token: str):
    raise ValueError(f"bare {token} token in JSON")


def _load_strict(path: Path) -> dict:
    """Parse a findings file the way Postgres jsonb would: no NaN or Infinity."""
    return json.loads(path.read_text(), parse_constant=_reject_constant)


class TestSaveSectionFindings:
    """The file takes every section; the database takes only the one saved."""

    DSN = "postgresql://u:p@db.invalid/neondb"  # fake: psycopg2.connect is patched

    @pytest.fixture
    def root(self, tmp_path, monkeypatch):
        monkeypatch.setattr("utils.ML_ROOT", tmp_path)
        monkeypatch.setattr("utils.load_env", lambda: {"DATABASE_URL": self.DSN})
        return tmp_path

    @pytest.fixture
    def db(self, monkeypatch):
        cur = MagicMock()
        conn = MagicMock()
        conn.__enter__.return_value = conn
        conn.cursor.return_value.__enter__.return_value = cur
        connect = MagicMock(return_value=conn)
        monkeypatch.setattr("utils.psycopg2.connect", connect)
        return SimpleNamespace(connect=connect, conn=conn, cur=cur)

    # ── what reaches the database ──

    def test_db_receives_only_the_section(self, root, db):
        (root / "findings.json").write_text(
            json.dumps(
                {
                    "phase2": {"fake": 1},
                    "calibration": {"fake": 2},
                    "pipeline_sections": ["phase2"],
                }
            )
        )
        save_section_findings("health", {"status": "PASS"})
        db.cur.execute.assert_called_once()
        sql, params = db.cur.execute.call_args.args
        assert sql is _MERGE_SECTION_SQL
        assert params["name"] == "health"
        assert json.loads(params["data"]) == {"status": "PASS"}
        # Nothing from the dirty local file travels.
        assert "fake" not in repr(params)
        assert "phase2" not in repr(params)
        assert "calibration" not in repr(params)

    # That the SQL merges rather than replaces cannot be seen from here (no
    # database is allowed in pytest). api/__tests__/ml-findings-merge-pglite.test.ts
    # runs the shipped text on pglite.

    def test_sql_placeholders_match_the_params_sent(self, root, db):
        save_section_findings("a", {"x": 1})
        params = db.cur.execute.call_args.args[1]
        assert set(re.findall(r"%\((\w+)\)s", _MERGE_SECTION_SQL)) == set(params)

    def test_same_generated_at_in_file_and_db(self, root, db):
        save_section_findings("a", {"x": 1})
        saved = _load_strict(root / "findings.json")
        assert db.cur.execute.call_args.args[1]["generated_at"] == saved["generated_at"]

    def test_the_connection_is_closed_after_a_save(self, root, db):
        save_section_findings("a", {"x": 1})
        db.conn.close.assert_called_once()

    def test_no_database_url_skips_the_db(self, root, db, monkeypatch):
        monkeypatch.setattr("utils.load_env", lambda: {})
        save_section_findings("a", {"x": 1})
        db.connect.assert_not_called()
        assert _load_strict(root / "findings.json")["a"] == {"x": 1}

    # ── the local file ──

    def test_local_file_still_accumulates_sections(self, root, db):
        save_section_findings("a", {"x": 1})
        save_section_findings("b", {"y": 2})
        saved = _load_strict(root / "findings.json")
        assert saved["a"] == {"x": 1}
        assert saved["b"] == {"y": 2}
        assert saved["pipeline_sections"] == ["a", "b"]

    def test_saving_a_section_twice_lists_it_once(self, root, db):
        save_section_findings("a", {"x": 1})
        save_section_findings("a", {"x": 2})
        saved = _load_strict(root / "findings.json")
        assert saved["a"] == {"x": 2}
        assert saved["pipeline_sections"] == ["a"]

    @pytest.mark.parametrize("name", ["generated_at", "pipeline_sections"])
    def test_metadata_names_are_not_sections(self, root, db, name):
        with pytest.raises(ValueError, match=name):
            save_section_findings(name, {"x": 1})
        # Rejected before any write: no file, no connection.
        assert not (root / "findings.json").exists()
        db.connect.assert_not_called()

    # ── the frozen modes keep their outputs in the ledger ──

    @pytest.mark.parametrize("mode", ["confirmatory", "forward"])
    @pytest.mark.parametrize("file_exists", [True, False])
    def test_findings_are_not_written_in_a_frozen_mode(
        self, root, db, monkeypatch, capsys, mode, file_exists
    ):
        path = root / "findings.json"
        before = json.dumps({"phase2": {"x": 1}, "pipeline_sections": ["phase2"]})
        if file_exists:
            path.write_text(before)
        upsert = MagicMock()
        monkeypatch.setattr("utils._upsert_findings_db", upsert)
        monkeypatch.setattr("research_ledger.current_mode", lambda: mode)
        save_section_findings("health", {"status": "PASS"})
        # Not the file, and not the table: neither the write nor the upsert ran.
        assert path.exists() is file_exists
        if file_exists:
            assert path.read_text() == before
        upsert.assert_not_called()
        db.connect.assert_not_called()
        assert capsys.readouterr().out == (
            "  Skipped: ml/findings.json (section: health): "
            f"{mode} runs keep their outputs in the ledger\n"
        )

    def test_a_reserved_name_is_refused_even_in_a_frozen_mode(
        self, root, db, monkeypatch
    ):
        monkeypatch.setattr("research_ledger.current_mode", lambda: "confirmatory")
        with pytest.raises(ValueError, match="generated_at"):
            save_section_findings("generated_at", {"x": 1})

    def test_findings_are_written_in_an_exploratory_run(
        self, root, db, monkeypatch, capsys
    ):
        # The real environment holds secrets; none may collide with the run's record.
        monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})
        monkeypatch.setitem(
            registry.STUDIES,
            "findings-demo",
            registry.Study(
                slug="findings-demo", entry_files=(), modules=(), make_targets=()
            ),
        )
        with research_run(
            "findings-demo", params={}, declared_window=(None, None), seed=None
        ):
            assert research_ledger.current_mode() == "exploratory"
            save_section_findings("health", {"status": "PASS"})
        assert _load_strict(root / "findings.json")["health"] == {"status": "PASS"}
        db.cur.execute.assert_called_once()
        out = capsys.readouterr().out
        assert "  Saved: ml/findings.json (section: health)" in out
        assert "Skipped" not in out

    @pytest.mark.parametrize("mode", [None, "exploratory", "scheduled"])
    def test_findings_are_written_outside_a_frozen_mode(
        self, root, db, monkeypatch, mode
    ):
        monkeypatch.setattr("research_ledger.current_mode", lambda: mode)
        save_section_findings("health", {"status": "PASS"})
        assert _load_strict(root / "findings.json")["health"] == {"status": "PASS"}
        db.cur.execute.assert_called_once()

    def test_findings_are_written_when_research_ledger_was_never_imported(
        self, root, db, monkeypatch
    ):
        monkeypatch.delitem(sys.modules, "research_ledger")
        save_section_findings("health", {"status": "PASS"})
        assert _load_strict(root / "findings.json")["health"] == {"status": "PASS"}
        db.cur.execute.assert_called_once()
        # utils asked sys.modules and left it alone: it imported nothing.
        assert "research_ledger" not in sys.modules

    def test_utils_loaded_as_src_utils_does_not_import_the_ledger(self, tmp_path):
        """`import src.utils` from `ml/` needs no `ml/src` on the path."""
        probe = tmp_path / "probe.py"
        probe.write_text(
            textwrap.dedent(
                """
                import sys
                sys.path[:0] = [sys.argv[1]]
                import src.utils as u
                assert "research_ledger" not in sys.modules, "utils imported the ledger"
                u.ML_ROOT = __import__("pathlib").Path(sys.argv[2])
                u.load_env = lambda: {}
                u.save_section_findings("health", {"status": "PASS"})
                assert "research_ledger" not in sys.modules
                """
            )
        )
        ml_root = Path(__file__).resolve().parents[1]
        env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
        done = subprocess.run(
            [sys.executable, str(probe), str(ml_root), str(tmp_path)],
            cwd=tmp_path,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert done.returncode == 0, done.stderr
        assert "Saved: ml/findings.json (section: health)" in done.stdout
        assert _load_strict(tmp_path / "findings.json")["health"] == {"status": "PASS"}

    # ── a database error is not swallowed ──

    def test_an_execute_error_propagates_after_the_file_is_written(
        self, root, db, capsys
    ):
        db.cur.execute.side_effect = psycopg2.OperationalError("connection lost")
        with pytest.raises(psycopg2.OperationalError, match="connection lost"):
            save_section_findings("a", {"x": 1})
        assert _load_strict(root / "findings.json")["a"] == {"x": 1}
        out = capsys.readouterr().out
        assert "Could not upsert" not in out
        assert "Saved: ml_findings" not in out

    def test_the_connection_is_closed_when_the_merge_fails(self, root, db):
        db.cur.execute.side_effect = psycopg2.OperationalError("connection lost")
        with pytest.raises(psycopg2.OperationalError):
            save_section_findings("a", {"x": 1})
        db.conn.close.assert_called_once()

    def test_a_connect_error_propagates_after_the_file_is_written(self, root, db):
        db.connect.side_effect = psycopg2.OperationalError("connection refused")
        with pytest.raises(psycopg2.OperationalError, match="connection refused"):
            save_section_findings("a", {"x": 1})
        assert _load_strict(root / "findings.json")["a"] == {"x": 1}

    def test_a_malformed_findings_file_propagates(self, root, db):
        (root / "findings.json").write_text("{not json")
        with pytest.raises(json.JSONDecodeError):
            save_section_findings("a", {"x": 1})
        db.connect.assert_not_called()

    # ── non-finite floats become null ──

    @pytest.mark.parametrize(
        "bad",
        [
            float("nan"),
            float("inf"),
            float("-inf"),
            np.float64("nan"),
            np.float32("nan"),
            np.float32("-inf"),
            np.float16("inf"),
        ],
        ids=[
            "float-nan",
            "float-inf",
            "float-neg-inf",
            "np.float64-nan",
            "np.float32-nan",
            "np.float32-neg-inf",
            "np.float16-inf",
        ],
    )
    def test_a_non_finite_value_is_saved_as_null_in_the_file_and_the_db(
        self, root, db, capsys, bad
    ):
        save_section_findings("eda", {"results": {"q1": {"p_value": bad, "n": 5}}})
        expected = {"results": {"q1": {"p_value": None, "n": 5}}}
        assert _load_strict(root / "findings.json")["eda"] == expected
        payload = db.cur.execute.call_args.args[1]["data"]
        assert json.loads(payload, parse_constant=_reject_constant) == expected
        out = capsys.readouterr().out
        assert "'eda'" in out
        assert "results.q1.p_value" in out

    def test_non_finite_values_are_found_inside_lists_and_tuples(
        self, root, db, capsys
    ):
        data = {
            "rows": [1.0, float("nan"), {"x": np.float32("nan")}],
            "pair": (np.float64("inf"), 2),
        }
        save_section_findings("eda", data)
        expected = {"rows": [1.0, None, {"x": None}], "pair": [None, 2]}
        assert _load_strict(root / "findings.json")["eda"] == expected
        payload = db.cur.execute.call_args.args[1]["data"]
        assert json.loads(payload, parse_constant=_reject_constant) == expected
        out = capsys.readouterr().out
        assert "rows[1]" in out
        assert "rows[2].x" in out
        assert "pair[0]" in out

    def test_finite_values_pass_through_untouched(self, root, db, capsys):
        data = {"a": 0.0, "b": 3, "c": np.float64(1.5), "d": True, "e": "x", "f": None}
        save_section_findings("eda", data)
        assert _load_strict(root / "findings.json")["eda"] == {
            "a": 0.0,
            "b": 3,
            "c": 1.5,
            "d": True,
            "e": "x",
            "f": None,
        }
        assert "non-finite" not in capsys.readouterr().out

    def test_the_callers_data_is_not_mutated(self, root, db):
        data = {"a": [float("nan")], "b": {"c": np.float32("nan")}}
        save_section_findings("eda", data)
        assert np.isnan(data["a"][0])
        assert np.isnan(data["b"]["c"])

    def test_a_nan_left_in_another_section_of_the_file_is_healed(
        self, root, db, capsys
    ):
        # An older run wrote a bare NaN token. It must neither break this save
        # nor stay in the file, and the warning names the section it was in.
        (root / "findings.json").write_text('{"old": {"score": NaN}}')
        save_section_findings("new", {"x": 1})
        saved = _load_strict(root / "findings.json")
        assert saved["old"] == {"score": None}
        assert saved["new"] == {"x": 1}
        out = capsys.readouterr().out
        assert "'old'" in out
        assert "score" in out
