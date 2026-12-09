/**
 * Pure aggregation helpers for the per-ticker rollup header in
 * Silent Boom and Lottery Finder. Spec:
 * docs/superpowers/specs/ticker-rollup-aggregates-2026-05-15.md
 *
 * Each panel maps its native alert/fire shape into `RollupAlertSummary[]`
 * and feeds it to `computeRollupAggregates()`. The shape is intentionally
 * minimal — only the fields needed by the five chips.
 */

import type { AnchorLegKind } from '../types/spread-legs.js';
import { compactMagnitude, ROUNDED_TO_ZERO } from './compact-figure.js';
import { getCTTime } from './timezone.js';

export interface RollupAlertSummary {
  /** 'C' for call, 'P' for put — matches the project-wide OptionType. */
  optionType: 'C' | 'P';
  /** Market Tide NCP - NPP at trigger time. Null = pre-Phase-4 row. */
  mktTideDiff: number | null;
  /** Phase 4 direction-gate flag. */
  directionGated: boolean;
  /** ISO timestamp at fire/trigger (CT-anchored or UTC; we only diff). */
  triggeredAt: string;
  strike: number;
  /**
   * Per-ticker cumulative NCP − NPP at trigger time. Null when the
   * feed lacks the fire-time snapshot (pre-#158 rows or outside-WS-
   * universe tickers). Sign-only — no deadband.
   */
  tickerNetFlowAtFire: number | null;
  /**
   * Trigger-window premium in dollars (entry price × contracts × 100).
   * Optional so older callers / shapes without size data still compile;
   * null/undefined rows simply don't contribute to `totalPremium`.
   */
  premium?: number | null;
  /**
   * Per-alert "intensity" used by the burst-storm badge — panel-
   * specific by design: SilentBoom passes spikeRatio (multiplier vs
   * 4-bucket baseline), Lottery passes fireCount (re-trigger count
   * on the chain). Each panel sets its own threshold via the
   * `intensityThreshold` arg on isBurstStorm(). Optional; rows
   * without a value contribute nothing to `maxIntensity`.
   */
  intensity?: number | null;
  /**
   * Per-fire entry price ($/contract) at trigger. Optional — only the
   * "strong" conviction tier (isStrongConviction) consumes it; rows
   * without it can't qualify for that tier. Distinct from `premium`
   * (entry × size × 100, an aggregate $ figure).
   */
  entryPrice?: number | null;
  /**
   * Exchange trade-code kind of the fire's anchor print. The legs of one
   * multi-leg order each arrive as their own fire, so `multi_leg` rows that
   * share a `triggeredAt` instant count as ONE print in
   * {@link RollupAggregates.printCount}, the count every conviction predicate
   * reads (owner decision 2026-12-09: exclude multi-leg). `single`,
   * `stock_tied` and null/absent rows count one each.
   *
   * Neither feed exposes an anchor-print or order id. Both do carry a leg set
   * (`LotteryFire.spreadLeg.legs`, `SilentBoomAlert.spreadLegs`), and the key
   * leaves it out on purpose: the instant can only merge prints, so at worst
   * it undercounts, while a leg set that differs between the legs of one
   * order would split that order and bring back the over-count. Two known
   * limits: Silent Boom's `triggeredAt` is the 5-minute `bucketCt`, so all
   * `multi_leg` alerts of a ticker in one bucket count as one; and Lottery
   * legs merge only when their latest fires share the exact trigger instant.
   */
  anchorLegKind?: AnchorLegKind | null;
}

export type Bias = 'bull' | 'bear' | 'mixed';

export type TideAggregate =
  | { dir: 'up' | 'down'; align: 'aligned' | 'counter' }
  | { dir: 'mixed'; align: 'mixed' }
  | { dir: 'unknown'; align: 'unknown' };

export interface RollupAggregates {
  bias: Bias | null;
  tide: TideAggregate;
  /**
   * Distinct prints behind the rows: every row counts one, except that
   * `multi_leg` rows sharing one `triggeredAt` instant count one together
   * (they are the legs of one order). Equals the row count when no row is
   * `multi_leg`. {@link isHighConviction}, {@link isStrongConviction} and
   * {@link findEarliestConvictionWindow} all read this, so one number decides
   * whether a cluster has enough fires; `spreadMinutes` still uses every row.
   */
  printCount: number;
  /**
   * Minutes from the first to the last fire. Null when fewer than two rows
   * have a parseable timestamp (no spread to measure); 0 when they share one
   * instant.
   */
  spreadMinutes: number | null;
  gatedCount: number;
  /**
   * Min/max strike across distinct strike values (a 68C and a 68P count
   * once at 68 — chain anchor matters more than side for concentration).
   * Null when fewer than 2 distinct strikes.
   */
  strikeRange: { min: number; max: number; spreadPts: number } | null;
  /**
   * Sum of `premium` across rows where it was provided. Null when no
   * row contributed (every row had a null/undefined premium).
   */
  totalPremium: number | null;
  /**
   * Max `intensity` across rows where it was provided. Null when no
   * row contributed. Used by the burst-storm badge — interpretation
   * (spike-ratio vs fire-count etc.) is panel-specific.
   */
  maxIntensity: number | null;
  /** Per-ticker net flow direction aggregation. Same shape as `tide`. */
  flow: TideAggregate;
}

