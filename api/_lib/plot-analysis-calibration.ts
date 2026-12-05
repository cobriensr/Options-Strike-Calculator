/**
 * Calibration examples for ML plot analysis.
 *
 * Initially empty -- populated after the first pipeline run when the
 * developer reviews and edits the uncalibrated output into
 * gold-standard examples. Each entry maps a plot name to the ideal
 * analysis text that Claude should have produced, used as a few-shot
 * calibration signal inside the cached system prompt.
 */

export const PLOT_CALIBRATIONS: Record<string, string> = {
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
  flow_q1_distributions: '',
  flow_q2_time_of_day: '',
  flow_q3_directional: '',
  flow_q4_returns_by_rule: '',
  flow_q5_premium_vs_return: '',
  nope_direction_by_sign: '',
  nope_mt_agreement: '',
  nope_flips_vs_range: '',
  nope_cumdelta_vs_move: '',
  nope_magnitude_vs_move: '',
};

export function getPlotCalibration(plotName: string): string {
  return PLOT_CALIBRATIONS[plotName] ?? '';
}
