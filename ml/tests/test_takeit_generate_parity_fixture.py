"""Tests for the parity fixture generator, with no production bundle.

`main` reads the gitignored production bundles in `ml/data/takeit/`, and these
tests never touch them. What they cover instead:

* `_coverage` and `_coverage_gaps`, on a stub calibrator and hand-written trees
  (the missing-value counts walk those trees the way the TypeScript scorer does);
* the row path, `bundle_from_parts` then `generate_one`, on a tiny XGBoost model
  trained here on seeded random numbers;
* the scorer's float32 recipe (`_ts_style_margin`, `_ts_style_sigmoid`,
  `_ts_style_raw`) against XGBoost's margin and `predict_proba` on that model,
  the margin check `generate_one` reports as a gap, and `_steady`'s drift bound;
* the tree walk and the tree fields `_read_trees` copies, on that same model and
  the rows `generate_one` picked, against XGBoost itself: the missing values it
  sends left and right (found by walking up from each row's leaf), and the leaf
  every row reaches in every tree (`pred_leaf`);
* the guards of `bundle_from_parts` and `_load_bundle`;
* the exit status of `main`.
"""

import copy
import dataclasses
import json
import math
from pathlib import Path
from types import SimpleNamespace

import joblib
import numpy as np
import pandas as pd
import pytest
import xgboost as xgb
from sklearn.isotonic import IsotonicRegression

from takeit import generate_parity_fixture as gen
from takeit.export_model import build_bundle

NAN = np.nan

# `_coverage` reads the calibrator's knots and segments from the bundle: four
# knots, and one riser (slope 5) between the second and third. It reads the trees
# for the missing-value counts: two hand-written trees over two features.
#
# Tree 0: node 0 splits f0 < 0.5 and sends a missing value left. Its right child,
# node 2, splits f1 < 1.0 and sends a missing value right. Tree 1: node 0 splits
# f1 < 0.0 and sends a missing value left. Leaves have children -1.
_TREE_PARTS = {
    "left_children": [np.array([1, -1, 3, -1, -1]), np.array([1, -1, -1])],
    "right_children": [np.array([2, -1, 4, -1, -1]), np.array([2, -1, -1])],
    "default_left": [
        np.array([True, False, False, False, False]),
        np.array([True, False, False]),
    ],
    "split_indices": [np.array([0, 0, 1, 0, 0]), np.array([1, 0, 0])],
    "split_thresholds": [
        np.array([0.5, 0.0, 1.0, 0.0, 0.0], dtype=np.float32),
        np.array([0.0, 0.0, 0.0], dtype=np.float32),
    ],
}
_BUNDLE = SimpleNamespace(
    knots=np.array([0.1, 0.3, 0.5, 0.9]),
    seg_left=np.array([0.1, 0.3, 0.5]),
    seg_right=np.array([0.3, 0.5, 0.9]),
    slopes=np.array([0.0, 5.0, 0.0]),
    **_TREE_PARTS,
)
# r0 reaches the NaN at tree 0's root (sent left). r1 reaches tree 0's node 2
# (sent right) and tree 1's root (left). r2 has no missing value. r3 has one at f1
# but tree 0 never looks at f1 for it; tree 1 does (left). So 3 left, 1 right.
_ROWS = np.array([[NAN, 0.0], [1.0, NAN], [0.0, 0.0], [0.0, NAN]])


def _stats(**changes: int) -> dict[str, int]:
    """Coverage stats of a healthy fixture: every end hit, plenty of knots/risers."""
    stats = {
        "knots": 174,
        "knots_near": 130,
        "first_knot_near": 1,
        "last_knot_near": 1,
        "risers": 86,
        "risers_hit": 19,
        "clip_below": 3,
        "clip_above": 4,
        "missing_left": 593,
        "missing_right": 592,
    }
    stats.update(changes)
    return stats


def test_healthy_coverage_has_no_gaps() -> None:
    assert gen._coverage_gaps(_stats()) == []


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"first_knot_near": 0}, "no row within 0.001 of the first knot"),
        ({"last_knot_near": 0}, "no row within 0.001 of the last knot"),
        # 50 knots get a target: fewer than 25 near ones is a gap, 25 is not.
        ({"knots_near": 24}, "only 24 of 174 knots have a row within 0.001"),
        ({"clip_below": 0}, "no row below the first knot"),
        ({"clip_above": 0}, "no row above the last knot"),
        # 16 risers get a target: fewer than 8 hit is a gap, 8 is not.
        ({"risers_hit": 7}, "only 7 of 86 risers have a row"),
        ({"missing_left": 0}, "no row sends a missing value left at a split"),
        ({"missing_right": 0}, "no row sends a missing value right at a split"),
    ],
)
def test_each_coverage_miss_is_a_gap(changes: dict[str, int], expected: str) -> None:
    assert gen._coverage_gaps(_stats(**changes)) == [expected]


@pytest.mark.parametrize(
    "changes", [{"knots_near": 25}, {"risers_hit": 8}, {"missing_left": 1}]
)
def test_the_half_way_mark_is_not_a_gap(changes: dict[str, int]) -> None:
    assert gen._coverage_gaps(_stats(**changes)) == []


def test_both_missing_value_misses_are_two_gaps() -> None:
    gaps = gen._coverage_gaps(_stats(missing_left=0, missing_right=0))
    assert gaps == [
        "no row sends a missing value left at a split",
        "no row sends a missing value right at a split",
    ]


