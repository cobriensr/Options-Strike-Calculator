/**
 * The vega spike rule: detectSpike judges one bar against the bars before it,
 * and findSpikes runs it over the last bars of a day. No DB access.
 * api/cron/monitor-vega-spike.ts chooses the bars.
 */

import {
  VEGA_SPIKE_FLOORS,
  VEGA_SPIKE_Z_SCORE_THRESHOLD,
  VEGA_SPIKE_VS_PRIOR_MAX_RATIO,
  VEGA_SPIKE_MIN_BARS_ELAPSED,
} from './constants.js';

// ── Types ───────────────────────────────────────────────────

export interface VegaFlowBar {
  /** A `Date` from the DB driver (TIMESTAMPTZ); tests pass ISO strings. */
  timestamp: string | Date;
  dir_vega_flow: string | number;
}

export interface SpikeResult {
  ticker: string;
  timestamp: string | Date;
  dirVegaFlow: number;
  score: number;
  vsPriorMax: number;
  priorMax: number;
  baselineMad: number;
  barsElapsed: number;
}

// ── Pure detection helpers ──────────────────────────────────

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/**
 * Detects whether the last bar in `bars` is a vega spike.
 *
 * @param ticker - 'SPY' or 'QQQ'
 * @param bars   - Today's all-expiries 1-min bars for this ticker, one per
 *                 minute, ordered ascending. Must have at least
 *                 VEGA_SPIKE_MIN_BARS_ELAPSED + 1 entries.
 * @returns SpikeResult if all 4 gates pass, null otherwise.
 */
export function detectSpike(
  ticker: string,
  bars: VegaFlowBar[],
): SpikeResult | null {
  // Gate 4: need at least MIN_BARS_ELAPSED + 1 bars total (baseline + candidate)
  if (bars.length < VEGA_SPIKE_MIN_BARS_ELAPSED + 1) return null;

  const candidate = bars.at(-1)!;
  const baseline = bars.slice(0, -1);
  const barsElapsed = baseline.length;

  const candAbs = Math.abs(Number(candidate.dir_vega_flow));
  const floor = VEGA_SPIKE_FLOORS[ticker] ?? 0;

  // Gate 1: absolute floor
  if (candAbs < floor) return null;

  const priorAbs = baseline.map((b) => Math.abs(Number(b.dir_vega_flow)));
  const priorAbsSorted = [...priorAbs].sort((a, b) => a - b);
  const priorMax = Math.max(...priorAbs);

  // Gate 2: ratio vs prior max
  if (candAbs < VEGA_SPIKE_VS_PRIOR_MAX_RATIO * priorMax) return null;

  // Gate 3: robust z-score using median + MAD
  const med = median(priorAbsSorted);
  const deviations = priorAbsSorted.map((x) => Math.abs(x - med));
  const mad = median(deviations.sort((a, b) => a - b));
  const safeMad = Math.max(mad, 1);
  const score = candAbs / safeMad;
  if (score < VEGA_SPIKE_Z_SCORE_THRESHOLD) return null;

  return {
    ticker,
    timestamp: candidate.timestamp,
    dirVegaFlow: Number(candidate.dir_vega_flow),
    score,
    vsPriorMax: candAbs / priorMax,
    priorMax,
    baselineMad: safeMad,
    barsElapsed,
  };
}

/**
 * Runs detectSpike on each of the last `last` bars, each against the bars
 * before it, and returns the hits, oldest first. A `last` longer than `bars`
 * means every bar.
 */
export function findSpikes(
  ticker: string,
  bars: VegaFlowBar[],
  last: number,
): SpikeResult[] {
  const hits: SpikeResult[] = [];
  for (let i = Math.max(bars.length - last, 0); i < bars.length; i++) {
    const hit = detectSpike(ticker, bars.slice(0, i + 1));
    if (hit) hits.push(hit);
  }
  return hits;
}
