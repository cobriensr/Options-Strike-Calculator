"""Phase 3b — produce the TS↔Python parity fixture from synthetic rows.

The TypeScript scorer (`api/_lib/takeit-score.ts`) must reproduce the Python
model's margin exactly on every fixture row, and its raw and calibrated
predictions to 1.2e-7 raw and 1e-5 calibrated
(`api/__tests__/takeit-score.parity.test.ts`). The rows are made up, so the
fixture holds no real alert. They are built to stress the scorer, not to look
like fires:

* the exact `feature_cols` of the bundle, every key present;
* the one-hot groups come from the bundle's `categorical_cols` plus
  `ticker_bucket`. A group has at most one active column, and some rows have
  none (what a NULL category gives, and what the live scorer sees). Each row
  has exactly one `ticker_bucket_*` column, since a row with none would be
  rebuilt as `OTHER`;
* missing values follow the correlated null groups of the old fixture
  (`NULL_GROUPS`), and silent-boom has nulls too, so every missing-value
  branch is scored;
* numeric values sit on and next to the model's split thresholds: the
  threshold itself, one float32 step each side, and float64 values that round
  to the threshold in float32 (a `<` against `<=` and a float32 rounding test);
* the rows are picked from a large scored pool so that `prob_raw` lands near
  an even spread of the isotonic knots, at both knot ends, inside the steep
  risers between the calibrator's plateaus, and outside the knot range (the
  clip region). A pool of random rows rarely reaches the ends, so a small
  search steers a row toward any target the pool misses.

Expected values come from the fitted model and calibrator (the joblib, in
`main`): `model.predict(output_margin=True)` for `expected_margin`,
`model.predict_proba`, then `calibrator.transform`. They never come from the
classifier JSON, which is what the TypeScript scorer reads. The exported
classifier dict supplies only `alert_type`, `version`, `feature_cols`,
`categorical_cols`, `top_tickers` and the knot positions. Seeded and
deterministic. The training parquet is not read.

The scorer computes in float32 the way XGBoost does, and `_ts_style_margin`,
`_ts_style_sigmoid` and `_ts_style_raw` are that recipe in numpy. The margin
matches XGBoost's exactly, unless the base score is one whose `logf` the C
runtime rounds a float32 step the other way (about 1 in 700). `generate_one`
checks it on every pool row and every row it writes, and reports a difference
as a gap, the first one in its list.

If many rows differ, that base score is the likely cause: the scorer's `logf`
and the C runtime's round it differently, so the base starts a float32 step
apart and every row that keeps that error differs. A row on a steep riser is
kept only where the scorer's `prob_raw` equals XGBoost's (`DRIFT_BOUND` below),
so a wrong margin can also leave riser coverage gaps, which print after the
margin gap. The fix is for `export_model.py` to write the margin-scale base into
the bundle, so that the scorer reads it and stops deriving it from `base_score`
with a `logf` of its own. That is a bundle format change: the exporter, the
bundle schema and the scorer change together. Do not loosen the margin check or
a parity tolerance to get past it.

A calibrator whose thresholds are not float32 is refused
(`bundle_from_parts`): scipy takes another path for it, which the scorer does
not follow.

One limit on which rows can be picked (`DRIFT_BOUND`): the margin is exact, but
XGBoost's raw probability uses the C runtime's `expf`, and the scorer's `exp` in
double, rounded to float32, differs from it on a small share of inputs (about
0.01% on Windows, 0.06% on glibc, measured 2026-12-26). Each such input is a
float32 step or two off in `prob_raw`. A calibrator riser is so steep that one
step turns into an error far over the calibrated tolerance. A row is therefore
kept only if it sits on a flat part of the calibrator, or if the scorer's
`prob_raw` equals XGBoost's exactly on it.

Needs the bundle in `ml/data/takeit/` (gitignored), run from the repo root.

The row builder takes any `Bundle`, so another model can use it. `main` loads the
two production bundles with `_load_bundle`. `bundle_from_parts` builds a `Bundle`
in memory from a fitted model, a fitted calibrator and the exported classifier
dict, and `generate_one(bundle, null_groups, seed_index)` gives its fixture block.

Output: ml/tests/fixtures/takeit_parity_fixture.json

Exit status: 0, or 1 when the written fixture lacks a row near either end knot,
a row on either side of the knot range, rows near at least half of the knots
that got a target, rows inside at least half of the risers that got a target, or
a row that sends a missing value left at a split, or one that sends it right
(`_coverage_gaps`), or when the scorer's margin differs from XGBoost's on any
row of the pool or the fixture (`generate_one`). The file is written either way;
the gaps print as WARNING lines and on stderr.

Decision per spec resolved-decisions item 5, superseded 2026-12-24 by synthetic
rows (docs/superpowers/specs/2026-12-23-remove-raw-uw-data-design.md, Phase 4).
The row rules are checked from the tracked file by
`api/__tests__/takeit-parity-fixture-shape.test.ts`.

CLI:
    ml/.venv/Scripts/python -m ml.src.takeit.generate_parity_fixture
"""

from __future__ import annotations

import json
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import joblib
import numpy as np
import pandas as pd

