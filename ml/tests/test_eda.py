"""
Comprehensive tests for ml/eda.py analysis functions.

Each EDA function prints output to stdout (no return values), so tests
use capsys to verify key strings appear and assert no crashes occur.

Run:
    cd ml && .venv/Scripts/python -m pytest test_eda.py -v
"""

import copy
import json
import re

import ledger_fakes
import numpy as np
import pandas as pd
import pytest

import eda
from eda import (
    charm_analysis,
    dark_pool_analysis,
    feature_importance,
    flow_analysis,
    iv_pcr_analysis,
    key_findings,
    options_volume_analysis,
    rule_validation,
)

# ── Helper ────────────────────────────────────────────────────


def _table_lines(out: str, header_text: str) -> list[str]:
    """The non-blank lines printed under the subsection whose header has
    header_text, up to the next subsection or section."""
    lines = out.splitlines()
    start = next(i for i, line in enumerate(lines) if header_text in line) + 1
    body: list[str] = []
    for line in lines[start:]:
        if line.strip().startswith(("---", "===")) or line.startswith("="):
            break
        if line.strip():
            body.append(line.strip())
    return body


def _range_table_lines(out: str) -> list[str]:
    return _table_lines(out, "Top predictors of RANGE CATEGORY")


def _make_eda_df(n: int = 30) -> pd.DataFrame:
    """Build a realistic DataFrame with all columns required by eda.py.

    Uses a seeded RNG for deterministic tests.  Columns mirror the SQL
    query in ``load_data_eda`` so every analysis function gets valid input.
    """
    rng = np.random.default_rng(42)
    dates = pd.date_range("2026-01-15", periods=n, freq="B")

    structures = rng.choice(
        ["PUT CREDIT SPREAD", "CALL CREDIT SPREAD", "IRON CONDOR"],
        size=n,
        p=[0.5, 0.3, 0.2],
    )

    # Build structure_correct with a bias toward True for PUT CREDIT SPREAD
    structure_correct = []
    for s in structures:
        if s == "PUT CREDIT SPREAD":
            structure_correct.append(rng.random() < 0.75)
        elif s == "CALL CREDIT SPREAD":
            structure_correct.append(rng.random() < 0.50)
        else:
            structure_correct.append(rng.random() < 0.40)

    charm_patterns = rng.choice(
        ["all_negative", "all_positive", "mixed", "mostly_negative"],
        size=n,
    )

    settlement_dirs = rng.choice(["UP", "DOWN"], size=n)
    confidence_levels = rng.choice(
        ["HIGH", "MODERATE", "LOW"], size=n, p=[0.4, 0.4, 0.2]
    )
    range_categories = rng.choice(
        ["NORMAL", "WIDE", "EXTREME"], size=n, p=[0.5, 0.35, 0.15]
    )

    # Flow premium values (NCP and NPP) -- some positive, some negative. The
    # NPP columns draw from their own generator, so adding them moved none of
    # the values drawn from ``rng``.
    npp_rng = np.random.default_rng(43)

    def _premium(rng: np.random.Generator, n: int) -> np.ndarray:
        return rng.uniform(-1e6, 1e6, n)

    df = pd.DataFrame(
        {
            # Outcome columns
            "day_range_pts": rng.uniform(10, 120, n).astype(float),
            "day_range_pct": rng.uniform(0.1, 2.0, n),
            "settlement": rng.uniform(5700, 5900, n),
            "day_open": rng.uniform(5700, 5900, n),
            "day_high": rng.uniform(5800, 5950, n),
            "day_low": rng.uniform(5650, 5800, n),
            "close_vs_open": rng.uniform(-50, 50, n),
            "vix_close": rng.uniform(12, 35, n),
            "vix1d_close": rng.uniform(10, 30, n),
            # Label columns
            "recommended_structure": structures,
            "structure_correct": structure_correct,
            "label_confidence": confidence_levels,
            "charm_pattern": charm_patterns,
            "settlement_direction": settlement_dirs,
            "flow_was_directional": rng.choice([True, False], size=n),
            "range_category": range_categories,
            # Feature columns -- volatility
            "vix": rng.uniform(12, 35, n),
            "vix1d": rng.uniform(10, 30, n),
            "vix1d_vix_ratio": rng.uniform(0.6, 1.2, n),
            "vix_vix9d_ratio": rng.uniform(0.8, 1.3, n),
            # GEX
            "gex_oi_t1": rng.uniform(-50e9, 50e9, n),
            "gex_oi_t2": rng.uniform(-50e9, 50e9, n),
            "gex_vol_t1": rng.uniform(0, 1e9, n),
            "gex_vol_t2": rng.uniform(0, 1e9, n),
            "gex_dir_t1": rng.uniform(-1, 1, n),
            "gex_dir_t2": rng.uniform(-1, 1, n),
            # Greek
            "agg_net_gamma": rng.uniform(-1e8, 1e8, n),
            "dte0_net_charm": rng.uniform(-5e7, 5e7, n),
            "dte0_charm_pct": rng.uniform(-1, 1, n),
            "charm_slope": rng.uniform(-1, 1, n),
            # Flow agreement & the NCP and NPP of each source
            "flow_agreement_t1": rng.integers(0, 8, n).astype(float),
            "mt_ncp_t1": _premium(rng, n),
            "spx_ncp_t1": _premium(rng, n),
            "spy_ncp_t1": _premium(rng, n),
            "qqq_ncp_t1": _premium(rng, n),
            "spy_etf_ncp_t1": _premium(rng, n),
            "qqq_etf_ncp_t1": _premium(rng, n),
            "zero_dte_ncp_t1": _premium(rng, n),
            "mt_npp_t1": _premium(npp_rng, n),
            "spx_npp_t1": _premium(npp_rng, n),
            "spy_npp_t1": _premium(npp_rng, n),
            "qqq_npp_t1": _premium(npp_rng, n),
            "spy_etf_npp_t1": _premium(npp_rng, n),
            "qqq_etf_npp_t1": _premium(npp_rng, n),
            "zero_dte_npp_t1": _premium(npp_rng, n),
            # Day metadata
            "day_of_week": [d.weekday() for d in dates],
            "is_friday": [d.weekday() == 4 for d in dates],
            "is_event_day": rng.choice([True, False], size=n),
            # Misc features used by feature_importance
            "feature_completeness": rng.uniform(0.5, 1.0, n),
            "label_completeness": rng.uniform(0.5, 1.0, n),
        },
        index=dates,
    )

    # Convert booleans that eda.py checks with ``== True`` / ``== False``
    df["structure_correct"] = df["structure_correct"].astype(bool)
    df["flow_was_directional"] = df["flow_was_directional"].astype(bool)

    return df


def _make_minimal_df(n: int = 30) -> pd.DataFrame:
    """DataFrame with only the bare-minimum columns for smoke testing.

    Missing optional columns should cause graceful skips, not crashes.
    """
    rng = np.random.default_rng(99)
    dates = pd.date_range("2026-02-01", periods=n, freq="B")
    return pd.DataFrame(
        {
            "day_range_pts": rng.uniform(10, 80, n),
            "structure_correct": rng.choice([True, False, None], size=n),
            "recommended_structure": rng.choice(
                ["PUT CREDIT SPREAD", "IRON CONDOR"], size=n
            ),
        },
        index=dates,
    )


# ── 1. rule_validation ────────────────────────────────────────


class TestRuleValidation:
    """Tests for rule_validation(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with all expected columns present."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_negative_gex_section(self, capsys):
        """Should print GEX comparison when gex_oi_t1 is present."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "Negative GEX" in out or "Positive GEX" in out

    def test_cohens_d_printed(self, capsys):
        """Should compute and display Cohen's d effect size."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "Cohen's d" in out

    def test_vix1d_inversion_section(self, capsys):
        """Should analyze VIX1D/VIX ratio when column is present."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "VIX1D Inversion" in out or "Inverted days" in out

    def test_charm_pattern_section(self, capsys):
        """Should break down ranges by charm pattern."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "All-Negative Charm" in out or "all_negative" in out

    def test_flow_agreement_section(self, capsys):
        """Should analyze flow agreement vs directionality."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "Flow Agreement" in out

    def test_day_of_week_section(self, capsys):
        """Should output day-of-week range comparison."""
        df = _make_eda_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "Day of Week" in out

    def test_missing_gex_column(self, capsys):
        """Should skip GEX rule gracefully when gex_oi_t1 is absent."""
        df = _make_eda_df()
        df = df.drop(columns=["gex_oi_t1"])
        rule_validation(df)
        out = capsys.readouterr().out
        # Should still run without error; GEX section is just skipped
        assert "RULE VALIDATION" in out

    def test_missing_charm_column(self, capsys):
        """Should skip charm analysis when charm_pattern is absent."""
        df = _make_eda_df()
        df = df.drop(columns=["charm_pattern"])
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_missing_flow_columns(self, capsys):
        """Should skip flow section when flow columns are absent."""
        df = _make_eda_df()
        df = df.drop(columns=["flow_agreement_t1", "settlement_direction"])
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_missing_day_of_week(self, capsys):
        """Should skip day-of-week when column is absent."""
        df = _make_eda_df()
        df = df.drop(columns=["day_of_week"])
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_all_nan_day_range(self, capsys):
        """Should handle all-NaN day_range_pts (empty after filter)."""
        df = _make_eda_df()
        df["day_range_pts"] = np.nan
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_small_dataset(self, capsys):
        """Should handle very small datasets without crashing."""
        df = _make_eda_df(n=3)
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_verdict_strings(self, capsys):
        """Should emit CONFIRMED or NOT CONFIRMED verdict strings."""
        df = _make_eda_df(n=50)
        rule_validation(df)
        out = capsys.readouterr().out
        assert "CONFIRMED" in out or "NOT CONFIRMED" in out


