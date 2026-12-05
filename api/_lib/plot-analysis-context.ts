/**
 * Plot reference metadata and findings data slicing for ML plot analysis.
 *
 * Maps each plot to the relevant sections of findings.json so the
 * user message sent to Claude contains only the data pertinent to
 * the plot being analyzed.
 *
 * eda.py saves its flow reliability and range predictor ranking nested under
 * `eda`. The same names at the top level of the row, the grade-based results
 * eda.py wrote before it was stripped of the review grade (structure accuracy,
 * confidence calibration, majority baseline, correctness predictors), `phase2`
 * and `backtest` are retired: no script writes them, so a plot that named one
 * would read frozen April values. A plot that wants one of the two live results
 * names `eda`.
 */

export interface PlotReference {
  /** Which findings.json keys contain data relevant to this plot */
  findingsKeys: string[];
  /** Brief description for the user message */
  description: string;
}

/** Maps plot filename (without .png) to its metadata */
export const PLOT_REFERENCES: Record<string, PlotReference> = {
  correlations: {
    findingsKeys: ['eda'],
    description:
      'Feature correlation heatmap of 24 key ML features across ' +
      'volatility, GEX, flow, dark pool, options volume, and IV groups',
  },
  range_by_regime: {
    findingsKeys: ['eda'],
    description:
      'Box plots of SPX day range (pts) segmented by charm pattern, ' +
      'VIX regime, and GEX OI regime with individual day swarm overlay',
  },
  flow_reliability: {
    findingsKeys: ['eda'],
    description:
      'Horizontal bar chart ranking 7 flow sources by directional ' +
      'prediction accuracy with Wilson confidence intervals',
  },
  gex_vs_range: {
    findingsKeys: ['eda'],
    description:
      'Scatter plot of GEX OI (billions) vs day range (pts), ' +
      'colored by charm pattern',
  },
  timeline: {
    findingsKeys: ['eda'],
    description:
      '4-panel daily timeline: day range bars (orange from 100 pts), ' +
      'VIX/VIX1D lines, GEX OI bars, and flow agreement bars',
  },
  day_of_week: {
    findingsKeys: ['eda'],
    description:
      'Box plot of day range by day of week (Mon-Fri) with ' +
      'mean/median annotations and individual day swarm overlay',
  },
  stationarity: {
    findingsKeys: ['eda'],
    description:
      'Multi-panel rolling mean chart for VIX, GEX OI, day range, ' +
      'flow agreement, DP premium, options PCR, and IV open to ' +
      'assess feature stationarity over the dataset window',
  },
  dark_pool_vs_range: {
    findingsKeys: ['eda'],
    description:
      'Scatter of dark pool total premium ($B) vs day range, ' +
      'colored by support/resistance ratio',
  },
  cone_consumption: {
    findingsKeys: ['eda'],
    description:
      'Histogram of the opening range cone % consumed at entry, ' +
      'over every day with the figure, with a 65% reference line',
  },
  prev_day_transition: {
    findingsKeys: ['eda'],
    description:
      'Dual scatter: previous day range vs today range, and ' +
      'previous day VIX change vs today range',
  },
  clusters_pca: {
    findingsKeys: ['clustering'],
    description:
      'PCA scatter (PC1 vs PC2) of day type clusters with 95% ' +
      'confidence ellipses, date annotations, and color-coded ' +
      'cluster assignments',
  },
  clusters_heatmap: {
    findingsKeys: ['clustering'],
    description:
      'Z-scored feature heatmap showing mean feature values per ' +
      'cluster for VIX, VIX1D/VIX ratio, GEX OI, flow agreement, ' +
      'charm slope, dark pool S/R ratio, options PCR, and IV open',
  },
  pin_settlement: {
    findingsKeys: ['pin_analysis'],
    description:
      'Scatter of proximity-weighted centroid prediction error vs ' +
      'absolute error, colored by confidence tier (HIGH/MEDIUM/LOW) ' +
      'with +/-10 and +/-20 pt reference bands',
  },
  pin_time_decay: {
    findingsKeys: ['pin_analysis'],
    description:
      'Line chart showing average distance from prox-centroid to ' +
      'settlement across 5 time checkpoints (T-4hr through final ' +
      'snapshot) demonstrating prediction improvement near close',
  },
  pin_composite: {
    findingsKeys: ['pin_analysis'],
    description:
      'Bar chart comparing always-0DTE, always-1DTE, and composite ' +
      '(concentration-gated) strategies by avg distance to settlement ' +
      'with +/-10 pt hit rates annotated',
  },
};

/** Get the findings data slice relevant to a specific plot */
export function getPlotFindings(
  plotName: string,
  findings: Record<string, unknown>,
): Record<string, unknown> {
  const ref = PLOT_REFERENCES[plotName];
  if (!ref) return {};
  const slice: Record<string, unknown> = {};
  for (const key of ref.findingsKeys) {
    if (findings[key] !== undefined) slice[key] = findings[key];
  }
  // Always include dataset metadata
  if (findings['dataset']) slice['dataset'] = findings['dataset'];
  return slice;
}
