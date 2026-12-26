/**
 * Take-It score — pure-TypeScript XGBoost prediction + isotonic calibration.
 *
 * Spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
 *
 * The bundle JSON is produced by `ml/src/takeit/export_model.py` and contains:
 *   - learner.learner_model_param.base_score (probability, turned into a
 *     margin the way XGBoost does before the tree outputs are added).
 *   - learner.gradient_booster.model.trees[] — for each tree:
 *       left_children, right_children (-1, -1 means leaf)
 *       split_indices (feature index at a split node)
 *       split_conditions (threshold at a split node; the leaf value at a leaf)
 *       default_left (NaN routing, 1 = left, 0 = right)
 *       base_weights (not read here. It equals the leaf value at leaves hist
 *         or approx creates by splitting, which is every leaf in today's
 *         bundles, but not at any tree_method='exact' leaf or at the lone
 *         leaf of a tree that never split, whatever gamma is)
 *   - isotonic.x_thresholds, isotonic.y_thresholds (piecewise-linear knots)
 *
 * Prediction, in float32 the way XGBoost and sklearn compute it. Every step
 * is a double operation rounded with Math.fround, which for + - * / gives the
 * float32 result exactly:
 *   margin = base + Σ fround(tree.predict(features)), starting from the
 *     base and adding one tree at a time in tree order, rounding each sum.
 *     base = -logf(1 / p - 1) with p = fround(base_score) (XGBoost's
 *     ProbToMargin), the logf done in double and rounded once.
 *   prob_raw = 1 / (expf(min(-margin, 88.7f)) + 1), XGBoost's sigmoid.
 *   prob_calibrated = sklearn's isotonic transform of prob_raw: clip to the
 *     first and last knot, then scipy interp1d's linear step.
 * The margin matches XGBoost's predict(output_margin=True) bit for bit on
 * every model checked: every fixture row's expected_margin in
 * ml/tests/fixtures/ is XGBoost's own, and the margin cases in
 * api/__tests__/takeit-score.test.ts were checked against XGBoost 3.4.1. A base
 * score whose logf XGBoost's runtime rounds differently starts the sum one
 * float32 step of the base off: about 6e-8 for a base between 0.5 and 1 in
 * size, less for a smaller one, more for a larger. The float32 sum can carry
 * that error on, at up to a step or two of the largest partial sum (a rounding
 * tie can send the two sums in opposite directions), which on a margin that
 * ends near zero is many steps of the margin. Each 6e-8 of margin error moves
 * prob_raw by a float32 step or two (dp/dm = p(1 - p) is at most 0.25, and the
 * sigmoid's own float32 roundings add a step). The raw probability can also
 * differ from predict_proba by a float32 step or two with the margin exact,
 * because XGBoost calls the C runtime's expf and Math.exp, rounded to float32,
 * does not match it on a small share of inputs.
 *
 * The parity test in api/__tests__/takeit-score.parity.test.ts gates this:
 * on the fixture's synthetic rows every TS prediction must match the Python
 * one, the margin exactly (no tolerance), the raw probability within
 * PARITY_TOLERANCE_RAW and the calibrated one within PARITY_TOLERANCE_CAL
 * (both defined in that file). Any divergence fails the parity run. CI runs it
 * on a small made-up model committed to git
 * (ml/tests/fixtures/takeit_ci_model.json); the run against the real bundles
 * needs the gitignored ml/data/takeit/ and stays local.
 */

import { BundleSchemaError, validateBundle } from './takeit-bundle-schema.js';

const SUPPORTED_XGB_JSON_SCHEMAS: ReadonlySet<string> = new Set(['2.1']);

const LEAF_SENTINEL = -1;

/* ────────────────────────── Bundle types ────────────────────────── */

export interface XGBTree {
  left_children: number[];
  right_children: number[];
  split_indices: number[];
  split_conditions: number[];
  default_left: number[];
  base_weights: number[];
  split_type?: number[];
}

export interface IsotonicSpline {
  x_thresholds: number[];
  y_thresholds: number[];
  out_of_bounds?: 'clip' | 'nan';
}

export interface TakeitBundle {
  version: string;
  alert_type: 'lottery' | 'silentboom';
  trained_on_date: string;
  win_label_threshold_pct: number;
  xgb_json_schema: string;
  feature_cols: string[];
  top_tickers: string[];
  categorical_cols: string[];
  feature_derivation_constants: Record<string, number>;
  xgb_model: {
    learner: {
      learner_model_param: {
        base_score: string;
        num_feature?: string;
      };
      gradient_booster: {
        model: {
          trees: XGBTree[];
          gbtree_model_param?: { num_trees: string };
        };
      };
    };
  };
  isotonic: IsotonicSpline;
  metrics_snapshot?: Record<string, unknown>;
}

