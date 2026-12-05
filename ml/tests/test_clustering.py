"""
Unit tests for ML preprocessing, validation, and clustering utilities.

Run:
    cd ml && .venv/Scripts/python -m pytest test_ml.py -v
"""

import numpy as np
import pandas as pd
import pytest

from utils import section, subsection, takeaway, validate_dataframe, verdict

# ── validate_dataframe tests ────────────────────────────────


def _make_df(n: int = 20) -> pd.DataFrame:
    """Create a minimal test DataFrame indexed by date."""
    dates = pd.date_range("2026-01-01", periods=n, freq="B")
    rng = np.random.default_rng(42)
    return pd.DataFrame(
        {
            "vix": rng.uniform(12, 30, n),
            "day_of_week": [d.weekday() for d in dates],
            "day_range_pts": rng.uniform(10, 80, n),
            "gex_oi_t1": rng.uniform(-50e9, 50e9, n),
        },
        index=dates,
    )


def test_validate_passes_valid_data():
    """No SystemExit for valid data."""
    df = _make_df(20)
    # Should not raise
    validate_dataframe(
        df,
        min_rows=5,
        required_columns=["vix", "day_of_week"],
        range_checks={"vix": (9, 90)},
    )


def test_validate_fails_too_few_rows():
    """Should exit when row count is below minimum."""
    df = _make_df(3)
    with pytest.raises(SystemExit):
        validate_dataframe(df, min_rows=10)


def test_validate_fails_missing_columns():
    """Should exit when required columns are missing."""
    df = _make_df(20)
    with pytest.raises(SystemExit):
        validate_dataframe(df, required_columns=["nonexistent_column"])


def test_validate_warns_out_of_range(capsys):
    """Should print warning for out-of-range values."""
    df = _make_df(20)
    df.loc[df.index[0], "vix"] = 100  # out of range
    validate_dataframe(df, range_checks={"vix": (9, 90)})
    captured = capsys.readouterr()
    assert "Warning" in captured.out
    assert "vix" in captured.out


def test_validate_warns_duplicate_dates(capsys):
    """Should warn about duplicate index values."""
    df = _make_df(20)
    # Create a duplicate date
    df2 = pd.concat([df, df.iloc[[0]]])
    validate_dataframe(df2, min_rows=5)
    captured = capsys.readouterr()
    assert "duplicate" in captured.out.lower()


def test_validate_warns_high_null_columns(capsys):
    """Should warn about columns with >50% null values."""
    df = _make_df(20)
    df["sparse_col"] = np.nan  # 100% null
    validate_dataframe(df, min_rows=5)
    captured = capsys.readouterr()
    assert "sparse_col" in captured.out


# ── Formatting helpers tests ────────────────────────────────


def test_section_prints_header(capsys):
    section("TEST SECTION")
    captured = capsys.readouterr()
    assert "TEST SECTION" in captured.out
    assert "=" in captured.out


def test_subsection_prints_header(capsys):
    subsection("Test Subsection")
    captured = capsys.readouterr()
    assert "Test Subsection" in captured.out
    assert "---" in captured.out


def test_verdict_confirmed():
    result = verdict(True, "some caveat")
    assert "CONFIRMED" in result
    assert "some caveat" in result


def test_verdict_not_confirmed():
    result = verdict(False)
    assert "NOT CONFIRMED" in result


def test_takeaway_prints(capsys):
    takeaway("important finding")
    captured = capsys.readouterr()
    assert "TAKEAWAY" in captured.out
    assert "important finding" in captured.out


# ── Preprocessing tests (clustering.py) ─────────────────────

# Import after utils to ensure path resolution works
from clustering import (
    ALL_NUMERIC_FEATURES,
    CHARM_PATTERN_COL,
    preprocess,
    run_clustering,
)