def test_small_bundle_is_held_to_its_own_size() -> None:
    # A calibrator with 6 knots and 2 risers cannot owe 25 near knots or 8 risers.
    stats = _stats(knots=6, knots_near=3, risers=2, risers_hit=1)
    assert gen._coverage_gaps(stats) == []


def _coverage(raw: list[float], rows: np.ndarray | None = None) -> dict[str, int]:
    """`_coverage` on the stub bundle; rows default to ones with no missing value."""
    if rows is None:
        rows = np.ones((len(raw), 2))
    return gen._coverage(_BUNDLE, np.array(raw), rows)


@pytest.mark.parametrize(
    ("raw", "first", "last"),
    [
        ([0.1], 1, 0),  # a row on the first knot only
        ([0.9], 0, 1),  # a row on the last knot only
        ([0.1, 0.9], 1, 1),
        ([0.3, 0.5], 0, 0),  # inner knots only: neither end
    ],
)
def test_coverage_flags_the_end_knots_separately(
    raw: list[float], first: int, last: int
) -> None:
    stats = _coverage(raw)
    assert (stats["first_knot_near"], stats["last_knot_near"]) == (first, last)


def test_coverage_counts_knots_risers_and_clip_rows() -> None:
    # 0.05 and 0.95 lie outside the knots, 0.4 inside the riser, 0.1 on a knot.
    stats = _coverage([0.05, 0.1, 0.4, 0.95], _ROWS)
    assert stats == {
        "knots": 4,
        "knots_near": 1,
        "first_knot_near": 1,
        "last_knot_near": 0,
        "risers": 1,
        "risers_hit": 1,
        "clip_below": 1,
        "clip_above": 1,
        "missing_left": 3,
        "missing_right": 1,
    }


def test_missing_values_are_counted_where_a_tree_reaches_them() -> None:
    # r0: tree 0's root, left. r1: tree 0's node 2, right; tree 1's root, left.
    # r3: tree 0 never reaches its f1 split, tree 1's root does, left.
    one_each = _coverage([0.2] * 4, _ROWS)
    assert (one_each["missing_left"], one_each["missing_right"]) == (3, 1)
    # r2 alone has no missing value: nothing counts either way.
    none = _coverage([0.2], _ROWS[2:3])
    assert (none["missing_left"], none["missing_right"]) == (0, 0)
    # r1 alone: one right (tree 0), one left (tree 1).
    one = _coverage([0.2], _ROWS[1:2])
    assert (one["missing_left"], one["missing_right"]) == (1, 1)


def test_a_row_counts_at_every_tree_it_has_a_missing_value_in() -> None:
    # [NaN, NaN] has one at tree 0's root and one at tree 1's root, both left; two
    # such rows count four.
    both = _coverage([0.2, 0.2], np.array([[NAN, NAN], [NAN, NAN]]))
    assert (both["missing_left"], both["missing_right"]) == (4, 0)


def test_a_threshold_is_compared_in_float32_and_goes_right_when_equal() -> None:
    # float32(0.1) is 0.10000000149011612, so 0.1 equals it in float32 (not <,
    # so right) though 0.1 < 0.10000000149011612 in float64 (which would go left).
    # The right child splits on f1 and sends a missing value left.
    tree = {
        "left_children": [np.array([1, -1, 3, -1, -1])],
        "right_children": [np.array([2, -1, 4, -1, -1])],
        "default_left": [np.array([False, False, True, False, False])],
        "split_indices": [np.array([0, 0, 1, 0, 0])],
        "split_thresholds": [np.array([0.1, 0, 5.0, 0, 0], dtype=np.float32)],
    }
    bundle = SimpleNamespace(**{**vars(_BUNDLE), **tree})
    raw = np.array([0.2, 0.2, 0.2])
    rows = np.array([[0.1, NAN], [0.099999, NAN], [0.10000001, NAN]])
    stats = gen._coverage(bundle, raw, rows)
    # 0.1 and 0.10000001 are not below the float32 threshold: right, then the NaN
    # at f1 goes left. 0.099999 is below it: left to a leaf, no NaN reached.
    assert (stats["missing_left"], stats["missing_right"]) == (2, 0)


def test_a_tree_that_never_splits_counts_nothing() -> None:
    stump = {
        "left_children": [np.array([-1])],
        "right_children": [np.array([-1])],
        "default_left": [np.array([False])],
        "split_indices": [np.array([0])],
        "split_thresholds": [np.array([0.0], dtype=np.float32)],
    }
    bundle = SimpleNamespace(**{**vars(_BUNDLE), **stump})
    stats = gen._coverage(bundle, np.array([0.2]), np.array([[NAN, NAN]]))
    assert (stats["missing_left"], stats["missing_right"]) == (0, 0)


# ── A tiny model through the whole row path ─────────────────────────────────

_NUMERIC = [f"num_{i:02d}" for i in range(6)]
_LEVELS = ("l0", "l1", "l2")
_TOP = ("AAA", "BBB", "CCC")
_NULL_GROUPS = (
    gen.NullGroup(("num_00", "num_01"), 0.3),
    gen.NullGroup(("num_02",), 0.2),
)
_POOL = 20_000


