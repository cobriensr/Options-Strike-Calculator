// @vitest-environment node
/**
 * Unit tests for the Take-It scorer (api/_lib/takeit-score.ts) on small,
 * hand-built bundles.
 *
 * takeit-score.parity.test.ts scores the committed CI model on every run, CI
 * included; only its real-model block needs the trained bundles in
 * ml/data/takeit/, which are gitignored, so that block skips wherever they
 * are absent (CI, fresh clones and worktrees). Nothing here reads a file:
 * every tree, spline and bundle is built inline and every expected value is
 * derived by hand in the comment beside it, or comes from an independent
 * oracle the comment names, so these run identically on CI.
 *
 * Numbers are picked to be exact in float32 where possible (0.25, 0.75, ...),
 * because the scorer rounds to float32 at each step to match XGBoost and
 * sklearn. Where a value is not exact, it is pinned bit for bit from an
 * oracle the comment beside it names: a numpy float32 chain for the margin,
 * XGBoost 3.4.1 itself for the sigmoid, sklearn 1.8.0's
 * IsotonicRegression.transform for the calibration. ln 3 is one such value:
 * its float32 is a hair above ln 3, so a margin of ln 3 gives 0.75000006, not
 * 0.75.
 */

import { describe, expect, it } from 'vitest';

import {
  BundleSchemaError,
  TAKEIT_GATE_EXEMPT_MIN_PROB,
  applyIsotonic,
  assertBundleCompat,
  featuresFromRow,
  parseBaseScore,
  predictTakeitMargin,
  predictTakeitScore,
  walkTree,
} from '../_lib/takeit-score.js';
import type {
  IsotonicSpline,
  TakeitBundle,
  XGBTree,
} from '../_lib/takeit-score.js';

/* ───────────────────────────── Fixtures ──────────────────────────── */

// sigmoid(ln 3) = 1 / (1 + 1/3) = 3/4, so a margin of ±ln 3 lands next to
// 0.75 / 0.25. The scorer rounds each leaf to float32 first, and float32(ln 3)
// is 1.0986123085021973, a hair above ln 3: sigmoid(+ln 3) is then
// 0.7500000596046448 (the next float32 above 0.75), sigmoid(-ln 3) is exactly
// 0.25, and two of them give 0.8999999761581421, which is float32(0.9).
const LN3 = Math.log(3);

/**
 * Leaf values live in split_conditions, as in XGBoost's JSON. Each leaf's
 * base_weights is deliberately 20x its value (as tree_method='exact' stores
 * it at eta 0.05), so a walk that read base_weights would be off 20x in
 * every test below with a nonzero leaf, not only the dedicated walkTree one.
 */
const PRE_ETA = 20;

/** A leaf-only tree: one node, no split, leaf value `w`. */
function leaf(w: number): XGBTree {
  return {
    left_children: [-1],
    right_children: [-1],
    split_indices: [0],
    split_conditions: [w],
    default_left: [0],
    base_weights: [w * PRE_ETA],
  };
}

/**
 * A depth-1 tree. Node 0 splits on `features[featureIdx] < threshold`; node 1
 * is the left leaf and node 2 the right leaf. `defaultLeft` routes a missing
 * value (1 = left, 0 = right).
 */
function stump(
  featureIdx: number,
  threshold: number,
  defaultLeft: 0 | 1,
  leftLeaf: number,
  rightLeaf: number,
): XGBTree {
  return {
    left_children: [1, -1, -1],
    right_children: [2, -1, -1],
    split_indices: [featureIdx, 0, 0],
    split_conditions: [threshold, leftLeaf, rightLeaf],
    default_left: [defaultLeft, 0, 0],
    base_weights: [0, leftLeaf * PRE_ETA, rightLeaf * PRE_ETA],
  };
}

/**
 * A depth-2 tree:
 *   node 0: features[0] < 0 ? node 1 : node 2   (missing -> left)
 *   node 1: features[1] < 5 ? node 3 : node 4   (missing -> right)
 *   node 2: leaf 0.5
 *   node 3: leaf -0.125
 *   node 4: leaf 0.375
 */
function twoLevelTree(splitType?: number[]): XGBTree {
  return {
    left_children: [1, 3, -1, -1, -1],
    right_children: [2, 4, -1, -1, -1],
    split_indices: [0, 1, 0, 0, 0],
    split_conditions: [0, 5, 0.5, -0.125, 0.375],
    default_left: [1, 0, 0, 0, 0],
    base_weights: [0, 0, 0.5 * PRE_ETA, -0.125 * PRE_ETA, 0.375 * PRE_ETA],
    ...(splitType ? { split_type: splitType } : {}),
  };
}

// Knots on dyadic values so each interpolated output is exact in float32.
// 'clip' is what the exporter writes and the only mode assertBundleCompat
// accepts.
const SPLINE: IsotonicSpline = {
  x_thresholds: [0.25, 0.5, 1],
  y_thresholds: [0.125, 0.5, 0.75],
  out_of_bounds: 'clip',
};

/**
 * Two features (a, b), base_score 0.5 (logit 0) and two stumps:
 *   tree 1: a < 10 ? +ln 3 : -ln 3   (missing a -> left, +ln 3)
 *   tree 2: b < 0  ? +ln 3 : 0       (missing b -> right, 0)
 * Calibrated through SPLINE.
 */
function makeBundle(overrides: Partial<TakeitBundle> = {}): TakeitBundle {
  return {
    version: 'v-test',
    alert_type: 'lottery',
    trained_on_date: '2026-10-26',
    win_label_threshold_pct: 20,
    xgb_json_schema: '2.1',
    feature_cols: ['a', 'b'],
    top_tickers: [],
    categorical_cols: [],
    feature_derivation_constants: {},
    xgb_model: {
      learner: {
        learner_model_param: { base_score: '[5E-1]' },
        gradient_booster: {
          model: {
            trees: [stump(0, 10, 1, LN3, -LN3), stump(1, 0, 0, LN3, 0)],
          },
        },
      },
    },
    isotonic: SPLINE,
    ...overrides,
  };
}

function bundleWithModel(baseScore: string, trees: XGBTree[]): TakeitBundle {
  return makeBundle({
    xgb_model: {
      learner: {
        learner_model_param: { base_score: baseScore },
        gradient_booster: { model: { trees } },
      },
    },
  });
}

/** Run `fn` and return the Error it threw; fail if it returned normally. */
function caught(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`expected an Error, got ${String(err)}`, { cause: err });
  }
  throw new Error('expected a throw, got a normal return');
}

/** Assert `fn` throws a BundleSchemaError, by class, name and exact message. */
function expectBundleSchemaError(fn: () => unknown, message: string): void {
  const err = caught(fn);
  expect(err).toBeInstanceOf(BundleSchemaError);
  expect(err.name).toBe('BundleSchemaError');
  expect(err.message).toBe(message);
}

