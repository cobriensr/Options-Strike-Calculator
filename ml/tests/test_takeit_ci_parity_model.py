"""Tests for the CI parity model script (`takeit/generate_ci_parity_model.py`).

The script trains a small made-up XGBoost model and writes it, with its expected
scores, to `ml/tests/fixtures/` so `api/__tests__/takeit-score.parity.test.ts`
has a block that runs without the gitignored production bundles. The full run
takes seconds and writes two files, so these tests cover its parts:

* the training-data builder: its columns, the missing values, the label and its
  seeding. No model is trained;
* `generate`, which hands the trained model to the row generator, and `main`: it
  writes both files, or exits 1 and writes neither when the coverage checks fail;
* the exporter's JSON layout, which is checked against the committed model with
  one tiny model trained here;
* the committed model and fixture, which must agree with each other.

The missing-value check that makes `main` fail (a split that sends a missing
value left, and one that sends it right) is `_coverage` and `_coverage_gaps` in
`generate_parity_fixture.py`. `test_takeit_generate_parity_fixture.py` covers
them on hand-written trees, so they are not repeated here.
"""

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
import xgboost as xgb
from sklearn.isotonic import IsotonicRegression

from takeit import generate_ci_parity_model as ci
from takeit import generate_parity_fixture as gen
from takeit.export_model import build_bundle

FIXTURES = Path(__file__).parent / "fixtures"
COMMITTED_MODEL = FIXTURES / "takeit_ci_model.json"
COMMITTED_FIXTURE = FIXTURES / "takeit_ci_parity_fixture.json"

NAN_COLS = ["num_00", "num_01", "num_02", "num_03"]
EXPECTED_COLS = [
    *[f"num_{i:02d}" for i in range(12)],
    "cat_a_l0",
    "cat_a_l1",
    "cat_a_l2",
    "cat_b_m0",
    "cat_b_m1",
    "cat_b_m2",
    "ticker_bucket_AAA",
    "ticker_bucket_BBB",
    "ticker_bucket_CCC",
    "ticker_bucket_DDD",
    "ticker_bucket_OTHER",
]


@pytest.fixture(scope="module")
def data() -> tuple[pd.DataFrame, np.ndarray]:
    return ci.build_training_data()


# ── The training-data builder ───────────────────────────────────────────────


def test_the_columns_are_the_names_get_dummies_gives_in_feature_order(data) -> None:
    X, y = data
    assert list(X.columns) == EXPECTED_COLS
    assert set(X.dtypes) == {np.dtype(np.float64)}
    assert len(X) == len(y) == ci.N_ROWS


def test_a_group_has_exactly_one_active_one_hot_per_row(data) -> None:
    X, _ = data
    for prefix in ("cat_a_", "cat_b_", "ticker_bucket_"):
        members = [c for c in X.columns if c.startswith(prefix)]
        assert len(members) >= 3
        assert (X[members].sum(axis=1) == 1.0).all(), prefix
        assert set(np.unique(X[members])) == {0.0, 1.0}


def test_symbols_outside_the_top_four_fall_into_other(data) -> None:
    # 4 top tickers and 3 others are drawn evenly, so OTHER holds about 3/7.
    X, _ = data
    assert 0.38 < X["ticker_bucket_OTHER"].mean() < 0.48
    for ticker in ci.TOP_TICKERS:
        assert 0.10 < X[f"ticker_bucket_{ticker}"].mean() < 0.18


def test_four_numeric_columns_are_missing_about_15_percent_and_no_other(
    data,
) -> None:
    X, _ = data
    missing = X.isna().mean()
    for col in NAN_COLS:
        assert 0.12 < missing[col] < 0.18, col
    assert missing.drop(NAN_COLS).eq(0.0).all()


def test_the_label_rate_is_about_35_percent(data) -> None:
    # XGBoost sets base_score to the label mean: at 0.5 the base logit is 0, and a
    # scorer that dropped the base score would go unseen.
    _, y = data
    assert set(np.unique(y)) == {0, 1}
    assert 0.30 < y.mean() < 0.40


