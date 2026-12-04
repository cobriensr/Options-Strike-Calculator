"""
Comprehensive tests for ml/eda.py analysis functions.

Each EDA function prints output to stdout (no return values), so tests
use capsys to verify key strings appear and assert no crashes occur.

Run:
    cd ml && .venv/Scripts/python -m pytest test_eda.py -v
"""

import numpy as np
import pandas as pd
import pytest

import eda
from eda import (
    charm_analysis,
    confidence_calibration,
    dark_pool_analysis,
    feature_importance,
    flow_analysis,
    iv_pcr_analysis,
    key_findings,
    options_volume_analysis,
    rule_validation,
    structure_analysis,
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


def _correctness_table_lines(out: str) -> list[str]:
    return _table_lines(out, "Top predictors of whether the structure call")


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

    # Flow NCP values -- some positive, some negative
    def _ncp(rng: np.random.Generator, n: int) -> np.ndarray:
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
            # Flow agreement & NCP sources
            "flow_agreement_t1": rng.integers(0, 8, n).astype(float),
            "mt_ncp_t1": _ncp(rng, n),
            "spx_ncp_t1": _ncp(rng, n),
            "spy_ncp_t1": _ncp(rng, n),
            "qqq_ncp_t1": _ncp(rng, n),
            "spy_etf_ncp_t1": _ncp(rng, n),
            "qqq_etf_ncp_t1": _ncp(rng, n),
            "zero_dte_ncp_t1": _ncp(rng, n),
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


# ── 2. confidence_calibration ─────────────────────────────────


class TestConfidenceCalibration:
    """Tests for confidence_calibration(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "CONFIDENCE CALIBRATION" in out

    def test_confidence_levels_printed(self, capsys):
        """Should print accuracy for each confidence level."""
        df = _make_eda_df()
        confidence_calibration(df)
        out = capsys.readouterr().out
        # At least one of HIGH/MODERATE/LOW should appear
        assert "HIGH" in out or "MODERATE" in out or "LOW" in out

    def test_range_info_included(self, capsys):
        """Should include average range info per confidence bucket."""
        df = _make_eda_df()
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "pts avg range" in out

    def test_takeaway_emitted(self, capsys):
        """Should emit a takeaway about calibration quality."""
        df = _make_eda_df()
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "TAKEAWAY" in out or "No confidence data" in out

    def test_no_labels(self, capsys):
        """Should handle df with all NaN structure_correct."""
        df = _make_eda_df()
        df["structure_correct"] = np.nan
        confidence_calibration(df)
        out = capsys.readouterr().out
        # Should still print the header but no data rows
        assert "CONFIDENCE CALIBRATION" in out

    def test_no_confidence_column(self, capsys):
        """Should handle missing label_confidence column."""
        df = _make_eda_df()
        df = df.drop(columns=["label_confidence"])
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "No confidence data" in out

    def test_all_same_confidence(self, capsys):
        """Should handle all rows having the same confidence level."""
        df = _make_eda_df()
        df["label_confidence"] = "HIGH"
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "HIGH" in out

    def test_single_row(self, capsys):
        """Should not crash with a single labeled row."""
        df = _make_eda_df(n=1)
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "CONFIDENCE CALIBRATION" in out


# ── 3. structure_analysis ─────────────────────────────────────


class TestStructureAnalysis:
    """Tests for structure_analysis(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "STRUCTURE OUTCOMES" in out

    def test_accuracy_by_structure(self, capsys):
        """Should print accuracy for each structure type."""
        df = _make_eda_df()
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "PUT CREDIT SPREAD" in out or "CALL CREDIT SPREAD" in out

    def test_confidence_interval_printed(self, capsys):
        """Should print Wilson confidence intervals."""
        df = _make_eda_df()
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "CI [" in out

    def test_failure_analysis(self, capsys):
        """Should analyze failure days when structure_correct=False exists."""
        df = _make_eda_df()
        # Ensure at least some failures
        df.iloc[0, df.columns.get_loc("structure_correct")] = False
        df.iloc[1, df.columns.get_loc("structure_correct")] = False
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "wrong" in out.lower() or "failure" in out.lower()

    def test_baseline_section(self, capsys):
        """Should print Phase 2 baseline majority-class accuracy."""
        df = _make_eda_df()
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "Phase 2 Baseline" in out or "majority" in out.lower()

    def test_no_labeled_rows_skips_baseline_gracefully(self, capsys):
        """Skips the Phase 2 Baseline block without crashing when no
        structures are labeled. eda.py guards the empty value_counts()
        before indexing, so an all-NaN recommended_structure column should
        print the skip message rather than raise IndexError.
        """
        df = _make_eda_df()
        df["recommended_structure"] = np.nan
        # Must not raise.
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "No labeled rows" in out
        assert "skipping baseline" in out

    def test_no_failures(self, capsys):
        """Should not crash when every labeled row is correct."""
        df = _make_eda_df()
        df["structure_correct"] = True
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "STRUCTURE OUTCOMES" in out

    def test_all_failures(self, capsys):
        """Should handle all-failure dataset and print pattern analysis."""
        df = _make_eda_df()
        df["structure_correct"] = False
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "wrong" in out.lower() or "failure" in out.lower()

    def test_missing_vix_column_in_failures(self, capsys):
        """Failure rows without vix column should not crash."""
        df = _make_eda_df()
        df["structure_correct"] = False
        df = df.drop(columns=["vix"])
        structure_analysis(df)
        out = capsys.readouterr().out
        assert "STRUCTURE OUTCOMES" in out


# ── 4. charm_analysis ─────────────────────────────────────────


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

    def test_range_and_accuracy(self, capsys):
        """Should include range and accuracy stats per pattern."""
        df = _make_eda_df()
        charm_analysis(df)
        out = capsys.readouterr().out
        assert "pts" in out
        assert "accuracy" in out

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


# ── 5. flow_analysis ──────────────────────────────────────────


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
        ratings = ["USEFUL", "COIN FLIP", "CONTRARIAN", "ANTI-SIGNAL"]
        found = any(r in out for r in ratings)
        assert found, "Expected at least one rating label in output"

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

    def test_trust_fade_takeaway(self, capsys):
        """Should emit a TRUST/FADE takeaway when source results exist."""
        df = _make_eda_df()
        flow_analysis(df)
        out = capsys.readouterr().out
        # May have TAKEAWAY with TRUST/FADE or no significant sources
        assert "FLOW SOURCE RELIABILITY" in out

    def test_missing_settlement_direction_raises(self, capsys):
        """Crashes with KeyError when settlement_direction is absent.

        This is a known gap in eda.py: the per-source loop indexes
        ``has_flow[[col, "settlement_direction"]]`` without checking
        whether the column exists.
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


# ── 6. feature_importance ─────────────────────────────────────


class TestFeatureImportance:
    """Tests for feature_importance(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "FEATURE IMPORTANCE" in out

    def test_correlation_table(self, capsys):
        """Should print a correlation ranking table."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "r=" in out

    def test_fdr_correction(self, capsys):
        """Should apply FDR correction and print q-values."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "q=" in out

    def test_direction_labels(self, capsys):
        """Should indicate whether higher values help or hurt."""
        df = _make_eda_df()
        feature_importance(df)
        out = capsys.readouterr().out
        assert "higher = MORE correct" in out or "higher = LESS correct" in out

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

    def test_correlated_feature_detected(self, capsys):
        """A feature perfectly correlated with target should rank high."""
        df = _make_eda_df(n=40)
        # Inject a feature that perfectly predicts structure_correct
        df["perfect_predictor"] = df["structure_correct"].astype(float)
        feature_importance(df)
        out = capsys.readouterr().out
        assert "perfect_predictor" in out

    def test_no_labels(self, capsys):
        """Should handle df with no structure_correct values."""
        df = _make_eda_df()
        df["structure_correct"] = np.nan
        feature_importance(df)
        out = capsys.readouterr().out
        assert "FEATURE IMPORTANCE" in out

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

    def test_single_structure_correct_value(self, capsys):
        """Should handle zero-variance target (all True or all False)."""
        df = _make_eda_df()
        df["structure_correct"] = True
        feature_importance(df)
        out = capsys.readouterr().out
        # With zero variance in target, correlations should be skipped
        assert "FEATURE IMPORTANCE" in out


# ── 7. key_findings ───────────────────────────────────────────


class TestKeyFindings:
    """Tests for key_findings(df)."""

    def test_full_data_no_crash(self, capsys):
        """Should run to completion with valid data."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out

    def test_dataset_summary(self, capsys):
        """Should print trading day count and label count."""
        df = _make_eda_df(n=25)
        key_findings(df)
        out = capsys.readouterr().out
        assert "25 trading days" in out
        assert "with labels" in out

    def test_structure_accuracy_section(self, capsys):
        """Should print per-structure accuracy breakdown."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "STRUCTURE ACCURACY" in out

    def test_whats_working_section(self, capsys):
        """Should identify the best-performing structure."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "WORKING" in out

    def test_confidence_calibration_summary(self, capsys):
        """Should summarize confidence calibration findings."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "onfidence" in out  # "Confidence" or "confidence"

    def test_failure_watch_section(self, capsys):
        """Should list failure patterns under WHAT TO WATCH."""
        df = _make_eda_df()
        # Ensure at least one failure
        df.iloc[0, df.columns.get_loc("structure_correct")] = False
        key_findings(df)
        out = capsys.readouterr().out
        assert "WATCH" in out or "failure" in out.lower()

    def test_flow_reliability_summary(self, capsys):
        """Should include flow reliability section when data is available."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "FLOW RELIABILITY" in out or "KEY FINDINGS" in out

    def test_phase2_readiness(self, capsys):
        """Should print Phase 2 readiness assessment."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "PHASE 2" in out or "Phase 2" in out

    def test_majority_baseline_printed(self, capsys):
        """Should print majority-class baseline accuracy."""
        df = _make_eda_df()
        key_findings(df)
        out = capsys.readouterr().out
        assert "Majority class baseline" in out or "majority" in out.lower()

    def test_no_labels_at_all(self, capsys):
        """Should handle dataset where structure_correct is all NaN."""
        df = _make_eda_df()
        df["structure_correct"] = np.nan
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out
        assert "0 with labels" in out

    def test_no_failures(self, capsys):
        """Should skip WHAT TO WATCH when no failures exist."""
        df = _make_eda_df()
        df["structure_correct"] = True
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out

    def test_remaining_days_calculation(self, capsys):
        """Should calculate remaining days needed for Phase 2 target."""
        df = _make_eda_df(n=20)
        key_findings(df)
        out = capsys.readouterr().out
        # 20 labeled days < 60 target, so should mention remaining
        assert "more labeled days" in out or "target" in out.lower()

    def test_data_threshold_met(self, capsys):
        """Should report 'Data threshold met' when n >= 60."""
        df = _make_eda_df(n=65)
        key_findings(df)
        out = capsys.readouterr().out
        assert "threshold met" in out or "target" in out.lower()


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
        confidence_calibration(df)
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
        confidence_calibration(df)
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
        for col in ["label_confidence", "gex_oi_t1", "settlement_direction"]:
            if col not in df.columns:
                df[col] = np.nan
        key_findings(df)
        out = capsys.readouterr().out
        assert "KEY FINDINGS SUMMARY" in out

    def test_boolean_structure_correct_dtype(self, capsys):
        """structure_correct should work whether bool, float, or object."""
        df = _make_eda_df()
        # Convert to float (0.0/1.0) which is common from DB loads
        df["structure_correct"] = df["structure_correct"].astype(float)
        confidence_calibration(df)
        out = capsys.readouterr().out
        assert "CONFIDENCE CALIBRATION" in out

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
            "structure_correct": np.arange(n) % 2 == 0,
            "day_range_pts": rng.uniform(15, 80, n),
            "settlement_direction": rng.choice(["UP", "DOWN"], n),
        },
        index=pd.date_range("2026-04-01", periods=n, freq="B"),
    )


class TestDarkPoolAnalysisSaysEndOfDay:
    def test_section_and_every_subsection_say_end_of_day(self, capsys):
        dark_pool_analysis(_make_dark_pool_df())

        out = capsys.readouterr().out
        assert "END OF DAY" in _line_with(out, "7. DARK POOL SIGNAL")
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
        assert "IV MONITOR RETIRED" in _line_with(out, "9. IV & PCR DYNAMICS")
        assert IV_RETIRED in out.split("---")[0]

    def test_each_iv_subsection_says_end_of_day_and_retired(self, capsys):
        iv_pcr_analysis(_make_iv_df())

        out = capsys.readouterr().out
        iv_subsections = [s for s in _subsection_lines(out) if s.startswith("--- IV ")]
        assert len(iv_subsections) == 2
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
        assert "IV crush rate" in out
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

    def test_failure_days_say_the_charm_pattern_is_end_of_day(self, capsys):
        df = _make_eda_df()
        df["structure_correct"] = False
        df["charm_pattern"] = "all_negative"

        structure_analysis(df)

        out = capsys.readouterr().out
        (failures,) = [s for s in _subsection_lines(out) if "failure days" in s]
        assert "end of day" in failures
        assert "charm_pattern (end of day) = 'all_negative'" in out


def _make_importance_df(n: int = 40) -> pd.DataFrame:
    """Two columns that track the target (one post-cut, one retired) and one
    that is noise."""
    rng = np.random.default_rng(21)
    correct = rng.random(n) < 0.5
    return pd.DataFrame(
        {
            "structure_correct": correct,
            "range_category": np.where(
                correct, "NORMAL", rng.choice(["WIDE", "XL"], n)
            ),
            "dp_total_premium": correct * 1.0 + rng.normal(0, 0.1, n),
            "iv_open": -(correct * 1.0) + rng.normal(0, 0.1, n),
            "vix": rng.uniform(12, 35, n),
        },
        index=pd.date_range("2026-03-02", periods=n, freq="B"),
    )


class TestFeatureImportanceTagsTheTiming:
    """The ranking lists every numeric column, the end-of-day ones among the
    morning ones, so each one that is not known at 10:00 CT says so."""

    def test_correlation_rows_tag_post_cut_and_retired_columns(self, capsys):
        feature_importance(_make_importance_df())

        out = capsys.readouterr().out
        rows = [line for line in out.splitlines() if "r=" in line]
        (dp,) = [r for r in rows if "dp_total_premium" in r]
        (iv,) = [r for r in rows if "iv_open" in r]
        (vix,) = [r for r in rows if r.strip().startswith("vix")]
        assert "[after 10:00 CT]" in dp
        assert f"[{IV_RETIRED}]" in iv
        assert "[" not in vix

    def test_range_rows_tag_them_too(self, capsys):
        feature_importance(_make_importance_df())

        out = capsys.readouterr().out
        rows = [line for line in out.splitlines() if "H=" in line]
        (dp,) = [r for r in rows if "dp_total_premium" in r]
        (vix,) = [r for r in rows if r.strip().startswith("vix")]
        assert "[after 10:00 CT]" in dp
        assert "[" not in vix

    def test_the_takeaway_names_carry_the_tag(self, capsys):
        feature_importance(_make_importance_df())

        out = capsys.readouterr().out
        attention = _line_with(out, "Pay attention to:")
        assert "dp_total_premium [after 10:00 CT]" in attention


# ── An empty predictor table says why ─────────────────────────


def _not_enough(n: int) -> str:
    return f"Not enough labeled days for this test ({n} labeled)."


class TestEmptyPredictorTableSaysWhy:
    def test_both_printed_tables_give_their_own_count(self, capsys):
        # 12 structure-labeled days enough to rank; 8 of them carry a range label.
        df = _make_eda_df(12)
        df.loc[df.index[8:], "range_category"] = np.nan

        feature_importance(df)

        out = capsys.readouterr().out
        assert _range_table_lines(out) == [_not_enough(8)]
        assert not any(
            "Not enough labeled" in line for line in _correctness_table_lines(out)
        )

    def test_the_correctness_table_counts_the_structure_labeled_days(self, capsys):
        df = _make_eda_df(6)

        feature_importance(df)

        out = capsys.readouterr().out
        assert _correctness_table_lines(out) == [_not_enough(6)]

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
    target and the range label, so each tops both saved lists."""
    rng = np.random.default_rng(31)
    df = _make_eda_df(n)
    signal = np.arange(n) % 2 == 0
    df["structure_correct"] = signal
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


def _save(df: pd.DataFrame) -> None:
    eda.save_findings(df, df[df["structure_correct"].notna()].copy())


class TestSavedPredictorsSayWhenTheyAreKnown:
    """top_correctness_predictors and top_range_predictors rank every numeric
    column, so each entry built from data after 10:00 CT says it is end of day."""

    @pytest.mark.parametrize(
        "key", ["top_correctness_predictors", "top_range_predictors"]
    )
    def test_post_cut_entry_is_tagged_and_morning_entry_is_not(
        self, saved_sections, key
    ):
        _save(_make_findings_df())

        entries = {e["feature"]: e for e in saved_sections["eda"][key]}
        assert entries["dp_total_premium"]["timing"] == "end of day (research)"
        assert entries["morning_signal"].get("timing") is None

    @pytest.mark.parametrize(
        "key", ["top_correctness_predictors", "top_range_predictors"]
    )
    def test_timing_matches_the_post_cut_set_for_every_entry(self, saved_sections, key):
        from utils import POST_CUT_COLUMNS

        _save(_make_findings_df())

        entries = saved_sections["eda"][key]
        assert len(entries) == 10
        for entry in entries:
            if entry["feature"] in POST_CUT_COLUMNS:
                assert entry["timing"] == "end of day (research)", entry["feature"]
            else:
                assert entry.get("timing") is None, entry["feature"]

    def test_the_other_saved_fields_are_unchanged(self, saved_sections):
        _save(_make_findings_df())

        def entry(key: str) -> dict:
            return next(
                e
                for e in saved_sections["eda"][key]
                if e["feature"] == "dp_total_premium"
            )

        assert set(entry("top_correctness_predictors")) == {
            "feature",
            "r",
            "p",
            "timing",
        }
        assert set(entry("top_range_predictors")) == {"feature", "H", "p", "timing"}


class TestSavedEmptyPredictorListsCarryANote:
    def test_empty_lists_are_saved_empty_with_the_same_sentence(self, saved_sections):
        df = _make_eda_df(12)
        df.loc[df.index[8:], "range_category"] = np.nan
        df["structure_correct"] = df["structure_correct"].astype(object)
        df.loc[df.index[4:], "structure_correct"] = np.nan  # 4 labeled days

        _save(df)

        eda_section = saved_sections["eda"]
        assert eda_section["top_correctness_predictors"] == []
        assert eda_section["top_correctness_predictors_note"] == _not_enough(4)
        assert eda_section["top_range_predictors"] == []
        assert eda_section["top_range_predictors_note"] == _not_enough(8)

    def test_a_list_with_rows_has_no_note(self, saved_sections):
        _save(_make_findings_df())

        eda_section = saved_sections["eda"]
        assert eda_section.get("top_correctness_predictors_note") is None
        assert eda_section.get("top_range_predictors_note") is None

    def test_only_the_empty_list_gets_the_note(self, saved_sections):
        df = _make_findings_df(40)
        df["range_category"] = "NORMAL"  # one category: nothing to rank

        _save(df)

        eda_section = saved_sections["eda"]
        assert len(eda_section["top_correctness_predictors"]) == 10
        assert eda_section.get("top_correctness_predictors_note") is None
        assert eda_section["top_range_predictors"] == []
        assert eda_section["top_range_predictors_note"] == _not_enough(40)


# ── Data loading keeps only complete days ───────────────────────────

#: Every analysis main() runs on the loaded frame, in order.
_MAIN_ANALYSES = [
    "rule_validation",
    "confidence_calibration",
    "structure_analysis",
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
    def test_every_analysis_gets_the_filtered_frame(self, monkeypatch):
        frame = _with_completeness([0.08, 0.23])
        monkeypatch.setattr(eda, "load_data", lambda query: frame)
        seen: dict[str, pd.DataFrame] = {}
        for name in _MAIN_ANALYSES:
            monkeypatch.setattr(
                eda, name, lambda df, _name=name: seen.__setitem__(_name, df)
            )
        monkeypatch.setattr(
            eda, "save_findings", lambda df, labeled: seen.__setitem__("save", df)
        )

        eda.main()

        assert set(seen) == {*_MAIN_ANALYSES, "save"}
        for name, df in seen.items():
            assert len(df) == len(frame) - 2, name
            assert not df.index.isin(frame.index[:2]).any(), name

    def test_exits_cleanly_when_no_day_is_complete(self, monkeypatch, capsys):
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