/* ───────────────────────────── Constants ─────────────────────────── */

describe('TAKEIT_GATE_EXEMPT_MIN_PROB', () => {
  it('is 0.70, the gate-exempt crossover from the gate-fix design doc', () => {
    expect(TAKEIT_GATE_EXEMPT_MIN_PROB).toBe(0.7);
  });
});

describe('BundleSchemaError', () => {
  it('is an Error subclass named BundleSchemaError that keeps its message', () => {
    const err = new BundleSchemaError('boom');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BundleSchemaError);
    expect(err.name).toBe('BundleSchemaError');
    expect(err.message).toBe('boom');
  });
});

/* ─────────────────────────── assertBundleCompat ──────────────────── */

describe('assertBundleCompat', () => {
  it('accepts a valid bundle whose xgb_json_schema is 2.1 (the supported set)', () => {
    expect(() => assertBundleCompat(makeBundle())).not.toThrow();
  });

  it.each([
    ['2.0', 'unsupported xgb_json_schema=2.0 (supported: 2.1)'],
    ['3.0', 'unsupported xgb_json_schema=3.0 (supported: 2.1)'],
    ['2.1.0', 'unsupported xgb_json_schema=2.1.0 (supported: 2.1)'],
  ])('rejects xgb_json_schema %s with BundleSchemaError', (schema, message) => {
    expectBundleSchemaError(
      () => assertBundleCompat(makeBundle({ xgb_json_schema: schema })),
      message,
    );
  });

  it.each([
    // applyIsotonic always clips, so a 'nan' spline would score differently
    // from Python.
    ['nan', 'nan'],
    // sklearn's IsotonicRegression defaults to 'nan', and export_model.py
    // always writes the field, so an absent value is not a known 'clip'.
    ['absent', undefined],
  ] as const)(
    'rejects isotonic.out_of_bounds %s with BundleSchemaError',
    (_label, outOfBounds) => {
      const isotonic = { ...SPLINE, out_of_bounds: outOfBounds };
      expectBundleSchemaError(
        () => assertBundleCompat(makeBundle({ isotonic })),
        `unsupported isotonic.out_of_bounds=${String(outOfBounds)} (supported: clip)`,
      );
    },
  );

  it('rejects a structurally invalid bundle (empty tree list)', () => {
    expectBundleSchemaError(
      () => assertBundleCompat(bundleWithModel('[5E-1]', [])),
      'TakeitBundle validation failed at xgb_model.learner.gradient_booster.model.trees: xgb_model.trees must be non-empty',
    );
  });

  describe('every per-node tree array must match left_children in length', () => {
    // A short split_conditions used to pass and score as NaN at a leaf, or
    // send every value right at a split; so did a short default_left. The
    // message names the first short array (in schema order) and both lengths,
    // so a Sentry event can be triaged without the 3.5 MB bundle. The
    // malformed tree is second, so the path names trees.1.
    const where =
      'TakeitBundle validation failed at xgb_model.learner.gradient_booster.model.trees.1';

    it.each([
      'right_children',
      'split_indices',
      'split_conditions',
      'default_left',
      'base_weights',
      'split_type',
    ] as const)('rejects a tree whose %s is one entry short', (key) => {
      const tree = twoLevelTree([0, 0, 0, 0, 0]);
      tree[key] = tree[key]!.slice(1);
      expectBundleSchemaError(
        () => assertBundleCompat(bundleWithModel('[5E-1]', [leaf(0), tree])),
        `${where}: ${key} length 4 != left_children length 5`,
      );
    });

    it('rejects an empty split_conditions on a leaf-only tree', () => {
      const tree = { ...leaf(0), split_conditions: [] };
      expectBundleSchemaError(
        () => assertBundleCompat(bundleWithModel('[5E-1]', [leaf(0), tree])),
        `${where}: split_conditions length 0 != left_children length 1`,
      );
    });

    it('rejects a tree whose left_children is the longer array', () => {
      // Every other array is now short; right_children is reported first.
      const tree = twoLevelTree();
      tree.left_children = [...tree.left_children, -1];
      expectBundleSchemaError(
        () => assertBundleCompat(bundleWithModel('[5E-1]', [leaf(0), tree])),
        `${where}: right_children length 5 != left_children length 6`,
      );
    });

    it('accepts a tree with no split_type, or one of full length', () => {
      expect(() =>
        assertBundleCompat(
          bundleWithModel('[5E-1]', [
            twoLevelTree(),
            twoLevelTree([0, 0, 0, 0, 0]),
          ]),
        ),
      ).not.toThrow();
    });
  });

  it('runs structural validation before the version check', () => {
    // '' fails the schema's min(1) before the supported-set lookup runs, so
    // the message names the field rather than "unsupported xgb_json_schema=".
    const err = caught(() =>
      assertBundleCompat(makeBundle({ xgb_json_schema: '' })),
    );
    expect(err).toBeInstanceOf(BundleSchemaError);
    expect(err.name).toBe('BundleSchemaError');
    expect(err.message).toMatch(
      /^TakeitBundle validation failed at xgb_json_schema: /,
    );
  });
});

/* ───────────────────────────── parseBaseScore ────────────────────── */

describe('parseBaseScore', () => {
  it.each([
    // XGBoost's own form: a bracketed float32 in scientific notation.
    ['[6.012309E-1]', 0.6012309],
    ['[5E-1]', 0.5],
    // Bare number, no brackets.
    ['0.5', 0.5],
    ['1e-1', 0.1],
    // Outer whitespace is trimmed before the brackets are stripped.
    ['  [0.25]\n', 0.25],
    // Whitespace inside the brackets is ignored by Number().
    ['[ 0.75 ]', 0.75],
    // Each bracket is stripped on its own, so a lone one is fine.
    ['[0.5', 0.5],
    ['0.5]', 0.5],
    // No range check here: predictTakeitMargin rejects these.
    ['-0.5', -0.5],
    // Number('') is 0, so empty brackets parse as 0 (and are then rejected
    // by predictTakeitScore as out of (0, 1); see below).
    ['[]', 0],
  ])('parses %j as %d', (raw, expected) => {
    expect(parseBaseScore(raw)).toBe(expected);
  });

  it.each([
    ['abc'],
    ['[abc]'],
    // Only one bracket is stripped from each end.
    ['[[0.5]]'],
    ['NaN'],
    ['[Infinity]'],
    ['-Infinity'],
    ['1/2'],
  ])('throws BundleSchemaError for %j', (raw) => {
    expectBundleSchemaError(
      () => parseBaseScore(raw),
      `base_score not finite: ${raw}`,
    );
  });
});

/* ──────────────────────────────── walkTree ───────────────────────── */

