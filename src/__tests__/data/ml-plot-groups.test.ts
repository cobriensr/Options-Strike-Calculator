// @vitest-environment node
import { describe, it, expect, expectTypeOf } from 'vitest';
import {
  ML_PLOT_GROUPS,
  PUBLIC_ML_PLOT_NAMES,
  isPublicMLPlotName,
  type MLPlotName,
} from '../../data/ml-plot-groups';

// The carousel's charts, written out by hand so a change to the module's list
// fails here instead of passing by comparing the list to itself.
const LISTED_NAMES = [
  'timeline',
  'stationarity',
  'correlations',
  'range_by_regime',
  'gex_vs_range',
  'day_of_week',
  'flow_reliability',
  'dark_pool_vs_range',
  'flow_by_vix',
  'clusters_pca',
  'clusters_heatmap',
  'cluster_transitions',
  'pin_settlement',
  'pin_time_decay',
  'pin_composite',
  'prev_day_transition',
  'cone_consumption',
];

// api/ml/plot-image.ts limits each address to this many requests a minute.
const PLOT_IMAGE_LIMIT_PER_MINUTE = 30;

describe('ML_PLOT_GROUPS', () => {
  it('lists the six groups in the carousel order', () => {
    expect(ML_PLOT_GROUPS.map((g) => g.label)).toEqual([
      'Overview',
      'Regime',
      'Flow & Pool',
      'Clustering',
      'Pin Risk',
      'Transitions',
    ]);
  });

  it('lists the 17 carousel charts, group by group, in order', () => {
    expect(ML_PLOT_GROUPS.flatMap((g) => g.plots)).toEqual(LISTED_NAMES);
  });

  it('never repeats a name across groups', () => {
    const all = ML_PLOT_GROUPS.flatMap((g) => g.plots);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('PUBLIC_ML_PLOT_NAMES', () => {
  it('holds exactly the names in the groups', () => {
    const total = ML_PLOT_GROUPS.reduce((sum, g) => sum + g.plots.length, 0);
    expect(PUBLIC_ML_PLOT_NAMES.size).toBe(total);
    expect([...PUBLIC_ML_PLOT_NAMES].sort()).toEqual([...LISTED_NAMES].sort());
  });

  it("stays within plot-image's per-minute limit", () => {
    expect(PUBLIC_ML_PLOT_NAMES.size).toBeLessThanOrEqual(
      PLOT_IMAGE_LIMIT_PER_MINUTE,
    );
  });
});

describe('isPublicMLPlotName', () => {
  it.each(LISTED_NAMES)('accepts the listed chart %s', (name) => {
    expect(isPublicMLPlotName(name)).toBe(true);
  });

  it.each([
    // An unlisted chart that has analysis config today.
    ['flow_q1_distributions', 'an unlisted chart'],
    ['nope_mt_agreement', 'an unlisted chart'],
    // A name that lost its place when the review-grade charts were pulled.
    ['phase2_shap', 'a pulled chart'],
    ['vega-spike-1', 'a vega chart'],
    ['Timeline', 'a case variant'],
    ['TIMELINE', 'a case variant'],
    ['timeline ', 'a name with a trailing space'],
    // Names an object-key lookup would let through: all pass plot-image's regex.
    ['constructor', 'an Object.prototype name'],
    ['__proto__', 'an Object.prototype name'],
    ['toString', 'an Object.prototype name'],
    ['hasOwnProperty', 'an Object.prototype name'],
    ['valueOf', 'an Object.prototype name'],
    ['', 'the empty string'],
  ])('rejects %j (%s)', (name) => {
    expect(isPublicMLPlotName(name)).toBe(false);
  });

  it('narrows a string to MLPlotName', () => {
    const name: string = 'timeline';
    if (!isPublicMLPlotName(name)) throw new Error('timeline must be listed');
    // Checked by tsc: fails to type-check if the guard stops narrowing.
    expectTypeOf(name).toEqualTypeOf<MLPlotName>();
  });
});