DATA_DIR = Path("ml/data/takeit")
FIXTURE_DIR = Path("ml/tests/fixtures")
ALERT_TYPES: Final = ("lottery", "silentboom")
SEED = 20260516

MIN_ROWS: Final = 50
POOL_SIZE: Final = 200_000
# Targets for prob_raw: knots evenly by index (both ends included), extra points
# evenly across the probability range (the high end has few knots), and risers
# (the steep steps between plateaus) evenly by index.
KNOT_TARGETS: Final = 50
VALUE_TARGETS: Final = 10
RISER_TARGETS: Final = 16
# Clip-region rows per side, as fractions of the end knot's distance from 0 or 1.
CLIP_FRACTIONS: Final = (0.9, 0.7, 0.5)
# A row is "near" a knot within this distance in prob_raw. Both end knots need
# a near row (`_coverage_gaps`); the other knots are reported.
NEAR_TOL: Final = 1e-3
# The search stops when a row lands within this of its target.
STEER_TOL: Final = 2e-4
STEER_ITERS: Final = 80
STEER_BATCH: Final = 200
# The most the scorer's prob_raw can differ from XGBoost's: two float32 steps at
# the top of [0.5, 1), 2 * 2**-24 = 1.19e-7, twice the 5.96e-8 measured. The
# margins are exactly equal, so what is left is `expf`: the C runtime's in
# XGBoost, a double exp rounded to float32 in the scorer. Where the calibrator's
# slope is steep that drift grows: a slope of 6000 turns it into 7e-4, against
# the parity test's 1e-5 calibrated tolerance. A row is kept only where
# `DRIFT_BOUND` of drift moves the calibrated value by at most `CAL_BUDGET`
# (half that tolerance), or where the scorer's prob_raw equals XGBoost's. A
# riser counts as steep above a slope of CAL_BUDGET / DRIFT_BOUND, about 42.
DRIFT_BOUND: Final = 1.2e-7
CAL_BUDGET: Final = 5e-6
# XGBoost's sigmoid clamps the input of `expf` at 88.7f, so that it stays finite.
_SIGMOID_INPUT_MAX: Final = np.float32(88.7)


@dataclass(frozen=True)
class NullGroup:
    """Columns that are null together, and how often (rate = share of rows)."""

    columns: tuple[str, ...]
    rate: float


# Derived once from the old fixture (which columns were null together in the
# 50-row sample, and how often), then fixed here so the generator needs no
# training data. The lottery strike-GEX columns are mostly null. Silent-boom's
# old fixture had no null: it takes the lottery groups whose columns it has,
# at the lottery rates.
NULL_GROUPS: Final[dict[str, tuple[NullGroup, ...]]] = {
    "lottery": (
        NullGroup(
            (
                "gex_strike_call_minus_put",
                "gex_strike_call_ask_minus_bid",
                "gex_strike_put_ask_minus_bid",
            ),
            0.98,
        ),
        NullGroup(("zero_dte_diff",), 0.44),
        NullGroup(("spy_etf_diff", "qqq_etf_diff"), 0.38),
        NullGroup(
            (
                "mkt_tide_ncp",
                "mkt_tide_npp",
                "spx_flow_diff",
                "spx_spot_gamma_oi",
                "spx_spot_gamma_vol",
                "spx_spot_charm_oi",
                "spx_spot_vanna_oi",
                "dealer_gamma_sign",
            ),
            0.36,
        ),
        NullGroup(("mkt_tide_diff", "mkt_tide_otm_diff"), 0.28),
        NullGroup(("burst_ratio_vs_prev", "entry_drop_pct_vs_prev"), 0.24),
    ),
    "silentboom": (
        NullGroup(("mkt_tide_diff", "mkt_tide_otm_diff"), 0.28),
        NullGroup(("zero_dte_diff",), 0.44),
        NullGroup(("spx_spot_gamma_oi", "dealer_gamma_sign"), 0.36),
    ),
}


@dataclass(frozen=True)
class Bundle:
    alert_type: str
    version: str
    model: Any
    calibrator: Any
    feature_cols: list[str]
    categorical_cols: list[str]
    knots: np.ndarray
    # The calibrator's segments between knots: ends, and slope (0 on a plateau).
    seg_left: np.ndarray
    seg_right: np.ndarray
    slopes: np.ndarray
    # What the trees hold: per feature, each split threshold with the cover
    # (hessian) that reaches it; the leaf value of every node; the base score.
    cover: dict[str, dict[float, float]]
    leaf_values: list[np.ndarray]
    base_score: float
    # The shape of each tree, for walking it as the scorer does (one array per
    # tree, one entry per node): the child nodes (-1 on a leaf), whether a
    # missing value goes left, the feature index a node splits on, and its
    # float32 threshold.
    left_children: list[np.ndarray]
    right_children: list[np.ndarray]
    default_left: list[np.ndarray]
    split_indices: list[np.ndarray]
    split_thresholds: list[np.ndarray]