def test_the_label_rate_moves_with_a_nan_column(data) -> None:
    # A column the label uses, with a missing value that means something, is what
    # teaches the trees both default directions. `num_00` reads as high when
    # missing and `num_01` as low, so the two rates move opposite ways.
    X, y = data
    gap_00 = y[X["num_00"].isna().to_numpy()].mean() - y.mean()
    gap_01 = y[X["num_01"].isna().to_numpy()].mean() - y.mean()
    assert gap_00 > 0.08
    assert gap_01 < -0.08


@pytest.mark.parametrize(
    "column",
    ["cat_a_l1", "cat_b_m2", "ticker_bucket_AAA", "ticker_bucket_DDD"],
)
def test_the_label_rate_moves_with_a_level_and_with_top_ticker_buckets(
    data, column: str
) -> None:
    # Without these the one-hot columns would only ever be split on by noise, and
    # the parity block would say little about how the scorer rebuilds them.
    X, y = data
    on = X[column].to_numpy() == 1.0
    assert y[on].mean() - y[~on].mean() > 0.06


def test_the_label_follows_two_numeric_columns_and_ignores_the_rest(data) -> None:
    X, y = data
    filled = X.fillna(0.0)
    assert np.corrcoef(filled["num_04"], y)[0, 1] > 0.1
    assert np.corrcoef(filled["num_05"], y)[0, 1] < -0.1
    for col in ("num_06", "num_07", "num_08", "num_09", "num_10", "num_11"):
        assert abs(np.corrcoef(filled[col], y)[0, 1]) < 0.05, col


def test_one_seed_gives_the_same_data_and_another_seed_gives_other_data(data) -> None:
    X, y = data
    X2, y2 = ci.build_training_data()
    pd.testing.assert_frame_equal(X, X2)
    assert y.tolist() == y2.tolist()
    X3, y3 = ci.build_training_data(seed=ci.DATA_SEED + 1)
    assert not X.equals(X3)
    assert y.tolist() != y3.tolist()


def test_the_row_count_is_a_parameter() -> None:
    X, y = ci.build_training_data(n_rows=50)
    assert (len(X), len(y)) == (50, 50)


def test_the_fixture_rows_go_missing_in_the_same_columns_the_data_does(data) -> None:
    X, _ = data
    columns = [c for group in ci.NULL_GROUPS for c in group.columns]
    assert sorted(columns) == NAN_COLS
    assert set(columns) <= set(X.columns)
    # Columns that go missing together are listed together, once each.
    assert len(columns) == len(set(columns))


# ── generate and main ───────────────────────────────────────────────────────


def test_generate_scores_the_trained_model_with_its_own_bundle_and_null_groups(
    monkeypatch,
) -> None:
    calls: list = []

    def one(bundle, null_groups, seed_index, pool_size=gen.POOL_SIZE):
        calls.append((bundle, null_groups, seed_index, pool_size))
        return {"alert_type": bundle.alert_type, "rows": []}, ["a gap"]

    monkeypatch.setattr(ci.gen, "generate_one", one)
    exported, block, gaps = ci.generate(n_rows=600, pool_size=1234)
    ((bundle, null_groups, _, pool_size),) = calls
    assert (null_groups, pool_size) == (ci.NULL_GROUPS, 1234)
    assert (bundle.alert_type, bundle.version) == ("lottery", ci.VERSION)
    assert bundle.feature_cols == EXPECTED_COLS
    assert (exported["alert_type"], exported["version"]) == ("lottery", ci.VERSION)
    assert exported["feature_cols"] == EXPECTED_COLS
    assert exported["trained_on_date"] == ci.TRAINED_ON
    assert exported["metrics_snapshot"] == {
        "n_train_rows": 480,
        "n_calibration_rows": 120,
    }
    assert (block, gaps) == ({"alert_type": "lottery", "rows": []}, ["a gap"])


def test_generate_trains_sixty_trees_of_depth_at_most_four(monkeypatch) -> None:
    monkeypatch.setattr(ci.gen, "generate_one", lambda *args, **kwargs: ({}, []))
    exported, _, _ = ci.generate(n_rows=600)
    gradient_booster = exported["xgb_model"]["learner"]["gradient_booster"]
    trees = gradient_booster["model"]["trees"]
    assert len(trees) == 60
    assert max(_depth(tree) for tree in trees) <= 4
    # A model that never grew past a root would have no split to walk.
    assert max(_depth(tree) for tree in trees) >= 2
    assert exported["isotonic"]["out_of_bounds"] == "clip"