export function computeRollupAggregates(
  rows: readonly RollupAlertSummary[],
): RollupAggregates {
  if (rows.length === 0) {
    return {
      bias: null,
      tide: { dir: 'unknown', align: 'unknown' },
      flow: { dir: 'unknown', align: 'unknown' },
      printCount: 0,
      spreadMinutes: null,
      gatedCount: 0,
      strikeRange: null,
      totalPremium: null,
      maxIntensity: null,
    };
  }

  const bias = computeBias(rows);
  const tide = computeTide(rows, bias);
  const flow = computeFlow(rows, bias);
  const spreadMinutes = computeSpreadMinutes(rows);
  const gatedCount = rows.reduce((n, r) => n + (r.directionGated ? 1 : 0), 0);
  const strikeRange = computeStrikeRange(rows);
  const totalPremium = computeTotalPremium(rows);
  const maxIntensity = computeMaxIntensity(rows);

  return {
    bias,
    tide,
    flow,
    printCount: countPrints(rows),
    spreadMinutes,
    gatedCount,
    strikeRange,
    totalPremium,
    maxIntensity,
  };
}

/**
 * Distinct prints among `rows`. The legs of one multi-leg order each arrive as
 * a separate fire at the same instant, so `multi_leg` rows collapse by parsed
 * instant (epoch ms, so "…:30Z" and "…:30.000+00:00" are one instant). Every
 * other row counts one, and so does a `multi_leg` row whose stamp does not
 * parse: with no instant it cannot be shown to share a print with another row.
 */
function countPrints(rows: readonly RollupAlertSummary[]): number {
  let prints = 0;
  const multiLegInstants = new Set<number>();
  for (const r of rows) {
    const ms =
      r.anchorLegKind === 'multi_leg' ? Date.parse(r.triggeredAt) : Number.NaN;
    if (Number.isFinite(ms)) multiLegInstants.add(ms);
    else prints += 1;
  }
  return prints + multiLegInstants.size;
}

function computeMaxIntensity(
  rows: readonly RollupAlertSummary[],
): number | null {
  let max = Number.NEGATIVE_INFINITY;
  let contributed = false;
  for (const r of rows) {
    if (r.intensity == null || !Number.isFinite(r.intensity)) continue;
    if (r.intensity > max) max = r.intensity;
    contributed = true;
  }
  return contributed ? max : null;
}

function computeTotalPremium(
  rows: readonly RollupAlertSummary[],
): number | null {
  let sum = 0;
  let contributed = false;
  for (const r of rows) {
    if (r.premium == null || !Number.isFinite(r.premium)) continue;
    sum += r.premium;
    contributed = true;
  }
  return contributed ? sum : null;
}

function computeBias(rows: readonly RollupAlertSummary[]): Bias {
  let calls = 0;
  let puts = 0;
  for (const r of rows) {
    if (r.optionType === 'C') calls += 1;
    else puts += 1;
  }
  if (calls > 0 && puts === 0) return 'bull';
  if (puts > 0 && calls === 0) return 'bear';
  return 'mixed';
}

function computeDirAlignment(
  rows: readonly RollupAlertSummary[],
  bias: Bias,
  selector: (r: RollupAlertSummary) => number | null,
): TideAggregate {
  let pos = 0;
  let neg = 0;
  let nonNull = 0;
  for (const r of rows) {
    const v = selector(r);
    if (v == null) continue;
    nonNull += 1;
    if (v > 0) pos += 1;
    else if (v < 0) neg += 1;
  }
  if (nonNull === 0) return { dir: 'unknown', align: 'unknown' };

  let dir: 'up' | 'down' | 'mixed';
  if (pos > 0 && neg === 0) dir = 'up';
  else if (neg > 0 && pos === 0) dir = 'down';
  else dir = 'mixed';

  if (dir === 'mixed' || bias === 'mixed') {
    return { dir: 'mixed', align: 'mixed' };
  }
  const aligned =
    (bias === 'bull' && dir === 'up') || (bias === 'bear' && dir === 'down');
  return { dir, align: aligned ? 'aligned' : 'counter' };
}