@dataclass(frozen=True)
class _Trees:
    """What `_read_trees` takes from a booster; `Bundle` carries every field."""

    cover: dict[str, dict[float, float]]
    leaf_values: list[np.ndarray]
    base_score: float
    left_children: list[np.ndarray]
    right_children: list[np.ndarray]
    default_left: list[np.ndarray]
    split_indices: list[np.ndarray]
    split_thresholds: list[np.ndarray]


def _read_trees(model: Any, feature_cols: list[str]) -> _Trees:
    booster = model.get_booster()
    if list(booster.feature_names or []) != feature_cols:
        raise ValueError("booster feature names differ from feature_cols")
    dump = json.loads(booster.save_raw(raw_format="json"))
    trees = dump["learner"]["gradient_booster"]["model"]["trees"]
    cover: dict[str, dict[float, float]] = {}
    leaf_values: list[np.ndarray] = []
    left_children: list[np.ndarray] = []
    right_children: list[np.ndarray] = []
    default_left: list[np.ndarray] = []
    split_indices: list[np.ndarray] = []
    split_thresholds: list[np.ndarray] = []
    for tree in trees:
        # XGBoost keeps a leaf's value in `split_conditions`, as the scorer reads it.
        leaf_values.append(np.asarray(tree["split_conditions"], dtype=np.float64))
        left_children.append(np.asarray(tree["left_children"], dtype=np.int64))
        right_children.append(np.asarray(tree["right_children"], dtype=np.int64))
        default_left.append(np.asarray(tree["default_left"], dtype=bool))
        split_indices.append(np.asarray(tree["split_indices"], dtype=np.int64))
        split_thresholds.append(np.asarray(tree["split_conditions"], dtype=np.float32))
        for node, left in enumerate(tree["left_children"]):
            if left == -1:
                continue
            feature = feature_cols[tree["split_indices"][node]]
            threshold = float(np.float32(tree["split_conditions"][node]))
            by_threshold = cover.setdefault(feature, {})
            by_threshold[threshold] = (
                by_threshold.get(threshold, 0.0) + tree["sum_hessian"][node]
            )
    base_score = float(dump["learner"]["learner_model_param"]["base_score"].strip("[]"))
    return _Trees(
        cover=cover,
        leaf_values=leaf_values,
        base_score=base_score,
        left_children=left_children,
        right_children=right_children,
        default_left=default_left,
        split_indices=split_indices,
        split_thresholds=split_thresholds,
    )


def bundle_from_parts(model: Any, calibrator: Any, exported: dict) -> Bundle:
    """A `Bundle` from a fitted XGBClassifier, a fitted IsotonicRegression and
    the exported classifier dict (the shape `export_model.build_bundle` gives).

    Reads `alert_type`, `version`, `feature_cols`, `categorical_cols`,
    `top_tickers` and `isotonic.x_thresholds` from the dict. Refuses a calibrator
    whose thresholds are not float32 (one fitted on float64 input takes scipy's
    `np.interp` path, which the scorer does not follow), one whose knots differ
    from the dict's, `ticker_bucket_*` columns that do not match `top_tickers`,
    and a booster whose feature names differ from `feature_cols`.
    """
    alert_type = exported["alert_type"]
    feature_cols = list(exported["feature_cols"])
    for name in ("X_thresholds_", "y_thresholds_"):
        dtype = getattr(calibrator, name).dtype
        if dtype != np.float32:
            raise ValueError(
                f"{alert_type}: the calibrator's {name} is {dtype}, not float32 "
                "(the scorer follows scipy's float32 interpolation, not np.interp)"
            )
    knots = np.asarray(exported["isotonic"]["x_thresholds"], dtype=np.float64)
    # The shapes first: `np.allclose` raises numpy's own error for two lists of
    # different lengths, and broadcasts a one-element list against any length.
    if knots.shape != calibrator.X_thresholds_.shape or not np.allclose(
        knots, calibrator.X_thresholds_, rtol=1e-6, atol=0
    ):
        raise ValueError(f"{alert_type}: the calibrator and the JSON disagree on knots")
    buckets = {c for c in feature_cols if c.startswith("ticker_bucket_")}
    wanted = {f"ticker_bucket_{t}" for t in exported["top_tickers"]}
    if buckets != wanted | {"ticker_bucket_OTHER"}:
        raise ValueError(
            f"{alert_type}: ticker_bucket columns do not match top_tickers"
        )

    cal_x = np.asarray(calibrator.X_thresholds_, dtype=np.float64)
    cal_y = np.asarray(calibrator.y_thresholds_, dtype=np.float64)
    with np.errstate(divide="ignore"):
        slopes = np.diff(cal_y) / np.diff(cal_x)
    trees = _read_trees(model, feature_cols)
    return Bundle(
        alert_type=alert_type,
        version=exported["version"],
        model=model,
        calibrator=calibrator,
        feature_cols=feature_cols,
        categorical_cols=list(exported["categorical_cols"]),
        knots=knots,
        seg_left=cal_x[:-1],
        seg_right=cal_x[1:],
        slopes=slopes,
        cover=trees.cover,
        leaf_values=trees.leaf_values,
        base_score=trees.base_score,
        left_children=trees.left_children,
        right_children=trees.right_children,
        default_left=trees.default_left,
        split_indices=trees.split_indices,
        split_thresholds=trees.split_thresholds,
    )


