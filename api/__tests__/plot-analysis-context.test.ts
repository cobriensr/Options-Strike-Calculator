// @vitest-environment node

import { describe, it, expect } from 'vitest';

import {
  PLOT_REFERENCES,
  getPlotFindings,
} from '../_lib/plot-analysis-context.js';

// Top-level keys of ml/findings.json that no script writes any more: the six
// that eda.py wrote at the top level (removed in 7b0e5fb6b), `phase2`, and
// `backtest` (backtest.py was retired on 2026-12-04 with the grade it traded).
// The production row keeps them until the owner's refresh. eda.py now writes
// only flow_reliability and top_range_predictors, nested under `eda`.
const REMOVED_KEYS = [
  'phase2',
  'backtest',
  'structure_accuracy',
  'confidence_calibration',
  'flow_reliability',
  'majority_baseline',
  'top_correctness_predictors',
  'top_range_predictors',
];

// The 8 carousel plots built on the review grade, pulled on 2026-12-04. Five of
// them had an entry here; the other three (structure_by_vix, rolling_accuracy,
// pnl_distribution) never did.
const PULLED_PLOTS = [
  'structure_by_vix',
  'rolling_accuracy',
  'structure_confidence',
  'failure_heatmap',
  'confidence_over_time',
  'feature_importance_comparison',
  'backtest_equity',
  'pnl_distribution',
];

// The 5 plots that kept their place after the grade was stripped from them.
const STRIPPED_PLOTS = [
  'gex_vs_range',
  'timeline',
  'dark_pool_vs_range',
  'cone_consumption',
  'prev_day_transition',
];