describe('walkTree', () => {
  it('returns the leaf value of a leaf-only tree, whatever the features', () => {
    expect(walkTree(leaf(0.42), [])).toBe(0.42);
    expect(walkTree(leaf(-1.5), [1, 2, 3])).toBe(-1.5);
  });

  it('reads the leaf value from split_conditions, not base_weights', () => {
    // XGBoost's JSON keeps a leaf's value in split_conditions; base_weights
    // is not always the leaf value. Here every base_weights entry
    // deliberately differs from the leaf value (20x, as exact stores it at
    // eta 0.05), so a walk that read it would return 5 or -15.
    const exactStump: XGBTree = {
      left_children: [1, -1, -1],
      right_children: [2, -1, -1],
      split_indices: [0, 0, 0],
      split_conditions: [10, 0.25, -0.75],
      default_left: [0, 0, 0],
      base_weights: [0, 5, -15],
    };
    expect(walkTree(exactStump, [1])).toBe(0.25);
    expect(walkTree(exactStump, [20])).toBe(-0.75);
  });

  describe('numeric split: value < threshold goes left, else right', () => {
    const tree = stump(0, 10, 1, 0.25, -0.75);
    it.each([
      [5, 0.25],
      [9.999, 0.25],
      [-Infinity, 0.25],
      // Equal to the threshold is not "<", so it goes right.
      [10, -0.75],
      [10.5, -0.75],
      [Infinity, -0.75],
    ])('feature %d -> leaf %d', (value, expected) => {
      expect(walkTree(tree, [value])).toBe(expected);
    });
  });

  describe('missing value follows default_left', () => {
    const leftDefault = stump(0, 10, 1, 0.25, -0.75);
    const rightDefault = stump(0, 10, 0, 0.25, -0.75);
    it.each([
      ['null', [null]],
      ['NaN', [Number.NaN]],
      // features[0] is undefined when the vector is too short.
      ['absent (undefined)', []],
    ] as const)(
      '%s -> left when default_left=1, right when 0',
      (_label, features) => {
        expect(walkTree(leftDefault, features)).toBe(0.25);
        expect(walkTree(rightDefault, features)).toBe(-0.75);
      },
    );

    // The type says number | null, but a vector built from untyped JSON is
    // not checked. Any non-number is missing, never coerced: '5' is not 5,
    // true is not 1, and 'abc' does not become NaN-goes-right.
    it.each([
      ['the string "abc"', 'abc'],
      ['the numeric string "5"', '5'],
      ['true', true],
      ['false', false],
      ['an object', {}],
    ])('%s -> left when default_left=1, right when 0', (_label, value) => {
      const features = [value] as unknown as number[];
      expect(walkTree(leftDefault, features)).toBe(0.25);
      expect(walkTree(rightDefault, features)).toBe(-0.75);
    });
  });

  it.each([
    // f0 < 0 -> node 1; f1 < 5 -> node 3.
    [[-1, 1], -0.125],
    // f0 < 0 -> node 1; f1 >= 5 -> node 4.
    [[-1, 9], 0.375],
    // f0 >= 0 -> node 2, f1 never read.
    [[1, 1], 0.5],
    [[1, null], 0.5],
    // f0 missing -> node 1 (default left); f1 = 1 < 5 -> node 3.
    [[null, 1], -0.125],
    // f0 < 0 -> node 1; f1 missing -> node 4 (default right).
    [[-1, null], 0.375],
  ])('two-level tree: features %j -> leaf %d', (features, expected) => {
    expect(walkTree(twoLevelTree(), features)).toBe(expected);
  });

  it.each([
    // float32 spacing between 2^27 and 2^28 is 16. The nearest multiple of 16
    // to both -200,000,010 and -200,000,012 is -200,000,016, so they compare
    // equal in float32 and the split goes right, although -200,000,012 is
    // smaller in float64.
    [-200_000_012, -0.75],
    // -200,000,030 rounds to -200,000,032, below -200,000,016: left.
    [-200_000_030, 0.25],
  ])(
    'compares in float32: feature %d vs threshold -200000010 -> leaf %d',
    (value, expected) => {
      const tree = stump(0, -200_000_010, 1, 0.25, -0.75);
      expect(walkTree(tree, [value])).toBe(expected);
    },
  );

  it.each([
    ['absent', undefined],
    // walkTree alone tolerates this; assertBundleCompat rejects such a tree
    // at load (see the per-node array-length tests above).
    ['shorter than the node arrays', []],
    ['all zero', [0, 0, 0, 0, 0]],
  ])('treats split_type %s as numeric', (_label, splitType) => {
    expect(walkTree(twoLevelTree(splitType), [-1, 9])).toBe(0.375);
  });

  it('throws BundleSchemaError on a categorical split at the root', () => {
    expectBundleSchemaError(
      () => walkTree(twoLevelTree([1, 0, 0, 0, 0]), [-1, 9]),
      'categorical split at node 0 (split_type=1) is not supported',
    );
  });

  it('names the node of a categorical split below the root', () => {
    expectBundleSchemaError(
      () => walkTree(twoLevelTree([0, 2, 0, 0, 0]), [-1, 9]),
      'categorical split at node 1 (split_type=2) is not supported',
    );
  });

  describe('malformed trees fail at the depth cap', () => {
    // Node 0 is its own left and right child, so the walk never reaches a leaf.
    const cyclic: XGBTree = {
      left_children: [0],
      right_children: [0],
      split_indices: [0],
      split_conditions: [0],
      default_left: [1],
      base_weights: [0],
    };

    it('throws a plain Error naming an unknown tree id', () => {
      const err = caught(() => walkTree(cyclic, [1]));
      expect(err).not.toBeInstanceOf(BundleSchemaError);
      expect(err.name).toBe('Error');
      expect(err.message).toBe('walkTree exceeded depth cap; tree id=unknown');
    });

    it('names the tree id when the tree object carries one', () => {
      const withId = { ...cyclic, id: 7 };
      const err = caught(() => walkTree(withId, [1]));
      expect(err.message).toBe('walkTree exceeded depth cap; tree id=7');
    });

    it('treats a child index past the node arrays as malformed, not a leaf', () => {
      // Node 0 sends every value to node 5, which does not exist. Its child
      // lookups read undefined, never -1, so the walk loops to the cap
      // instead of returning an undefined leaf value.
      const dangling: XGBTree = {
        left_children: [5],
        right_children: [5],
        split_indices: [0],
        split_conditions: [0],
        default_left: [1],
        base_weights: [0],
      };
      const err = caught(() => walkTree(dangling, [1]));
      expect(err.message).toBe('walkTree exceeded depth cap; tree id=unknown');
    });
  });
});

/* ────────────────────────────── applyIsotonic ────────────────────── */