def _load_bundle(alert_type: str) -> Bundle:
    trained = joblib.load(DATA_DIR / f"{alert_type}_classifier.joblib")
    with open(DATA_DIR / f"{alert_type}_classifier.json") as f:
        exported = json.load(f)
    if exported["alert_type"] != alert_type:
        raise ValueError(f"{alert_type}: the JSON is for {exported['alert_type']}")
    if exported["feature_cols"] != list(trained["feature_cols"]):
        raise ValueError(f"{alert_type}: joblib and JSON disagree on feature_cols")
    return bundle_from_parts(trained["model"], trained["calibrator"], exported)


def _one_hot_groups(bundle: Bundle) -> dict[str, list[str]]:
    groups: dict[str, list[str]] = {}
    for name in [*bundle.categorical_cols, "ticker_bucket"]:
        members = [c for c in bundle.feature_cols if c.startswith(f"{name}_")]
        if not members:
            raise ValueError(f"{bundle.alert_type}: no one-hot columns for {name}")
        groups[name] = members
    return groups


def _value_catalog(cover: dict[float, float]) -> tuple[np.ndarray, np.ndarray]:
    """Values worth testing for one feature, with sampling weights.

    A tree sends `value < threshold` left in float32. A whole-number feature
    (a count, a flag, a minute) gets `threshold - 1` and `threshold`, both real
    values. Any other feature gets the threshold, one float32 step each side,
    float64 values that round to the threshold in float32, and the midpoint of
    each gap between thresholds. Together they reach every region the trees can
    tell apart, so no wider range would reach a new leaf.
    """
    thresholds = np.array(sorted(cover), dtype=np.float32)
    weights = np.sqrt([cover[float(t)] for t in thresholds])
    whole = bool(
        np.all(thresholds == np.floor(thresholds))
        and np.all(np.abs(thresholds) < 2**23)
    )
    values: list[float] = []
    wts: list[float] = []
    for t, w in zip(thresholds, weights):
        if whole:
            values += [float(t) - 1.0, float(t)]
            wts += [w, w]
            continue
        values += [
            float(t),
            float(np.nextafter(t, np.float32(-np.inf))),
            float(np.nextafter(t, np.float32(np.inf))),
        ]
        wts += [w, w, w]
        for scale in (1 - 1e-9, 1 + 1e-9):
            near = float(t) * scale
            if np.float32(near) == t and near != float(t):
                values.append(near)
                wts.append(w)
    if not whole:
        for lo, hi, w_lo, w_hi in zip(
            thresholds[:-1], thresholds[1:], weights[:-1], weights[1:]
        ):
            values.append((float(lo) + float(hi)) / 2)
            wts.append((w_lo + w_hi) / 4)
    probs = np.array(wts) / np.sum(wts)
    return np.array(values), probs


class _Space:
    """The rows a bundle can be fed: how to draw one, and how to change one."""

    def __init__(
        self,
        bundle: Bundle,
        groups: dict[str, list[str]],
        null_groups: tuple[NullGroup, ...],
    ) -> None:
        cols = bundle.feature_cols
        index = {c: i for i, c in enumerate(cols)}
        self.n_features = len(cols)
        one_hot = {c for members in groups.values() for c in members}

        self.catalog: dict[int, tuple[np.ndarray, np.ndarray]] = {}
        # Columns the model never splits on take 0 or 1: any value scores the same.
        self.unused: list[int] = []
        for name in cols:
            if name in one_hot:
                continue
            if name in bundle.cover:
                self.catalog[index[name]] = _value_catalog(bundle.cover[name])
            else:
                self.unused.append(index[name])
        # (member column indexes, whether "no column active" is allowed)
        self.categorical = [
            ([index[c] for c in members], name != "ticker_bucket")
            for name, members in groups.items()
        ]
        self.null_groups = []
        for group in null_groups:
            for c in group.columns:
                if c not in index or c in one_hot:
                    raise ValueError(
                        f"null group column {c!r} is not a numeric feature"
                    )
            self.null_groups.append(([index[c] for c in group.columns], group.rate))
        self._slots = (
            [("numeric", c) for c in self.catalog]
            + [("categorical", i) for i in range(len(self.categorical))]
            + [("null", i) for i in range(len(self.null_groups))]
        )

    def _draw(self, col: int, rng: np.random.Generator) -> float:
        if col in self.catalog:
            values, probs = self.catalog[col]
            return float(rng.choice(values, p=probs))
        return float(rng.integers(0, 2))

    def sample(self, n: int, rng: np.random.Generator) -> np.ndarray:
        rows = np.zeros((n, self.n_features))
        for col, (values, probs) in self.catalog.items():
            rows[:, col] = rng.choice(values, size=n, p=probs)
        for col in self.unused:
            rows[:, col] = rng.integers(0, 2, size=n)
        for members, can_be_none in self.categorical:
            picks = rng.integers(-1 if can_be_none else 0, len(members), size=n)
            active = np.flatnonzero(picks >= 0)
            rows[active, np.asarray(members)[picks[active]]] = 1.0
        for cols, rate in self.null_groups:
            is_null = rng.random(n) < rate
            rows[np.ix_(is_null, cols)] = np.nan
        return rows

    def mutate(self, row: np.ndarray, rng: np.random.Generator) -> np.ndarray:
        """Change one to three slots of a row, keeping every group rule."""
        out = row.copy()
        for _ in range(int(rng.integers(1, 4))):
            kind, which = self._slots[int(rng.integers(0, len(self._slots)))]
            if kind == "numeric":
                if not np.isnan(out[which]):
                    out[which] = self._draw(which, rng)
            elif kind == "categorical":
                members, can_be_none = self.categorical[which]
                pick = int(rng.integers(-1 if can_be_none else 0, len(members)))
                out[members] = 0.0
                if pick >= 0:
                    out[members[pick]] = 1.0
            else:
                cols, _ = self.null_groups[which]
                if np.isnan(out[cols[0]]):
                    for c in cols:
                        out[c] = self._draw(c, rng)
                else:
                    out[cols] = np.nan
        return out