def _make_clustering_df(n: int = 30) -> pd.DataFrame:
    """Create a DataFrame with enough features for clustering tests."""
    dates = pd.date_range("2026-01-01", periods=n, freq="B")
    rng = np.random.default_rng(42)

    data: dict[str, object] = {}
    # Add a subset of numeric features
    for feat in ALL_NUMERIC_FEATURES[:15]:
        data[feat] = rng.standard_normal(n)

    # Add charm_pattern categorical
    patterns = [
        "all_negative",
        "all_positive",
        "mixed",
        "pcs_confirming",
        "ccs_confirming",
    ]
    data[CHARM_PATTERN_COL] = rng.choice(patterns, n)

    # Add regime_zone categorical
    data["regime_zone"] = rng.choice(["low", "normal", "elevated", "high"], n)

    return pd.DataFrame(data, index=dates)


def test_preprocess_returns_correct_shape():
    """Preprocess should return PCA-reduced array with correct dimensions."""
    df = _make_clustering_df(30)
    X_pca, labels, df_feat = preprocess(df)

    assert X_pca.shape[0] == 30, "Should have same number of samples"
    assert X_pca.shape[1] > 0, "Should have at least 1 PCA component"
    assert X_pca.shape[1] <= df_feat.shape[1], "PCA should reduce dimensions"
    assert len(labels) == X_pca.shape[1], "Labels should match component count"


def test_preprocess_no_nans():
    """Preprocess should eliminate all NaNs via imputation."""
    df = _make_clustering_df(30)
    # Introduce some NaNs
    df.iloc[0, 0] = np.nan
    df.iloc[5, 2] = np.nan
    X_pca, _, _ = preprocess(df)
    assert not np.any(np.isnan(X_pca)), "PCA output should have no NaNs"


def test_preprocess_drops_sparse_columns():
    """Columns with >50% null should be dropped."""
    df = _make_clustering_df(30)
    # Make a column mostly null
    col = ALL_NUMERIC_FEATURES[0]
    df.loc[df.index[:20], col] = np.nan  # 20/30 = 67% null
    _, _, df_feat = preprocess(df)
    assert col not in df_feat.columns, "Sparse column should be dropped"


def test_preprocess_one_hot_encodes_categoricals():
    """Categorical columns should be one-hot encoded."""
    df = _make_clustering_df(30)
    _, _, df_feat = preprocess(df)
    # Check that one-hot columns exist for charm_pattern
    charm_cols = [c for c in df_feat.columns if c.startswith("charm_")]
    assert len(charm_cols) > 0, "Should have one-hot encoded charm columns"


def test_preprocess_caps_pca_for_small_samples():
    """PCA must enforce ~8 samples/dim to avoid curse-of-dimensionality.

    Regression test for a CI failure where 41 samples with 120 features
    produced 19 PCA components (2.16 samples/dim), which collapsed
    clustering silhouettes and caused best_k=2 to isolate a single outlier.
    """
    # 40 samples should yield at most 5 components (40 // 8 = 5)
    df = _make_clustering_df(40)
    X_pca, labels, _ = preprocess(df)
    assert X_pca.shape[1] <= 5, (
        f"Expected ≤5 components for 40 samples, got {X_pca.shape[1]}"
    )
    assert X_pca.shape[1] >= 3, f"Expected ≥3 components (floor), got {X_pca.shape[1]}"
    assert len(labels) == X_pca.shape[1]


def test_preprocess_pca_scales_with_sample_count():
    """Larger datasets should get proportionally more components (up to 15)."""
    # 80 samples → 80 // 8 = 10 components (still under cap of 15)
    df = _make_clustering_df(80)
    X_pca, _, _ = preprocess(df)
    assert X_pca.shape[1] == 10, (
        f"Expected exactly 10 components for 80 samples, got {X_pca.shape[1]}"
    )