export interface ScoreResult {
  prob_raw: number;
  prob_calibrated: number;
}

/**
 * Minimum calibrated TAKE-IT probability that exempts a direction-gated
 * Silent Boom alert from the tier3 override. Set at 0.70 — the empirical
 * crossover where gated fires perform as well as ungated peers (mean trail
 * +0.4% vs −4.5%) per the gate-fix design doc:
 *   docs/superpowers/specs/2026-05-27-takeit-conditioned-gate-fix-design.md
 * Below this threshold the gate continues to correctly suppress losers.
 */
export const TAKEIT_GATE_EXEMPT_MIN_PROB = 0.7;

/* ───────────────────── Bundle integrity checks ──────────────────── */

// The class is defined in takeit-bundle-schema.ts; it is re-exported here so
// every importer of this file sees the same class for instanceof checks.
export { BundleSchemaError };

/**
 * Throws BundleSchemaError if the bundle fails the Zod schema, its XGBoost
 * JSON schema isn't in our supported set, or its isotonic spline isn't in
 * 'clip' mode. Phase 3 spec resolved decision #6: silent miscompute is worse
 * than visibly stuck — fail closed and alert.
 */
export function assertBundleCompat(bundle: TakeitBundle): void {
  validateBundle(bundle);
  if (!SUPPORTED_XGB_JSON_SCHEMAS.has(bundle.xgb_json_schema)) {
    throw new BundleSchemaError(
      `unsupported xgb_json_schema=${bundle.xgb_json_schema} (supported: ${[...SUPPORTED_XGB_JSON_SCHEMAS].join(',')})`,
    );
  }
  // applyIsotonic only clips. sklearn's default is 'nan', so an absent value
  // is refused too; export_model.py always writes it.
  const outOfBounds = bundle.isotonic.out_of_bounds;
  if (outOfBounds !== 'clip') {
    throw new BundleSchemaError(
      `unsupported isotonic.out_of_bounds=${String(outOfBounds)} (supported: clip)`,
    );
  }
}

/* ────────────────────────── Math helpers ────────────────────────── */

// XGBoost's sigmoid clamps its input at 88.7f (just under ln of the float32
// maximum) so expf stays finite.
const SIGMOID_INPUT_MAX = Math.fround(88.7);

/**
 * XGBoost's sigmoid on a float32 margin: 1 / (expf(min(-x, 88.7f)) + 1). Its
 * `+ 1e-16f` is left out: added to a float32 at or above 1 it always rounds
 * away. The clamp is why every margin at or below about -88.7 gives the
 * float32 subnormal 3.006635794144578e-39 instead of 0.
 */
function float32Sigmoid(margin: number): number {
  const e = Math.fround(Math.exp(Math.min(-margin, SIGMOID_INPUT_MAX)));
  return Math.fround(1 / Math.fround(e + 1));
}

/**
 * The margin XGBoost starts a binary:logistic model from: the base_score
 * probability p as -logf(1.0f / p - 1.0f), with the float32 operations done as
 * double operations rounded with Math.fround and the logf done in double and
 * rounded once. A base_score that float32 rounds to 0 or 1, or whose logit is
 * not finite, is refused: base_score is fitted from class balance, so no real
 * export hits either.
 */
function baseMargin(p: number): number {
  const p32 = Math.fround(p);
  if (p32 <= 0 || p32 >= 1) {
    throw new BundleSchemaError(`base_score ${p} out of (0, 1)`);
  }
  const base = -Math.fround(Math.log(Math.fround(Math.fround(1 / p32) - 1)));
  if (!Number.isFinite(base)) {
    throw new BundleSchemaError(`base_score ${p} gives no finite logit`);
  }
  return base;
}

/**
 * Parses the base_score string. XGBoost emits it as a JSON string wrapped in
 * square brackets, e.g. `"[6.012309E-1]"`. The value is a probability for
 * binary:logistic.
 */
export function parseBaseScore(rawBaseScore: string): number {
  const cleaned = rawBaseScore.trim().replace(/^\[|\]$/g, '');
  const v = Number(cleaned);
  if (!Number.isFinite(v)) {
    throw new BundleSchemaError(`base_score not finite: ${rawBaseScore}`);
  }
  return v;
}

/* ──────────────────────── Tree traversal ────────────────────────── */

/**
 * Walk one XGBoost tree to its leaf and return the leaf value.
 *
 * Direction rule (matches XGBoost C++ src/tree/tree_model.cc):
 *   if feature_value is missing (not a number, or NaN): follow default_left[node]
 *   else if feature_value < split_conditions[node]: go left
 *   else: go right
 *
 * Float32 quantization: XGBoost stores split thresholds as float32 and
 * truncates feature values to float32 before comparison (DMatrix is float32).
 * For features with magnitude >~1e7 (e.g. mkt_tide_diff at -2e8), the float32
 * mantissa loses enough precision that a strict `<` comparison in float64
 * can flip relative to XGBoost's float32 comparison. We apply Math.fround()
 * (single-precision round) to both operands so we land on the same branch.
 * Verified against XGBoost's predict(pred_leaf=True) — 0/300 tree mismatches
 * after the cast vs 4/300 without it on rows with large-magnitude features.
 */
