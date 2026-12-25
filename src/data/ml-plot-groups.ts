/**
 * The charts the ML Insights carousel shows, by group. The carousel reads this
 * list to draw its tabs, and `/api/ml/plot-image` and `/api/ml/plots` read it
 * to decide what to serve: a chart is public only by being listed here.
 *
 * Adding a name publishes its PNG and its Claude write-up to anyone, with no
 * login. Add only an aggregate chart that the data-licensing rule lets the
 * public see (CLAUDE.md, "Data-licensing rule"), never per-alert or per-trade
 * Unusual Whales or GEXBot data.
 *
 * Keep the total at or under 30: `api/ml/plot-image.ts` limits each address to
 * 30 requests a minute, and flipping through every chart is one request each.
 */
export const ML_PLOT_GROUPS = [
  { label: 'Overview', plots: ['timeline', 'stationarity', 'correlations'] },
  {
    label: 'Regime',
    plots: ['range_by_regime', 'gex_vs_range', 'day_of_week'],
  },
  {
    label: 'Flow & Pool',
    plots: ['flow_reliability', 'dark_pool_vs_range', 'flow_by_vix'],
  },
  {
    label: 'Clustering',
    plots: ['clusters_pca', 'clusters_heatmap', 'cluster_transitions'],
  },
  {
    label: 'Pin Risk',
    plots: ['pin_settlement', 'pin_time_decay', 'pin_composite'],
  },
  {
    label: 'Transitions',
    plots: ['prev_day_transition', 'cone_consumption'],
  },
] as const satisfies readonly { label: string; plots: readonly string[] }[];

export type MLPlotName = (typeof ML_PLOT_GROUPS)[number]['plots'][number];

export const PUBLIC_ML_PLOT_NAMES: ReadonlySet<MLPlotName> = new Set(
  ML_PLOT_GROUPS.flatMap((group) => group.plots),
);

/**
 * True when `name` is a listed chart. A set lookup, never an object-key one,
 * so `constructor`, `__proto__` and `toString` (all of which pass
 * `plot-image`'s name check) are rejected.
 */
export function isPublicMLPlotName(name: string): name is MLPlotName {
  // `.has` on the narrow set won't take a plain string.
  return (PUBLIC_ML_PLOT_NAMES as ReadonlySet<string>).has(name);
}