def test_filter_by_completeness_drops_holiday_day():
    """Days with feature_completeness < 0.80 should be filtered out.

    Regression test for a CI failure where 2026-04-03 (Good Friday) was
    written to training_features by a cron that didn't check the NYSE
    calendar. The day had 26% feature completeness and was imputed into
    a phantom PCA position that KMeans isolated as a singleton cluster.
    """
    dates = pd.date_range("2026-01-01", periods=10, freq="B")
    df = pd.DataFrame(
        {
            "vix": np.linspace(15, 25, 10),
            "feature_completeness": [
                0.95,
                0.92,
                0.88,
                0.26,
                0.91,
                0.93,
                0.80,
                0.75,
                0.99,
                0.90,
            ],
        },
        index=dates,
    )
    filtered = filter_by_completeness(df)
    # Two rows should be dropped: 0.26 and 0.75 (both below 0.80)
    assert len(filtered) == 8
    assert 0.26 not in filtered["feature_completeness"].values
    assert 0.75 not in filtered["feature_completeness"].values
    # 0.80 is inclusive — it must survive
    assert 0.80 in filtered["feature_completeness"].values


def test_filter_by_completeness_no_op_when_column_missing(capsys):
    """If the column is absent, return the frame unchanged with a warning."""
    df = pd.DataFrame(
        {"vix": [15.0, 16.0, 17.0]},
        index=pd.date_range("2026-01-01", periods=3, freq="B"),
    )
    filtered = filter_by_completeness(df)
    assert len(filtered) == 3
    assert filtered.equals(df)
    captured = capsys.readouterr()
    assert "feature_completeness column missing" in captured.out


def test_filter_by_completeness_all_pass():
    """If every day is above threshold, no rows are dropped."""
    dates = pd.date_range("2026-01-01", periods=5, freq="B")
    df = pd.DataFrame(
        {
            "vix": [15.0, 16.0, 17.0, 18.0, 19.0],
            "feature_completeness": [0.95, 0.98, 1.00, 0.90, 0.85],
        },
        index=dates,
    )
    filtered = filter_by_completeness(df)
    assert len(filtered) == 5


def test_run_clustering_returns_all_ks():
    """run_clustering should return results for every k in range."""
    rng = np.random.default_rng(42)
    X = rng.standard_normal((30, 5))
    k_range = range(2, 5)
    results = run_clustering(X, k_range)

    assert set(results.keys()) == {2, 3, 4}
    for k, row in results.items():
        assert "kmeans_sil" in row
        assert "kmeans_ch" in row
        assert "kmeans_db" in row
        assert "gmm_sil" in row
        assert "hier_sil" in row
        assert len(row["kmeans_labels"]) == 30
        assert len(row["kmeans_sizes"]) == k


def test_run_clustering_metrics_are_numeric():
    """All metric values should be finite numbers."""
    rng = np.random.default_rng(42)
    X = rng.standard_normal((30, 5))
    results = run_clustering(X, range(2, 4))

    for _k, row in results.items():
        assert np.isfinite(row["kmeans_sil"])
        assert np.isfinite(row["kmeans_ch"])
        assert np.isfinite(row["kmeans_db"])
        assert np.isfinite(row["gmm_sil"])
        assert np.isfinite(row["hier_sil"])
        assert np.isfinite(row["gmm_bic"])


# ── Additional clustering function tests ──────────────────────

from clustering import (
    MIN_CLUSTER_SIZE,
    characterize_clusters,
    filter_by_completeness,
    outcome_association_test,
    permutation_test,
    print_results,
    select_best_k,
    split_half_validation,
    stability_check,
)


def _make_clustering_results() -> dict:
    """Build a results dict matching the shape returned by run_clustering."""
    rng = np.random.default_rng(99)
    results = {}
    # k=2 has the best average silhouette by design
    results[2] = {
        "kmeans_sil": 0.60,
        "gmm_sil": 0.55,
        "hier_sil": 0.58,
        "kmeans_ch": 120.0,
        "kmeans_db": 0.8,
        "gmm_bic": -200.0,
        "kmeans_sizes": [15, 15],
        "kmeans_labels": rng.choice([0, 1], size=30),
    }
    results[3] = {
        "kmeans_sil": 0.40,
        "gmm_sil": 0.38,
        "hier_sil": 0.42,
        "kmeans_ch": 90.0,
        "kmeans_db": 1.1,
        "gmm_bic": -180.0,
        "kmeans_sizes": [10, 10, 10],
        "kmeans_labels": rng.choice([0, 1, 2], size=30),
    }
    results[4] = {
        "kmeans_sil": 0.30,
        "gmm_sil": 0.28,
        "hier_sil": 0.32,
        "kmeans_ch": 70.0,
        "kmeans_db": 1.5,
        "gmm_bic": -160.0,
        "kmeans_sizes": [8, 8, 7, 7],
        "kmeans_labels": rng.choice([0, 1, 2, 3], size=30),
    }
    return results


