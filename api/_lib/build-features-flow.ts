/**
 * Flow checkpoint feature engineering for build-features cron.
 *
 * Extracts per-checkpoint NCP/NPP values for each flow source,
 * plus aggregated features: flow agreement, ETF divergence,
 * NCP-NPP gap.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import {
  type FeatureRow,
  type FlowRow,
  CHECKPOINTS,
  FLOW_SOURCES,
  AGREEMENT_SOURCES,
  num,
  findNearestCandle,
} from './build-features-types.js';

export type FlowSide = 'bull' | 'bear';

/** A number's side: above zero is bull, below zero is bear, zero and null are neither. */
function sideOfSign(value: number | null): FlowSide | null {
  if (value == null) return null;
  if (value > 0) return 'bull';
  if (value < 0) return 'bear';
  return null;
}

/** NCP minus NPP of a candle, or null when either one is missing. */
function ncpMinusNpp(candle: Pick<FlowRow, 'ncp' | 'npp'>): number | null {
  const ncp = num(candle.ncp);
  const npp = num(candle.npp);
  if (ncp == null || npp == null) return null;
  return ncp - npp;
}

/**
 * The side a source's candle takes, the one place the rule lives.
 *
 * A premium source (NCP and NPP are each premium bought at the ask minus
 * premium sold at the bid) leans bullish when call buying beats put buying:
 * the sign of NCP - NPP. It needs both values. Example: NCP +100M with NPP
 * +300M is bearish, though NCP alone is positive.
 *
 * `zero_dte_greek_flow` is the one exception. Its rows hold delta flow, not
 * premium: ncp is total delta flow and npp is directional delta flow
 * (`greekFlowValues` in closed-buckets.ts), so NCP - NPP is not a direction.
 * It reads the sign of NCP alone and needs NCP only.
 *
 * A zero (or a null) is neither side.
 */
export function flowSide(
  source: string,
  candle: Pick<FlowRow, 'ncp' | 'npp'>,
): FlowSide | null {
  if (source === 'zero_dte_greek_flow') return sideOfSign(num(candle.ncp));
  return sideOfSign(ncpMinusNpp(candle));
}

/** How many agreement sources lean each way at a checkpoint. */
export function countFlowSides(
  allFlowRows: FlowRow[],
  targetMinutes: number,
  dateStr: string,
): { bullish: number; bearish: number } {
  let bullish = 0;
  let bearish = 0;

  for (const source of AGREEMENT_SOURCES) {
    const sourceRows = allFlowRows.filter((r) => r.source === source);
    const candle = findNearestCandle(sourceRows, targetMinutes, dateStr);
    if (!candle) continue;

    const side = flowSide(source, candle);
    if (side === 'bull') bullish++;
    else if (side === 'bear') bearish++;
  }

  return { bullish, bearish };
}

/** Count how many directional flow sources agree on direction. */
export function computeFlowAgreement(
  allFlowRows: FlowRow[],
  targetMinutes: number,
  dateStr: string,
): number {
  const { bullish, bearish } = countFlowSides(
    allFlowRows,
    targetMinutes,
    dateStr,
  );
  return Math.max(bullish, bearish);
}

/**
 * Check if ETF Tide diverges from Net Flow at a checkpoint: the two sources
 * lean opposite ways by NCP - NPP. Null when either candle is missing or
 * either side lacks an NCP or an NPP. A zero difference is neither side, so it
 * diverges from nothing.
 */
export function computeETFDivergence(
  allFlowRows: FlowRow[],
  targetMinutes: number,
  dateStr: string,
): boolean | null {
  const spyNet = findNearestCandle(
    allFlowRows.filter((r) => r.source === 'spy_flow'),
    targetMinutes,
    dateStr,
  );
  const spyETF = findNearestCandle(
    allFlowRows.filter((r) => r.source === 'spy_etf_tide'),
    targetMinutes,
    dateStr,
  );

  if (!spyNet || !spyETF) return null;
  const netDiff = ncpMinusNpp(spyNet);
  const etfDiff = ncpMinusNpp(spyETF);
  if (netDiff == null || etfDiff == null) return null;

  const netSide = sideOfSign(netDiff);
  const etfSide = sideOfSign(etfDiff);
  return netSide != null && etfSide != null && netSide !== etfSide;
}

