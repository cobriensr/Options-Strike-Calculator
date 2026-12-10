// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
  BundleSchemaError as BundleSchemaErrorFromSchema,
  TakeitBundleSchema,
  validateBundle,
} from '../_lib/takeit-bundle-schema.js';
import { BundleSchemaError } from '../_lib/takeit-score.js';

const minimalValidBundle = {
  version: 'v2026-05-16',
  alert_type: 'lottery' as const,
  trained_on_date: '2026-05-16',
  win_label_threshold_pct: 20,
  xgb_json_schema: '2.1',
  feature_cols: ['dte', 'trigger_vol_to_oi_window'],
  top_tickers: ['SPY', 'QQQ'],
  categorical_cols: ['option_type'],
  feature_derivation_constants: { AGGRESSIVE_ASK_PCT_THRESHOLD: 0.7 },
  xgb_model: {
    learner: {
      learner_model_param: { base_score: '0.5' },
      gradient_booster: {
        model: {
          trees: [
            {
              left_children: [-1],
              right_children: [-1],
              split_indices: [0],
              split_conditions: [0.5],
              default_left: [1],
              base_weights: [0.1],
            },
          ],
        },
      },
    },
  },
  isotonic: {
    x_thresholds: [0, 0.5, 1],
    y_thresholds: [0, 0.5, 1],
  },
};

describe('validateBundle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a minimal valid bundle', () => {
    expect(() => validateBundle(minimalValidBundle)).not.toThrow();
  });

  it('throws BundleSchemaError on a missing required field', () => {
    const broken = { ...minimalValidBundle } as Record<string, unknown>;
    delete broken.feature_cols;
    expect(() => validateBundle(broken)).toThrow(BundleSchemaError);
  });

  it('throws BundleSchemaError when isotonic arrays have different lengths', () => {
    const broken = {
      ...minimalValidBundle,
      isotonic: { x_thresholds: [0, 1], y_thresholds: [0, 0.5, 1] },
    };
    expect(() => validateBundle(broken)).toThrow(BundleSchemaError);
  });

  it('throws BundleSchemaError when the trees array is empty', () => {
    const broken = {
      ...minimalValidBundle,
      xgb_model: {
        learner: {
          learner_model_param: { base_score: '0.5' },
          gradient_booster: { model: { trees: [] } },
        },
      },
    };
    expect(() => validateBundle(broken)).toThrow(BundleSchemaError);
  });

  it('throws BundleSchemaError on unknown alert_type', () => {
    const broken = { ...minimalValidBundle, alert_type: 'something_else' };
    expect(() => validateBundle(broken)).toThrow(BundleSchemaError);
  });

  it('accepts optional metrics_snapshot', () => {
    const withMetrics = {
      ...minimalValidBundle,
      metrics_snapshot: { oof_auc: 0.77, n_train_rows: 1000 },
    };
    expect(() => validateBundle(withMetrics)).not.toThrow();
  });

  it('error message includes the failing field path', () => {
    const broken = { ...minimalValidBundle } as Record<string, unknown>;
    delete broken.feature_cols;
    expect(() => validateBundle(broken)).toThrowError(/feature_cols/);
  });

  it.each([null, 'not an object', 42])(
    'names the root as the failing place for the non-object input %j',
    (input) => {
      expect(() => validateBundle(input)).toThrow(BundleSchemaError);
      expect(() => validateBundle(input)).toThrow(
        /^TakeitBundle validation failed at <root>: /,
      );
    },
  );

  // A failed safeParse always carries at least one issue, so only a stub of
  // the Zod result reaches the "no issue" wording.
  it('still throws a BundleSchemaError when the failed result lists no issue', () => {
    vi.spyOn(TakeitBundleSchema, 'safeParse').mockReturnValue({
      success: false,
      error: new z.ZodError([]) as z.ZodError<
        z.infer<typeof TakeitBundleSchema>
      >,
    });

    expect(() => validateBundle(minimalValidBundle)).toThrow(BundleSchemaError);
    expect(() => validateBundle(minimalValidBundle)).toThrow(
      'TakeitBundle validation failed at <root>: unknown validation failure',
    );
  });

  it('returns the validated data on success', () => {
    const result = validateBundle(minimalValidBundle);
    expect(result.alert_type).toBe('lottery');
    expect(result.feature_cols).toHaveLength(2);
  });
});

// The class is defined in takeit-bundle-schema and re-exported by
// takeit-score, whose importers (the loader, the detectors) match it with
// instanceof. One class under both names keeps those checks true.
describe('BundleSchemaError export', () => {
  it('is the same class from takeit-score and takeit-bundle-schema', () => {
    expect(BundleSchemaErrorFromSchema).toBeTypeOf('function');
    expect(BundleSchemaError).toBe(BundleSchemaErrorFromSchema);
  });

  it('is an Error named BundleSchemaError, and what validateBundle throws', () => {
    let thrown: unknown;
    try {
      validateBundle(null);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BundleSchemaErrorFromSchema);
    expect(thrown).toBeInstanceOf(BundleSchemaError);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('BundleSchemaError');
  });
});

// Smoke-test that the schema is exported correctly.
describe('TakeitBundleSchema export', () => {
  it('is a Zod object schema', () => {
    expect(typeof TakeitBundleSchema.safeParse).toBe('function');
  });
});
