/**
 * Take-It score — pure-TypeScript XGBoost prediction + isotonic calibration.
 *
 * Spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
 *
 * The bundle JSON is produced by `ml/src/takeit/export_model.py` and contains:
 *   - learner.learner_model_param.base_score (probability, must be inverse-
 *     sigmoid'd to a logit before adding tree outputs).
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
 * Prediction:
 *   logit = inv_sigmoid(base_score) + Σ tree.predict(features)
 *   prob_raw = sigmoid(logit)
 *   prob_calibrated = interp_isotonic(prob_raw)
 *
 * The parity test in api/__tests__/takeit-score.parity.test.ts gates this:
 * every TS prediction must match the Python prediction on the fixture's
 * synthetic rows: raw probability within 1e-6, calibrated within 1e-5. Any
 * divergence fails the parity run. CI runs it on a small made-up model
 * committed to git (ml/tests/fixtures/takeit_ci_model.json); the run against
 * the real bundles needs the gitignored ml/data/takeit/ and stays local.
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

function sigmoid(x: number): number {
  // Numerically stable form for large |x|.
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

function inverseSigmoid(p: number): number {
  // logit(p) = ln(p / (1 - p)). p must be in (0, 1) — base_score is fitted
  // from class balance so this holds for the trained bundles.
  if (p <= 0 || p >= 1) {
    throw new BundleSchemaError(`base_score ${p} out of (0, 1)`);
  }
  return Math.log(p / (1 - p));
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
 * Predict the calibrated probability for one feature vector.
 *
 * `features` is in `bundle.feature_cols` order. Missing or NaN entries are
 * routed via each tree's default_left bit.
 */
export function predictTakeitScore(
  bundle: TakeitBundle,
  features: ReadonlyArray<number | null>,
): ScoreResult {
  if (features.length !== bundle.feature_cols.length) {
    throw new Error(
      `feature vector length ${features.length} != bundle.feature_cols.length ${bundle.feature_cols.length}`,
    );
  }
  const baseProb = parseBaseScore(
    bundle.xgb_model.learner.learner_model_param.base_score,
  );
  let logit = inverseSigmoid(baseProb);
  const trees = bundle.xgb_model.learner.gradient_booster.model.trees;
  for (const tree of trees) {
    logit += walkTree(tree, features);
  }
  // A NaN or infinite logit means a malformed tree (e.g. a missing leaf
  // value) or an overflowing sum. Neither can come from a real export (leaf
  // magnitudes are ~0.1); throw rather than return a NaN or saturated
  // probability.
  if (!Number.isFinite(logit)) {
    throw new BundleSchemaError(`logit not finite: ${logit}`);
  }
  // sklearn isotonic gets a float32 input (XGBoost.predict_proba returns f32).
  // Fround so the parity gate against Python's value is tight.
  const probRaw = Math.fround(sigmoid(logit));
  const probCalibrated = applyIsotonic(bundle.isotonic, probRaw);
  return { prob_raw: probRaw, prob_calibrated: probCalibrated };
}

/* ─────────────────────────── Isotonic ───────────────────────────── */

/**
 * Linear interpolation on the (x_thresholds, y_thresholds) knot pairs that
 * sklearn's IsotonicRegression(out_of_bounds='clip') produces. The Python
 * test_isotonic_knots_round_trip test confirms np.interp on these knots
 * matches sklearn's transform() to 1e-9, so this is the same semantics.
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
  // sklearn IsotonicRegression stores X_thresholds_/y_thresholds_ as float32
  // and its transform() returns float32. Cast input + knots + output to single
  // precision and round every step. scipy's interp1d, which sklearn's
  // transform() calls, computes slope = dy / range, then slope * dx + y0. This
  // computes (dx / range) * dy + y0, so a result can differ from sklearn's by
  // a float32 ulp or two.
  const xf = Math.fround(x);
  // NaN in, NaN out, as sklearn's transform() gives. Without this, NaN fails
  // both clip checks and the search below, and lands on segment 0.
  if (Number.isNaN(xf)) return Number.NaN;
  const x0f = Math.fround(xs[0]!);
  const xnf = Math.fround(xs.at(-1)!);
  // Clip to range — matches `out_of_bounds='clip'`, the only mode
  // assertBundleCompat accepts (sklearn's own default is 'nan').
  if (xf <= x0f) return Math.fround(ys[0]!);
  if (xf >= xnf) return Math.fround(ys.at(-1)!);
  // Binary search for the right segment.
  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (Math.fround(xs[mid]!) <= xf) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const x0 = Math.fround(xs[lo]!);
  const x1 = Math.fround(xs[hi]!);
  const y0 = Math.fround(ys[lo]!);
  const y1 = Math.fround(ys[hi]!);
  // Unreachable: the clip checks leave xs[0] < xf < xs.at(-1), and the
  // search keeps xs[lo] <= xf < xs[hi], so x1 > x0. NaN, the only input that
  // could reach it, returns above. Kept as a cheap guard against a
  // divide-by-zero if the clip checks or the search ever change.
  if (x1 === x0) return y0;
  // Op-by-op fround: a float32 chain like scipy's, in a different order (see
  // above).
  const dx = Math.fround(xf - x0);
  const range = Math.fround(x1 - x0);
  const t = Math.fround(dx / range);
  const dy = Math.fround(y1 - y0);
  const inc = Math.fround(t * dy);
  return Math.fround(y0 + inc);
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