def _tiny_frame(n: int, seed: int) -> tuple[pd.DataFrame, np.ndarray]:
    """Made-up rows the way `prepare_features` shapes real ones: one-hot floats."""
    rng = np.random.default_rng(seed)
    frame = pd.DataFrame(rng.normal(size=(n, len(_NUMERIC))), columns=_NUMERIC)
    for col in ("num_00", "num_01"):
        frame.loc[rng.random(n) < 0.15, col] = np.nan
    frame["cat_a"] = pd.Categorical(
        rng.choice(_LEVELS, size=n), categories=list(_LEVELS)
    )
    symbols = rng.choice([*_TOP, "ZZZ"], size=n)
    frame["ticker_bucket"] = np.where(np.isin(symbols, _TOP), symbols, "OTHER")
    logit = (
        -1.4
        + 1.5 * frame["num_00"].fillna(1.0)
        + 1.0 * frame["num_03"]
        + 0.9 * (frame["cat_a"] == "l1")
        + 0.9 * (frame["ticker_bucket"] == "AAA")
    )
    y = (rng.random(n) < 1 / (1 + np.exp(-logit))).astype(int)
    X = pd.get_dummies(
        frame, columns=["cat_a", "ticker_bucket"], drop_first=False, dummy_na=False
    ).astype(float)
    return X, y


@pytest.fixture(scope="module")
def tiny_parts() -> tuple[xgb.XGBClassifier, IsotonicRegression, dict]:
    """A fitted model, a calibrator, and the exported dict `build_bundle` gives."""
    X, y = _tiny_frame(3000, seed=7)
    cut = 2600
    # Fewer trees leave the calibrator too narrow: its first knot sits above any
    # prob_raw a row can reach, so no row lands below it.
    model = xgb.XGBClassifier(
        n_estimators=60,
        max_depth=4,
        learning_rate=0.1,
        objective="binary:logistic",
        tree_method="hist",
        n_jobs=1,
        random_state=0,
    )
    model.fit(X.iloc[:cut], y[:cut])
    calibrator = IsotonicRegression(out_of_bounds="clip")
    calibrator.fit(model.predict_proba(X.iloc[cut:])[:, 1], y[cut:])
    exported = build_bundle(
        {
            "model": model,
            "calibrator": calibrator,
            "feature_cols": list(X.columns),
            "top_tickers": list(_TOP),
            "categorical_cols": ["cat_a"],
            # Not the name the CI model will use, so that a block taking the
            # alert type from anywhere but the bundle shows.
            "alert_type": "silentboom",
            "trained_on_date": "2026-01-01",
        },
        metrics={},
        version="v-tiny",
    )
    return model, calibrator, exported


@pytest.fixture(scope="module")
def tiny_run(tiny_parts) -> tuple[gen.Bundle, dict, list[str]]:
    """The bundle, and the block and gaps `generate_one` gives on a small pool."""
    bundle = gen.bundle_from_parts(*tiny_parts)
    block, gaps = gen.generate_one(bundle, _NULL_GROUPS, 0, pool_size=_POOL)
    return bundle, block, gaps


@pytest.fixture(scope="module")
def tiny_X() -> pd.DataFrame:
    """The 3,000 rows the tiny model was trained and calibrated on."""
    return _tiny_frame(3000, seed=7)[0]


def test_the_tiny_model_fixture_meets_every_coverage_check(tiny_run) -> None:
    _, block, gaps = tiny_run
    assert gaps == []
    assert block["n_rows"] >= gen.MIN_ROWS
    assert block["n_rows"] == len(block["rows"])


def test_the_tiny_model_block_names_its_bundle(tiny_run) -> None:
    bundle, block, _ = tiny_run
    assert (block["alert_type"], block["bundle_version"]) == ("silentboom", "v-tiny")
    assert (bundle.alert_type, bundle.version) == ("silentboom", "v-tiny")


def test_every_row_has_exactly_the_feature_cols(tiny_run) -> None:
    bundle, block, _ = tiny_run
    for row in block["rows"]:
        assert list(row["features"]) == bundle.feature_cols


def test_a_group_has_at_most_one_active_column_and_some_rows_none(tiny_run) -> None:
    _, block, _ = tiny_run
    active = [
        sum(row["features"][c] or 0 for c in ("cat_a_l0", "cat_a_l1", "cat_a_l2"))
        for row in block["rows"]
    ]
    assert set(active) == {0.0, 1.0}


def test_every_row_has_exactly_one_ticker_bucket(tiny_run) -> None:
    _, block, _ = tiny_run
    buckets = [f"ticker_bucket_{t}" for t in (*_TOP, "OTHER")]
    for row in block["rows"]:
        assert sum(row["features"][c] for c in buckets) == 1.0


def test_null_groups_are_null_together_and_both_null_and_present(tiny_run) -> None:
    _, block, _ = tiny_run
    features = [row["features"] for row in block["rows"]]
    for group in _NULL_GROUPS:
        states = {tuple(f[c] is None for c in group.columns) for f in features}
        assert states == {(True,) * len(group.columns), (False,) * len(group.columns)}


def test_rows_are_sorted_and_their_expected_values_come_from_the_trained_objects(
    tiny_parts, tiny_run
) -> None:
    model, calibrator, _ = tiny_parts
    bundle, block, _ = tiny_run
    frame = pd.DataFrame(
        [
            [np.nan if v is None else v for v in row["features"].values()]
            for row in block["rows"]
        ],
        columns=bundle.feature_cols,
    )
    raw = model.predict_proba(frame)[:, 1]
    assert [r["expected_prob_raw"] for r in block["rows"]] == list(raw)
    assert [r["expected_prob_calibrated"] for r in block["rows"]] == list(
        calibrator.transform(raw)
    )
    assert list(raw) == sorted(raw)