function computeTide(
  rows: readonly RollupAlertSummary[],
  bias: Bias,
): TideAggregate {
  return computeDirAlignment(rows, bias, (r) => r.mktTideDiff);
}

function computeFlow(
  rows: readonly RollupAlertSummary[],
  bias: Bias,
): TideAggregate {
  return computeDirAlignment(rows, bias, (r) => r.tickerNetFlowAtFire);
}

/**
 * Minutes from the first to the last parseable `triggeredAt`, rounded to the
 * nearest minute. Null only when fewer than two rows carry a parseable stamp
 * (one stamp has no spread to measure). Two stamps that agree give 0: a
 * cluster that fired in one second is the tightest cluster there is, so it
 * passes the high-conviction spread test (owner decision 2026-12-09).
 */
function computeSpreadMinutes(
  rows: readonly RollupAlertSummary[],
): number | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let parseable = 0;
  for (const r of rows) {
    const t = Date.parse(r.triggeredAt);
    if (!Number.isFinite(t)) continue;
    parseable += 1;
    if (t < min) min = t;
    if (t > max) max = t;
  }
  if (parseable < 2) return null;
  return Math.round((max - min) / 60_000);
}

function computeStrikeRange(
  rows: readonly RollupAlertSummary[],
): RollupAggregates['strikeRange'] {
  const distinct = new Set<number>();
  for (const r of rows) distinct.add(r.strike);
  if (distinct.size < 2) return null;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const s of distinct) {
    if (s < min) min = s;
    if (s > max) max = s;
  }
  return { min, max, spreadPts: max - min };
}

/** Format `spreadMinutes` for display — `Δ 8min` or `Δ 2.5h`. */
export function formatSpreadDuration(minutes: number): string {
  if (minutes <= 60) return `Δ ${minutes}min`;
  return `Δ ${(minutes / 60).toFixed(1)}h`;
}

/** Render bias chip text. */
export function formatBiasLabel(bias: Bias): string {
  if (bias === 'bull') return '↑ bull';
  if (bias === 'bear') return '↓ bear';
  return '~ mixed';
}

/** Render tide chip text. */
export function formatTideLabel(tide: TideAggregate): string {
  if (tide.dir === 'unknown') return 'tide —';
  if (tide.dir === 'mixed') return 'tide mixed';
  const arrow = tide.dir === 'up' ? '↑' : '↓';
  return `tide ${arrow} ${tide.align}`;
}

/** Render flow chip text. Mirror of `formatTideLabel`. */
export function formatFlowLabel(flow: TideAggregate): string {
  if (flow.dir === 'unknown') return 'flow —';
  if (flow.dir === 'mixed') return 'flow mixed';
  const arrow = flow.dir === 'up' ? '↑' : '↓';
  return `flow ${arrow} ${flow.align}`;
}

/**
 * Quick-succession ceiling for the high-conviction badge. Fires that
 * cluster within this window read as one informed footprint; beyond it
 * the alerts feel like separate, weakly-correlated events.
 */
export const HIGH_CONVICTION_MAX_SPREAD_MINUTES = 15;

/** Minimum fires required for the high-conviction badge. */
export const HIGH_CONVICTION_MIN_FIRES = 3;

/**
 * "Shiny" badge predicate: ≥3 fires, clean single-direction bias,
 * ≥2 distinct strikes, all clustered within the quick-succession
 * window. Tide alignment is intentionally NOT required — trader
 * judgment from the 2026-05-15 scoping is that it's not load-bearing
 * for the conviction read.
 *
 * "Fires" is `agg.printCount`: the legs of one multi-leg order are one fire,
 * so a single 3-leg order on two strikes is not a cluster (owner decision
 * 2026-12-09). The spread still runs from the first to the last of every row.
 */
export function isHighConviction(agg: RollupAggregates): boolean {
  if (agg.printCount < HIGH_CONVICTION_MIN_FIRES) return false;
  if (agg.bias === null || agg.bias === 'mixed') return false;
  if (agg.strikeRange === null) return false;
  if (agg.spreadMinutes === null) return false;
  return agg.spreadMinutes <= HIGH_CONVICTION_MAX_SPREAD_MINUTES;
}

/** Display label for the high-conviction badge chip. */
export const HIGH_CONVICTION_BADGE_LABEL = '✦ conviction';