describe('plot-analysis-context.ts', () => {
  // ============================================================
  // PLOT_REFERENCES
  // ============================================================
  describe('PLOT_REFERENCES', () => {
    const expectedPlots = [
      'correlations',
      'range_by_regime',
      'flow_reliability',
      'gex_vs_range',
      'timeline',
      'day_of_week',
      'stationarity',
      'dark_pool_vs_range',
      'cone_consumption',
      'prev_day_transition',
      'clusters_pca',
      'clusters_heatmap',
      'pin_settlement',
      'pin_time_decay',
      'pin_composite',
    ];

    it('contains all 15 expected plot names', () => {
      for (const name of expectedPlots) {
        expect(PLOT_REFERENCES).toHaveProperty(name);
      }
      expect(Object.keys(PLOT_REFERENCES)).toHaveLength(expectedPlots.length);
    });

    it('has no phase2_shap entry: its image and its findings section are gone', () => {
      expect(PLOT_REFERENCES).not.toHaveProperty('phase2_shap');
    });

    it.each(PULLED_PLOTS)(
      '%s, a plot pulled with the review grade, has no entry',
      (name) => {
        expect(PLOT_REFERENCES).not.toHaveProperty(name);
      },
    );

    it('names the backtest section nowhere', () => {
      for (const [name, ref] of Object.entries(PLOT_REFERENCES)) {
        expect(ref.findingsKeys, name).not.toContain('backtest');
      }
    });

    it.each(expectedPlots)('%s names no removed findings key', (name) => {
      const { findingsKeys } = PLOT_REFERENCES[name]!;
      for (const removed of REMOVED_KEYS) {
        expect(findingsKeys).not.toContain(removed);
      }
    });

    it.each([
      'correlations',
      'range_by_regime',
      'flow_reliability',
      'gex_vs_range',
      'timeline',
      'stationarity',
      'dark_pool_vs_range',
      'cone_consumption',
      'prev_day_transition',
    ])('%s reads the nested eda section', (name) => {
      expect(PLOT_REFERENCES[name]!.findingsKeys).toContain('eda');
    });

    it('every entry has findingsKeys as a non-empty string array', () => {
      for (const [, ref] of Object.entries(PLOT_REFERENCES)) {
        expect(Array.isArray(ref.findingsKeys)).toBe(true);
        expect(ref.findingsKeys.length).toBeGreaterThan(0);
        for (const key of ref.findingsKeys) {
          expect(typeof key).toBe('string');
          expect(key.length).toBeGreaterThan(0);
        }
      }
    });

    it('every entry has a non-empty description string', () => {
      for (const [, ref] of Object.entries(PLOT_REFERENCES)) {
        expect(typeof ref.description).toBe('string');
        expect(ref.description.length).toBeGreaterThan(0);
      }
    });

    it.each(Object.keys(PLOT_REFERENCES))(
      '%s describes no review grade, backtest or failure marker',
      (name) => {
        expect(PLOT_REFERENCES[name]!.description).not.toMatch(
          /correct|\bmiss|fail|backtest|majority|structure accuracy|confidence calibration/i,
        );
      },
    );

    it.each(STRIPPED_PLOTS)(
      '%s, a stripped chart, describes its remaining content and no accuracy',
      (name) => {
        expect(PLOT_REFERENCES[name]!.description).not.toMatch(/accura/i);
      },
    );

    it('describes the timeline’s orange bars, and the cone chart as one histogram of every day', () => {
      expect(PLOT_REFERENCES['timeline']!.description).toContain(
        'orange from 100 pts',
      );
      expect(PLOT_REFERENCES['cone_consumption']!.description).toContain(
        'over every day with the figure',
      );
    });

    it('correlations references eda alone, which holds the range predictor list', () => {
      const ref = PLOT_REFERENCES['correlations']!;
      expect(ref.findingsKeys).toEqual(['eda']);
    });

    it('pin_analysis plots all reference pin_analysis key', () => {
      const pinPlots = ['pin_settlement', 'pin_time_decay', 'pin_composite'];
      for (const name of pinPlots) {
        expect(PLOT_REFERENCES[name]!.findingsKeys).toEqual(['pin_analysis']);
      }
    });

    it('clustering plots both reference clustering key', () => {
      expect(PLOT_REFERENCES['clusters_pca']!.findingsKeys).toEqual([
        'clustering',
      ]);
      expect(PLOT_REFERENCES['clusters_heatmap']!.findingsKeys).toEqual([
        'clustering',
      ]);
    });
  });

  // ============================================================
  // getPlotFindings
  // ============================================================
  describe('getPlotFindings', () => {
    // The shape the pipeline saves today: `eda` holds only flow_reliability and
    // top_range_predictors, and `dataset` has no accuracy. The retired names at
    // the top level, `backtest` and `phase2` are what the row still holds until
    // the owner's refresh, so they are in the fixture to show no plot picks
    // them up.
    const sampleFindings: Record<string, unknown> = {
      dataset: {
        total_days: 150,
        labeled_days: 22,
        date_range: ['2026-02-11', '2026-12-03'],
      },
      eda: {
        top_range_predictors: [{ feature: 'gex_oi_t2', H: 9.9, p: 0.007 }],
        flow_reliability: { 'Market Tide': { rate: 0.61, n: 36 } },
      },
      top_correctness_predictors: ['frozen_april'],
      top_range_predictors: ['frozen_april'],
      flow_reliability: { frozen: 'april' },
      structure_accuracy: { frozen: 'april' },
      confidence_calibration: { frozen: 'april' },
      majority_baseline: { frozen: 'april' },
      backtest: { total_pnl: 4200, win_rate: 0.89 },
      clustering: { k: 3, silhouette: 0.42 },
      phase2: { accuracy: 0.75, top_features: ['vix1d'] },
      pin_analysis: { avg_error: 12.3, hit_rate_10: 0.45 },
    };

    it('returns matching findings keys for a known plot', () => {
      const result = getPlotFindings('correlations', sampleFindings);
      expect(result).toHaveProperty('eda');
      expect(result['eda']).toBe(sampleFindings['eda']);
    });

    it.each(Object.keys(PLOT_REFERENCES))(
      '%s slice carries no removed top-level key',
      (name) => {
        const result = getPlotFindings(name, sampleFindings);
        for (const removed of REMOVED_KEYS) {
          expect(result).not.toHaveProperty(removed);
        }
      },
    );

    it('returns an empty object for phase2_shap, which has no entry any more', () => {
      expect(getPlotFindings('phase2_shap', sampleFindings)).toEqual({});
    });

    it.each(PULLED_PLOTS)(
      'returns an empty object for %s, which has no entry any more',
      (name) => {
        expect(getPlotFindings(name, sampleFindings)).toEqual({});
      },
    );

    it('always includes dataset metadata when present', () => {
      const result = getPlotFindings('correlations', sampleFindings);
      expect(result).toHaveProperty('dataset');
      expect(result['dataset']).toEqual(sampleFindings['dataset']);
    });

    it('includes dataset even for plots that do not reference it', () => {
      const result = getPlotFindings('clusters_pca', sampleFindings);
      expect(result).toHaveProperty('clustering');
      expect(result).toHaveProperty('dataset');
    });

    it('returns empty object for unknown plot name', () => {
      const result = getPlotFindings('nonexistent_plot', sampleFindings);
      expect(result).toEqual({});
    });

    it('returns empty object for empty string plot name', () => {
      const result = getPlotFindings('', sampleFindings);
      expect(result).toEqual({});
    });

    it('omits findings keys not present in the findings object', () => {
      const sparseFindings: Record<string, unknown> = {
        eda: { rows: 10 },
        // missing dataset
      };
      const result = getPlotFindings('correlations', sparseFindings);
      expect(result).toEqual({ eda: { rows: 10 } });
      // No dataset in sparse findings, so should not be present
      expect(result).not.toHaveProperty('dataset');

      // timeline names eda only, so a row with just dataset gives it just
      // dataset
      expect(getPlotFindings('timeline', { dataset: { days: 5 } })).toEqual({
        dataset: { days: 5 },
      });
    });

    it('returns only dataset when findings keys are all missing', () => {
      const onlyDataset: Record<string, unknown> = {
        dataset: { days: 5 },
      };
      const result = getPlotFindings('correlations', onlyDataset);
      expect(result).toEqual({ dataset: { days: 5 } });
    });

    it('handles empty findings object', () => {
      const result = getPlotFindings('correlations', {});
      expect(result).toEqual({});
    });

    it('slices correct keys for flow_reliability plot', () => {
      const result = getPlotFindings('flow_reliability', sampleFindings);
      // The flow reliability result is the one nested in eda
      expect(result['eda']).toBe(sampleFindings['eda']);
      expect(result).toHaveProperty('dataset');
      // Should NOT include keys from other plots
      expect(result).not.toHaveProperty('backtest');
      expect(result).not.toHaveProperty('clustering');
    });

    it('slices correct keys for timeline plot', () => {
      const result = getPlotFindings('timeline', sampleFindings);
      expect(Object.keys(result).sort()).toEqual(['dataset', 'eda']);
    });

    it('preserves the original data references (no deep copy)', () => {
      const result = getPlotFindings('clusters_pca', sampleFindings);
      expect(result['clustering']).toBe(sampleFindings['clustering']);
    });
  });
});