describe('applyIsotonic', () => {
  it.each([
    // Below the first knot: clipped to y[0].
    [0, 0.125],
    [0.1, 0.125],
    [-Infinity, 0.125],
    // Exactly on the first knot.
    [0.25, 0.125],
    // Between knots 0 and 1: t = (0.375 - 0.25) / 0.25 = 0.5,
    // y = 0.125 + 0.5 * (0.5 - 0.125) = 0.3125.
    [0.375, 0.3125],
    // Exactly on the interior knot.
    [0.5, 0.5],
    // Between knots 1 and 2: t = (0.75 - 0.5) / 0.5 = 0.5,
    // y = 0.5 + 0.5 * (0.75 - 0.5) = 0.625.
    [0.75, 0.625],
    // Exactly on the last knot.
    [1, 0.75],
    // Above the last knot: clipped to y.at(-1).
    [1.5, 0.75],
    [Infinity, 0.75],
  ])(
    'maps %d to %d on knots x=[0.25,0.5,1] y=[0.125,0.5,0.75]',
    (x, expected) => {
      expect(applyIsotonic(SPLINE, x)).toBe(expected);
    },
  );

  it.each([
    // Knots on y = x^2. Each x sits at a segment midpoint, so t = 0.5 and
    // y = (y_lo + y_hi) / 2. With 5 knots the binary search moves both lo
    // and hi to reach the inner segments.
    [0.125, 0.03125], // (0 + 0.0625) / 2
    [0.375, 0.15625], // (0.0625 + 0.25) / 2
    [0.625, 0.40625], // (0.25 + 0.5625) / 2
    [0.875, 0.78125], // (0.5625 + 1) / 2
  ])('binary-searches 5 knots: %d -> %d', (x, expected) => {
    const spline: IsotonicSpline = {
      x_thresholds: [0, 0.25, 0.5, 0.75, 1],
      y_thresholds: [0, 0.0625, 0.25, 0.5625, 1],
    };
    expect(applyIsotonic(spline, x)).toBe(expected);
  });

  it('works in float32: input, knots and output are single-precision', () => {
    const identity: IsotonicSpline = {
      x_thresholds: [0, 1],
      y_thresholds: [0, 1],
    };
    // 0.3 is not a float32; its nearest float32 is 0.30000001192092896, and
    // the identity spline returns that, not 0.3.
    expect(applyIsotonic(identity, 0.3)).toBe(Math.fround(0.3));
    expect(applyIsotonic(identity, 0.3)).not.toBe(0.3);

    // Clipped and on-knot outputs are float32-rounded knot values too.
    const offGrid: IsotonicSpline = {
      x_thresholds: [0, 0.1, 1],
      y_thresholds: [0.2, 0.1, 1],
    };
    expect(applyIsotonic(offGrid, -1)).toBe(Math.fround(0.2));
    expect(applyIsotonic(offGrid, 0.1)).toBe(Math.fround(0.1));
  });

  // Every spline above uses dyadic knots, so each step of the interpolation is
  // exact and a dropped rounding step changes nothing. These knots are not
  // dyadic (neither is any input), so each step of slope, dx and
  // slope * dx + y0 rounds to float32 and the result depends on that chain bit
  // for bit. The expected values come from sklearn 1.8.0's
  // IsotonicRegression.transform (which calls scipy 1.17.1's interp1d), never
  // from this scorer. To regenerate them: build an IsotonicRegression with
  // out_of_bounds='clip', set X_thresholds_ and y_thresholds_ to the knots as
  // np.float32 arrays, X_min_ and X_max_ to the first and last knot,
  // increasing_ = True, call _build_f(X_thresholds_, y_thresholds_), then
  // transform(np.array([x], dtype=np.float32)).
  //
  // scipy computes slope = dy / range, then slope * dx + y0, every operation
  // on float32. At x = 0.16 that gives 0.27000001072883606; a chain that
  // computes (dx / range) * dy + y0 instead, as this scorer did before, gives
  // 0.26999998092651367, one float32 step lower. The other four cases agree
  // either way. Dropping the Math.fround on the slope, dx and slope * dx
  // (keeping the outer one) fails the one-step-off-the-top-knot and
  // x = 0.45 cases; x = 0.16 alone does not tell that chain apart. Dropping
  // the Math.fround on dy = y1 - y0 alone passes all of those: only the
  // 'rounded dy' case, found by searching knot pairs, catches it (the
  // unrounded dy gives 0.8249726295471191 there).
  describe("matches sklearn's transform bit for bit on non-dyadic knots", () => {
    const wide: IsotonicSpline = {
      x_thresholds: [0.1, 0.7],
      y_thresholds: [0.2, 0.9],
    };
    const shifted: IsotonicSpline = {
      x_thresholds: [0.3, 0.8],
      y_thresholds: [0.15, 0.65],
    };
    const roundedDy: IsotonicSpline = {
      x_thresholds: [0.077, 0.443],
      y_thresholds: [0.262, 0.947],
    };

    it.each([
      // x, expected. A chain that rounds only its last step (everything else
      // in float64) gives the same value as sklearn at x = 0.16 and at the two
      // inputs next to a knot, and a different one at x = 0.3, 0.45 and 0.3778
      // (0.4333333373069763, 0.29999998211860657 and 0.8249726891517639; the
      // sklearn values are the ones pinned below).
      ['wide, near the low knot, x = 0.16', wide, 0.16, 0.27000001072883606],
      ['wide, one step off the low knot', wide, 0.100001, 0.20000116527080536],
      ['wide, one step off the top knot', wide, 0.699999, 0.8999987840652466],
      ['wide, x = 0.3', wide, 0.3, 0.4333333671092987],
      ['shifted, x = 0.45', shifted, 0.45, 0.2999999523162842],
      ['rounded dy, x = 0.3778', roundedDy, 0.3778, 0.8249727487564087],
    ])('%s', (_label, spline, x, expected) => {
      expect(applyIsotonic(spline, x)).toBe(expected);
    });
  });

  // sklearn clips the input to the first and last knot, then interpolates; it
  // never returns a knot's own y. Where float32 rounding makes the
  // interpolation miss that y, the result is the interpolated value. Expected
  // values from the same sklearn oracle as the block above.
  describe("clips, then interpolates, as scipy's interp1d does", () => {
    // scipy takes the segment below an input that sits exactly on an
    // interior knot (it searches for the first knot >= x), so on x = 0.5 it
    // interpolates from knot 0 and gets 0.3500000238418579, one float32 step
    // above float32(0.35) = 0.3499999940395355. A search that picked the
    // segment above instead would land on the knot and return its own y.
    const interior: IsotonicSpline = {
      x_thresholds: [0.2, 0.5, 0.55],
      y_thresholds: [0.15, 0.35, 0.85],
    };
    it.each([
      // Below and on the first knot: float32(0.15).
      [0.1, 0.15000000596046448],
      [0.2, 0.15000000596046448],
      [0.3, 0.21666666865348816],
      [0.5, 0.3500000238418579],
      // On and above the top knot: float32(0.85), which the last segment
      // happens to hit here.
      [0.55, 0.8500000238418579],
      [1.5, 0.8500000238418579],
    ])('interior knot: %d -> %d', (x, expected) => {
      expect(applyIsotonic(interior, x)).toBe(expected);
    });

    // The last segment is a riser (slope 16). An input on or above the top
    // knot is clipped to it and interpolated on that segment, which gives
    // 0.9000000357627869; float32(0.9) is 0.8999999761581421, so returning
    // ys.at(-1) for it, as the scorer did before, is one float32 step low.
    const riser: IsotonicSpline = {
      x_thresholds: [0.25, 0.6, 0.65],
      y_thresholds: [0.05, 0.1, 0.9],
    };
    it.each([
      [0.1, 0.05000000074505806],
      [0.25, 0.05000000074505806],
      [0.4, 0.0714285671710968],
      [0.6, 0.10000000149011612],
      [0.65, 0.9000000357627869],
      [0.7, 0.9000000357627869],
      [1.5, 0.9000000357627869],
    ])('top riser: %d -> %d', (x, expected) => {
      expect(applyIsotonic(riser, x)).toBe(expected);
    });

    it.each([0, 0.3, 0.9, 1e30, -1e30])(
      'a one-knot spline returns float32(y) for input %d',
      (x) => {
        // sklearn's _build_f returns y.repeat(...) when there is one knot;
        // float32(0.2) = 0.20000000298023224.
        const single: IsotonicSpline = {
          x_thresholds: [0.3],
          y_thresholds: [0.2],
        };
        expect(applyIsotonic(single, x)).toBe(0.20000000298023224);
      },
    );

    it('still returns NaN for NaN on a one-knot spline', () => {
      expect(
        applyIsotonic({ x_thresholds: [0.3], y_thresholds: [0.2] }, Number.NaN),
      ).toBeNaN();
    });
  });

  // Two knots a subnormal distance apart overflow the float32 slope: the first
  // knot gap is float32(1e-45) = 1.401298464324817e-45, the smallest float32
  // subnormal, so dy / range = 0.5 / 1.4e-45 is past the float32 maximum and
  // the slope is Infinity. At the bottom clip, or on the first knot, dx is 0
  // and Infinity * 0 is NaN; on the segment above, Infinity * dx is Infinity.
  // sklearn 1.8.0's transform gives the same NaN and Infinity, so the scorer
  // matches sklearn here; predictTakeitScore is what refuses the result (its
  // tests below). The bundle schema accepts these knots. Expected values come
  // from sklearn 1.8.0 (scipy 1.17.1). To regenerate them: the recipe in the
  // block above, with X_thresholds_ = np.array([0, 1e-45, 1], dtype=np.float32)
  // and y_thresholds_ = np.array([0, 0.5, 1], dtype=np.float32), then
  // transform(np.array([-1, 0, 1e-45, 1e-30, 1e-6, 0.5, 1], dtype=np.float32))
  // gives nan, nan, inf, 0.5, 0.5000004768371582, 0.75, 1.0 (numpy warns about
  // the overflow and the invalid product; that is the point).
  describe('a knot gap too small for a float32 slope gives what sklearn gives', () => {
    const subnormalGap: IsotonicSpline = {
      x_thresholds: [0, 1e-45, 1],
      y_thresholds: [0, 0.5, 1],
      out_of_bounds: 'clip',
    };
    it.each([
      // Clipped to the first knot, then Infinity * 0.
      [-1, Number.NaN],
      // On the first knot: dx = 0 again.
      [0, Number.NaN],
      // On the second knot: segment 1, Infinity * 1.4e-45.
      [1e-45, Infinity],
      // Above it the segments are ordinary.
      [1e-30, 0.5],
      [1e-6, 0.5000004768371582],
      [0.5, 0.75],
      [1, 1],
    ])('maps %d to %d', (x, expected) => {
      expect(applyIsotonic(subnormalGap, x)).toBe(expected);
    });
  });

  describe('NaN in gives NaN out, never a clipped or knot value', () => {
    // The first two knots share an x, so the first segment has zero width.
    // NaN in gives NaN out on it too (this case passes without the NaN guard:
    // the guard is pinned by the one-knot case and the shared-last-pair case).
    const sharedFirstX: IsotonicSpline = {
      x_thresholds: [0.25, 0.25, 1],
      y_thresholds: [0.125, 0.5, 0.75],
    };
    // The last two knots share an x. The search ends on the last segment for
    // a NaN, so without the NaN guard this spline would return that
    // segment's y[0], 0.5, instead of NaN.
    const sharedLastX: IsotonicSpline = {
      x_thresholds: [0.25, 1, 1],
      y_thresholds: [0.125, 0.5, 0.75],
    };

    it.each([
      ['distinct knots', SPLINE],
      ['first two knots sharing an x', sharedFirstX],
      ['last two knots sharing an x', sharedLastX],
    ])('on %s', (_label, spline) => {
      expect(applyIsotonic(spline, Number.NaN)).toBeNaN();
    });

    it.each([
      // On or below the shared x the segment is the zero-width one (knots 0
      // and 1). The scorer returns y[0] there; scipy would give NaN
      // (Infinity * 0), but sklearn never writes two knots with one x.
      [0.1, 0.125],
      [0.25, 0.125],
      // The search lands on knots 1 and 2 (x 0.25 -> 1), never the
      // zero-width segment: slope = 0.25 / 0.75, dx = 0.375, so
      // slope * dx + 0.5 = 0.625 in float32.
      [0.625, 0.625],
    ])(
      'still interpolates finite input on the shared-x spline: %d -> %d',
      (x, expected) => {
        expect(applyIsotonic(sharedFirstX, x)).toBe(expected);
      },
    );
  });

  it('returns the input unchanged when there are no knots', () => {
    // Not even float32-rounded. A loaded bundle never gets here: the schema
    // requires at least 2 knots.
    expect(applyIsotonic({ x_thresholds: [], y_thresholds: [] }, 0.3)).toBe(
      0.3,
    );
  });

  it('throws BundleSchemaError when x and y knot counts differ', () => {
    expectBundleSchemaError(
      () => applyIsotonic({ x_thresholds: [0, 1], y_thresholds: [0] }, 0.5),
      'isotonic knot mismatch: x.length=2 y.length=1',
    );
  });
});