/**
 * Entry-price ceiling ($/contract) for the "strong" conviction tier.
 * Cheap tickets are where the coordinated footprint reliably reaches
 * bigger % peaks out-of-sample (2026-05-29 study). NOT an expectancy
 * claim — realized-$ outcomes were flat-to-negative; this only marks
 * higher spike potential.
 */
export const STRONG_CONVICTION_MAX_ENTRY = 1.0;

/**
 * PM-session start in CT decimal hours (12:30 CT). Mirrors the backend
 * tod boundary in api/_lib/lottery-finder.ts
 * (getTimeOfDayFromCtHourMin: PM = h >= 12.5). The strong tier excludes
 * PM clusters — late-session 0DTE theta erases the peak-reachability edge.
 */
export const STRONG_CONVICTION_PM_START_CT_HOUR = 12.5;

/**
 * "Strong" conviction tier: a {@link isHighConviction} cluster whose
 * fires are ALL cheap (entry <= {@link STRONG_CONVICTION_MAX_ENTRY}) and
 * ALL struck before the PM session (< 12:30 CT). This is the only filter
 * that held out-of-sample on % peak-reachability in the 2026-05-29 study
 * — it routes attention to clusters more likely to SPIKE. It is NOT a
 * mechanical profit edge (realized-$ tests were flat/negative); treat it
 * as a louder "watch this," not a buy signal.
 *
 * Conservative on partial data: any row missing a finite `entryPrice`
 * or carrying an unparseable `triggeredAt` fails the tier, so the louder
 * badge never fires on incomplete inputs.
 */
export function isStrongConviction(
  agg: RollupAggregates,
  rows: readonly RollupAlertSummary[],
): boolean {
  if (!isHighConviction(agg)) return false;
  for (const r of rows) {
    if (r.entryPrice == null || !Number.isFinite(r.entryPrice)) return false;
    if (r.entryPrice > STRONG_CONVICTION_MAX_ENTRY) return false;
    const ms = Date.parse(r.triggeredAt);
    if (!Number.isFinite(ms)) return false;
    const { hour, minute } = getCTTime(new Date(ms));
    if (hour + minute / 60 >= STRONG_CONVICTION_PM_START_CT_HOUR) return false;
  }
  return true;
}

/** Display label for the strong (cheap, pre-PM) conviction tier. */
export const STRONG_CONVICTION_BADGE_LABEL = '✦✦ conviction';

/**
 * One past-tense conviction window's metadata. Surfaced by
 * {@link findEarliestConvictionWindow} so the UI can render a
 * "was-conviction at HH:MM (Nf)" pill once the live ✦ conviction
 * state has dropped (typically because later fires pushed
 * `spreadMinutes` past {@link HIGH_CONVICTION_MAX_SPREAD_MINUTES}).
 */
export interface ConvictionWindow {
  /** Epoch ms of the FIRST fire in the qualifying window. */
  firstFireMs: number;
  /**
   * Number of fires inside the qualifying window, counted the way the live
   * badge counts them: the legs of one multi-leg order are one fire.
   */
  fireCount: number;
}

/**
 * Returns the EARLIEST 15-min sliding window in `rows` whose contained
 * fires would have triggered {@link isHighConviction}, or null if no
 * such window exists. `rows` may be in any order — internally sorted by
 * `triggeredAt` ms ascending.
 *
 * Trader motivation (2026-05-21 session): when MSFT had a string of
 * conviction puts at the open, the ✦ badge correctly turned on. Later
 * scattered puts pushed `spreadMinutes` past the 15-min cap and the
 * badge dropped — losing the trader's mental anchor on which ticker
 * had a clean early-day footprint. This helper backstops a past-tense
 * "was-conviction" badge that survives the drop.
 *
 * Implementation: two-pointer sliding window. O(n × w) worst-case
 * where w is the per-window aggregate cost; n × 15-min windows is
 * trivial for typical N (50-100 fires/ticker/day).
 */
