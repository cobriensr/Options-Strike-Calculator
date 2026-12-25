/**
 * Calibration examples for ML plot analysis.
 *
 * Initially empty -- populated after the first pipeline run when the
 * developer reviews and edits the uncalibrated output into
 * gold-standard examples. Each entry maps a plot name to the ideal
 * analysis text that Claude should have produced, used as a few-shot
 * calibration signal inside the cached system prompt.
 *
 * The keys are the charts the carousel lists (`ML_PLOT_GROUPS`), the only
 * ones `analyze-plots` sends to Claude. The `Record<MLPlotName, string>` type
 * makes the compiler reject a listed chart with no entry and an entry for a
 * chart that isn't listed.
 */

import type { MLPlotName } from '../../src/data/ml-plot-groups.js';

export const PLOT_CALIBRATIONS: Record<MLPlotName, string> = {
  correlations: '',
  range_by_regime: '',
  flow_reliability: '',
  gex_vs_range: '',
  timeline: '',
  day_of_week: '',
  stationarity: '',
  dark_pool_vs_range: '',
  cone_consumption: '',
  prev_day_transition: '',
  clusters_pca: '',
  clusters_heatmap: '',
  pin_settlement: '',
  pin_time_decay: '',
  pin_composite: '',
  flow_by_vix: '',
  cluster_transitions: '',
};

export function getPlotCalibration(plotName: string): string {
  // The narrow record won't take a plain string index.
  return (PLOT_CALIBRATIONS as Record<string, string>)[plotName] ?? '';
}