def _steady(bundle: Bundle, probs: np.ndarray) -> np.ndarray:
    """True where DRIFT_BOUND of prob_raw drift cannot reach a steep segment."""
    probs = np.asarray(probs, dtype=np.float64)
    steep = bundle.slopes * DRIFT_BOUND > CAL_BUDGET
    left, right = bundle.seg_left[steep], bundle.seg_right[steep]
    if len(right) == 0:
        return np.ones(len(probs), dtype=bool)
    first = np.searchsorted(right, probs - DRIFT_BOUND, side="left")
    reachable = first < len(right)
    return ~(
        reachable & (left[np.minimum(first, len(left) - 1)] <= probs + DRIFT_BOUND)
    )


def _xgb_margin(bundle: Bundle, frame: pd.DataFrame) -> np.ndarray:
    """XGBoost's own margin for each row, float32: `predict(output_margin=True)`."""
    margin = bundle.model.predict(frame, output_margin=True)
    return np.asarray(margin, dtype=np.float32)


def _ts_style_margin(bundle: Bundle, frame: pd.DataFrame) -> np.ndarray:
    """The margin as `predictTakeitMargin` computes it, in float32.

    The base is XGBoost's `-logf(1 / p - 1)` with `p` the base score rounded to
    float32: the float32 operations in float32 and the `logf` in double, rounded
    once. The sum starts from the base and adds one tree's leaf at a time in
    tree order, each leaf rounded to float32 first and each sum rounded. Float32
    addition is not associative, so another order, or float64 leaves, gives a
    different float32 on many rows.
    """
    leaves = bundle.model.apply(frame).astype(np.int64)
    one = np.float32(1)
    base = -np.float32(math.log(one / np.float32(bundle.base_score) - one))
    margin = np.full(len(frame), base, dtype=np.float32)
    for tree, values in enumerate(bundle.leaf_values):
        margin += values[leaves[:, tree]].astype(np.float32)
    return margin


def _ts_style_sigmoid(margin: np.ndarray) -> np.ndarray:
    """XGBoost's sigmoid on float32 margins: `1 / (expf(min(-m, 88.7f)) + 1)`.

    `expf` is `math.exp` rounded to float32, as the scorer does it: numpy's own
    float32 `exp` matches XGBoost on far fewer rows. XGBoost's `+ 1e-16f` is left
    out: added to a float32 at or above 1 it always rounds away. The clamp is why
    a margin at or below about -88.7 gives the float32 subnormal 3.0066e-39, not 0.
    """
    x = np.minimum(-np.asarray(margin, dtype=np.float32), _SIGMOID_INPUT_MAX)
    e = np.array([math.exp(v) for v in x.tolist()], dtype=np.float32)
    return np.float32(1) / (e + np.float32(1))


def _ts_style_raw(bundle: Bundle, frame: pd.DataFrame) -> np.ndarray:
    """prob_raw as `predictTakeitScore` computes it: the float32 margin, then the
    float32 sigmoid."""
    return _ts_style_sigmoid(_ts_style_margin(bundle, frame))