def _depth(tree: dict) -> int:
    depth = {0: 0}
    for node, (left, right) in enumerate(
        zip(tree["left_children"], tree["right_children"])
    ):
        if left != -1:
            depth[left] = depth[right] = depth[node] + 1
    return max(depth.values())


def _stub_generate(monkeypatch, gaps: list[str]) -> tuple[dict, dict]:
    exported = {"version": "v-stub", "xgb_model": {"learner": {"x": [1.5, 2]}}}
    block = {
        "alert_type": "lottery",
        "bundle_version": "v-stub",
        "n_rows": 1,
        "rows": [{"features": {"f": None}, "expected_prob_raw": 0.25}],
    }
    monkeypatch.setattr(ci, "generate", lambda: (exported, block, gaps))
    return exported, block


def test_main_writes_both_files_compact_with_lf_and_one_trailing_newline(
    tmp_path, monkeypatch, capsys
) -> None:
    # Under `python -I` on Windows, stdout is cp1252. The path is relative so that
    # the run's own folder name, which can hold any character, is not what the
    # cp1252 check at the end looks at.
    monkeypatch.chdir(tmp_path)
    out = Path("fixtures")
    monkeypatch.setattr(ci, "OUT_DIR", out)
    exported, block = _stub_generate(monkeypatch, [])
    assert ci.main() == 0
    for name, payload in (
        ("takeit_ci_model.json", exported),
        ("takeit_ci_parity_fixture.json", block),
    ):
        raw = (out / name).read_bytes()
        assert raw == json.dumps(payload, separators=(",", ":")).encode() + b"\n"
        assert b"\r" not in raw
    stdout = capsys.readouterr().out
    assert "takeit_ci_model.json" in stdout
    stdout.encode("cp1252")


def test_main_write_path_is_idempotent_with_generation_stubbed(
    tmp_path, monkeypatch
) -> None:
    # Generation is stubbed, so this shows only that writing the same payloads
    # twice gives the same bytes. It says nothing about training reproducing
    # the same model.
    monkeypatch.setattr(ci, "OUT_DIR", tmp_path)
    _stub_generate(monkeypatch, [])
    ci.main()
    first = [p.read_bytes() for p in sorted(tmp_path.iterdir())]
    ci.main()
    assert [p.read_bytes() for p in sorted(tmp_path.iterdir())] == first
    assert len(first) == 2


def test_main_exits_1_and_writes_nothing_on_a_coverage_gap(
    tmp_path, monkeypatch, capsys
) -> None:
    out = tmp_path / "fixtures"
    monkeypatch.setattr(ci, "OUT_DIR", out)
    gaps = [
        # A margin gap is counted with the coverage gaps, and comes first.
        "lottery: 3 of 200082 rows checked (pool and fixture): the scorer's margin "
        "differs from XGBoost's; if nearly every row differs, the base score's logf "
        "rounding is the likely cause (see this module's docstring)",
        "lottery: no row sends a missing value right at a split",
        "lottery: only 3 of 40 risers have a row",
    ]
    _stub_generate(monkeypatch, gaps)
    assert ci.main() == 1
    assert not out.exists()
    err = capsys.readouterr().err
    assert "3 gap(s)" in err
    assert "nothing written" in err
    for gap in gaps:
        assert gap in err


def test_main_writes_nothing_when_the_row_generator_cannot_build_the_fixture(
    tmp_path, monkeypatch
) -> None:
    # `generate_one` raises, rather than returning a gap, when no pool row meets a
    # requirement (a one-hot column never active, say). The run must end in the
    # error, with no file written and none replaced.
    out = tmp_path / "fixtures"
    monkeypatch.setattr(ci, "OUT_DIR", out)

    def refuse(*args, **kwargs):
        raise ValueError("lottery: no pool row meets a requirement")

    monkeypatch.setattr(ci.gen, "generate_one", refuse)
    with pytest.raises(ValueError, match="no pool row meets a requirement"):
        ci.main()
    assert not out.exists()