def test_every_row_carries_xgboosts_margin(tiny_run) -> None:
    bundle, block, _ = tiny_run
    frame = pd.DataFrame(_block_rows(block), columns=bundle.feature_cols)
    # Each row has the margin XGBoost gives for its features, written after them
    # and before the probabilities that come from it.
    assert [r["expected_margin"] for r in block["rows"]] == gen._xgb_margin(
        bundle, frame
    ).tolist()
    assert list(block["rows"][0]) == [
        "features",
        "expected_margin",
        "expected_prob_raw",
        "expected_prob_calibrated",
    ]
    # The margin is real: it varies, and it is the logit of a raw probability the
    # row also holds (to float32 rounding), not a copy of one.
    margins = np.array([r["expected_margin"] for r in block["rows"]])
    assert len(np.unique(margins)) > 10
    raw = np.array([r["expected_prob_raw"] for r in block["rows"]])
    assert np.allclose(1 / (1 + np.exp(-margins)), raw, rtol=0, atol=1e-6)


def test_generate_one_is_deterministic_for_a_seed(tiny_run) -> None:
    bundle, block, _ = tiny_run
    again, _ = gen.generate_one(bundle, _NULL_GROUPS, 0, pool_size=_POOL)
    other, _ = gen.generate_one(bundle, _NULL_GROUPS, 1, pool_size=_POOL)
    assert again == block
    assert other != block


def test_the_pool_size_sets_how_many_candidate_rows_are_drawn(
    tiny_run, monkeypatch
) -> None:
    class Stop(Exception):
        pass

    seen: list[int] = []

    def select(bundle, space, rows, rng):
        seen.append(len(rows))
        raise Stop

    monkeypatch.setattr(gen, "_select", select)
    bundle = tiny_run[0]
    with pytest.raises(Stop):
        gen.generate_one(bundle, _NULL_GROUPS, 0, pool_size=123)
    with pytest.raises(Stop):
        gen.generate_one(bundle, _NULL_GROUPS, 0)
    # `main` passes no pool size, so the default is what the fixture is built from.
    assert seen == [123, gen.POOL_SIZE]


# ── The scorer's float32 recipe against XGBoost ─────────────────────────────


def test_the_scorer_margin_matches_xgboost_on_every_row(tiny_run, tiny_X) -> None:
    bundle = tiny_run[0]
    ours = gen._ts_style_margin(bundle, tiny_X)
    theirs = gen._xgb_margin(bundle, tiny_X)
    assert ours.dtype == theirs.dtype == np.float32
    # Not a constant: the check says something only if the margins differ by row.
    assert len(np.unique(theirs)) > 100
    assert np.array_equal(ours, theirs)


def test_the_scorer_raw_is_within_two_float32_steps_of_xgboost(
    tiny_run, tiny_X
) -> None:
    bundle = tiny_run[0]
    ours = gen._ts_style_raw(bundle, tiny_X)
    theirs = bundle.model.predict_proba(tiny_X)[:, 1]
    assert ours.dtype == np.float32
    diff = ours.astype(np.float64) - theirs.astype(np.float64)
    # The margin is exact, so a row differs only where the C runtime's expf does.
    # glibc's expf on CI's Linux differs from the emulation (a double exp rounded
    # to float32) on about 0.06% of inputs, measured 2026-12-26 in WSL Ubuntu
    # (glibc 2.39), against about 0.01% for Windows' expf. 0.5% leaves room.
    assert (diff != 0).mean() <= 0.005
    assert np.abs(diff).max() <= 1.2e-7


def test_the_sigmoid_emulation_clamps_as_xgboost_does() -> None:
    # XGBoost 3.4.1 gives these raw probabilities for margins of -1000 and 1000:
    # the input of expf is clamped at 88.7f, so the low end is a float32 subnormal,
    # not 0. Measured 2026-12-26 with
    #   data = xgb.DMatrix(np.zeros((2, 1), dtype=np.float32), label=[0, 1],
    #                      base_margin=np.array([-1000.0, 1000.0], dtype=np.float32))
    #   booster = xgb.train({"objective": "binary:logistic", "tree_method": "hist"},
    #                       data, num_boost_round=0)
    #   booster.predict(data)   # float32: [3.006635794144578e-39, 1.0]
    # A booster with no trees returns the sigmoid of the base margin as given.
    out = gen._ts_style_sigmoid(np.array([-1000.0, 1000.0], dtype=np.float32))
    assert out.dtype == np.float32
    assert out.tolist() == [3.006635794144578e-39, 1.0]