export function findEarliestConvictionWindow(
  rows: readonly RollupAlertSummary[],
): ConvictionWindow | null {
  if (rows.length < HIGH_CONVICTION_MIN_FIRES) return null;

  // Annotate each row with its parsed timestamp once. Non-finite
  // timestamps (defensive against malformed feed rows) are dropped
  // — they can't participate in a time-window check.
  type Stamped = { row: RollupAlertSummary; ms: number };
  const stamped: Stamped[] = [];
  for (const r of rows) {
    const ms = Date.parse(r.triggeredAt);
    if (Number.isFinite(ms)) stamped.push({ row: r, ms });
  }
  stamped.sort((a, b) => a.ms - b.ms);

  const windowMs = HIGH_CONVICTION_MAX_SPREAD_MINUTES * 60_000;

  // For each candidate `lo`, count the maximal contiguous run
  // [lo, hi] such that ms[hi] - ms[lo] <= 15 min. If that maximal
  // window passes the conviction gates, return it — we want the
  // FULL cluster count, not the smallest-qualifying subwindow, so
  // the badge tooltip says "(5 fires)" not "(3 fires)" when the
  // cluster is 5.
  let hi = -1;
  for (let lo = 0; lo < stamped.length; lo++) {
    if (hi < lo) hi = lo - 1;
    while (
      hi + 1 < stamped.length &&
      stamped[hi + 1]!.ms - stamped[lo]!.ms <= windowMs
    ) {
      hi += 1;
    }
    const slice = stamped.slice(lo, hi + 1).map((s) => s.row);
    const subAgg = computeRollupAggregates(slice);
    if (isHighConviction(subAgg)) {
      return {
        firstFireMs: stamped[lo]!.ms,
        fireCount: subAgg.printCount,
      };
    }
  }
  return null;
}

// ============================================================
// Burst-storm badge — the "LOOK AT ME" tier.
// ============================================================
//
// Distinct from the conviction badge: fires for *loud* setups even
// when bias/tide are messy. Trader-spec 2026-05-15 from MSFT 9-alert
// (tide counter, max spike ×221) and NVDA 18-fire (mixed bias, max
// fireCount ×22) — both worth eyeballing despite failing every
// conviction criterion.

/** Min alerts/fires for the burst-storm badge. */
export const BURST_STORM_MIN_COUNT = 8;

/** Aggregate ticker premium floor ($USD) for the badge. */
export const BURST_STORM_MIN_PREMIUM = 500_000;

/**
 * Burst-storm predicate. Any one of three signals qualifies:
 *   1. Alert/fire count >= {@link BURST_STORM_MIN_COUNT}
 *   2. Max single-alert intensity >= caller-supplied threshold
 *      (panel-specific: SilentBoom uses spikeRatio, Lottery uses
 *      fireCount-per-chain)
 *   3. Aggregate premium >= {@link BURST_STORM_MIN_PREMIUM}
 *
 * Intentionally independent of conviction — both badges can fire on
 * the same ticker. Conviction says "clean"; storm says "loud."
 *
 * `fireCount` counts rows, so each leg of a multi-leg order counts on its
 * own here (owner decision 2026-12-09: the storm badge stays on rows;
 * conviction reads `printCount`).
 */
export function isBurstStorm(
  agg: RollupAggregates,
  fireCount: number,
  intensityThreshold: number,
): boolean {
  if (fireCount >= BURST_STORM_MIN_COUNT) return true;
  if (agg.maxIntensity != null && agg.maxIntensity >= intensityThreshold) {
    return true;
  }
  if (agg.totalPremium != null && agg.totalPremium >= BURST_STORM_MIN_PREMIUM) {
    return true;
  }
  return false;
}

/** Per-panel threshold for the {@link isBurstStorm} intensity arm. */
export const BURST_STORM_INTENSITY_THRESHOLDS = {
  /** SilentBoom spikeRatio: ×100+ is "extreme outlier" territory. */
  silentBoom: 100,
  /**
   * Lottery per-chain fireCount: ×20 re-triggers on one chain reflects
   * the kind of sticky-flow pattern NVDA showed (×22 max on 2026-05-15).
   */
  lottery: 20,
} as const;

/** Display label for the burst-storm badge chip. */
export const BURST_STORM_BADGE_LABEL = '⚡ storm';

/**
 * Compact unsigned dollar formatter for option premium amounts.
 * Mirrors the Unusual Whales chart style — "$58K" / "$2.1M" — so the
 * rollup matches what the trader sees in the source UI.
 *
 * Distinct from `LotteryRow.formatPremium` (which is signed and
 * intended for NCP/NPP deltas). Keep the name explicit to avoid the
 * two converging by accident.
 *
 * The unit and the sign come from the figure as it prints, not from the raw
 * amount: 999,999 rounds to 1000 at whole K, so it prints "$1.0M" (never
 * "$1000K"), 999.5 prints "$1K", and an amount that rounds to $0 has no sign.
 */
export function formatPremiumAmount(dollars: number): string {
  if (!Number.isFinite(dollars)) return '$—';
  const magnitude = compactMagnitude(Math.abs(dollars), 0, 1);
  const sign = dollars < 0 && magnitude !== ROUNDED_TO_ZERO ? '-' : '';
  return `${sign}$${magnitude}`;
}