def test_print_results_returns_best_k():
    """print_results should return the k with the highest avg silhouette."""
    results = _make_clustering_results()
    best_k = print_results(results)
    # k=2 has avg sil (0.60 + 0.55 + 0.58) / 3 = 0.577, highest by design
    assert best_k == 2


def test_print_results_prints_table(capsys):
    """print_results should print the results table header and k values."""
    results = _make_clustering_results()
    print_results(results)
    captured = capsys.readouterr()
    assert "CLUSTERING RESULTS" in captured.out
    assert "2" in captured.out
    assert "3" in captured.out
    assert "4" in captured.out


def test_characterize_clusters_prints_profiles(capsys):
    """characterize_clusters should print a profile for each cluster."""
    rng = np.random.default_rng(42)
    n = 15
    dates = pd.date_range("2026-01-01", periods=n, freq="B")
    df = pd.DataFrame(
        {
            "vix": rng.uniform(12, 30, n),
            "vix1d_vix_ratio": rng.uniform(0.8, 1.2, n),
            "gex_oi_t1": rng.uniform(-50e9, 50e9, n),
            "flow_agreement_t1": rng.uniform(-1, 1, n),
            "charm_pattern_10ct": rng.choice(
                ["all_negative", "all_positive", "mixed"], n
            ),
            "day_of_week": [d.weekday() for d in dates],
            "range_category": rng.choice(["narrow", "normal", "wide"], n),
            "recommended_structure": rng.choice(["IC", "PCS", "CCS"], n),
            "structure_correct": rng.choice([0, 1], n).astype(float),
            "settlement_direction": rng.choice(["up", "down", "flat"], n),
        },
        index=dates,
    )
    labels = np.array([0] * 5 + [1] * 5 + [2] * 5)

    characterize_clusters(df, labels, 3, "K-Means")
    captured = capsys.readouterr()
    assert "Cluster 0" in captured.out
    assert "Cluster 1" in captured.out
    assert "Cluster 2" in captured.out