# ── 2. charm_analysis ─────────────────────────────────────────


class TestCharmAnalysis:
    """Tests for charm_analysis(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "CHARM PATTERN DEEP DIVE" in out

    def test_each_pattern_listed(self, capsys):
        """Should list all unique charm patterns present in the data."""
        df = _make_eda_df()
        charm_analysis(df)
        out = capsys.readouterr().out
        for pattern in df["charm_pattern"].unique():
            assert pattern in out

    def test_range_per_pattern(self, capsys):
        """Should include the average range of each pattern."""
        df = _make_eda_df()
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "pts" in out

    def test_settlement_bias(self, capsys):
        """Should report bullish/bearish/neutral bias per charm pattern."""
        df = _make_eda_df()
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "bullish" in out or "bearish" in out or "neutral" in out

    def test_charm_gex_interaction(self, capsys):
        """Should analyze charm + GEX combos when gex_oi_t1 is present."""
        df = _make_eda_df()
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "Charm + GEX Interaction" in out or "GEX" in out.upper()

    def test_all_negative_vs_positive_takeaway(self, capsys):
        """Should produce a takeaway comparing all_negative vs all_positive."""
        df = _make_eda_df()
        # Ensure both patterns exist
        df.iloc[0, df.columns.get_loc("charm_pattern")] = "all_negative"
        df.iloc[1, df.columns.get_loc("charm_pattern")] = "all_positive"
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "TAKEAWAY" in out or "all-negative" in out.lower()

    def test_too_few_charm_rows(self, capsys):
        """Should bail early with 'Not enough charm data' for < 5 rows."""
        df = _make_eda_df(n=3)
        df["charm_pattern"] = np.nan
        # Only 3 rows, and all NaN charm -> 0 rows after filter
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "Not enough charm data" in out

    def test_missing_charm_column(self, capsys):
        """Should handle DataFrame without charm_pattern column."""
        df = _make_eda_df()
        df = df.drop(columns=["charm_pattern"])
        # The function filters on charm_pattern.notna() which needs the col
        # With the column gone, it will KeyError — make sure test reflects that
        # Actually the function checks ``df[df["charm_pattern"].notna()]``
        # which will raise KeyError. This is expected; test it doesn't swallow.
        with pytest.raises(KeyError):
            charm_analysis(df)

    def test_no_gex_column(self, capsys):
        """Should skip GEX interaction section when gex_oi_t1 is absent."""
        df = _make_eda_df()
        df = df.drop(columns=["gex_oi_t1"])
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "CHARM PATTERN DEEP DIVE" in out

    def test_single_charm_pattern(self, capsys):
        """Should handle data with only one charm pattern value."""
        df = _make_eda_df()
        df["charm_pattern"] = "all_positive"
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "all_positive" in out


# ── 3. flow_analysis ──────────────────────────────────────────


class TestFlowAnalysis:
    """Tests for flow_analysis(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "FLOW SOURCE RELIABILITY" in out

    def test_source_labels_printed(self, capsys):
        """Should print reliability ratings for each flow source."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        # At least one source label should appear
        source_labels = [
            "Market Tide",
            "SPX Net Flow",
            "SPY Net Flow",
            "QQQ Net Flow",
            "SPY ETF Tide",
            "QQQ ETF Tide",
            "0DTE Index",
        ]
        found = any(label in out for label in source_labels)
        assert found, "Expected at least one flow source label in output"

    def test_reliability_ratings(self, capsys):
        """Should assign a reliability rating to sources."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        ratings = ["ABOVE CHANCE *", "WITHIN CHANCE", "BELOW CHANCE *"]
        found = any(r in out for r in ratings)
        assert found, "Expected at least one rating label in output"
        for retired in ["USEFUL", "COIN FLIP", "CONTRARIAN", "ANTI-SIGNAL", "(ns)"]:
            assert retired not in out, retired

    def test_confidence_intervals(self, capsys):
        """Should print Wilson CIs for source reliability."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "CI [" in out

    def test_agreement_vs_range(self, capsys):
        """Should compare high vs low agreement range averages."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "agreement" in out.lower()

    def test_interval_takeaway(self, capsys):
        """Should emit the interval takeaway when source results exist."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "TAKEAWAY: Interval above 50%: " in out

    def test_missing_settlement_direction_raises(self, capsys):
        """Crashes with KeyError when settlement_direction is absent.

        This is a known gap in eda.py: once a source's NCP column is present,
        the scorer (``utils.flow_hits``) indexes ``df["settlement_direction"]``
        without checking whether the column exists.
        """
        df = _make_eda_df()
        df = df.drop(columns=["settlement_direction"])
        with pytest.raises(KeyError):
            flow_analysis(df)

    def test_missing_all_ncp_columns(self, capsys):
        """Should not crash when all NCP source columns are missing."""
        df = _make_eda_df()
        ncp_cols = [
            "mt_ncp_t1",
            "spx_ncp_t1",
            "spy_ncp_t1",
            "qqq_ncp_t1",
            "spy_etf_ncp_t1",
            "qqq_etf_ncp_t1",
            "zero_dte_ncp_t1",
        ]
        df = df.drop(columns=[c for c in ncp_cols if c in df.columns])
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "FLOW SOURCE RELIABILITY" in out

    def test_small_dataset(self, capsys):
        """Should handle datasets too small for per-source analysis."""
        df = _make_eda_df(n=3)
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "FLOW SOURCE RELIABILITY" in out


# ── 4. feature_importance ─────────────────────────────────────


class TestFeatureImportance:
    """Tests for feature_importance(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "FEATURE IMPORTANCE" in out

    def test_fdr_correction(self, capsys):
        """Should apply FDR correction and print q-values."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "q=" in out

    def test_range_predictors_section(self, capsys):
        """Should include a range category predictor section."""
        df = _make_eda_df()
        # Ensure range_category is present for the Kruskal-Wallis test
        feature_importance(df)
        out = capsys.readouterr().out
        assert "RANGE CATEGORY" in out or "range" in out.lower()

    def test_kruskal_wallis_scores(self, capsys):
        """Should print Kruskal-Wallis H statistics for range prediction."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "H=" in out

    def test_too_few_range_rows(self, capsys):
        """A sparse range_category prints the not-enough line with its own count."""
        df = _make_eda_df(n=5)
        df["range_category"] = np.nan
        feature_importance(df)
        out = capsys.readouterr().out
        assert "Not enough range data" not in out
        assert _range_table_lines(out) == [
            "Not enough labeled days for this test (0 labeled)."
        ]


# ── 5. key_findings ───────────────────────────────────────────


class TestKeyFindings:
    """Tests for key_findings(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out

    def test_dataset_summary(self, capsys):
        """Should print trading day count and the count of days with labels."""
        df = _make_eda_df(n=25)
        key_findings(df)
        out = capsys.readouterr().out
        assert "25 trading days" in out
        assert "25 with outcome labels" in out

    def test_flow_reliability_summary(self, capsys):
        """Should include flow reliability section when data is available."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "FLOW RELIABILITY" in out or "KEY FINDINGS" in out

    def test_no_labels_at_all(self, capsys):
        """Should handle a dataset with no day labels at all."""
        df = _make_eda_df()
        df["range_category"] = np.nan
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out
        assert "0 with outcome labels" in out


# ── Cross-cutting edge cases ──────────────────────────────────


class TestEdgeCases:
    """Edge cases that span multiple functions."""

    def test_empty_dataframe(self, capsys):
        """Functions should not crash on empty DataFrames (where possible)."""
        dates = pd.DatetimeIndex([], dtype="datetime64[ns]", name="date")
        df = pd.DataFrame(
            {
                "day_range_pts": pd.Series([], dtype=float),
                "structure_correct": pd.Series([], dtype=object),
                "recommended_structure": pd.Series([], dtype=object),
                "label_confidence": pd.Series([], dtype=object),
                "charm_pattern": pd.Series([], dtype=object),
                "settlement_direction": pd.Series([], dtype=object),
                "flow_agreement_t1": pd.Series([], dtype=float),
                "gex_oi_t1": pd.Series([], dtype=float),
                "flow_was_directional": pd.Series([], dtype=bool),
                "day_of_week": pd.Series([], dtype=int),
                "vix1d_vix_ratio": pd.Series([], dtype=float),
            },
            index=dates,
        )

        # These should not crash on empty data
        rule_validation(df)
        charm_analysis(df)
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_all_nan_columns(self, capsys):
        """Functions should handle columns that are entirely NaN."""
        df = _make_eda_df()
        df["gex_oi_t1"] = np.nan
        df["vix1d_vix_ratio"] = np.nan
        df["flow_agreement_t1"] = np.nan
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_mixed_types_in_flow_agreement(self, capsys):
        """Should handle float NaN mixed into flow_agreement_t1."""
        df = _make_eda_df()
        df.iloc[0, df.columns.get_loc("flow_agreement_t1")] = np.nan
        df.iloc[1, df.columns.get_loc("flow_agreement_t1")] = np.nan
        flow_analysis(df)
        out = capsys.readouterr().out
        assert "FLOW SOURCE RELIABILITY" in out

    def test_large_dataset(self, capsys):
        """Should handle larger datasets without performance issues."""
        df = _make_eda_df(n=200)
        rule_validation(df)
        feature_importance(df)
        charm_analysis(df)
        flow_analysis(df)
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out

    def test_minimal_df_rule_validation(self, capsys):
        """rule_validation should handle a minimal DataFrame gracefully."""
        df = _make_minimal_df()
        rule_validation(df)
        out = capsys.readouterr().out
        assert "RULE VALIDATION" in out

    def test_minimal_df_key_findings(self, capsys):
        """key_findings should work with minimal columns."""
        df = _make_minimal_df()
        # Add missing columns as NaN to avoid KeyError
        for col in ["range_category", "gex_oi_t1", "settlement_direction"]:
            if col not in df.columns:
                df[col] = np.nan
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out

    def test_negative_gex_all_same_sign(self, capsys):
        """rule_validation should handle all-positive or all-negative GEX."""
        df = _make_eda_df()
        df["gex_oi_t1"] = abs(df["gex_oi_t1"].astype(float))  # all positive
        rule_validation(df)
        out = capsys.readouterr().out
        # Should either show "Not enough data" or only positive GEX stats
        assert "RULE VALIDATION" in out


# ── options_volume_analysis: end-of-day research ─────────────


def _make_options_volume_df(
    n: int = 20, *, end_of_day: bool = True, morning_safe: bool = False
) -> pd.DataFrame:
    """Outcome columns plus either options-volume group, or both."""
    rng = np.random.default_rng(5)
    dates = pd.date_range("2026-02-02", periods=n, freq="B")
    df = pd.DataFrame(
        {
            "day_range_pts": rng.uniform(15, 80, n),
            "settlement_direction": rng.choice(["UP", "DOWN"], n),
        },
        index=dates,
    )
    if end_of_day:
        df["opt_vol_pcr"] = rng.uniform(0.6, 1.6, n)
        df["opt_bullish_premium"] = rng.uniform(1e6, 5e6, n)
        df["opt_bearish_premium"] = rng.uniform(1e6, 5e6, n)
        df["opt_call_vol_vs_avg30"] = rng.uniform(0.5, 2.0, n)
        df["opt_put_vol_vs_avg30"] = rng.uniform(0.5, 2.0, n)
    if morning_safe:
        df["opt_call_oi"] = rng.uniform(1e6, 5e6, n)
        df["prev_day_opt_vol_pcr"] = rng.uniform(0.6, 1.6, n)
    return df


class TestOptionsVolumeAnalysis:
    """The analysis compares a day's own totals with that day's outcome, which
    is after-the-fact research: it reads the end-of-day group and says so."""

    def test_section_and_every_subsection_say_end_of_day(self, capsys):
        options_volume_analysis(_make_options_volume_df())

        out = capsys.readouterr().out
        header = next(line for line in out.splitlines() if "OPTIONS VOLUME" in line)
        assert "END OF DAY" in header
        subsections = [
            line.strip()
            for line in out.splitlines()
            if line.strip().startswith("---") and line.strip().endswith("---")
        ]
        assert len(subsections) == 3
        assert all("end of day" in line for line in subsections)

    def test_prints_the_results_it_has_always_printed(self, capsys):
        options_volume_analysis(_make_options_volume_df())

        out = capsys.readouterr().out
        assert "High PCR >1.0" in out
        assert "Bullish-heavy days" in out
        assert "High call volume (>1.5x avg" in out

    def test_morning_safe_columns_alone_are_no_data_for_it(self, capsys):
        """A frame with the morning-safe group and no same-day totals has
        nothing for this analysis to compare with the outcome."""
        df = _make_options_volume_df(end_of_day=False, morning_safe=True)

        options_volume_analysis(df)

        out = capsys.readouterr().out
        assert "No end-of-day options volume features available yet" in out
        assert "Only 0 days" not in out
        assert "---" not in out

    def test_a_frame_with_neither_group_says_so(self, capsys):
        df = _make_options_volume_df(end_of_day=False)

        options_volume_analysis(df)

        out = capsys.readouterr().out
        assert "No end-of-day options volume features available yet" in out

    def test_too_few_days_says_so_with_the_end_of_day_wording(self, capsys):
        options_volume_analysis(_make_options_volume_df(n=3))

        out = capsys.readouterr().out
        assert "Only 3 days with end-of-day options volume data" in out
        assert "---" not in out


# ── dark pool, IV, charm and feature importance: timing labels ─────────────
#
# These analyses compare a day's own end-of-day columns (the dark-pool prints of
# the whole day, the day's last charm pattern, the IV monitor's full-day
# figures) with that day's outcome, or read a retired source. That is
# after-the-fact research: each one says so where it prints.

IV_RETIRED = "retired (source stopped 2026-04-30)"


def _subsection_lines(out: str) -> list[str]:
    return [
        line.strip()
        for line in out.splitlines()
        if line.strip().startswith("---") and line.strip().endswith("---")
    ]


def _line_with(out: str, text: str) -> str:
    return next(line for line in out.splitlines() if text in line)


def _make_dark_pool_df(n: int = 20) -> pd.DataFrame:
    rng = np.random.default_rng(8)
    return pd.DataFrame(
        {
            "day_range_pts": rng.uniform(15, 80, n),
            "dp_total_premium": rng.uniform(1e8, 9e8, n),
            "dp_support_resistance_ratio": np.where(np.arange(n) % 2 == 0, 1.5, 0.6),
            "dp_concentration": rng.uniform(0.1, 0.9, n),
        },
        index=pd.date_range("2026-03-23", periods=n, freq="B"),
    )


def _make_iv_df(n: int = 20) -> pd.DataFrame:
    rng = np.random.default_rng(9)
    return pd.DataFrame(
        {
            "iv_open": rng.uniform(10, 30, n),
            "iv_crush_rate": rng.uniform(-1, 1, n),
            "iv_spike_count": np.arange(n) % 3,
            "pcr_trend_t1_t2": np.where(np.arange(n) % 2 == 0, 0.3, -0.3),
            "day_range_pts": rng.uniform(15, 80, n),
            "settlement_direction": rng.choice(["UP", "DOWN"], n),
        },
        index=pd.date_range("2026-04-01", periods=n, freq="B"),
    )


class TestDarkPoolAnalysisSaysEndOfDay:
    def test_section_and_every_subsection_say_end_of_day(self, capsys):
        dark_pool_analysis(_make_dark_pool_df())

        out = capsys.readouterr().out
        assert "END OF DAY" in _line_with(out, "5. DARK POOL SIGNAL")
        assert "not known at 10:00 CT" in out
        subsections = _subsection_lines(out)
        assert len(subsections) == 2
        assert all("end of day" in line for line in subsections)

    def test_prints_the_results_it_has_always_printed(self, capsys):
        dark_pool_analysis(_make_dark_pool_df())

        out = capsys.readouterr().out
        assert "Support > Resistance" in out
        assert "High concentration" in out

    def test_no_data_and_too_few_days_say_end_of_day(self, capsys):
        no_dark_pool_columns = _make_dark_pool_df()[["day_range_pts"]]
        dark_pool_analysis(no_dark_pool_columns)
        no_data = capsys.readouterr().out
        dark_pool_analysis(_make_dark_pool_df(n=3))
        too_few = capsys.readouterr().out

        assert "No end-of-day dark pool features available yet" in no_data
        assert "Only 3 days with end-of-day dark pool data" in too_few
        assert "---" not in too_few


class TestIvPcrAnalysisSaysRetired:
    def test_section_and_intro_say_the_iv_monitor_is_retired(self, capsys):
        iv_pcr_analysis(_make_iv_df())

        out = capsys.readouterr().out
        assert "IV MONITOR RETIRED" in _line_with(out, "7. IV & PCR DYNAMICS")
        assert IV_RETIRED in out.split("---")[0]

    def test_each_iv_subsection_says_end_of_day_and_retired(self, capsys):
        iv_pcr_analysis(_make_iv_df())

        out = capsys.readouterr().out
        iv_subsections = [s for s in _subsection_lines(out) if s.startswith("--- IV ")]
        assert len(iv_subsections) == 1
        assert all("end of day" in s and IV_RETIRED in s for s in iv_subsections)

    def test_the_pcr_trend_is_a_morning_column_and_carries_no_label(self, capsys):
        iv_pcr_analysis(_make_iv_df())

        out = capsys.readouterr().out
        (pcr,) = [s for s in _subsection_lines(out) if "PCR Trend" in s]
        assert "end of day" not in pcr
        assert "retired" not in pcr

    def test_prints_the_results_it_has_always_printed(self, capsys):
        iv_pcr_analysis(_make_iv_df())

        out = capsys.readouterr().out
        assert "Days with IV spikes" in out
        assert "Rising PCR" in out

    def test_too_few_days_says_retired(self, capsys):
        iv_pcr_analysis(_make_iv_df(n=3))

        out = capsys.readouterr().out
        assert f"Only 3 days with IV monitor data ({IV_RETIRED})" in out
        assert "---" not in out


class TestCharmSectionsSayEndOfDay:
    """`charm_pattern` is the day's last 0DTE ladder, known only after the close."""

    def test_charm_deep_dive_says_end_of_day(self, capsys):
        charm_analysis(_make_eda_df())

        out = capsys.readouterr().out
        assert "END OF DAY" in _line_with(out, "CHARM PATTERN DEEP DIVE")
        assert "not known at 10:00 CT" in out
        (interaction,) = _subsection_lines(out)
        assert "end of day" in interaction

    def test_rule_validation_charm_subsection_says_end_of_day(self, capsys):
        rule_validation(_make_eda_df())

        out = capsys.readouterr().out
        (charm,) = [s for s in _subsection_lines(out) if "All-Negative Charm" in s]
        assert "end of day" in charm


def _make_importance_df(n: int = 40) -> pd.DataFrame:
    """Two columns that track the range category (one post-cut, one retired) and
    one that is noise."""
    rng = np.random.default_rng(21)
    normal = rng.random(n) < 0.5
    return pd.DataFrame(
        {
            "range_category": np.where(normal, "NORMAL", rng.choice(["WIDE", "XL"], n)),
            "dp_total_premium": normal * 1.0 + rng.normal(0, 0.1, n),
            "iv_open": -(normal * 1.0) + rng.normal(0, 0.1, n),
            "vix": rng.uniform(12, 35, n),
        },
        index=pd.date_range("2026-03-02", periods=n, freq="B"),
    )


class TestFeatureImportanceTagsTheTiming:
    """The ranking lists every numeric column, the end-of-day ones among the
    morning ones, so each one that is not known at 10:00 CT says so."""

    def test_range_rows_tag_post_cut_and_retired_columns(self, capsys):
        feature_importance(_make_importance_df())

        out = capsys.readouterr().out
        rows = [line for line in out.splitlines() if "H=" in line]
        (dp,) = [r for r in rows if "dp_total_premium" in r]
        (iv,) = [r for r in rows if "iv_open" in r]
        (vix,) = [r for r in rows if r.strip().startswith("vix")]
        assert "[after 10:00 CT]" in dp
        assert f"[{IV_RETIRED}]" in iv
        assert "[" not in vix

    def test_the_takeaway_names_carry_the_tag(self, capsys):
        feature_importance(_make_importance_df())

        out = capsys.readouterr().out
        strongest = _line_with(out, "Strongest range predictors:")
        assert "dp_total_premium [after 10:00 CT]" in strongest


# ── An empty predictor table says why ─────────────────────────


def _not_enough(n: int) -> str:
    return f"Not enough labeled days for this test ({n} labeled)."


class TestEmptyPredictorTableSaysWhy:
    def test_the_printed_table_gives_its_own_count(self, capsys):
        # 12 days, 8 of them carrying a range label: too few to rank.
        df = _make_eda_df(12)
        df.loc[df.index[8:], "range_category"] = np.nan

        feature_importance(df)

        assert _range_table_lines(capsys.readouterr().out) == [_not_enough(8)]

    def test_a_table_that_ranks_nothing_says_so_even_with_enough_days(self, capsys):
        # 30 range-labeled days in one category leave Kruskal-Wallis one group.
        df = _make_eda_df(30)
        df["range_category"] = "NORMAL"

        feature_importance(df)

        assert _range_table_lines(capsys.readouterr().out) == [_not_enough(30)]

    def test_a_table_with_rows_prints_no_such_line(self, capsys):
        feature_importance(_make_eda_df(40))

        out = capsys.readouterr().out
        assert "Not enough labeled" not in out


def _make_findings_df(n: int = 40) -> pd.DataFrame:
    """_make_eda_df plus a post-cut and a morning column that both track the
    range label, so each tops the saved list."""
    rng = np.random.default_rng(31)
    df = _make_eda_df(n)
    signal = np.arange(n) % 2 == 0
    df["range_category"] = np.where(signal, "NORMAL", "WIDE")
    df["dp_total_premium"] = signal * 1.0 + rng.normal(0, 0.1, n)  # POST_CUT
    df["morning_signal"] = signal * 1.0 + rng.normal(0, 0.1, n)  # in no set
    return df


@pytest.fixture()
def saved_sections(monkeypatch):
    """What save_findings handed to save_section_findings, by section name.

    The real one writes ml/findings.json and the ml_findings table.
    """
    sections: dict[str, dict] = {}
    monkeypatch.setattr(
        eda, "save_section_findings", lambda name, data: sections.update({name: data})
    )
    return sections


class TestSavedPredictorsSayWhenTheyAreKnown:
    """top_range_predictors ranks every numeric column, so each entry built from
    data after 10:00 CT says it is end of day."""

    def test_post_cut_entry_is_tagged_and_morning_entry_is_not(self, saved_sections):
        eda.save_findings(_make_findings_df())

        entries = {
            e["feature"]: e for e in saved_sections["eda"]["top_range_predictors"]
        }
        assert entries["dp_total_premium"]["timing"] == "end of day (research)"
        assert entries["morning_signal"].get("timing") is None

    def test_timing_matches_the_post_cut_set_for_every_entry(self, saved_sections):
        from utils import POST_CUT_COLUMNS

        eda.save_findings(_make_findings_df())

        entries = saved_sections["eda"]["top_range_predictors"]
        assert len(entries) == 10
        for entry in entries:
            if entry["feature"] in POST_CUT_COLUMNS:
                assert entry["timing"] == "end of day (research)", entry["feature"]
            else:
                assert entry.get("timing") is None, entry["feature"]

    def test_the_other_saved_fields_are_unchanged(self, saved_sections):
        eda.save_findings(_make_findings_df())

        entry = next(
            e
            for e in saved_sections["eda"]["top_range_predictors"]
            if e["feature"] == "dp_total_premium"
        )

        assert set(entry) == {"feature", "H", "p", "timing"}


class TestSavedEmptyPredictorListsCarryANote:
    def test_an_empty_list_is_saved_empty_with_the_same_sentence(self, saved_sections):
        df = _make_eda_df(12)
        df.loc[df.index[8:], "range_category"] = np.nan

        eda.save_findings(df)

        eda_section = saved_sections["eda"]
        assert eda_section["top_range_predictors"] == []
        assert eda_section["top_range_predictors_note"] == _not_enough(8)

    def test_a_list_with_rows_has_no_note(self, saved_sections):
        eda.save_findings(_make_findings_df())

        assert saved_sections["eda"].get("top_range_predictors_note") is None

    def test_a_list_that_ranks_nothing_gets_the_note(self, saved_sections):
        df = _make_findings_df(40)
        df["range_category"] = "NORMAL"  # one category: nothing to rank

        eda.save_findings(df)

        eda_section = saved_sections["eda"]
        assert eda_section["top_range_predictors"] == []
        assert eda_section["top_range_predictors_note"] == _not_enough(40)


# ── Flow sources are scored on NCP - NPP ──────────────────────
#
# A premium source calls the day up when net call premium beats net put
# premium (NCP - NPP > 0), down when it is below 0. A day with no difference,
# or with either premium missing, is not scored. flow_analysis, key_findings
# and save_findings (its flow_reliability) all read it that way.

_FLOW_LABELS = {
    "mt": "Market Tide",
    "spx": "SPX Net Flow",
    "spy": "SPY Net Flow",
    "qqq": "QQQ Net Flow",
    "spy_etf": "SPY ETF Tide",
    "qqq_etf": "QQQ ETF Tide",
    "zero_dte": "0DTE Index",
}


def _with_flow(ncp, npp, direction, days: int = 10) -> pd.DataFrame:
    """_make_eda_df with the same T1 NCP, NPP and settlement on every source.

    Each of the three is a list with one entry per day, or one value for all
    `days` days.
    """
    for value in (ncp, npp, direction):
        if isinstance(value, list):
            days = len(value)
    df = _make_eda_df(days)
    for prefix in _FLOW_LABELS:
        df[f"{prefix}_ncp_t1"] = ncp
        df[f"{prefix}_npp_t1"] = npp
    df["settlement_direction"] = direction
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


class TestFlowSourcesScoreNcpMinusNpp:
    def test_a_put_heavy_day_is_a_right_down_call_in_the_printed_table(self, capsys):
        # NCP +1M but NPP +3M: calls bought, puts bought three times as hard.
        # NCP alone calls it up; NCP - NPP calls it down. It settled DOWN.
        df = _with_flow(1e6, 3e6, "DOWN")

        flow_analysis(df)

        out = capsys.readouterr().out
        for label in _FLOW_LABELS.values():
            assert re.search(rf"{label}\s+10/10 \(100%\)", out), label

    def test_a_put_heavy_day_is_a_right_down_call_in_the_saved_counts(
        self, saved_sections
    ):
        df = _with_flow(1e6, 3e6, "DOWN")

        eda.save_findings(df)

        assert saved_sections["eda"]["flow_reliability"] == {
            label: {
                "correct": 10,
                "total": 10,
                "rate": 1.0,
                "wilson_95": [0.722, 1.0],
                "printed_pct": 100,
                "star_at_or_above": 9,
                "star_at_or_below": 1,
            }
            for label in _FLOW_LABELS.values()
        }

    def test_a_put_heavy_day_is_a_right_down_call_in_the_key_findings(self, capsys):
        df = _with_flow(1e6, 3e6, "DOWN")

        key_findings(df)

        out = capsys.readouterr().out
        above = next(
            line for line in out.splitlines() if "- 95% interval above 50%:" in line
        )
        for label in (
            "SPX Net Flow",
            "SPY ETF Tide",
            "QQQ ETF Tide",
            "Market Tide",
            "QQQ Net Flow",
        ):
            assert f"{label} (100%)" in above, label

    def test_a_call_heavy_day_that_settled_down_is_a_wrong_call(self, saved_sections):
        df = _with_flow(3e6, 1e6, "DOWN")

        eda.save_findings(df)

        reliability = saved_sections["eda"]["flow_reliability"]
        assert reliability["Market Tide"] == {
            "correct": 0,
            "total": 10,
            "rate": 0.0,
            "wilson_95": [0.0, 0.278],
            "printed_pct": 0,
            "star_at_or_above": 9,
            "star_at_or_below": 1,
        }

    def test_no_difference_or_a_missing_value_leaves_the_denominator(
        self, saved_sections, capsys
    ):
        df = _mixed_flow_df()

        eda.save_findings(df)
        flow_analysis(df)
        key_findings(df)

        reliability = saved_sections["eda"]["flow_reliability"]
        assert reliability == {
            label: {
                "correct": 6,
                "total": 8,
                "rate": 0.75,
                "wilson_95": [0.409, 0.929],
                "printed_pct": 75,
                "star_at_or_above": 7,
                "star_at_or_below": 1,
            }
            for label in _FLOW_LABELS.values()
        }
        out = capsys.readouterr().out
        assert re.search(r"SPX Net Flow\s+6/8 \(75%\)", out)
        # 6 of 8 is 75% but its interval (41-93%) includes 50%, so the
        # key findings do not name it.
        assert "SPX Net Flow (75%)" not in out
        assert "- No source's 95% interval excludes 50%." in out

    @pytest.mark.parametrize(
        ("days", "scored"), [(7, 5), (6, 4)], ids=["five-scored", "four-scored"]
    )
    def test_the_minimum_of_five_counts_scored_days(
        self, saved_sections, capsys, days, scored
    ):
        # The last two days have no difference, so they are not scored. Six
        # rows would pass a minimum on rows; four scored days do not pass it.
        ncp = [4.0] * (days - 2) + [0.0, 0.0]
        npp = [1.0] * (days - 2) + [0.0, 0.0]
        df = _with_flow(ncp, npp, "UP")

        eda.save_findings(df)
        flow_analysis(df)
        key_findings(df)

        reliability = saved_sections["eda"]["flow_reliability"]
        out = capsys.readouterr().out
        if scored >= 5:
            assert reliability["Market Tide"] == {
                "correct": 5,
                "total": 5,
                "rate": 1.0,
                "wilson_95": [0.566, 1.0],
                "printed_pct": 100,
                "star_at_or_above": 5,
                "star_at_or_below": 0,
            }
            assert "Market Tide" in out
        else:
            assert reliability == {}
            assert "Market Tide" not in out
            assert "FLOW RELIABILITY" not in out

    def test_printed_pct_comes_from_the_counts_not_the_rounded_rate(
        self, saved_sections
    ):
        # 55 of 101 is 54.46%. The stored rate rounds to 0.545, and 0.545 * 100
        # rounds to 55, but the chart prints round(correct / total * 100) = 54.
        df = _with_flow([4.0] * 101, [1.0] * 101, ["UP"] * 55 + ["DOWN"] * 46)

        eda.save_findings(df)

        entry = saved_sections["eda"]["flow_reliability"]["Market Tide"]
        assert entry["correct"] == 55
        assert entry["total"] == 101
        assert entry["rate"] == 0.545
        assert entry["printed_pct"] == 54

    def test_saved_flow_reliability_is_plain_json(self, saved_sections):
        df = _mixed_flow_df()

        eda.save_findings(df)

        reliability = saved_sections["eda"]["flow_reliability"]
        # An empty dict would pass every check below.
        assert reliability
        # allow_nan=False refuses a NaN or infinity. It does not refuse an
        # np.float64: it subclasses float, so json.dumps writes it as a plain
        # number. Other numpy scalars (ints, bools, float32, float16) raise a
        # TypeError.
        json.dumps(reliability, allow_nan=False)

        # So check each leaf's exact type, which is what keeps a numpy scalar out
        # of the saved findings. None is allowed only for the two star keys.
        def check(value, key):
            if isinstance(value, dict):
                for k, v in value.items():
                    check(v, k)
            elif isinstance(value, list):
                for item in value:
                    check(item, key)
            elif value is None:
                assert key in ("star_at_or_above", "star_at_or_below"), key
            else:
                assert type(value) in (int, float), (key, type(value))

        check(reliability, "flow_reliability")

    @pytest.mark.parametrize(
        "dropped",
        [["qqq_etf_ncp_t1"], ["qqq_etf_ncp_t1", "qqq_etf_npp_t1"]],
        ids=["ncp-only", "ncp-and-npp"],
    )
    def test_a_source_with_no_ncp_column_is_skipped(
        self, saved_sections, capsys, dropped
    ):
        df = _with_flow(1e6, 3e6, "DOWN").drop(columns=dropped)

        eda.save_findings(df)
        flow_analysis(df)
        key_findings(df)

        reliability = saved_sections["eda"]["flow_reliability"]
        assert "QQQ ETF Tide" not in reliability
        assert len(reliability) == 6
        assert "QQQ ETF Tide" not in capsys.readouterr().out

    @pytest.mark.parametrize(
        "analysis",
        [flow_analysis, key_findings, eda.save_findings],
        ids=["flow_analysis", "key_findings", "save_findings"],
    )
    def test_an_ncp_column_without_its_npp_column_raises(
        self, saved_sections, analysis
    ):
        # saved_sections stubs the findings write for save_findings.
        df = _with_flow(1e6, 3e6, "DOWN").drop(columns=["spx_npp_t1"])

        with pytest.raises(KeyError, match="spx_npp_t1"):
            analysis(df)


# ── flow_by_vix: the bars of flow_by_vix.png, as numbers ──────
#
# Claude's write-up of flow_by_vix.png quotes each bar's correct count, scored
# days and Wilson interval from the saved `flow_by_vix`, keyed by the chart's
# own source labels and VIX buckets. Only a bar the chart draws (3 or more
# scored days) is saved. plot_flow_by_vix reads the same `flow_hits_by_vix`
# counts; test_visualize pins that the two agree.

_VIX_SOURCE_LABELS = ["Mkt Tide", "QQQ Flow", "SPY ETF", "SPX Flow"]


def _with_flow_at_vix(ncp, npp, direction, vix) -> pd.DataFrame:
    """_with_flow with every day's VIX set."""
    df = _with_flow(ncp, npp, direction)
    df["vix"] = vix
    return df


class TestFlowByVixStoresTheDrawnBars:
    def test_flow_by_vix_stores_each_drawn_bar_with_its_interval(self, saved_sections):
        # 9 days at VIX 22: 4 up calls that settled UP, 5 that settled DOWN.
        direction = ["UP"] * 4 + ["DOWN"] * 5
        df = _with_flow_at_vix([4.0] * 9, [1.0] * 9, direction, 22.0)

        eda.save_findings(df)

        stored = saved_sections["eda"]["flow_by_vix"]
        assert stored["SPY ETF"]["20-25"] == {
            "correct": 4,
            "total": 9,
            "rate": 0.444,
            "wilson_95": [0.189, 0.733],
        }
        assert list(stored) == _VIX_SOURCE_LABELS
        assert all(set(by_bucket) == {"20-25"} for by_bucket in stored.values())

    def test_the_interval_is_wilson_not_exact(self, saved_sections):
        # 6 of 7 at VIX 17. Wilson is 48.7-97.4%; Clopper-Pearson is 42.1-99.6%.
        direction = ["UP"] * 6 + ["DOWN"]
        df = _with_flow_at_vix([4.0] * 7, [1.0] * 7, direction, 17.0)

        eda.save_findings(df)

        entry = saved_sections["eda"]["flow_by_vix"]["Mkt Tide"]["15-20"]
        assert entry["wilson_95"] == [0.487, 0.974]
        assert entry["rate"] == 0.857

    def test_a_bar_of_zero_or_all_correct_keeps_its_interval_inside_0_and_1(
        self, saved_sections
    ):
        direction = ["DOWN"] * 3 + ["UP"] * 3
        vix = [12.0] * 3 + [30.0] * 3
        df = _with_flow_at_vix([4.0] * 6, [1.0] * 6, direction, vix)

        eda.save_findings(df)

        stored = saved_sections["eda"]["flow_by_vix"]["SPX Flow"]
        assert stored["<15"] == {
            "correct": 0,
            "total": 3,
            "rate": 0.0,
            "wilson_95": [0.0, 0.561],
        }
        assert stored["25+"] == {
            "correct": 3,
            "total": 3,
            "rate": 1.0,
            "wilson_95": [0.439, 1.0],
        }

    def test_flow_by_vix_leaves_out_a_bucket_under_three_days(self, saved_sections):
        # "<15" has 2 scored days, "15-20" has 3. Two more "<15" days have no
        # call (NCP equal to NPP, then a missing NPP), so they do not count.
        vix = [12.0] * 4 + [17.0] * 3
        ncp = [4.0] * 7
        npp = [1.0, 1.0, 4.0, np.nan] + [1.0] * 3
        df = _with_flow_at_vix(ncp, npp, "UP", vix)

        eda.save_findings(df)

        stored = saved_sections["eda"]["flow_by_vix"]
        for label in _VIX_SOURCE_LABELS:
            assert list(stored[label]) == ["15-20"], label
            assert stored[label]["15-20"]["total"] == 3

    def test_a_source_whose_buckets_all_fall_short_maps_to_an_empty_dict(
        self, saved_sections
    ):
        df = _with_flow_at_vix([4.0] * 2, [1.0] * 2, "UP", 22.0)

        eda.save_findings(df)

        assert saved_sections["eda"]["flow_by_vix"] == {
            label: {} for label in _VIX_SOURCE_LABELS
        }

    def test_the_edges_15_20_and_25_are_in_the_lower_bucket(self, saved_sections):
        vix = [15.0] * 3 + [20.0] * 3 + [25.0] * 3
        df = _with_flow_at_vix([4.0] * 9, [1.0] * 9, "UP", vix)

        eda.save_findings(df)

        stored = saved_sections["eda"]["flow_by_vix"]["Mkt Tide"]
        assert list(stored) == ["<15", "15-20", "20-25"]

    def test_a_source_with_no_ncp_column_is_left_out(self, saved_sections):
        df = _with_flow_at_vix([4.0] * 9, [1.0] * 9, "UP", 22.0).drop(
            columns=["qqq_ncp_t1"]
        )

        eda.save_findings(df)

        stored = saved_sections["eda"]["flow_by_vix"]
        assert list(stored) == ["Mkt Tide", "SPY ETF", "SPX Flow"]

    @pytest.mark.parametrize("dropped", ["vix", "settlement_direction"])
    def test_flow_by_vix_is_empty_without_a_vix_column(self, saved_sections, dropped):
        df = _with_flow_at_vix([4.0] * 9, [1.0] * 9, "UP", 22.0).drop(columns=[dropped])

        eda.save_findings(df)

        assert saved_sections["eda"]["flow_by_vix"] == {}

    def test_a_day_with_no_vix_is_in_no_bucket(self, saved_sections):
        vix = [22.0] * 3 + [np.nan] * 3
        df = _with_flow_at_vix([4.0] * 6, [1.0] * 6, "UP", vix)

        eda.save_findings(df)

        stored = saved_sections["eda"]["flow_by_vix"]["Mkt Tide"]
        assert stored["20-25"]["total"] == 3
        assert list(stored) == ["20-25"]


# ── Only a starred source differs from chance ─────────────────
#
# flow_analysis rates a source by its Wilson 95% interval and key_findings
# lists the sources whose interval excludes 50%. A source inside chance is never
# named, whatever its point estimate: 60% on 50 days is not a signal to trust,
# and 42% is not one to fade. Neither summary says "Trust", "Fade" or
# "ANTI-SIGNAL".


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

    SPX Net Flow 5/50 = 10% (interval wholly below 50%)
    SPY Net Flow 21/50 = 42% (interval 29-56%: inside chance)
    QQQ Net Flow 30/50 = 60% (interval 46-72%: inside chance)
    the other four 50/50 = 100% (interval wholly above 50%)

    key_findings lists SPX, SPY ETF, QQQ ETF, Market Tide and QQQ Net Flow, so
    the 60% source is one it would once have called "Trust".
    """
    return _flow_with_hits({"spx": 5, "spy": 21, "qqq": 30})


def _inside_chance_df() -> pd.DataFrame:
    """10 days, every source right on 5 of them: 50%, nothing starred."""
    return _with_flow([4.0] * 5 + [1.0] * 5, [1.0] * 5 + [4.0] * 5, "UP")


def _low_estimate_inside_chance_df() -> pd.DataFrame:
    """50 days, every source inside chance, QQQ ETF Tide at a low 38%.

    QQQ ETF Tide 19/50 = 38% (interval 26-52%: includes 50%)
    the other six 25/50 = 50% (interval 37-63%)

    key_findings scores SPX, SPY ETF, QQQ ETF, Market Tide and QQQ Net Flow
    (not SPY Net Flow or 0DTE Index), so QQQ ETF Tide is the one it would call
    a source to fade if it cut on a point estimate such as `pct < 0.40`.
    """
    return _flow_with_hits(
        {
            "qqq_etf": 19,
            "mt": 25,
            "spx": 25,
            "spy_etf": 25,
            "qqq": 25,
            "spy": 25,
            "zero_dte": 25,
        }
    )


# The one sentence in either summary that says "trust" and "fade": the
# takeaway's pinned wording, which tells the reader to do neither.
_WITHIN_CHANCE_SENTENCE = (
    "Any other source is within chance: not a signal to trust or fade."
)

_RETIRED_FLOW_WORDS = r"Trust|Fade|ANTI-SIGNAL|USEFUL|COIN FLIP|CONTRARIAN"


class TestFlowSummariesNameOnlyStarredSources:
    @pytest.mark.parametrize(
        ("label", "counts", "rating"),
        [
            ("Market Tide", "50/50 (100%)", "ABOVE CHANCE *"),
            ("SPX Net Flow", "5/50 (10%)", "BELOW CHANCE *"),
            ("SPY Net Flow", "21/50 (42%)", "WITHIN CHANCE"),
            ("QQQ Net Flow", "30/50 (60%)", "WITHIN CHANCE"),
        ],
    )
    def test_flow_analysis_rates_a_source_by_its_interval_with_one_star_at_most(
        self, capsys, label, counts, rating
    ):
        flow_analysis(_mixed_chance_df())

        out = capsys.readouterr().out
        # The rating ends the line: no second star after "ABOVE CHANCE *".
        assert re.search(
            rf"^\s+{label}\s+{re.escape(counts)}\s+CI \[\d+%-\d+%\]  {re.escape(rating)}$",
            out,
            re.MULTILINE,
        )

    def test_flow_analysis_takeaway_names_only_starred_sources(self, capsys):
        flow_analysis(_mixed_chance_df())

        out = capsys.readouterr().out
        assert (
            "TAKEAWAY: Interval above 50%: Market Tide, SPY ETF Tide, QQQ ETF Tide, "
            "0DTE Index\n"
            "            Interval below 50%: SPX Net Flow\n"
            "            Any other source is within chance: not a signal to trust or fade."
        ) in out

    def test_flow_analysis_takeaway_says_none_when_no_source_is_starred(self, capsys):
        flow_analysis(_inside_chance_df())

        out = capsys.readouterr().out
        assert (
            "TAKEAWAY: Interval above 50%: none\n"
            "            Interval below 50%: none\n"
            "            Any other source is within chance: not a signal to trust or fade."
        ) in out
        assert "ABOVE CHANCE" not in out and "BELOW CHANCE" not in out

    def test_flow_analysis_no_longer_cites_rule_10(self, capsys):
        flow_analysis(_mixed_chance_df())

        assert "Rule 10" not in capsys.readouterr().out

    def test_key_findings_lists_only_sources_whose_interval_excludes_50(self, capsys):
        key_findings(_mixed_chance_df())

        out = capsys.readouterr().out
        assert (
            "  - 95% interval above 50%: SPY ETF Tide (100%), QQQ ETF Tide (100%), "
            "Market Tide (100%)\n"
        ) in out
        assert "  - 95% interval below 50%: SPX Net Flow (10%)\n" in out
        # QQQ Net Flow at 60% was a "Trust" before; its interval (46-72%)
        # includes 50%.
        assert "QQQ Net Flow" not in out
        assert "No source's 95% interval excludes 50%" not in out

    def test_key_findings_says_so_when_no_source_is_starred(self, capsys):
        key_findings(_inside_chance_df())

        out = capsys.readouterr().out
        assert "FLOW RELIABILITY (at T1):" in out
        assert "  - No source's 95% interval excludes 50%.\n" in out
        assert "95% interval above 50%" not in out
        assert "95% interval below 50%" not in out

    def test_a_low_estimate_inside_chance_is_not_listed_as_below_50(self, capsys):
        df = _low_estimate_inside_chance_df()

        flow_analysis(df)
        flow_out = capsys.readouterr().out
        key_findings(df)
        findings_out = capsys.readouterr().out

        # 38% is below 50%, but its interval (26-52%) includes it.
        assert re.search(
            r"^\s+QQQ ETF Tide\s+19/50 \(38%\)\s+CI \[\d+%-\d+%\]  WITHIN CHANCE$",
            flow_out,
            re.MULTILINE,
        )
        assert "BELOW CHANCE" not in flow_out
        # The takeaway lists no source under either heading, so a cut on the
        # point estimate (38% < 40%) cannot put QQQ ETF Tide under "below".
        assert (
            "TAKEAWAY: Interval above 50%: none\n"
            "            Interval below 50%: none\n"
            f"            {_WITHIN_CHANCE_SENTENCE}"
        ) in flow_out
        assert "QQQ ETF Tide" not in findings_out
        assert "  - No source's 95% interval excludes 50%.\n" in findings_out
        assert "95% interval below 50%" not in findings_out

    @pytest.mark.parametrize(
        "make_df",
        [_mixed_chance_df, _inside_chance_df, _low_estimate_inside_chance_df],
        ids=["mixed", "inside", "low-estimate"],
    )
    def test_neither_summary_prints_trust_fade_or_anti_signal(self, capsys, make_df):
        df = make_df()

        flow_analysis(df)
        key_findings(df)

        out = capsys.readouterr().out
        # The takeaway's pinned sentence says "trust or fade" to tell the
        # reader to do neither; every other word is searched in any case.
        assert out.count(_WITHIN_CHANCE_SENTENCE) == 1
        words_left = out.replace(_WITHIN_CHANCE_SENTENCE, "")
        assert not re.search(_RETIRED_FLOW_WORDS, words_left, re.IGNORECASE)


# ── The review grade is not analysed ──────────────────────────
#
# day_labels.recommended_structure, structure_correct and confidence come from
# review-mode analyses, whose prompt asks for the best trade "with perfect
# hindsight". No report or saved finding reads them. The loader still selects
# them, to keep its query text (and the cache keyed on it) as it was.

GRADE_COLUMNS = ["recommended_structure", "structure_correct", "label_confidence"]


def _make_report_df(n: int = 40) -> pd.DataFrame:
    """_make_eda_df plus the dark-pool, options-volume and IV columns, so every
    analysis has something to print."""
    rng = np.random.default_rng(77)
    df = _make_eda_df(n)
    df["dp_total_premium"] = rng.uniform(1e8, 9e8, n)
    df["dp_support_resistance_ratio"] = np.where(np.arange(n) % 2 == 0, 1.5, 0.6)
    df["dp_concentration"] = rng.uniform(0.1, 0.9, n)
    df["opt_vol_pcr"] = rng.uniform(0.6, 1.6, n)
    df["opt_bullish_premium"] = rng.uniform(1e6, 5e6, n)
    df["opt_bearish_premium"] = rng.uniform(1e6, 5e6, n)
    df["opt_call_vol_vs_avg30"] = rng.uniform(0.5, 2.0, n)
    df["opt_put_vol_vs_avg30"] = rng.uniform(0.5, 2.0, n)
    df["iv_open"] = rng.uniform(10, 30, n)
    df["iv_crush_rate"] = rng.uniform(-1, 1, n)
    df["iv_spike_count"] = np.arange(n) % 3
    df["pcr_trend_t1_t2"] = np.where(np.arange(n) % 2 == 0, 0.3, -0.3)
    return df


def _flip_grade(df: pd.DataFrame) -> pd.DataFrame:
    """The same days with every grade column changed."""
    flipped = df.copy()
    flipped["structure_correct"] = ~flipped["structure_correct"].astype(bool)
    flipped["recommended_structure"] = "IRON CONDOR"
    flipped["label_confidence"] = "LOW"
    return flipped


_REPORTS = [
    rule_validation,
    feature_importance,
    charm_analysis,
    flow_analysis,
    dark_pool_analysis,
    options_volume_analysis,
    iv_pcr_analysis,
    key_findings,
]


class TestTheReportsDoNotReadTheGrade:
    @pytest.mark.parametrize("analysis", _REPORTS, ids=lambda f: f.__name__)
    def test_prints_the_same_for_any_grade_and_for_no_grade_columns(
        self, capsys, analysis
    ):
        df = _make_report_df()

        analysis(df)
        graded = capsys.readouterr().out
        analysis(_flip_grade(df))
        flipped = capsys.readouterr().out
        analysis(df.drop(columns=GRADE_COLUMNS))
        bare = capsys.readouterr().out

        assert graded.strip()
        assert flipped == graded
        assert bare == graded

    def test_prints_no_grade_section_or_wording(self, capsys):
        for analysis in _REPORTS:
            analysis(_make_report_df())
        out = capsys.readouterr().out

        for text in (
            "CONFIDENCE CALIBRATION",
            "STRUCTURE OUTCOMES",
            "STRUCTURE ACCURACY",
            "Structure Correctness",
            "structure correctness",
            "Majority class",
            "FOR PHASE 2",
            "higher = MORE correct",
            "accuracy",
            "Accuracy",
        ):
            assert text not in out, text

    def test_the_two_grade_analyses_are_gone(self):
        assert not hasattr(eda, "confidence_calibration")
        assert not hasattr(eda, "structure_analysis")

    def test_the_charm_lines_end_with_the_settlement_bias(self, capsys):
        charm_analysis(_make_report_df())

        lines = [line for line in capsys.readouterr().out.splitlines() if "U/" in line]
        assert len(lines) == 4
        for line in lines:
            assert re.search(r"\(\d+U/\d+D\)$", line.rstrip()), line

    def test_feature_importance_ranks_range_only(self, capsys):
        feature_importance(_make_report_df())

        out = capsys.readouterr().out
        assert "Top predictors of whether" not in out
        assert "r=" not in out
        assert "H=" in out

    def test_key_findings_counts_the_days_with_a_range_label(self, capsys):
        df = _make_report_df(25)
        df.loc[df.index[:5], "range_category"] = np.nan

        key_findings(df)

        assert "Dataset: 25 trading days, 20 with outcome labels" in (
            capsys.readouterr().out
        )

    def test_iv_crush_rate_is_not_compared_with_the_grade(self, capsys):
        iv_pcr_analysis(_make_report_df())

        out = capsys.readouterr().out
        assert "IV Crush Rate" not in out
        assert "Correct days" not in out

    def test_a_numeric_grade_column_is_never_ranked(self, capsys):
        # structure_correct as 0.0/1.0 is a numeric column, and here it tracks
        # the range category exactly: it would top the ranking if it were let in.
        df = _make_report_df()
        df["structure_correct"] = (df["range_category"] == "NORMAL").astype(float)

        feature_importance(df)

        assert "structure_correct" not in capsys.readouterr().out


class TestSavedFindingsDoNotCarryTheGrade:
    def test_the_saved_sections_are_the_same_for_any_grade(self, saved_sections):
        df = _make_report_df()

        eda.save_findings(df)
        graded = copy.deepcopy(saved_sections)
        eda.save_findings(_flip_grade(df))
        flipped = copy.deepcopy(saved_sections)
        eda.save_findings(df.drop(columns=GRADE_COLUMNS))
        bare = copy.deepcopy(saved_sections)

        assert flipped == graded
        assert bare == graded

    def test_the_eda_section_has_no_grade_key(self, saved_sections):
        eda.save_findings(_make_report_df())

        section = saved_sections["eda"]
        assert set(section) == {
            "flow_reliability",
            "flow_by_vix",
            "top_range_predictors",
        }
        assert not {
            "structure_accuracy",
            "confidence_calibration",
            "majority_baseline",
            "top_correctness_predictors",
            "top_correctness_predictors_note",
        } & set(section)

    def test_the_dataset_section_has_no_overall_accuracy(self, saved_sections):
        df = _make_report_df(40)

        eda.save_findings(df)

        assert saved_sections["dataset"] == {
            "total_days": 40,
            "labeled_days": 40,
            "date_range": [f"{df.index.min():%Y-%m-%d}", f"{df.index.max():%Y-%m-%d}"],
        }

    def test_labeled_days_counts_the_days_with_a_range_label(self, saved_sections):
        df = _make_report_df(40)
        df["structure_correct"] = np.nan
        df.loc[df.index[:7], "range_category"] = np.nan

        eda.save_findings(df)

        assert saved_sections["dataset"]["labeled_days"] == 33

    def test_a_numeric_grade_column_is_never_a_saved_range_predictor(
        self, saved_sections
    ):
        df = _make_report_df()
        df["structure_correct"] = (df["range_category"] == "NORMAL").astype(float)

        eda.save_findings(df)

        features = [e["feature"] for e in saved_sections["eda"]["top_range_predictors"]]
        assert "structure_correct" not in features

    def test_main_counts_the_labels_by_range_category(self, monkeypatch, capsys):
        frame = _make_report_df(30)
        frame["feature_completeness"] = 0.95
        frame["structure_correct"] = np.nan
        frame.loc[frame.index[:4], "range_category"] = np.nan
        monkeypatch.setattr(eda, "load_data", lambda query: frame)
        for name in _MAIN_ANALYSES:
            monkeypatch.setattr(eda, name, lambda df: None)
        monkeypatch.setattr(eda, "save_findings", lambda df: {})

        eda.main()

        assert "26 days with outcome labels" in capsys.readouterr().out


# ── Data loading keeps only complete days ───────────────────────────

#: Every analysis main() runs on the loaded frame, in order.
_MAIN_ANALYSES = [
    "rule_validation",
    "feature_importance",
    "charm_analysis",
    "flow_analysis",
    "dark_pool_analysis",
    "options_volume_analysis",
    "iv_pcr_analysis",
    "key_findings",
]


def _with_completeness(values: list[float]) -> pd.DataFrame:
    """A full EDA frame whose first rows carry the given completeness."""
    df = _make_eda_df(30)
    df["feature_completeness"] = 0.95
    df.iloc[: len(values), df.columns.get_loc("feature_completeness")] = values
    return df


class TestLoadDataEdaKeepsCompleteDays:
    """The EDA reads days at 80% completeness or more, like every other reader.

    Rows below it (the January 2026 leftovers, at 0.08 to 0.23) hold values
    of unknown time of day, and would be read against the same day's outcome.
    """

    def test_drops_rows_below_080_and_keeps_080(self, monkeypatch, capsys):
        frame = _with_completeness([0.08, 0.23, 0.79, 0.80])
        queries: list[str] = []
        monkeypatch.setattr(
            eda, "load_data", lambda query: queries.append(query) or frame
        )

        loaded = eda.load_data_eda()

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
        frame = _with_completeness([])
        monkeypatch.setattr(eda, "load_data", lambda query: frame)

        loaded = eda.load_data_eda()

        assert len(loaded) == len(frame)
        assert "Dropped" not in capsys.readouterr().out

    def test_uses_the_shared_filter_not_a_copy_of_it(self):
        import utils

        assert eda.filter_by_completeness is utils.filter_by_completeness


class TestMainRunsOnCompleteDaysOnly:
    def test_every_analysis_gets_the_filtered_frame(self, monkeypatch, ledger_store):
        frame = _with_completeness([0.08, 0.23])
        monkeypatch.setattr(eda, "load_data", lambda query: frame)
        seen: dict[str, pd.DataFrame] = {}
        for name in _MAIN_ANALYSES:
            monkeypatch.setattr(
                eda, name, lambda df, _name=name: seen.__setitem__(_name, df)
            )

        def save(df):
            seen["save"] = df
            return {"dataset": {"total_days": len(df)}}

        monkeypatch.setattr(eda, "save_findings", save)

        eda.main()

        assert set(seen) == {*_MAIN_ANALYSES, "save"}
        for name, df in seen.items():
            assert len(df) == len(frame) - 2, name
            assert not df.index.isin(frame.index[:2]).any(), name
        # The run is recorded: it read the table whole, tried no variant and kept no
        # file (it writes findings only), and its metrics are what `save` returned.
        [(start, finish)] = ledger_fakes.runs(ledger_store.client, "eda")
        assert start["mode"] == "exploratory"
        assert start["params"] == {}
        assert start["seeds"] is None
        assert start["declared_window"] == {"start": None, "end": None}
        assert finish["status"] == "ok"
        assert finish["error"] is None
        assert finish["observed_window"] is None
        assert finish["variants"] == []
        assert finish["attachments"] == []
        assert finish["metrics"] == {"dataset": {"total_days": len(frame) - 2}}

    def test_exits_cleanly_when_no_day_is_complete(
        self, monkeypatch, capsys, ledger_store
    ):
        frame = _with_completeness([0.08] * 30)
        monkeypatch.setattr(eda, "load_data", lambda query: frame)
        monkeypatch.setattr(
            eda,
            "rule_validation",
            lambda df: pytest.fail("an analysis ran with no complete day"),
        )

        with pytest.raises(SystemExit):
            eda.main()

        out = capsys.readouterr().out
        assert "Dropped 30 day(s) below 80% completeness" in out
        assert "Only 0 rows loaded" in out
        # The exit is a failed run, and it saved nothing to record.
        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "eda")
        assert finish["status"] == "error"
        assert finish["error"] == {"type": "SystemExit", "message": "1"}
        assert finish["metrics"] == {}


class TestMainRecordsTheRun:
    """`main` opens one ledger run of the eda around the whole analysis."""

    @staticmethod
    def _stub_analyses(monkeypatch, frame: pd.DataFrame) -> None:
        """Load `frame` with every day complete, and make the analyses no-ops."""
        complete = frame.assign(feature_completeness=0.95)
        monkeypatch.setattr(eda, "load_data", lambda query: complete)
        for name in _MAIN_ANALYSES:
            monkeypatch.setattr(eda, name, lambda df: None)

    def test_the_metrics_are_the_sections_it_saves(
        self, monkeypatch, saved_sections, ledger_store
    ):
        from research_ledger.ledger import Run

        self._stub_analyses(monkeypatch, _make_report_df(40))
        # Nothing observes a date, so the window is null with or without the call:
        # only a spy shows the load was declared undated.
        declared = []
        real = Run.observe_all_history

        def spy(self):
            declared.append(self.run_id)
            real(self)

        monkeypatch.setattr(Run, "observe_all_history", spy)

        eda.main()

        assert len(declared) == 1
        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "eda")
        assert finish["status"] == "ok"
        # The metrics are the findings it saves, section for section.
        assert set(finish["metrics"]) == set(saved_sections) == {"dataset", "eda"}
        assert set(finish["metrics"]["eda"]) == set(saved_sections["eda"])
        assert finish["metrics"]["dataset"]["total_days"] == 40

    def test_a_failed_analysis_records_the_error_and_no_metrics(
        self, monkeypatch, saved_sections, ledger_store
    ):
        self._stub_analyses(monkeypatch, _make_report_df(40))

        def fail(df):
            raise ValueError("no column to rank")

        monkeypatch.setattr(eda, "charm_analysis", fail)

        with pytest.raises(ValueError, match="no column to rank"):
            eda.main()

        assert saved_sections == {}
        [(_, finish)] = ledger_fakes.runs(ledger_store.client, "eda")
        assert finish["status"] == "error"
        assert finish["error"] == {
            "type": "ValueError",
            "message": "no column to rank",
        }
        assert finish["metrics"] == {}


class TestSaveFindingsReturnsWhatItSaved:
    def test_the_sections_come_back_as_saved(self, saved_sections):
        returned = eda.save_findings(_make_report_df(40))

        assert returned == saved_sections
        assert set(returned) == {"dataset", "eda"}