@pytest.mark.parametrize("base_score", [0.237, 0.254, 0.277])
def test_the_base_margin_is_the_one_xgboost_starts_from(base_score: float) -> None:
    # The oracle is XGBoost itself: a booster with no trees gives the base margin
    # of its base_score. These base scores were found by scanning 0.001 to 0.999
    # for ones where the float64 logit rounded once to float32 is a step off
    # XGBoost's, and where the double `log` sits within 0.1 float32 steps of a
    # float32 value, so that any C runtime's `logf` rounds it the same way.
    data = xgb.DMatrix(np.zeros((1, 1), dtype=np.float32), label=[0])
    booster = xgb.train(
        {
            "objective": "binary:logistic",
            "base_score": base_score,
            "tree_method": "hist",
        },
        data,
        num_boost_round=0,
    )
    theirs = booster.predict(data, output_margin=True)
    no_trees = SimpleNamespace(
        model=SimpleNamespace(
            apply=lambda frame: np.zeros((len(frame), 0), dtype=np.int32)
        ),
        leaf_values=[],
        base_score=base_score,
    )
    ours = gen._ts_style_margin(no_trees, pd.DataFrame({"f0": [0.0]}))
    assert ours.tolist() == theirs.tolist()
    # The case has bite: the float64 logit, rounded once, is another float32.
    float64_logit = np.float32(math.log(base_score / (1 - base_score)))
    assert float64_logit != theirs[0]


def test_steady_uses_the_new_drift_bound() -> None:
    # A segment is steep when the drift bound moves the calibrated value by more
    # than the budget: 1.2e-7 * slope > 5e-6, so above a slope of about 42.
    # Slope 50 gives 6e-6 (steep) and slope 30 gives 3.6e-6 (not). At the old
    # bound, 1e-6, both were steep.
    bundle = SimpleNamespace(
        slopes=np.array([50.0, 30.0]),
        seg_left=np.array([0.2, 0.6]),
        seg_right=np.array([0.4, 0.8]),
    )
    inside_steep, inside_gentle, outside = 0.3, 0.7, 0.5
    near_edge, just_clear = 0.4 + 0.5e-7, 0.4 + 2e-7
    steady = gen._steady(
        bundle, np.array([inside_steep, inside_gentle, outside, near_edge, just_clear])
    )
    # Within 1.2e-7 of a steep segment is not steady; 2e-7 past its top edge is.
    assert steady.tolist() == [False, True, True, False, True]


