// @vitest-environment node

import { describe, it, expect } from 'vitest';

import {
  PLOT_REFERENCES,
  getPlotFindings,
} from '../_lib/plot-analysis-context.js';

// Top-level keys of ml/findings.json that no script writes any more (removed in
// 7b0e5fb6b). eda.py writes the last six nested under `eda`.
const REMOVED_KEYS = [
  'phase2',
  'structure_accuracy',
  'confidence_calibration',
  'flow_reliability',
  'majority_baseline',
  'top_correctness_predictors',
  'top_range_predictors',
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
      'structure_confidence',
      'day_of_week',
      'stationarity',
      'failure_heatmap',
      'dark_pool_vs_range',
      'cone_consumption',
      'prev_day_transition',
      'confidence_over_time',
      'feature_importance_comparison',
      'backtest_equity',
      'clusters_pca',
      'clusters_heatmap',
      'pin_settlement',
      'pin_time_decay',
      'pin_composite',
    ];

    it('contains all 20 expected plot names', () => {
      for (const name of expectedPlots) {
        expect(PLOT_REFERENCES).toHaveProperty(name);
      }
      expect(Object.keys(PLOT_REFERENCES)).toHaveLength(expectedPlots.length);
    });

    it('has no phase2_shap entry: its image and its findings section are gone', () => {
      expect(PLOT_REFERENCES).not.toHaveProperty('phase2_shap');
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
      'structure_confidence',
      'stationarity',
      'failure_heatmap',
      'dark_pool_vs_range',
      'cone_consumption',
      'prev_day_transition',
      'confidence_over_time',
      'feature_importance_comparison',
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

    it('correlations references eda alone, which holds both predictor lists', () => {
      const ref = PLOT_REFERENCES['correlations']!;
      expect(ref.findingsKeys).toEqual(['eda']);
    });

    it('feature_importance_comparison says its right panel may be the no-model placeholder', () => {
      expect(
        PLOT_REFERENCES['feature_importance_comparison']!.description,
      ).toContain('No morning-safe model run yet');
    });

    it('backtest_equity references only backtest', () => {
      const ref = PLOT_REFERENCES['backtest_equity']!;
      expect(ref.findingsKeys).toEqual(['backtest']);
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
    // The shape eda.py saves today: the predictor and accuracy results nested
    // under `eda`. The same names at the top level, and `phase2`, are what the
    // row still holds until the owner's refresh, so they are in the fixture to
    // show no plot picks them up.
    const sampleFindings: Record<string, unknown> = {
      dataset: { days: 39, start: '2026-01-15', end: '2026-03-20' },
      eda: {
        top_correctness_predictors: ['gex_vol_t1', 'charm_slope'],
        top_range_predictors: ['vix', 'gex_oi_t1'],
        flow_reliability: { spy_etf: 0.61, market_tide: 0.58 },
        structure_accuracy: { pcs: 0.92, ccs: 0.88, ic: 1.0 },
        confidence_calibration: { high: 0.96, moderate: 0.85 },
        majority_baseline: { structure: 'CALL CREDIT SPREAD', rate: 0.545 },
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

    it('always includes dataset metadata when present', () => {
      const result = getPlotFindings('correlations', sampleFindings);
      expect(result).toHaveProperty('dataset');
      expect(result['dataset']).toEqual(sampleFindings['dataset']);
    });

    it('includes dataset even for plots that do not reference it', () => {
      const result = getPlotFindings('backtest_equity', sampleFindings);
      expect(result).toHaveProperty('backtest');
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

      // feature_importance_comparison names eda only, so a row with just
      // dataset gives it just dataset
      expect(
        getPlotFindings('feature_importance_comparison', {
          dataset: { days: 5 },
        }),
      ).toEqual({ dataset: { days: 5 } });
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

    it('slices correct keys for feature_importance_comparison', () => {
      const result = getPlotFindings(
        'feature_importance_comparison',
        sampleFindings,
      );
      expect(Object.keys(result).sort()).toEqual(['dataset', 'eda']);
    });

    it('preserves the original data references (no deep copy)', () => {
      const result = getPlotFindings('backtest_equity', sampleFindings);
      expect(result['backtest']).toBe(sampleFindings['backtest']);
    });
  });
});