/**
 * The label's checkpoint, in minutes after midnight ET: 10:30 ET (09:30 CT),
 * the t2 entry of CHECKPOINTS. `CHECKPOINTS` is a fixed tuple, so the index is
 * checked: it cannot be undefined under noUncheckedIndexedAccess.
 */
const LABEL_CHECKPOINT_MINUTES = CHECKPOINTS[1].minutes;

/**
 * Did the majority side of the agreement sources at the label's checkpoint
 * match the day's settlement direction? The majority is 'UP' or 'DOWN'; a tie
 * (including no source with a side) is no answer and gives null.
 */
export function flowWasDirectional(
  allFlowRows: FlowRow[],
  dateStr: string,
  settlementDirection: string,
): boolean | null {
  const { bullish, bearish } = countFlowSides(
    allFlowRows,
    LABEL_CHECKPOINT_MINUTES,
    dateStr,
  );
  if (bullish === bearish) return null;
  return (bullish > bearish ? 'UP' : 'DOWN') === settlementDirection;
}

/**
 * One flow source's NCP and NPP at a checkpoint, from a day's rows: the
 * source's candle nearest to `checkpointMinutes` (ET minutes after midnight)
 * whose timestamp is on `dateStr` in ET, within `TOLERANCE_MINUTES`
 * (`findNearestCandle`). Null when the source has no such candle. A candle
 * with no NCP or NPP gives a null in that field, and a stored zero stays 0.
 *
 * The one place the build's per-source lookup lives: `engineerFlowFeatures`
 * calls it for every source, and scripts/_lib/etf-feature-repair.ts calls it to
 * recompute the stored ETF columns, so the two cannot diverge.
 */
export function flowCheckpointValues(
  allFlowRows: FlowRow[],
  dateStr: string,
  source: string,
  checkpointMinutes: number,
): { ncp: number | null; npp: number | null } | null {
  const candle = findNearestCandle(
    allFlowRows.filter((r) => r.source === source),
    checkpointMinutes,
    dateStr,
  );
  return candle ? { ncp: num(candle.ncp), npp: num(candle.npp) } : null;
}

/**
 * Engineer flow checkpoint features.
 * Mutates `features` in place with per-source checkpoint values
 * and aggregated flow metrics.
 */
export async function engineerFlowFeatures(
  sql: NeonQueryFunction<false, false>,
  dateStr: string,
  features: FeatureRow,
): Promise<void> {
  const allFlowRows = (await sql`
    SELECT timestamp, source, ncp, npp
    FROM flow_data
    WHERE date = ${dateStr}
    ORDER BY timestamp ASC
  `) as FlowRow[];

  for (const cp of CHECKPOINTS) {
    for (const fs of FLOW_SOURCES) {
      const values = flowCheckpointValues(
        allFlowRows,
        dateStr,
        fs.source,
        cp.minutes,
      );

      if (fs.prefix === 'delta_flow') {
        features[`${fs.prefix}_total_${cp.label}`] = values?.ncp ?? null;
        features[`${fs.prefix}_dir_${cp.label}`] = values?.npp ?? null;
      } else {
        features[`${fs.prefix}_ncp_${cp.label}`] = values?.ncp ?? null;
        features[`${fs.prefix}_npp_${cp.label}`] = values?.npp ?? null;
      }
    }

    // Aggregated flow features
    features[`flow_agreement_${cp.label}`] = computeFlowAgreement(
      allFlowRows,
      cp.minutes,
      dateStr,
    );
    features[`etf_tide_divergence_${cp.label}`] = computeETFDivergence(
      allFlowRows,
      cp.minutes,
      dateStr,
    );

    const spxCandle = findNearestCandle(
      allFlowRows.filter((r) => r.source === 'spx_flow'),
      cp.minutes,
      dateStr,
    );
    features[`ncp_npp_gap_spx_${cp.label}`] = spxCandle
      ? (num(spxCandle.ncp) ?? 0) - (num(spxCandle.npp) ?? 0)
      : null;
  }
}