def _score_with_one_raw_step_off(
    bundle, rows, monkeypatch
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """`_score` on rows where the emulated raw is one float32 step off for row 1.

    Returns three arrays, in this order: XGBoost's raw (`_score`'s first result),
    the usable mask (its second), and the emulated raw that `_score` compared
    with XGBoost's. Row 1 is the only row made to differ on purpose.
    """
    real = gen._ts_style_raw
    seen: list[np.ndarray] = []

    def one_step_off(bundle, frame):
        raw = real(bundle, frame).copy()
        raw[1] = np.nextafter(raw[1], np.float32(np.inf))
        seen.append(raw)
        return raw

    monkeypatch.setattr(gen, "_ts_style_raw", one_step_off)
    raw, usable = gen._score(bundle, rows)
    return raw, usable, seen[0]


def test_a_row_on_a_steep_riser_is_usable_only_where_the_emulated_raw_matches(
    tiny_run, tiny_X, monkeypatch
) -> None:
    # One segment over the whole probability range with a slope of 1000: 1000 * the
    # drift bound is over the budget, so no row is steady and `agree` alone decides.
    bundle = dataclasses.replace(
        tiny_run[0],
        slopes=np.array([1000.0]),
        seg_left=np.array([0.0]),
        seg_right=np.array([1.0]),
    )
    rows = tiny_X.to_numpy()[:50]
    raw, usable, emulated = _score_with_one_raw_step_off(bundle, rows, monkeypatch)
    xgb_raw = bundle.model.predict_proba(pd.DataFrame(rows, columns=tiny_X.columns))
    assert raw.tolist() == xgb_raw[:, 1].astype(np.float64).tolist()
    agree = emulated == xgb_raw[:, 1]
    # The row made to differ is unusable, and most of the others agree.
    assert not agree[1]
    assert agree.sum() >= len(rows) - 2
    assert usable.tolist() == agree.tolist()


def test_a_row_off_every_steep_riser_is_usable_even_where_the_emulated_raw_differs(
    tiny_run, tiny_X, monkeypatch
) -> None:
    # No segment is steep, so every row is steady whether the two raws agree or not.
    bundle = dataclasses.replace(
        tiny_run[0],
        slopes=np.array([0.0]),
        seg_left=np.array([0.0]),
        seg_right=np.array([1.0]),
    )
    rows = tiny_X.to_numpy()[:50]
    _, usable, emulated = _score_with_one_raw_step_off(bundle, rows, monkeypatch)
    xgb_raw = bundle.model.predict_proba(pd.DataFrame(rows, columns=tiny_X.columns))
    assert emulated[1] != xgb_raw[1, 1]
    assert usable.all()


def _make_one_margin_a_step_off(monkeypatch) -> None:
    """Patch `_xgb_margin` so that XGBoost's margin for pool row 0 is a float32 step up."""
    real = gen._xgb_margin

    def one_step_off(bundle, frame):
        margin = real(bundle, frame)
        if len(frame) > _POOL:
            # Only the call that holds the pool and the written rows: row 0 is a
            # pool row. This leaves predict_proba, and so the rows picked, alone.
            margin = margin.copy()
            margin[0] = np.nextafter(margin[0], np.float32(np.inf))
        return margin

    monkeypatch.setattr(gen, "_xgb_margin", one_step_off)


# What a margin gap says. The leading text is fixed; the hint after it names the
# likely cause, which the module docstring explains how to fix.
_MARGIN_HINT = (
    "; if many rows differ, the base score's logf rounding is the likely "
    "cause (see this module's docstring)"
)


def test_a_margin_mismatch_is_reported_as_one_gap(tiny_run, monkeypatch) -> None:
    bundle = tiny_run[0]
    _make_one_margin_a_step_off(monkeypatch)
    block, gaps = gen.generate_one(bundle, _NULL_GROUPS, 0, pool_size=_POOL)
    assert len(gaps) == 1
    # The count is out of the pool and the written rows together.
    assert gaps[0] == (
        f"silentboom: 1 of {_POOL + block['n_rows']} rows checked (pool and "
        "fixture): the scorer's margin differs from XGBoost's" + _MARGIN_HINT
    )


def test_the_margin_gap_comes_before_the_coverage_gaps(tiny_run, monkeypatch) -> None:
    # A refit whose base score rounds the other way moves many margins, and the
    # `agree` rule keeps a row on a steep riser only where the raw probabilities
    # match, so coverage gaps can follow the margin gap. The cause has to be the
    # first line a reader sees.
    bundle = tiny_run[0]
    _make_one_margin_a_step_off(monkeypatch)
    monkeypatch.setattr(
        gen,
        "_coverage_gaps",
        lambda stats: ["no row below the first knot", "only 3 of 40 risers have a row"],
    )
    block, gaps = gen.generate_one(bundle, _NULL_GROUPS, 0, pool_size=_POOL)
    assert len(gaps) == 3
    assert gaps[0].startswith(
        f"silentboom: 1 of {_POOL + block['n_rows']} rows checked (pool and "
        "fixture): the scorer's margin differs from XGBoost's"
    )
    assert gaps[1:] == [
        "silentboom: no row below the first knot",
        "silentboom: only 3 of 40 risers have a row",
    ]


def test_the_docstring_the_margin_gap_points_at_says_what_to_do() -> None:
    # The hint sends a reader to this module's docstring, so the docstring has to
    # name the cure: the margin-scale base written into the bundle by the exporter.
    doc = " ".join(gen.__doc__.split())
    assert "export_model.py" in doc
    assert "margin-scale base" in doc
    assert "bundle format" in doc


# ── The guards of bundle_from_parts and _load_bundle ────────────────────────


def _changed(exported: dict, **changes) -> dict:
    return {**json.loads(json.dumps(exported)), **changes}


def test_the_tree_fields_are_read_from_the_booster(tiny_parts, tiny_run) -> None:
    model, _, _ = tiny_parts
    bundle, _, _ = tiny_run
    n_trees = len(model.get_booster().get_dump())
    for name in (
        "leaf_values",
        "left_children",
        "right_children",
        "default_left",
        "split_indices",
        "split_thresholds",
    ):
        assert len(getattr(bundle, name)) == n_trees
    # The scorer compares in float32, so the thresholds are stored that way.
    assert {t.dtype for t in bundle.split_thresholds} == {np.dtype(np.float32)}
    assert {t.dtype for t in bundle.default_left} == {np.dtype(bool)}
    # Some node splits, and some sends a missing value left and some right.
    assert any(len(t) > 1 for t in bundle.left_children)
    flags = np.concatenate(
        [d[left != -1] for d, left in zip(bundle.default_left, bundle.left_children)]
    )
    assert flags.any() and not flags.all()


def _xgboost_missing_routes(model, rows: np.ndarray, feature_cols: list[str]):
    """How often XGBoost itself sends a missing value left, and right.

    It asks the booster which leaf each row lands in, then walks from that leaf
    up to the root through a parent map built from the booster's own JSON. At each
    ancestor that splits on a feature that is NaN in the row, it counts the side
    the path came from. That never reads a threshold, a default direction or a
    split feature from the bundle's arrays, so it checks both what `_read_trees`
    copies and the walk over it.
    """
    booster = model.get_booster()
    leaves = booster.predict(
        xgb.DMatrix(pd.DataFrame(rows, columns=feature_cols)), pred_leaf=True
    )
    dump = json.loads(booster.save_raw(raw_format="json"))
    trees = dump["learner"]["gradient_booster"]["model"]["trees"]
    sent_left = sent_right = 0
    for t, tree in enumerate(trees):
        parent: dict[int, tuple[int, bool]] = {}
        for node, (left, right) in enumerate(
            zip(tree["left_children"], tree["right_children"])
        ):
            if left != -1:
                parent[left] = (node, True)
                parent[right] = (node, False)
        for i in range(len(rows)):
            node = int(leaves[i, t])
            while node in parent:
                above, came_from_left = parent[node]
                if np.isnan(rows[i, tree["split_indices"][above]]):
                    sent_left += came_from_left
                    sent_right += not came_from_left
                node = above
    return sent_left, sent_right


def _block_rows(block: dict) -> np.ndarray:
    """A block's feature matrix, NaN where the fixture says null."""
    return np.array(
        [
            [np.nan if v is None else v for v in row["features"].values()]
            for row in block["rows"]
        ]
    )


def test_the_walk_counts_missing_values_as_xgboost_routes_them(
    tiny_parts, tiny_run
) -> None:
    model, _, _ = tiny_parts
    bundle, block, _ = tiny_run
    rows = _block_rows(block)
    expected = _xgboost_missing_routes(model, rows, bundle.feature_cols)
    assert gen._missing_value_routes(bundle, rows) == expected
    # Both directions are used, so a swap or a constant direction would show.
    assert min(expected) > 0


def test_the_walk_reaches_the_leaf_xgboost_gives_for_every_row_and_tree(
    tiny_parts, tiny_run
) -> None:
    # The missing-value counts above pin how a missing value is routed, not how a
    # value is compared with a threshold. The rows sit on the thresholds and one
    # float32 step either side, so a threshold read one step off, or a `<` taken
    # as `<=`, sends a row down the wrong branch and ends in another leaf.
    model, _, _ = tiny_parts
    bundle, block, _ = tiny_run
    rows = _block_rows(block)
    expected = model.get_booster().predict(
        xgb.DMatrix(pd.DataFrame(rows, columns=bundle.feature_cols)), pred_leaf=True
    )
    assert expected.shape == (len(rows), len(bundle.left_children))
    for tree in range(len(bundle.left_children)):
        leaf, _, _ = gen._walk_tree(bundle, tree, rows)
        assert leaf.tolist() == expected[:, tree].tolist(), f"tree {tree}"


def test_knots_that_differ_from_the_calibrator_are_refused(tiny_parts) -> None:
    model, calibrator, exported = tiny_parts
    knots = list(exported["isotonic"]["x_thresholds"])
    knots[0] += 0.01
    bad = _changed(exported, isotonic={**exported["isotonic"], "x_thresholds": knots})
    with pytest.raises(ValueError, match="knots"):
        gen.bundle_from_parts(model, calibrator, bad)


def _json_with_knots(exported: dict, knots: list[float]) -> dict:
    return _changed(exported, isotonic={**exported["isotonic"], "x_thresholds": knots})


@pytest.mark.parametrize("more", [True, False], ids=["one knot more", "one knot fewer"])
def test_a_knot_list_of_another_length_is_refused_as_a_knot_mismatch(
    tiny_parts, more: bool
) -> None:
    # `np.allclose` raises numpy's own broadcast error for two lists that differ in
    # length, so the length is compared first and gives the function's message.
    model, calibrator, exported = tiny_parts
    knots = list(exported["isotonic"]["x_thresholds"])
    changed = [*knots, knots[-1] + 0.01] if more else knots[:-1]
    assert len(changed) != len(calibrator.X_thresholds_)
    with pytest.raises(
        ValueError, match="the calibrator and the JSON disagree on knots"
    ):
        gen.bundle_from_parts(model, calibrator, _json_with_knots(exported, changed))


def test_one_knot_is_not_broadcast_against_a_calibrator_of_equal_knots(
    tiny_parts,
) -> None:
    # `np.allclose` broadcasts a one-element list against any length, so a single
    # knot would pass for a calibrator whose knots are all the same value.
    model, _, exported = tiny_parts
    same = SimpleNamespace(
        X_thresholds_=np.full(4, 0.5, dtype=np.float32),
        y_thresholds_=np.linspace(0.0, 1.0, 4, dtype=np.float32),
    )
    with pytest.raises(
        ValueError, match="the calibrator and the JSON disagree on knots"
    ):
        gen.bundle_from_parts(model, same, _json_with_knots(exported, [0.5]))


def _calibrator_with(
    calibrator: IsotonicRegression, **thresholds
) -> IsotonicRegression:
    """A copy of a fitted calibrator with some threshold arrays replaced."""
    copied = copy.deepcopy(calibrator)
    for name, values in thresholds.items():
        setattr(copied, name, values)
    return copied


def test_a_float64_calibrator_is_refused(tiny_parts, tiny_X) -> None:
    # A calibrator fitted on float64 input takes scipy's np.interp path, which the
    # scorer does not follow. This one is fitted on other rows, so its knots differ
    # from the dict's too: the dtype check has to come before the knot check, or
    # the knot message would be the one raised.
    model, _, exported = tiny_parts
    raw = model.predict_proba(tiny_X.iloc[:500])[:, 1].astype(np.float64)
    labels = (raw > np.median(raw)).astype(int)
    wide = IsotonicRegression(out_of_bounds="clip").fit(raw, labels)
    assert wide.X_thresholds_.dtype == np.float64
    with pytest.raises(ValueError, match="float32"):
        gen.bundle_from_parts(model, wide, exported)


@pytest.mark.parametrize("name", ["X_thresholds_", "y_thresholds_"])
def test_either_calibrator_threshold_array_must_be_float32(
    tiny_parts, name: str
) -> None:
    model, calibrator, exported = tiny_parts
    changed = _calibrator_with(
        calibrator, **{name: getattr(calibrator, name).astype(np.float64)}
    )
    with pytest.raises(ValueError, match=f"{name}.*float32"):
        gen.bundle_from_parts(model, changed, exported)


def test_ticker_buckets_that_differ_from_top_tickers_are_refused(tiny_parts) -> None:
    model, calibrator, exported = tiny_parts
    bad = _changed(exported, top_tickers=[*exported["top_tickers"], "DDD"])
    with pytest.raises(ValueError, match="ticker_bucket"):
        gen.bundle_from_parts(model, calibrator, bad)


def test_booster_feature_names_that_differ_from_feature_cols_are_refused(
    tiny_parts,
) -> None:
    model, calibrator, exported = tiny_parts
    bad = _changed(exported, feature_cols=exported["feature_cols"][::-1])
    with pytest.raises(ValueError, match="booster feature names"):
        gen.bundle_from_parts(model, calibrator, bad)


def _write_bundle_files(
    tmp_path, monkeypatch, tiny_parts, named: str = "silentboom", **joblib_changes
) -> None:
    """The joblib and JSON `_load_bundle` reads, in a folder it is pointed at."""
    model, calibrator, exported = tiny_parts
    trained = {
        "model": model,
        "calibrator": calibrator,
        "feature_cols": exported["feature_cols"],
        "top_tickers": exported["top_tickers"],
        **joblib_changes,
    }
    joblib.dump(trained, tmp_path / f"{named}_classifier.joblib")
    (tmp_path / f"{named}_classifier.json").write_text(json.dumps(exported))
    monkeypatch.setattr(gen, "DATA_DIR", tmp_path)


def test_load_bundle_reads_the_joblib_and_the_json(
    tmp_path, monkeypatch, tiny_parts
) -> None:
    _write_bundle_files(tmp_path, monkeypatch, tiny_parts)
    bundle = gen._load_bundle("silentboom")
    assert (bundle.alert_type, bundle.version) == ("silentboom", "v-tiny")
    assert bundle.feature_cols == tiny_parts[2]["feature_cols"]
    assert bundle.categorical_cols == ["cat_a"]


def test_load_bundle_refuses_a_joblib_and_json_that_differ_on_feature_cols(
    tmp_path, monkeypatch, tiny_parts
) -> None:
    cols = tiny_parts[2]["feature_cols"]
    _write_bundle_files(
        tmp_path, monkeypatch, tiny_parts, feature_cols=[*cols[1:], cols[0]]
    )
    with pytest.raises(ValueError, match="disagree on feature_cols"):
        gen._load_bundle("silentboom")


def test_load_bundle_refuses_a_json_for_another_alert_type(
    tmp_path, monkeypatch, tiny_parts
) -> None:
    # The files are read under the name asked for, so a swapped pair would
    # otherwise write one alert type's rows into the other's block.
    _write_bundle_files(tmp_path, monkeypatch, tiny_parts, named="lottery")
    with pytest.raises(ValueError, match="the JSON is for silentboom"):
        gen._load_bundle("lottery")


# ── main ────────────────────────────────────────────────────────────────────


def _block(alert_type: str) -> dict:
    return {
        "alert_type": alert_type,
        "bundle_version": "v-test",
        "n_rows": 0,
        "rows": [],
    }


def _stub_generation(monkeypatch, gaps_for: dict[str, list[str]]) -> list:
    """Replace the bundle load and the row generator. Returns each call's args."""
    calls: list = []

    def load(alert_type: str) -> SimpleNamespace:
        return SimpleNamespace(alert_type=alert_type)

    def one(bundle, null_groups, i):
        calls.append((bundle.alert_type, null_groups, i))
        at = bundle.alert_type
        return _block(at), gaps_for.get(at, [])

    monkeypatch.setattr(gen, "_load_bundle", load)
    monkeypatch.setattr(gen, "generate_one", one)
    return calls


def test_main_exits_0_and_writes_the_fixture_when_there_are_no_gaps(
    tmp_path, monkeypatch, capsys
) -> None:
    monkeypatch.setattr(gen, "FIXTURE_DIR", tmp_path)
    _stub_generation(monkeypatch, {})
    assert gen.main() == 0
    written = json.loads((tmp_path / "takeit_parity_fixture.json").read_text())
    assert set(written) == {"lottery", "silentboom"}
    assert "gap(s)" not in capsys.readouterr().err


def test_main_prints_only_what_a_cp1252_console_can_show(
    tmp_path, monkeypatch, capsys
) -> None:
    # Under `python -I` on Windows, stdout is cp1252. An arrow in the last print
    # raised UnicodeEncodeError after the fixture was written, so a good write
    # exited non-zero. The path is relative so that the run's own folder name,
    # which can hold any character, is not what this checks.
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(gen, "FIXTURE_DIR", Path("out"))
    _stub_generation(monkeypatch, {})
    assert gen.main() == 0
    out = capsys.readouterr().out
    assert "bundle_version=v-test" in out
    out.encode("cp1252")


def test_main_gives_each_alert_type_its_own_null_groups_and_seed(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(gen, "FIXTURE_DIR", tmp_path)
    calls = _stub_generation(monkeypatch, {})
    gen.main()
    assert calls == [
        ("lottery", gen.NULL_GROUPS["lottery"], 0),
        ("silentboom", gen.NULL_GROUPS["silentboom"], 1),
    ]


@pytest.mark.parametrize(
    "gap",
    [
        "silentboom: no row below",
        # A margin gap is a gap too, though it is not a coverage miss.
        "silentboom: 3 of 200082 rows checked (pool and fixture): the scorer's "
        "margin differs from XGBoost's" + _MARGIN_HINT,
    ],
    ids=["coverage", "margin"],
)
def test_main_still_writes_the_fixture_but_exits_1_on_a_gap(
    tmp_path, monkeypatch, capsys, gap: str
) -> None:
    monkeypatch.setattr(gen, "FIXTURE_DIR", tmp_path)
    _stub_generation(monkeypatch, {"silentboom": [gap]})
    assert gen.main() == 1
    assert (tmp_path / "takeit_parity_fixture.json").exists()
    err = capsys.readouterr().err
    assert "1 gap(s)" in err
    assert gap in err
    assert "lottery:" not in err