export function walkTree(
  tree: XGBTree,
  features: ReadonlyArray<number | null>,
): number {
  let node = 0;
  // Hard cap iterations to defeat malformed trees.
  for (let depth = 0; depth < 1024; depth++) {
    const left = tree.left_children[node]!;
    const right = tree.right_children[node]!;
    if (left === LEAF_SENTINEL && right === LEAF_SENTINEL) {
      // XGBoost keeps the leaf value in split_conditions. base_weights is not
      // always the leaf value: tree_method='exact', and any tree that never
      // splits, store it before the learning rate, e.g. 20x the leaf value
      // at eta 0.05.
      return tree.split_conditions[node]!;
    }
    // Categorical splits encode `split_conditions` as a bitset, not a numeric
    // threshold; current bundles have split_type all-0 (numeric only). Fail
    // closed if a future retrain ever enables categorical splits — silent
    // miscompute is worse than a visible refusal.
    const splitTypeAtNode = tree.split_type?.[node];
    if (splitTypeAtNode !== undefined && splitTypeAtNode !== 0) {
      throw new BundleSchemaError(
        `categorical split at node ${node} (split_type=${splitTypeAtNode}) is not supported`,
      );
    }
    const featureIdx = tree.split_indices[node]!;
    const value = features[featureIdx];
    const threshold = tree.split_conditions[node]!;
    let goLeft: boolean;
    // Anything but a non-NaN number is missing: null, undefined (vector too
    // short), NaN, and any non-number from untyped JSON. Never coerce: '5'
    // is not 5 and true is not 1.
    if (typeof value !== 'number' || Number.isNaN(value)) {
      goLeft = tree.default_left[node] === 1;
    } else {
      // Match XGBoost's float32-truncated comparison.
      goLeft = Math.fround(value) < Math.fround(threshold);
    }
    node = goLeft ? left : right;
  }
  throw new Error(
    `walkTree exceeded depth cap; tree id=${(tree as { id?: number }).id ?? 'unknown'}`,
  );
}

/**
 * The tree sum (margin) for one feature vector, computed the way XGBoost's
 * predict(output_margin=True) does: the base first, then each tree's leaf in
 * tree order, with every leaf and every running sum rounded to float32.
 * XGBoost adds in that order and float32 addition is not associative, so a
 * different order, or float64 leaves, lands on a different float32 on many
 * rows. The result matches XGBoost's bit for bit on every model checked; a
 * base score whose logf XGBoost's runtime rounds differently starts the sum
 * one float32 step of the base off (about 6e-8 for a base between 0.5 and 1 in
 * size), and the sum can carry that on (see the file header).
 *
 * `features` is in `bundle.feature_cols` order. Missing or NaN entries are
 * routed via each tree's default_left bit.
 */
export function predictTakeitMargin(
  bundle: TakeitBundle,
  features: ReadonlyArray<number | null>,
): number {
  if (features.length !== bundle.feature_cols.length) {
    throw new Error(
      `feature vector length ${features.length} != bundle.feature_cols.length ${bundle.feature_cols.length}`,
    );
  }
  const baseProb = parseBaseScore(
    bundle.xgb_model.learner.learner_model_param.base_score,
  );
  let margin = baseMargin(baseProb);
  const trees = bundle.xgb_model.learner.gradient_booster.model.trees;
  for (const tree of trees) {
    margin = Math.fround(margin + Math.fround(walkTree(tree, features)));
  }
  // A NaN or infinite margin means a malformed tree (e.g. a missing leaf
  // value) or an overflowing sum. Neither can come from a real export (leaf
  // magnitudes are ~0.1); throw rather than return a NaN or saturated
  // probability.
  if (!Number.isFinite(margin)) {
    throw new BundleSchemaError(`logit not finite: ${margin}`);
  }
  return margin;
}

/**
 * Predict the calibrated probability for one feature vector.
 *
 * `features` is in `bundle.feature_cols` order. Missing or NaN entries are
 * routed via each tree's default_left bit.
 *
 * Throws BundleSchemaError when the calibrated probability is not finite. The
 * bundle schema accepts two knots a float32 subnormal apart, whose float32
 * slope overflows to Infinity; the transform then gives NaN at the first knot
 * and Infinity above it, as sklearn's does. No real calibrator has such a gap.
 * Failing here, like the other guards in this file, gives the caller a Sentry
 * event and a null score, not a NaN or Infinity takeit_prob.
 */