/* ────────────────────────────── featuresFromRow ──────────────────── */

describe('featuresFromRow', () => {
  const bundle = makeBundle({ feature_cols: ['a', 'b', 'c', 'd', 'e'] });

  it('orders values by feature_cols and turns missing, null and undefined into null', () => {
    const row = { e: 5, a: 1.5, b: null, c: undefined, extra: 99 };
    // d is absent; extra is not a feature column and is dropped.
    expect(featuresFromRow(bundle, row)).toEqual([1.5, null, null, null, 5]);
  });

  it('keeps falsy and non-finite numbers as they are', () => {
    // 0 must stay 0, not become null. NaN and ±Infinity pass through; walkTree
    // routes NaN by default_left.
    const row = {
      a: 0,
      b: Number.NaN,
      c: Infinity,
      d: -Infinity,
      e: -2.5,
    };
    expect(featuresFromRow(bundle, row)).toEqual([
      0,
      Number.NaN,
      Infinity,
      -Infinity,
      -2.5,
    ]);
  });

  it('returns all nulls for an empty row', () => {
    expect(featuresFromRow(bundle, {})).toEqual([null, null, null, null, null]);
  });

  it('passes non-numeric values from untyped JSON through without coercion', () => {
    // The type says number | null | undefined, but a row parsed from JSON is
    // not checked. featuresFromRow does no coercion or validation: the detect
    // path runs sanitizeScoringInputs (api/_lib/takeit-detect.ts) first, and
    // walkTree treats any non-number that slips through as missing (see the
    // predictTakeitScore test below).
    const row = JSON.parse('{"a":"1.5","b":"abc","c":true,"d":null}') as Record<
      string,
      number | null | undefined
    >;
    expect(featuresFromRow(bundle, row)).toEqual([
      '1.5',
      'abc',
      true,
      null,
      null,
    ]);
  });
});