def test_characterize_clusters_labels_the_morning_features_10_00_ct(capsys):
    """The dark-pool and charm-pattern lines are the 10:00 CT versions, and a
    reader of the profile should not take them for whole-day figures."""
    n = 12
    dates = pd.date_range("2026-01-05", periods=n, freq="B")
    df = pd.DataFrame(
        {
            "day_of_week": [d.weekday() for d in dates],
            "dp_total_premium_10ct": np.linspace(1e8, 9e8, n),
            "dp_support_resistance_ratio_10ct": np.linspace(0.5, 1.5, n),
            "charm_pattern_10ct": ["mixed", "all_negative"] * (n // 2),
        },
        index=dates,
    )
    labels = np.array([0] * 6 + [1] * 6)

    characterize_clusters(df, labels, 2, "K-Means")

    out = capsys.readouterr().out
    assert out.count("Dark Pool Premium (10:00 CT): $") == 2
    assert out.count("DP Support/Resistance (10:00 CT): ") == 2
    assert out.count("Charm (10:00 CT): ") == 2


def test_stability_check_returns_float():
    """stability_check should return a float between 0.0 and 1.0."""
    rng = np.random.default_rng(42)
    X = rng.standard_normal((20, 3))
    result = stability_check(X, k=2)
    assert isinstance(result, float)
    assert 0.0 <= result <= 1.0


def test_stability_check_perfect_clusters():
    """Well-separated clusters should yield stability close to 1.0."""
    X = np.array([[-5, -5, -5]] * 10 + [[5, 5, 5]] * 10, dtype=float)
    result = stability_check(X, k=2)
    assert result >= 0.9, f"Expected stability >= 0.9, got {result}"


def test_permutation_test_returns_p_value():
    """permutation_test should return a p-value between 0.0 and 1.0."""
    rng = np.random.default_rng(42)
    X = rng.standard_normal((30, 5))
    p = permutation_test(X, k=2, n_permutations=20)
    assert isinstance(p, (float, np.floating))
    assert 0.0 <= p <= 1.0


def test_permutation_test_random_data_high_p():
    """Fully random data should generally have a high p-value (not significant)."""
    rng = np.random.default_rng(123)
    X = rng.standard_normal((30, 5))
    p = permutation_test(X, k=2, n_permutations=50)
    assert 0.0 <= p <= 1.0
    # Random data usually has p > 0.05; allow some tolerance
    assert p > 0.01, f"Expected p > 0.01 for random data, got {p}"


def test_split_half_validation_well_separated_clusters():
    """Clean two-cluster data should yield finite, similar train/test sils."""
    X = np.array([[-5, -5, -5]] * 20 + [[5, 5, 5]] * 20, dtype=float)
    result = split_half_validation(X, k=2)
    assert np.isfinite(result["train_silhouette"])
    assert np.isfinite(result["holdout_silhouette"])
    assert result["train_silhouette"] > 0.5
    assert result["holdout_silhouette"] > 0.5


def test_split_half_validation_singleton_cluster_returns_nan():
    """1-vs-N outlier cluster must not crash silhouette_score.

    Regression test for a CI failure where best_k=2 produced a 1/40
    split. A random 50/50 split left the minority cluster entirely in
    one half, collapsing the other half's predictions to a single label
    and raising ``ValueError: Number of labels is 1``.
    """
    # 40 tightly packed points + 1 distant outlier → forces a 1/40 split
    X = np.vstack(
        [
            np.zeros((40, 3)) + np.random.default_rng(0).normal(0, 0.01, (40, 3)),
            np.array([[100.0, 100.0, 100.0]]),
        ]
    )
    # Should not raise — degenerate splits return NaN
    result = split_half_validation(X, k=2)
    assert "train_silhouette" in result
    assert "holdout_silhouette" in result
    assert "optimism" in result
    # At least one silhouette should be NaN because a random half misses the outlier
    assert np.isnan(result["train_silhouette"]) or np.isnan(
        result["holdout_silhouette"]
    )


def _make_outcome_df(n: int = 30) -> pd.DataFrame:
    rng = np.random.default_rng(42)
    return pd.DataFrame(
        {
            "range_category": rng.choice(["narrow", "normal", "wide"], n),
            "settlement_direction": rng.choice(["up", "down", "flat"], n),
            "recommended_structure": rng.choice(["IC", "PCS", "CCS"], n),
            "structure_correct": rng.choice([0, 1], n).astype(float),
        },
    )


def test_outcome_association_prints(capsys):
    """outcome_association_test should print chi-squared results."""
    labels = np.array([0] * 10 + [1] * 10 + [2] * 10)

    outcome_association_test(_make_outcome_df(), labels, 3)

    out = capsys.readouterr().out
    assert "chi2" in out.lower()
    assert "range_category" in out
    assert "settlement_direction" in out


# ── The review grade is not tested or profiled ──────────────────
#
# recommended_structure and structure_correct come from review-mode analyses
# written with hindsight, so the chi-squared tests, the cluster profiles and the
# saved findings leave them out. The loader still selects them, to keep its
# query text (and the cache keyed on it) as it was.

_GRADE_COLUMNS = ["recommended_structure", "structure_correct"]


def test_outcome_association_ignores_the_grade(capsys):
    labels = np.array([0] * 10 + [1] * 10 + [2] * 10)
    df = _make_outcome_df()

    outcome_association_test(df, labels, 3)
    graded = capsys.readouterr().out
    outcome_association_test(df.drop(columns=_GRADE_COLUMNS), labels, 3)
    bare = capsys.readouterr().out

    assert graded == bare
    assert "recommended_structure" not in graded
    assert "Structure correctness" not in graded


def test_characterize_clusters_ignores_the_grade(capsys):
    n = 15
    dates = pd.date_range("2026-01-01", periods=n, freq="B")
    rng = np.random.default_rng(42)
    df = pd.DataFrame(
        {
            "vix": rng.uniform(12, 30, n),
            "day_of_week": [d.weekday() for d in dates],
            "range_category": rng.choice(["narrow", "normal", "wide"], n),
            "settlement_direction": rng.choice(["up", "down", "flat"], n),
            "recommended_structure": rng.choice(["IC", "PCS", "CCS"], n),
            "structure_correct": rng.choice([0, 1], n).astype(float),
        },
        index=dates,
    )
    labels = np.array([0] * 5 + [1] * 5 + [2] * 5)

    characterize_clusters(df, labels, 3, "K-Means")
    graded = capsys.readouterr().out
    characterize_clusters(df.drop(columns=_GRADE_COLUMNS), labels, 3, "K-Means")
    bare = capsys.readouterr().out

    assert graded == bare
    assert "Range: " in graded
    assert "Structure: " not in graded
    assert "Correct: " not in graded


def _make_main_frame() -> pd.DataFrame:
    """Two well-separated blobs of days, with outcome columns that follow the blob
    (so the grade would show up in a chi-squared test if main() still ran one)."""
    n = 40
    rng = np.random.default_rng(7)
    dates = pd.date_range("2026-01-05", periods=n, freq="B")
    blob = np.arange(n) % 2
    data: dict[str, object] = {
        feat: rng.normal(blob * 8.0, 0.3) for feat in ALL_NUMERIC_FEATURES[:15]
    }
    data["vix"] = 15.0 + blob * 12.0 + rng.normal(0, 0.3, n)
    data["day_of_week"] = [d.weekday() for d in dates]
    data["range_category"] = np.where(blob == 0, "NARROW", "WIDE")
    data["settlement_direction"] = rng.choice(["UP", "DOWN"], n)
    data["recommended_structure"] = np.where(blob == 0, "IRON CONDOR", "PUT CREDIT")
    data["structure_correct"] = rng.choice([0.0, 1.0], n)
    return pd.DataFrame(data, index=dates)


def _run_main(monkeypatch, capsys, frame: pd.DataFrame) -> tuple[dict, str]:
    """clustering.main() on frame: the findings it saved and what it printed."""
    import sys

    import clustering

    saved: dict[str, dict] = {}
    monkeypatch.setattr(clustering, "load_data_clustering", lambda: frame)
    monkeypatch.setattr(
        clustering,
        "save_section_findings",
        lambda name, data: saved.update({name: data}),
    )
    monkeypatch.setattr(clustering, "stability_check", lambda X, k: 0.9)
    monkeypatch.setattr(clustering, "permutation_test", lambda X, k: 0.01)
    monkeypatch.setattr(sys, "argv", ["clustering.py"])
    capsys.readouterr()

    clustering.main()

    return saved, capsys.readouterr().out


def test_main_saves_a_chi_squared_with_no_grade(monkeypatch, capsys):
    saved, out = _run_main(monkeypatch, capsys, _make_main_frame())

    findings = saved["clustering"]
    assert findings["best_k"] == 2
    assert set(findings["chi_squared"]) == {"range_category", "settlement_direction"}
    assert "recommended_structure" not in out
    assert "Structure: " not in out
    assert "Correct: " not in out


def test_main_saves_and_prints_the_same_without_the_grade_columns(monkeypatch, capsys):
    frame = _make_main_frame()

    graded, graded_out = _run_main(monkeypatch, capsys, frame)
    bare, bare_out = _run_main(monkeypatch, capsys, frame.drop(columns=_GRADE_COLUMNS))

    assert bare == graded
    assert bare_out == graded_out


# ── select_best_k / min-cluster-size guard tests ──────────────


def _row(
    *,
    sizes: list[int],
    kmeans_sil: float,
    gmm_sil: float,
    hier_sil: float,
) -> dict:
    """Build a minimal results-row dict for select_best_k tests."""
    n = sum(sizes)
    # Labels don't matter for select_best_k, but include a realistic shape
    # so callers that iterate results can still peek at labels if needed.
    labels: list[int] = []
    for cluster_id, size in enumerate(sizes):
        labels.extend([cluster_id] * size)
    return {
        "kmeans_sil": kmeans_sil,
        "gmm_sil": gmm_sil,
        "hier_sil": hier_sil,
        "kmeans_ch": 100.0,
        "kmeans_db": 1.0,
        "gmm_bic": -150.0,
        "kmeans_sizes": sizes,
        "kmeans_labels": np.array(labels[:n]),
    }


def test_min_cluster_size_constant_is_5():
    """Regression: the module-level guard value must stay at 5."""
    assert MIN_CLUSTER_SIZE == 5


def test_select_best_k_picks_highest_silhouette_when_all_valid():
    """With every k valid, select_best_k returns the one with the best avg sil."""
    results = {
        2: _row(sizes=[15, 15], kmeans_sil=0.40, gmm_sil=0.38, hier_sil=0.41),
        3: _row(sizes=[10, 10, 10], kmeans_sil=0.55, gmm_sil=0.53, hier_sil=0.57),
        4: _row(sizes=[8, 8, 7, 7], kmeans_sil=0.30, gmm_sil=0.28, hier_sil=0.32),
    }
    best_k, reason = select_best_k(results)
    assert best_k == 3
    assert reason is None


def test_select_best_k_skips_singleton_and_picks_next():
    """A singleton cluster at k=2 must be rejected; best valid k is picked."""
    results = {
        2: _row(sizes=[1, 40], kmeans_sil=0.90, gmm_sil=0.88, hier_sil=0.92),
        3: _row(sizes=[15, 13, 13], kmeans_sil=0.45, gmm_sil=0.43, hier_sil=0.47),
        4: _row(sizes=[12, 10, 10, 9], kmeans_sil=0.30, gmm_sil=0.28, hier_sil=0.32),
    }
    best_k, reason = select_best_k(results)
    # k=2 rejected (singleton); k=3 and k=4 are valid; k=3 has higher avg sil.
    assert best_k == 3
    assert reason is None


def test_select_best_k_returns_1_when_no_valid_k():
    """If every k has a cluster < MIN_CLUSTER_SIZE, fall back to k=1 with reason."""
    results = {
        2: _row(sizes=[1, 40], kmeans_sil=0.90, gmm_sil=0.88, hier_sil=0.92),
        3: _row(sizes=[2, 20, 20], kmeans_sil=0.70, gmm_sil=0.68, hier_sil=0.72),
        4: _row(sizes=[1, 14, 14, 14], kmeans_sil=0.60, gmm_sil=0.58, hier_sil=0.62),
        5: _row(
            sizes=[1, 10, 10, 10, 11],
            kmeans_sil=0.55,
            gmm_sil=0.53,
            hier_sil=0.57,
        ),
        6: _row(
            sizes=[1, 8, 8, 8, 8, 9],
            kmeans_sil=0.50,
            gmm_sil=0.48,
            hier_sil=0.52,
        ),
    }
    best_k, reason = select_best_k(results)
    assert best_k == 1
    assert reason is not None
    assert isinstance(reason, str)
    assert "rejected" in reason
    # Every k should be mentioned in the rejection string.
    for k in (2, 3, 4, 5, 6):
        assert f"k={k}" in reason


def test_select_best_k_custom_threshold():
    """A lower min_cluster_size should allow partitions that fail the default."""
    # k=2 has a size-3 cluster: fails at MIN_CLUSTER_SIZE=5, passes at 3.
    results = {
        2: _row(sizes=[3, 37], kmeans_sil=0.80, gmm_sil=0.78, hier_sil=0.82),
        3: _row(sizes=[15, 13, 12], kmeans_sil=0.50, gmm_sil=0.48, hier_sil=0.52),
    }
    # Default threshold: k=2 rejected, k=3 wins.
    best_k_default, reason_default = select_best_k(results)
    assert best_k_default == 3
    assert reason_default is None

    # Relaxed threshold: k=2 is now valid and has the higher avg silhouette.
    best_k_lax, reason_lax = select_best_k(results, min_cluster_size=3)
    assert best_k_lax == 2
    assert reason_lax is None