def _score(bundle: Bundle, rows: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Each row's prob_raw, and whether the row may go in the fixture (DRIFT_BOUND)."""
    frame = pd.DataFrame(rows, columns=bundle.feature_cols)
    raw = bundle.model.predict_proba(frame)[:, 1]
    agree = _ts_style_raw(bundle, frame) == raw
    return raw.astype(np.float64), _steady(bundle, raw) | agree


def _steer(
    bundle: Bundle,
    space: _Space,
    start: np.ndarray,
    target: float,
    rng: np.random.Generator,
) -> tuple[np.ndarray, float, bool]:
    """Mutate a row toward a `prob_raw` target and keep the closest usable one.

    Stops within STEER_TOL of the target, or after STEER_ITERS rounds of
    STEER_BATCH mutations. A row that fails DRIFT_BOUND ranks after every usable
    one. Returns the row, its prob_raw and whether it is usable.
    """

    def cost(probs: np.ndarray, usable: np.ndarray) -> np.ndarray:
        return np.abs(probs - target) + np.where(usable, 0.0, 1.0)

    best = start
    probs, usable = _score(bundle, start[None, :])
    best_p, best_ok = float(probs[0]), bool(usable[0])
    best_cost = float(cost(probs, usable)[0])
    for _ in range(STEER_ITERS):
        if best_cost <= STEER_TOL:
            break
        batch = np.stack([space.mutate(best, rng) for _ in range(STEER_BATCH)])
        probs, usable = _score(bundle, batch)
        costs = cost(probs, usable)
        j = int(np.argmin(costs))
        if costs[j] < best_cost:
            best, best_p = batch[j], float(probs[j])
            best_ok, best_cost = bool(usable[j]), float(costs[j])
    return best, best_p, best_ok


class _Pool:
    """Candidate rows with their prob_raw. Only usable, untaken rows can be picked.

    The sampled rows sit in one array. Steered rows go in a side list and are
    joined to it once, by `matrix`, so that adding one does not copy the pool.
    """

    def __init__(self, bundle: Bundle, rows: np.ndarray) -> None:
        self._sampled = rows
        self._steered: list[np.ndarray] = []
        self._matrix: np.ndarray | None = rows
        self.probs, self.usable = _score(bundle, rows)
        self.taken = np.zeros(len(rows), dtype=bool)
        self.picks: list[int] = []

    def row(self, i: int) -> np.ndarray:
        n = len(self._sampled)
        return self._sampled[i] if i < n else self._steered[i - n]

    def matrix(self) -> np.ndarray:
        """Every pool row, sampled then steered, in index order."""
        if self._matrix is None:
            self._matrix = np.vstack([self._sampled, *self._steered])
        return self._matrix

    def free(self) -> np.ndarray:
        return self.usable & ~self.taken

    def nearest(self, target: float) -> int:
        gap = np.where(self.free(), np.abs(self.probs - target), np.inf)
        return int(np.argmin(gap))

    def add(self, row: np.ndarray, p: float, usable: bool, fallback: int) -> int:
        """Add a steered row. Returns its index, or `fallback` if it is not usable."""
        repeat = any(
            np.array_equal(self.row(k), row, equal_nan=True) for k in self.picks
        )
        if not usable or repeat:
            return fallback
        self._steered.append(row)
        self._matrix = None
        self.probs = np.append(self.probs, p)
        self.usable = np.append(self.usable, True)
        self.taken = np.append(self.taken, False)
        return len(self.probs) - 1

    def take(self, i: int) -> None:
        self.taken[i] = True
        self.picks.append(i)


def _evenly(items: list, count: int) -> list:
    if len(items) <= count:
        return items
    return [
        items[i]
        for i in np.unique(np.linspace(0, len(items) - 1, count).round().astype(int))
    ]


def _targets(knots: np.ndarray) -> list[float]:
    """prob_raw targets: an even spread of knots, then points across the range."""
    by_value = np.linspace(knots[0], knots[-1], VALUE_TARGETS + 2)[1:-1]
    return [float(k) for k in _evenly(list(knots), KNOT_TARGETS)] + [
        float(v) for v in by_value
    ]


def _clip_targets(knots: np.ndarray) -> list[float]:
    below = [float(knots[0] * f) for f in CLIP_FRACTIONS]
    above = [float(1 - (1 - knots[-1]) * f) for f in CLIP_FRACTIONS]
    return below + above


def _riser_picks(bundle: Bundle, pool: _Pool) -> list[int]:
    """One usable pool row inside each of RISER_TARGETS risers, spread evenly.

    A riser is a segment with a positive slope. Only the risers that have a
    usable row inside are candidates, since a row there is rare.
    """
    found = []
    for left, right in zip(
        bundle.seg_left[bundle.slopes > 0], bundle.seg_right[bundle.slopes > 0]
    ):
        inside = np.flatnonzero(
            pool.free() & (pool.probs > left) & (pool.probs < right)
        )
        if len(inside):
            middle = (left + right) / 2
            found.append(int(inside[np.argmin(np.abs(pool.probs[inside] - middle))]))
    return _evenly(found, RISER_TARGETS)


def _requirements(rows: np.ndarray, space: _Space) -> list[np.ndarray]:
    """Row masks that the picked rows must each include at least one of."""
    masks: list[np.ndarray] = []
    for members, can_be_none in space.categorical:
        masks += [rows[:, c] == 1.0 for c in members]
        if can_be_none:
            masks.append(np.all(rows[:, members] == 0.0, axis=1))
    for cols, _ in space.null_groups:
        masks += [np.isnan(rows[:, cols[0]]), ~np.isnan(rows[:, cols[0]])]
    return masks


def _select(
    bundle: Bundle,
    space: _Space,
    rows: np.ndarray,
    rng: np.random.Generator,
) -> np.ndarray:
    """Pick the rows to keep from the pool, steering toward targets it misses.

    First one row per target: an even spread of knots, extra points across the
    probability range, and a few rows past each end of the knots. Then rows
    inside the calibrator's risers. Then any row needed so every one-hot column
    is active somewhere, every group has an all-zero row, and every null group
    is both null and present somewhere.
    """
    pool = _Pool(bundle, rows)
    for target in _targets(bundle.knots) + _clip_targets(bundle.knots):
        i = pool.nearest(target)
        if abs(pool.probs[i] - target) > STEER_TOL:
            row, p, usable = _steer(bundle, space, pool.row(i), target, rng)
            if abs(p - target) < abs(pool.probs[i] - target):
                i = pool.add(row, p, usable, i)
        pool.take(i)
    for i in _riser_picks(bundle, pool):
        pool.take(i)

    for mask in _requirements(pool.matrix(), space):
        if mask[pool.picks].any():
            continue
        free = np.flatnonzero(mask & pool.free())
        if len(free) == 0:
            raise ValueError(f"{bundle.alert_type}: no pool row meets a requirement")
        pool.take(int(rng.choice(free)))
    while len(pool.picks) < MIN_ROWS:
        pool.take(int(rng.choice(np.flatnonzero(pool.free()))))
    return pool.matrix()[pool.picks]


def _coerce(value: float) -> float | None:
    return None if not np.isfinite(value) else float(value)


def _walk_tree(
    bundle: Bundle, tree: int, rows: np.ndarray
) -> tuple[np.ndarray, int, int]:
    """Walk every row down one tree as `walkTree` in the TypeScript scorer does.

    A row goes left when float32(value) < float32(threshold), and a NaN follows
    the node's `default_left`. Returns the leaf node each row reaches, then how
    often a missing value went left and right: every (row, node) pair where the
    row reaches a node whose split feature is NaN in that row counts once, on the
    side the row goes.
    """
    values = rows.astype(np.float32)
    left, right = bundle.left_children[tree], bundle.right_children[tree]
    default_left = bundle.default_left[tree]
    feature, threshold = bundle.split_indices[tree], bundle.split_thresholds[tree]
    at = np.zeros(len(values), dtype=np.int64)
    sent_left = sent_right = 0
    walking = np.flatnonzero(left[at] != -1)
    while len(walking):
        node = at[walking]
        value = values[walking, feature[node]]
        missing = np.isnan(value)
        go_left = np.where(missing, default_left[node], value < threshold[node])
        sent_left += int((missing & go_left).sum())
        sent_right += int((missing & ~go_left).sum())
        at[walking] = np.where(go_left, left[node], right[node])
        walking = walking[left[at[walking]] != -1]
    return at, sent_left, sent_right


def _missing_value_routes(bundle: Bundle, rows: np.ndarray) -> tuple[int, int]:
    """How often a missing value goes left, and right, at a split a row reaches.

    Every row walks every tree (`_walk_tree`), and the counts add up.
    """
    sent_left = sent_right = 0
    for tree in range(len(bundle.left_children)):
        _, went_left, went_right = _walk_tree(bundle, tree, rows)
        sent_left += went_left
        sent_right += went_right
    return sent_left, sent_right


def _coverage(bundle: Bundle, raw: np.ndarray, rows: np.ndarray) -> dict[str, int]:
    """Coverage counts for the picked rows.

    `raw` is each row's prob_raw and `rows` the picked feature matrix, NaN where
    a value is missing.
    """
    knots = bundle.knots.astype(np.float32)
    raw = raw.astype(np.float32)
    risers = bundle.slopes > 0
    in_riser = [
        bool(((raw > lo) & (raw < hi)).any())
        for lo, hi in zip(bundle.seg_left[risers], bundle.seg_right[risers])
    ]
    near = [bool(np.abs(raw - k).min() <= NEAR_TOL) for k in knots]
    missing_left, missing_right = _missing_value_routes(bundle, rows)
    return {
        "knots": len(knots),
        "knots_near": sum(near),
        "first_knot_near": int(near[0]),
        "last_knot_near": int(near[-1]),
        "risers": int(risers.sum()),
        "risers_hit": sum(in_riser),
        "clip_below": int((raw < knots[0]).sum()),
        "clip_above": int((raw > knots[-1]).sum()),
        "missing_left": missing_left,
        "missing_right": missing_right,
    }


def _coverage_gaps(stats: dict[str, int]) -> list[str]:
    """What the fixture lacks of the coverage no test can check.

    These need the bundle, so only the generator sees them. Each is a hard
    miss, not a thin spot. This module's `main` writes the fixture anyway,
    prints the gaps and exits 1; `generate_ci_parity_model.main` also exits 1
    but writes neither of its files.
    """
    gaps = []
    if not stats["first_knot_near"]:
        gaps.append(f"no row within {NEAR_TOL} of the first knot")
    if not stats["last_knot_near"]:
        gaps.append(f"no row within {NEAR_TOL} of the last knot")
    # KNOT_TARGETS knots get a target, so fewer than half of them near a row
    # means the spread did not work.
    if stats["knots_near"] < min(KNOT_TARGETS, stats["knots"]) // 2:
        gaps.append(
            f"only {stats['knots_near']} of {stats['knots']} knots have a row "
            f"within {NEAR_TOL}"
        )
    if stats["clip_below"] == 0:
        gaps.append("no row below the first knot")
    if stats["clip_above"] == 0:
        gaps.append("no row above the last knot")
    if stats["risers_hit"] < min(RISER_TARGETS, stats["risers"]) // 2:
        gaps.append(
            f"only {stats['risers_hit']} of {stats['risers']} risers have a row"
        )
    # A scorer that always sends a missing value one way would pass otherwise.
    if stats["missing_left"] == 0:
        gaps.append("no row sends a missing value left at a split")
    if stats["missing_right"] == 0:
        gaps.append("no row sends a missing value right at a split")
    return gaps


def _check_margins(
    bundle: Bundle, pool: np.ndarray, chosen: np.ndarray
) -> tuple[np.ndarray, int]:
    """XGBoost's margin for each picked row, and how many rows the scorer's differs on.

    One XGBoost call covers the whole pool and the picked rows, so a row the
    search never picked still counts. The picked rows' margins are the tail.
    """
    rows = np.vstack([pool, chosen])
    frame = pd.DataFrame(rows, columns=bundle.feature_cols)
    theirs = _xgb_margin(bundle, frame)
    differing = int((_ts_style_margin(bundle, frame) != theirs).sum())
    return theirs[len(pool) :], differing


def generate_one(
    bundle: Bundle,
    null_groups: tuple[NullGroup, ...],
    seed_index: int,
    pool_size: int = POOL_SIZE,
) -> tuple[dict, list[str]]:
    """One bundle's fixture block and the gaps it has.

    `null_groups` says which numeric columns are missing together, and how often.
    `seed_index` seeds the draw: the same bundle and arguments give the same rows.
    A gap is a coverage miss (`_coverage_gaps`), or rows where the scorer's margin
    differs from XGBoost's, over the pool and the rows written.
    """
    alert_type = bundle.alert_type
    groups = _one_hot_groups(bundle)
    rng = np.random.default_rng([SEED, seed_index])
    space = _Space(bundle, groups, null_groups)
    pool = space.sample(pool_size, rng)
    chosen = _select(bundle, space, pool, rng)

    # The expected values: the trained model, then the trained calibrator.
    X = pd.DataFrame(chosen, columns=bundle.feature_cols)
    raw = bundle.model.predict_proba(X)[:, 1]
    cal = bundle.calibrator.transform(raw)
    margin, margin_misses = _check_margins(bundle, pool, chosen)

    order = np.argsort(raw, kind="stable")
    rows = [
        {
            "features": {
                col: _coerce(chosen[i, j]) for j, col in enumerate(bundle.feature_cols)
            },
            "expected_margin": float(margin[i]),
            "expected_prob_raw": float(raw[i]),
            "expected_prob_calibrated": float(cal[i]),
        }
        for i in order
    ]
    stats = _coverage(bundle, raw, chosen)
    checked = len(pool) + len(chosen)
    print(
        f"[parity-fixture] {alert_type}: {len(rows)} rows, knots with a row within "
        f"{NEAR_TOL}: {stats['knots_near']}/{stats['knots']}, risers with a row "
        f"inside: {stats['risers_hit']}/{stats['risers']}, clip rows below/above "
        f"the knots: {stats['clip_below']}/{stats['clip_above']}, missing values "
        f"sent left/right: {stats['missing_left']}/{stats['missing_right']}, "
        f"scorer margin differs from XGBoost's on {margin_misses}/{checked} rows"
    )
    gaps = _coverage_gaps(stats)
    if margin_misses:
        # First: a base score rounded the other way moves many margins, and
        # `_score`'s `agree` rule keeps a row on a steep riser only where the
        # emulated raw probability equals XGBoost's (a row off every steep riser
        # is kept either way), so the coverage gaps that follow can be a symptom
        # of it.
        gaps.insert(
            0,
            f"{margin_misses} of {checked} rows checked (pool and fixture): "
            "the scorer's margin differs from XGBoost's; if many rows "
            "differ, the base score's logf rounding is the likely cause (see "
            "this module's docstring)",
        )
    for gap in gaps:
        print(f"[parity-fixture] WARNING {alert_type}: {gap}")
    block = {
        "alert_type": alert_type,
        "bundle_version": bundle.version,
        "n_rows": len(rows),
        "rows": rows,
    }
    return block, [f"{alert_type}: {gap}" for gap in gaps]


def main() -> int:
    """Write the fixture. Returns 1 if it has a gap (coverage, or margin), else 0.

    A gap still writes the fixture, so the file can be looked at, but the exit
    status stops a script or a person from committing it unread.
    """
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    results = {
        at: generate_one(_load_bundle(at), NULL_GROUPS[at], i)
        for i, at in enumerate(ALERT_TYPES)
    }
    out = {at: block for at, (block, _) in results.items()}
    fixture_path = FIXTURE_DIR / "takeit_parity_fixture.json"
    # LF on every platform, as .gitattributes stores *.json.
    with open(fixture_path, "w", newline="\n") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    for at, payload in out.items():
        print(
            f"[parity-fixture] {at}: n={payload['n_rows']} rows, "
            f"bundle_version={payload['bundle_version']} -> {fixture_path}"
        )
    gaps = [gap for _, found in results.values() for gap in found]
    if gaps:
        print(
            f"[parity-fixture] {len(gaps)} gap(s), fixture written anyway: "
            + "; ".join(gaps),
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