/* ──────────────────────────── predictTakeitMargin ────────────────── */

describe('predictTakeitMargin', () => {
  // The margin is XGBoost's predict(output_margin=True): the base, then each
  // tree's leaf in tree order, every leaf rounded to float32 and every sum
  // rounded to float32. Expected values come from a numpy float32 chain
  // written from the spec, never from this scorer. To regenerate them:
  //   p32 = np.float32(p)                       # p = the base_score number
  //   base = -np.float32(math.log(float(np.float32(np.float32(1) / p32)
  //                                     - np.float32(1))))
  //   m = base; for each leaf: m = np.float32(m + np.float32(leaf))
  // (math.log on a Python float, rounded once, not numpy's float32 log). Each
  // case was also run through XGBoost 3.4.1: a trained model with one depth-1
  // tree per leaf, both leaves of each tree and base_score edited to these
  // values, predict(output_margin=True) gave the same bits.
  //
  // The cases are chosen so that each of these gives a different margin on
  // every one of them: a float64 sum (the scorer's old arithmetic); a float32
  // sum that skips rounding each leaf; the base added after the trees; the
  // old base, Math.log(p / (1 - p)) in float64 (rounded or not).
  it.each([
    ['[7E-1]', [-0.1, 0.2, -0.4], 0.5472977161407471],
    ['0.85', [0.1, -0.2, -0.3], 1.3346014022827148],
    ['[9E-1]', [0.1, -0.4, -0.3], 1.5972239971160889],
    ['[7E-1]', [0.7, -0.7, -0.1], 0.7472977042198181],
  ])(
    'base_score %s with leaves %j gives margin %d bit for bit',
    (baseScore, leaves, expected) => {
      const bundle = bundleWithModel(baseScore, leaves.map(leaf));
      expect(predictTakeitMargin(bundle, [1, 1])).toBe(expected);
    },
  );

  it('returns exactly the leaf for base_score 0.5', () => {
    // base = -logf(1 / 0.5 - 1) = -log(1), a zero, so the base adds nothing
    // and one leaf comes back unchanged. The sign of a zero margin changes no
    // probability, so it is not pinned: only that the margin is zero and the
    // raw probability is sigmoid(0).
    const zero = bundleWithModel('[5E-1]', [leaf(0)]);
    expect(Math.abs(predictTakeitMargin(zero, [1, 1]))).toBe(0);
    expect(predictTakeitScore(zero, [1, 1]).prob_raw).toBe(0.5);
    // 0.1 is not a float32; the leaf is rounded to its float32 first.
    const tenth = bundleWithModel('[5E-1]', [leaf(0.1)]);
    expect(predictTakeitMargin(tenth, [1, 1])).toBe(Math.fround(0.1));
  });

  it("scores a bundle's stumps against the feature vector", () => {
    // a = 5 < 10 -> +ln 3; b = 1 >= 0 -> 0. The margin is float32(ln 3). The
    // order the trees are added in is covered by the margin table above.
    expect(predictTakeitMargin(makeBundle(), [5, 1])).toBe(Math.fround(LN3));
  });

  it('throws the feature-length Error before it reads the base score', () => {
    const err = caught(() =>
      predictTakeitMargin(bundleWithModel('garbage', [leaf(0)]), [1]),
    );
    expect(err.name).toBe('Error');
    expect(err.message).toBe(
      'feature vector length 1 != bundle.feature_cols.length 2',
    );
  });

  it('throws BundleSchemaError itself when the float32 sum overflows', () => {
    // predictTakeitScore's table below covers the other overflow and NaN
    // cases; this one pins that the margin function owns the check.
    expectBundleSchemaError(
      () =>
        predictTakeitMargin(
          bundleWithModel('0.5', [leaf(3e38), leaf(3e38)]),
          [1, 1],
        ),
      'logit not finite: Infinity',
    );
  });
});

/* ───────────────────────────── predictTakeitScore ────────────────── */