export function predictTakeitScore(
  bundle: TakeitBundle,
  features: ReadonlyArray<number | null>,
): ScoreResult {
  const probRaw = float32Sigmoid(predictTakeitMargin(bundle, features));
  // sklearn isotonic gets a float32 input (XGBoost.predict_proba returns f32).
  const probCalibrated = applyIsotonic(bundle.isotonic, probRaw);
  if (!Number.isFinite(probCalibrated)) {
    throw new BundleSchemaError(
      `prob_calibrated not finite: ${probCalibrated}`,
    );
  }
  return { prob_raw: probRaw, prob_calibrated: probCalibrated };
}

/* ─────────────────────────── Isotonic ───────────────────────────── */

/**
 * sklearn's IsotonicRegression(out_of_bounds='clip').transform on the
 * (x_thresholds, y_thresholds) knots it produced, bit for bit.
 *
 * sklearn stores the knots as float32, casts the input to float32, clips it to
 * the first and last knot, calls scipy's interp1d(kind='linear') and returns
 * float32. With float32 knots interp1d runs its own float32 arithmetic (not
 * np.interp, which is only for float64 knots):
 *   i = first index with x[i] >= input, clamped to 1..n-1 (searchsorted, side
 *     left), then the segment is knots i-1..i;
 *   slope = (y[i] - y[i-1]) / (x[i] - x[i-1]);
 *   result = slope * (input - x[i-1]) + y[i-1].
 * Each operation is a double operation rounded with Math.fround. Two
 * consequences differ from "return the knot's y": an input exactly on an
 * interior knot is interpolated from the segment below it, and an input at or
 * above the last knot is interpolated on the last segment at the last knot, so
 * either can come out a float32 step from the knot's own y.
 *
 * Two cases differ from scipy on purpose. A one-knot spline returns
 * fround(y[0]) for any input, as sklearn's _build_f does (the clamp range
 * 1..n-1 would be empty). A segment whose two knots share an x returns that
 * segment's y[0]; scipy would divide by zero and return NaN, but sklearn
 * never writes two knots with one x, so this only matters for a hand-built
 * spline. NaN in gives NaN out. With no knots the input comes back unchanged.
 */
export function applyIsotonic(spline: IsotonicSpline, x: number): number {
  const xs = spline.x_thresholds;
  const ys = spline.y_thresholds;
  if (xs.length === 0) return x;
  if (xs.length !== ys.length) {
    throw new BundleSchemaError(
      `isotonic knot mismatch: x.length=${xs.length} y.length=${ys.length}`,
    );
  }
  const xf = Math.fround(x);
  // NaN in, NaN out, as sklearn's transform() gives. Without this the one-knot
  // branch below would return y[0], and a spline whose last two knots share an
  // x would return that segment's y[0].
  if (Number.isNaN(xf)) return Number.NaN;
  if (xs.length === 1) return Math.fround(ys[0]!);
  // Clip to the knot range — matches `out_of_bounds='clip'`, the only mode
  // assertBundleCompat accepts (sklearn's own default is 'nan'). Clip, then
  // interpolate: the clipped input is not short-circuited to a knot's y.
  const xc = Math.min(
    Math.max(xf, Math.fround(xs[0]!)),
    Math.fround(xs.at(-1)!),
  );
  // First index whose knot is >= xc. The last knot is >= xc after the clip,
  // so the search ends within the array; index 0 is raised to 1 so every
  // input has a segment below it.
  let lo = 0;
  let hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Math.fround(xs[mid]!) >= xc) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  const i = Math.max(lo, 1);
  const x0 = Math.fround(xs[i - 1]!);
  const x1 = Math.fround(xs[i]!);
  const y0 = Math.fround(ys[i - 1]!);
  const y1 = Math.fround(ys[i]!);
  const range = Math.fround(x1 - x0);
  // Two knots with one x (a hand-built spline; see above).
  if (range === 0) return y0;
  const slope = Math.fround(Math.fround(y1 - y0) / range);
  const dx = Math.fround(xc - x0);
  return Math.fround(Math.fround(slope * dx) + y0);
}

/* ───────────────────── Feature-vector helpers ───────────────────── */

/**
 * Build the feature vector in `bundle.feature_cols` order from a row object.
 * Missing keys become null (treated as missing by walkTree).
 */
export function featuresFromRow(
  bundle: TakeitBundle,
  row: Readonly<Record<string, number | null | undefined>>,
): Array<number | null> {
  const out: Array<number | null> = new Array(bundle.feature_cols.length);
  for (let i = 0; i < bundle.feature_cols.length; i++) {
    const v = row[bundle.feature_cols[i]!];
    out[i] = v === undefined || v === null ? null : v;
  }
  return out;
}