def test_a_gap_leaves_the_files_already_in_the_folder_as_they_were(
    tmp_path, monkeypatch
) -> None:
    # The files in git are a pair. A failed run must not replace either of them.
    monkeypatch.setattr(ci, "OUT_DIR", tmp_path)
    (tmp_path / "takeit_ci_model.json").write_bytes(b'{"old":"model"}\n')
    (tmp_path / "takeit_ci_parity_fixture.json").write_bytes(b'{"old":"rows"}\n')
    _stub_generate(monkeypatch, ["lottery: no row below the first knot"])
    assert ci.main() == 1
    assert (tmp_path / "takeit_ci_model.json").read_bytes() == b'{"old":"model"}\n'
    assert (tmp_path / "takeit_ci_parity_fixture.json").read_bytes() == (
        b'{"old":"rows"}\n'
    )


# ── The exporter's layout, against the committed model ──────────────────────


def _layout(bundle: dict) -> dict[str, list[str]]:
    """The key paths `build_bundle` decides: not their values, which retraining
    on another machine may change."""
    learner = bundle["xgb_model"]["learner"]
    return {
        "bundle": sorted(bundle),
        "isotonic": sorted(bundle["isotonic"]),
        "learner_model_param": sorted(learner["learner_model_param"]),
        "tree": sorted(learner["gradient_booster"]["model"]["trees"][0]),
    }


def _tiny_bundle() -> dict:
    X, y = ci.build_training_data(n_rows=500)
    model = xgb.XGBClassifier(
        n_estimators=3,
        max_depth=2,
        objective="binary:logistic",
        tree_method="hist",
        n_jobs=1,
        random_state=0,
    )
    model.fit(X.iloc[:400], y[:400])
    calibrator = IsotonicRegression(out_of_bounds="clip")
    calibrator.fit(model.predict_proba(X.iloc[400:])[:, 1], y[400:])
    return build_bundle(
        {
            "model": model,
            "calibrator": calibrator,
            "feature_cols": list(X.columns),
            "top_tickers": list(ci.TOP_TICKERS),
            "categorical_cols": list(ci.CATEGORICAL_LEVELS),
            "alert_type": "lottery",
            "trained_on_date": "2026-01-01",
        },
        metrics={},
        version="v-tiny",
    )


def test_the_exporters_layout_is_the_one_the_committed_model_has() -> None:
    committed = json.loads(COMMITTED_MODEL.read_text(encoding="utf-8"))
    assert _layout(_tiny_bundle()) == _layout(committed)


def test_the_layout_check_sees_a_key_the_exporter_stopped_writing() -> None:
    tiny = _tiny_bundle()
    del tiny["isotonic"]["out_of_bounds"]
    committed = json.loads(COMMITTED_MODEL.read_text(encoding="utf-8"))
    assert _layout(tiny) != _layout(committed)


# ── The committed pair ──────────────────────────────────────────────────────


@pytest.fixture(scope="module")
def committed() -> tuple[dict, dict]:
    model = json.loads(COMMITTED_MODEL.read_text(encoding="utf-8"))
    fixture = json.loads(COMMITTED_FIXTURE.read_text(encoding="utf-8"))
    return model, fixture


def test_the_committed_model_is_the_one_the_script_names(committed) -> None:
    model, _ = committed
    assert (model["alert_type"], model["version"]) == ("lottery", ci.VERSION)
    assert model["trained_on_date"] == ci.TRAINED_ON
    assert model["feature_cols"] == EXPECTED_COLS
    assert model["top_tickers"] == list(ci.TOP_TICKERS)
    assert model["categorical_cols"] == ["cat_a", "cat_b"]
    assert model["isotonic"]["out_of_bounds"] == "clip"
    assert (
        len(model["xgb_model"]["learner"]["gradient_booster"]["model"]["trees"]) == 60
    )


def test_the_committed_files_are_compact_lf_json_under_the_size_budget() -> None:
    for path in (COMMITTED_MODEL, COMMITTED_FIXTURE):
        raw = path.read_bytes()
        assert b"\r" not in raw
        assert raw.endswith(b"}\n") and not raw.endswith(b"\n\n")
        assert raw.count(b"\n") == 1, "compact JSON is one line"
    assert COMMITTED_MODEL.stat().st_size < 250_000


def test_the_committed_fixture_belongs_to_the_committed_model(committed) -> None:
    model, fixture = committed
    assert fixture["alert_type"] == model["alert_type"]
    assert fixture["bundle_version"] == model["version"]
    assert fixture["n_rows"] == len(fixture["rows"]) >= gen.MIN_ROWS
    for row in fixture["rows"]:
        assert list(row["features"]) == model["feature_cols"]