describe('predictTakeitScore', () => {
  // makeBundle() itself passes assertBundleCompat (tested above), so these
  // run on a bundle the loader would accept. Each expected value is the
  // float32 chain's: the margin in float32, XGBoost's sigmoid (checked
  // against XGBoost 3.4.1 on these margins), then sklearn's transform of
  // SPLINE (sklearn 1.8.0, as in the applyIsotonic tests).
  it.each([
    // margin = 0 (base 0.5, which is -0) + tree1 + tree2.
    // a < 10 (+ln 3), b >= 0 (0): margin float32(ln 3), raw 0.75000006, the
    // float32 above 0.75. Calibrated: slope 0.5, dx 0.2500000596, slope * dx
    // = 0.1250000298, and 0.5 + that is a tie between 0.625 and the float32
    // above it, which rounds to the even one, 0.625.
    [5, 1, 0.7500000596046448, 0.625],
    // a >= 10 (-ln 3), b >= 0 (0): sigmoid(-ln 3) = 0.25, on the first knot.
    [20, 1, 0.25, 0.125],
    // a >= 10 (-ln 3), b < 0 (+ln 3): margin 0, sigmoid 0.5, on the middle
    // knot.
    [20, -1, 0.5, 0.5],
    // a < 10 (+ln 3), b < 0 (+ln 3): margin 2 * float32(ln 3), sigmoid
    // 9/10 = float32 0.8999999761581421. Calibrated: 0.69999999 =
    // float32(0.7).
    [5, -1, Math.fround(0.9), Math.fround(0.7)],
    // Missing a -> default left (+ln 3); missing b -> default right (0).
    [null, null, 0.7500000596046448, 0.625],
    [Number.NaN, Number.NaN, 0.7500000596046448, 0.625],
  ])(
    'a=%s b=%s -> prob_raw %d, prob_calibrated %d',
    (a, b, raw, calibrated) => {
      expect(predictTakeitScore(makeBundle(), [a, b])).toEqual({
        prob_raw: raw,
        prob_calibrated: calibrated,
      });
    },
  );

  it('scores non-numeric row values from untyped JSON as missing', () => {
    // Coerced, a = '20' would go right (-ln 3) and b = '-1' left (+ln 3):
    // margin 0, prob 0.5. As missing, a goes left (+ln 3) and b right (0),
    // the same 0.7500000596046448 / 0.625 as an all-null row (see the table
    // above).
    const bundle = makeBundle();
    const row = JSON.parse('{"a":"20","b":"-1"}') as Record<
      string,
      number | null | undefined
    >;
    const allNull = predictTakeitScore(bundle, [null, null]);
    expect(allNull).toEqual({
      prob_raw: 0.7500000596046448,
      prob_calibrated: 0.625,
    });
    expect(predictTakeitScore(bundle, featuresFromRow(bundle, row))).toEqual(
      allNull,
    );
  });

  it('treats base_score as a probability and converts it to a logit', () => {
    // base = -logf(1 / 0.75 - 1) = 1.0986121892929077 in float32 (XGBoost
    // 3.4.1 gives the same margin for a model whose only leaf is 0), and
    // sigmoid of it is 0.75. Adding 0.75 as a raw logit would give
    // sigmoid(0.75) = 0.679 instead.
    const bundle = bundleWithModel('[7.5E-1]', [leaf(0)]);
    expect(predictTakeitMargin(bundle, [1, 1])).toBe(1.0986121892929077);
    expect(predictTakeitScore(bundle, [1, 1]).prob_raw).toBe(0.75);
  });

  // XGBoost 3.4.1's sigmoid clamps its input at 88.7f, so every margin at or
  // below about -88.7 gives the same subnormal, not the 0 a plain 1 / (1 + e^x)
  // gives once e^x overflows float32. To regenerate these: load a trained
  // model with one tree, set base_score to 0.5 (a base margin of 0) and both
  // leaves of the tree to the margin, then predict_proba. Each margin below is
  // a float32, so the margin equals the leaf; -88.7f is Math.fround(88.7).
  it.each([
    [-1000, 3.006635794144578e-39],
    [-88.92089080810547, 3.006635794144578e-39],
    [-Math.fround(88.7), 3.006635794144578e-39],
    [-88.22089385986328, 4.8545911374806087e-39],
    [-50.22089385986328, 1.546474966877347e-22],
    // 999.77911376953125 is the float32 the spec writes as 999.7791137695312.
    [999.77911376953125, 1],
  ])('margin %d gives raw probability %d, as XGBoost does', (m, expected) => {
    const bundle = bundleWithModel('0.5', [leaf(m)]);
    expect(predictTakeitScore(bundle, [0, 0]).prob_raw).toBe(expected);
  });

  // Ordinary margins, where a float64 sigmoid rounded once to float32
  // differs from XGBoost's float32 chain (exp rounded to float32, e + 1
  // rounded, 1 / that rounded): raw 0.7685248255729675 against
  // 0.7685247659683228 at 1.2, for instance. XGBoost 3.4.1 gives the first
  // value on each (same one-tree model as above, base_score 0.5). The
  // calibrated value is sklearn's transform of SPLINE at that raw value. A
  // tenth is not a float32; the leaf is rounded to float32 first, as
  // XGBoost's JSON loader does.
  it.each([
    [-0.6, 0.3543437123298645, 0.28151556849479675],
    [0.7, 0.6681877374649048, 0.5840938687324524],
    [1.2, 0.7685248255729675, 0.6342624425888062],
    [2, 0.8807970285415649, 0.6903985142707825],
  ])(
    'margin %d gives raw %d and calibrated %d bit for bit',
    (m, raw, calibrated) => {
      expect(
        predictTakeitScore(bundleWithModel('0.5', [leaf(m)]), [0, 0]),
      ).toEqual({ prob_raw: raw, prob_calibrated: calibrated });
    },
  );

  it('saturates the way XGBoost does, never NaN', () => {
    // At +1000, e = exp(-1000) = 0 and the probability is 1 / (0 + 1) = 1. At
    // -1000 the clamp keeps e finite (exp(88.7f), about 3.3e38), so the
    // probability is 1 / 3.3e38, a float32 subnormal, not 0. Calibration clips
    // to the spline ends.
    const high = predictTakeitScore(
      bundleWithModel('0.5', [leaf(1000)]),
      [0, 0],
    );
    expect(high).toEqual({ prob_raw: 1, prob_calibrated: 0.75 });
    const low = predictTakeitScore(
      bundleWithModel('0.5', [leaf(-1000)]),
      [0, 0],
    );
    expect(low).toEqual({
      prob_raw: 3.006635794144578e-39,
      prob_calibrated: 0.125,
    });
  });

  it('keeps both probabilities in [0, 1] across a grid of inputs', () => {
    const values = [null, Number.NaN, -1e9, -1, 0, 9.99, 10, 1e9];
    for (const a of values) {
      for (const b of values) {
        const { prob_raw, prob_calibrated } = predictTakeitScore(makeBundle(), [
          a,
          b,
        ]);
        expect(prob_raw).toBeGreaterThanOrEqual(0);
        expect(prob_raw).toBeLessThanOrEqual(1);
        expect(prob_calibrated).toBeGreaterThanOrEqual(0);
        expect(prob_calibrated).toBeLessThanOrEqual(1);
      }
    }
  });

  it.each([
    [[1], 'feature vector length 1 != bundle.feature_cols.length 2'],
    [[1, 2, 3], 'feature vector length 3 != bundle.feature_cols.length 2'],
  ])(
    'throws on a feature vector of the wrong length: %j',
    (features, message) => {
      const err = caught(() => predictTakeitScore(makeBundle(), features));
      expect(err.name).toBe('Error');
      expect(err.message).toBe(message);
    },
  );

  it.each([
    ['0', 'base_score 0 out of (0, 1)'],
    ['1', 'base_score 1 out of (0, 1)'],
    ['[1.5]', 'base_score 1.5 out of (0, 1)'],
    ['-0.25', 'base_score -0.25 out of (0, 1)'],
    // parseBaseScore reads empty brackets as 0; the range check catches it.
    ['[]', 'base_score 0 out of (0, 1)'],
    // The range check runs on the float32 value: 0.99999999 is below 1 in
    // float64 but float32 rounds it to 1, where the base would be infinite.
    ['[0.99999999]', 'base_score 0.99999999 out of (0, 1)'],
    // 1e-46 is below half the smallest float32 subnormal (about 1.4e-45), so
    // float32 rounds it to 0.
    ['1e-46', 'base_score 1e-46 out of (0, 1)'],
  ])('throws BundleSchemaError for base_score %j', (baseScore, message) => {
    expectBundleSchemaError(
      () => predictTakeitScore(bundleWithModel(baseScore, [leaf(0)]), [1, 1]),
      message,
    );
  });

  it('throws BundleSchemaError when base_score gives no finite logit', () => {
    // 1e-40 is a float32 subnormal, so it is in (0, 1), but 1 / 1e-40 is past
    // the float32 maximum: the base comes out infinite. No real export can
    // write this; it fails closed.
    expectBundleSchemaError(
      () => predictTakeitScore(bundleWithModel('1e-40', [leaf(0)]), [1, 1]),
      'base_score 1e-40 gives no finite logit',
    );
  });

  it('throws BundleSchemaError for a non-numeric base_score', () => {
    expectBundleSchemaError(
      () => predictTakeitScore(bundleWithModel('garbage', [leaf(0)]), [1, 1]),
      'base_score not finite: garbage',
    );
  });

  it.each([
    // An empty split_conditions makes walkTree return an undefined leaf
    // value, and the sum becomes NaN. assertBundleCompat rejects this tree at
    // load; this is the scorer's own guard for a bundle that skipped
    // validation.
    [
      'an empty split_conditions',
      [{ ...leaf(0), split_conditions: [] }],
      'NaN',
    ],
    // Finite float32 leaves whose float32 sum overflows: 3e38 is below the
    // float32 maximum (3.4028e38), 6e38 is above it. The float64 sum of the
    // same leaves is finite, so a float64 sum would not throw.
    ['leaves summing past +float32 max', [leaf(3e38), leaf(3e38)], 'Infinity'],
    [
      'leaves summing past -float32 max',
      [leaf(-3e38), leaf(-3e38)],
      '-Infinity',
    ],
  ])(
    'throws BundleSchemaError when the summed logit is not finite: %s',
    (_label, trees, logit) => {
      expectBundleSchemaError(
        () => predictTakeitScore(bundleWithModel('0.5', trees), [1, 1]),
        `logit not finite: ${logit}`,
      );
    },
  );

  // A calibration that overflows float32 (applyIsotonic returns NaN or
  // Infinity, as sklearn does; see its tests above) must not become a stored
  // takeit_prob: the scorer throws, and takeit-detect.ts turns a throw into a
  // Sentry event and a null score. The bundle schema accepts such knots, and no
  // real calibrator has one.
  //
  // The knots in the applyIsotonic test above sit at x <= 1e-45, which no
  // margin reaches: the clamped sigmoid never gives a raw probability below
  // 3.006635794144578e-39. So this spline puts its first two knots where two
  // margins do reach, 16 float32 subnormal steps apart (2.2e-44, so the float32
  // slope 0.5 / 2.2e-44 overflows):
  //   first knot  3.006635794144578e-39 = raw at every margin <= float32(-88.7)
  //   second knot 3.006658214920007e-39 = raw at the next float32 margin up
  // Raw probabilities are XGBoost 3.4.1's, from a zero-tree booster given the
  // margin as base_margin: xgb.train({'objective': 'binary:logistic',
  // 'tree_method': 'hist'}, xgb.DMatrix(zeros, label=zeros, base_margin=m),
  // num_boost_round=0).predict(data). Calibrated values are sklearn 1.8.0's
  // transform of those raw values on this spline (recipe as in the applyIsotonic
  // block: X_thresholds_ and y_thresholds_ as float32 arrays, X_min_, X_max_,
  // increasing_ = True, _build_f). Each margin is a float32, so the margin
  // equals the leaf (base_score 0.5).
  describe('a calibration that overflows float32', () => {
    const FIRST_KNOT = 3.006635794144578e-39;
    const SECOND_KNOT = 3.006658214920007e-39;
    const overflowing: IsotonicSpline = {
      x_thresholds: [FIRST_KNOT, SECOND_KNOT, 1],
      y_thresholds: [0, 0.5, 1],
      out_of_bounds: 'clip',
    };
    const withOverflowingSpline = (margin: number): TakeitBundle => ({
      ...bundleWithModel('0.5', [leaf(margin)]),
      isotonic: overflowing,
    });

    it('is a bundle the loader accepts', () => {
      expect(() => assertBundleCompat(withOverflowingSpline(0))).not.toThrow();
    });

    it.each([
      // Clipped onto the first knot: dx = 0, Infinity * 0.
      [-1000, FIRST_KNOT, 'NaN'],
      [-88.69999694824219, FIRST_KNOT, 'NaN'],
      // On the second knot: segment 1, Infinity * 2.2e-44.
      [-88.69998931884766, SECOND_KNOT, 'Infinity'],
    ])(
      'margin %d reaches raw %d and throws a BundleSchemaError, not a calibrated %s',
      (margin, raw, calibrated) => {
        // The same margin on the ordinary spline gives the raw value that sits
        // on the knot, so the margin does reach the overflow.
        expect(
          predictTakeitScore(bundleWithModel('0.5', [leaf(margin)]), [0, 0])
            .prob_raw,
        ).toBe(raw);
        expect(applyIsotonic(overflowing, raw)).toBe(Number(calibrated));
        expectBundleSchemaError(
          () => predictTakeitScore(withOverflowingSpline(margin), [0, 0]),
          `prob_calibrated not finite: ${calibrated}`,
        );
      },
    );

    it.each([
      // Past the second knot the segments are ordinary again.
      // (-88.699981689453125 is the float32 two steps above float32(-88.7),
      // written out in full: a shorter literal loses precision for ESLint.)
      [-88.699981689453125, 3.006680635695436e-39, 0.5],
      [-88, 6.054601485195952e-39, 0.5],
      [0, 0.5, 0.75],
    ])(
      'margin %d, past the overflowing segment, scores raw %d and calibrated %d',
      (margin, raw, calibrated) => {
        expect(
          predictTakeitScore(withOverflowingSpline(margin), [0, 0]),
        ).toEqual({ prob_raw: raw, prob_calibrated: calibrated });
      },
    );
  });

  it('propagates a categorical-split refusal from any tree', () => {
    const bundle = bundleWithModel('0.5', [
      leaf(0),
      twoLevelTree([1, 0, 0, 0, 0]),
    ]);
    expectBundleSchemaError(
      () => predictTakeitScore(bundle, [-1, 9]),
      'categorical split at node 0 (split_type=1) is not supported',
    );
  });
});
