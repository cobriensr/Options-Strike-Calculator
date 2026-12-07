/**
 * ES Overnight Gap Analysis
 *
 * Formats the manually-entered ES futures overnight data into
 * structured context for Claude. Computes 5 gap signals:
 *
 * 1. Gap Size & Direction (NEGLIGIBLE → EXTREME)
 * 2. Gap Position vs Overnight Range (percentile rank)
 * 3. Overnight Range as % of Straddle Cone
 * 4. Gap vs Overnight VWAP (institutional support/overshoot)
 * 5. Composite Gap Fill Probability (weighted score)
 *
 * Called on-demand at analysis time from pre-market data.
 */

import type { PreMarketData } from '../pre-market.js';

const GAP_THRESHOLDS = {
  NEGLIGIBLE: 5,
  SMALL: 15,
  MODERATE: 30,
  LARGE: 50,
} as const;

const FILL_SCORE = {
  SMALL_GAP: 30,
  MEDIUM_GAP: 15,
  LARGE_GAP_PENALTY: -20,
  EXTREME_POSITION: 20,
  NEAR_EXTREME: 5,
  MID_RANGE_PENALTY: -10,
  SUPPORTED: -15,
  OVERSHOOT: 20,
  HIGH_THRESHOLD: 40,
  MODERATE_THRESHOLD: 15,
} as const;

interface GapAnalysisInput {
  /** ES overnight data from manual entry */
  preMarket: PreMarketData;
  /** SPX cash open price (from candles or calculator) */
  cashOpen: number;
  /** Previous SPX close */
  prevClose: number;
  /**
   * 0DTE ATM straddle cone bounds for the session, sourced from
   * `cone_levels` (compute-cone cron). Optional — when omitted, the
   * "% of straddle cone" line is skipped.
   */
  coneUpper?: number | null;
  coneLower?: number | null;
}

/**
 * English ordinal suffix of a whole number, read on its absolute value: 1st,
 * 2nd, 3rd, 4th ... 11th, 12th, 13th, 21st, 111th.
 */
function ordinalSuffix(n: number): string {
  const abs = Math.abs(n);
  if (abs % 100 >= 11 && abs % 100 <= 13) return 'th';
  switch (abs % 10) {
    case 1:
      return 'st';
    case 2:
      return 'nd';
    case 3:
      return 'rd';
    default:
      return 'th';
  }
}

/**
 * Format ES overnight data as structured text for Claude.
 * Returns null if insufficient data.
 */
export function formatOvernightForClaude(
  input: GapAnalysisInput,
): string | null {
  const { preMarket, cashOpen, prevClose } = input;

  if (
    preMarket.globexHigh == null ||
    preMarket.globexLow == null ||
    preMarket.globexClose == null
  ) {
    return null;
  }

  const gh = preMarket.globexHigh;
  const gl = preMarket.globexLow;
  const gc = preMarket.globexClose;
  const gv = preMarket.globexVwap;
  const coneUpper = input.coneUpper ?? null;
  const coneLower = input.coneLower ?? null;

  const lines: string[] = [];

  // ── Session summary ─────────────────────────────────────
  const globexRange = gh - gl;

  lines.push(
    'ES Overnight Session (Globex 5:00 PM – 8:30 AM CT):',
    `  High: ${gh.toFixed(2)} | Low: ${gl.toFixed(2)} | Close: ${gc.toFixed(2)}`,
    `  Range: ${globexRange.toFixed(1)} pts`,
  );
  if (gv != null) {
    lines.push(`  VWAP: ${gv.toFixed(2)}`);
  }

  // ── Cone context ────────────────────────────────────────
  if (coneUpper != null && coneLower != null) {
    const coneWidth = coneUpper - coneLower;
    if (coneWidth > 0) {
      const consumedRatio = (globexRange / coneWidth) * 100;
      const consumedPctStr = consumedRatio.toFixed(0);
      // The notes below read the printed share, so a ratio that prints "60%"
      // is not called ">60%" (labels follow the printed figure).
      const consumedPct = Number(consumedPctStr);
      lines.push(
        `  Overnight range consumed ${consumedPctStr}% of straddle cone (${coneWidth.toFixed(0)} pts)`,
      );

      if (consumedPct > 60) {
        lines.push(
          '  ⚠ >60% of expected move happened overnight — cash session range likely compressed OR extends beyond cone',
        );
      } else if (consumedPct < 20) {
        lines.push(
          '  Quiet overnight — full straddle cone available for cash session',
        );
      }
    }
  }

  // ── Gap analysis ────────────────────────────────────────
  const gapPts = cashOpen - prevClose;
  const gapPct = (gapPts / prevClose) * 100;
  const absGap = Math.abs(gapPts);
  // Every label beside a printed figure reads the figure as printed (owner
  // rule 2026-12-07): a gap that prints "0.0 pts" is FLAT, and one that prints
  // "5.0 pts" is SMALL, whatever the raw value. The fill-score factors below
  // keep the raw values: they are model inputs, not labels (the printed
  // probability label reads the printed score).
  const absGapStr = absGap.toFixed(1);
  const absGapPrinted = Number(absGapStr);
  const gapDir = absGapPrinted > 0 ? (gapPts > 0 ? 'UP' : 'DOWN') : 'FLAT';

  // 1. Gap size classification
  let gapSize: string;
  if (absGapPrinted < GAP_THRESHOLDS.NEGLIGIBLE) gapSize = 'NEGLIGIBLE';
  else if (absGapPrinted < GAP_THRESHOLDS.SMALL) gapSize = 'SMALL';
  else if (absGapPrinted < GAP_THRESHOLDS.MODERATE) gapSize = 'MODERATE';
  else if (absGapPrinted < GAP_THRESHOLDS.LARGE) gapSize = 'LARGE';
  else gapSize = 'EXTREME';

  lines.push(
    '',
    'Gap Analysis:',
    `  Cash Open: ${cashOpen.toFixed(2)} | Prev Close: ${prevClose.toFixed(2)} | Gap: ${gapDir} ${absGapStr} pts (${Math.abs(gapPct).toFixed(2)}%)`,
    `  Gap Size: ${gapSize}`,
  );

  // Compute percentile rank once for use in position and fill score sections
  const pctRank =
    globexRange > 0 ? ((cashOpen - gl) / globexRange) * 100 : null;

  // 2. Gap position vs overnight range
  if (pctRank !== null) {
    const pctRankStr = pctRank.toFixed(0);
    const pctRankPrinted = Number(pctRankStr);
    let positionDesc: string;
    if (pctRankPrinted > 90)
      positionDesc = 'AT GLOBEX HIGH — overnight longs may take profit at open';
    else if (pctRankPrinted > 70)
      positionDesc = 'NEAR HIGH — bullish overnight positioning';
    else if (pctRankPrinted > 30)
      positionDesc = 'MID-RANGE — no strong overnight directional bias';
    else if (pctRankPrinted > 10)
      positionDesc = 'NEAR LOW — bearish overnight, bounced before cash';
    else positionDesc = 'AT GLOBEX LOW — overnight shorts may cover at open';

    // Print the parsed figure, not the string: toFixed(0) of a rank in
    // (-0.5, 0) is "-0", and the number -0 prints as "0".
    lines.push(
      `  Open Position: ${pctRankPrinted}${ordinalSuffix(pctRankPrinted)} percentile of overnight range (${positionDesc})`,
    );
  }

  // 3. Gap vs VWAP
  if (gv != null) {
    const vwapDist = cashOpen - gv;
    const vwapDistStr = Math.abs(vwapDist).toFixed(1);
    const vwapDistPrinted = Number(vwapDistStr);
    // A distance that prints "0.0 pts" has no side.
    const vwapDir =
      vwapDistPrinted === 0 ? 'from VWAP' : vwapDist > 0 ? 'above' : 'below';

    let vwapInterp: string;
    if (gapDir === 'FLAT') {
      vwapInterp = 'Flat gap';
    } else if (vwapDistPrinted === 0) {
      vwapInterp = `Gap ${gapDir} with open at VWAP`;
    } else if (gapDir === 'UP') {
      vwapInterp =
        vwapDist > 0
          ? 'Gap UP with open above VWAP — overnight buyers in profit, gap has institutional support'
          : 'Gap UP but open below VWAP — gap is an overshoot above institutional positioning, likely to fade';
    } else {
      vwapInterp =
        vwapDist < 0
          ? 'Gap DOWN with open below VWAP — overnight sellers in profit, gap likely to extend'
          : 'Gap DOWN but open above VWAP — gap is shallow, institutions bought the dip, likely to fill';
    }

    lines.push(`  Open vs VWAP: ${vwapDistStr} pts ${vwapDir} (${vwapInterp})`);
  }

  // 4. Composite gap fill probability
  let fillScore = 0;

  // Size factor
  if (absGap < 10) fillScore += FILL_SCORE.SMALL_GAP;
  else if (absGap < 20) fillScore += FILL_SCORE.MEDIUM_GAP;
  else if (absGap < 40) fillScore += 0;
  else fillScore += FILL_SCORE.LARGE_GAP_PENALTY;

  // Position factor
  if (pctRank !== null) {
    if (pctRank > 90 || pctRank < 10) fillScore += FILL_SCORE.EXTREME_POSITION;
    else if (pctRank > 70 || pctRank < 30) fillScore += FILL_SCORE.NEAR_EXTREME;
    else fillScore += FILL_SCORE.MID_RANGE_PENALTY;
  }

  // VWAP factor
  if (gv != null) {
    const vwapDist = cashOpen - gv;
    if (gapPts > 0 && vwapDist > 0) fillScore += FILL_SCORE.SUPPORTED;
    if (gapPts > 0 && vwapDist <= 0) fillScore += FILL_SCORE.OVERSHOOT;
    if (gapPts < 0 && vwapDist < 0) fillScore += FILL_SCORE.SUPPORTED;
    if (gapPts < 0 && vwapDist >= 0) fillScore += FILL_SCORE.OVERSHOOT;
  }

  let fillProb: string;
  if (fillScore > FILL_SCORE.HIGH_THRESHOLD) fillProb = 'HIGH';
  else if (fillScore > FILL_SCORE.MODERATE_THRESHOLD) fillProb = 'MODERATE';
  else fillProb = 'LOW';

  lines.push(
    '',
    `  Gap Fill Probability: ${fillProb} (score: ${fillScore})`,
    '',
    '  Implication for 0DTE:',
  );

  if (coneUpper != null && coneLower != null) {
    const coneWidth = coneUpper - coneLower;
    const remainingPct = Math.max(0, 100 - (globexRange / coneWidth) * 100);
    lines.push(
      `    ${remainingPct.toFixed(0)}% of straddle cone remaining for cash session`,
    );
  }

  if (gapDir !== 'FLAT') {
    lines.push(
      `    Gap direction (${gapDir}) ${fillProb === 'HIGH' ? 'likely to fill — watch for reversal in first 30 min' : fillProb === 'LOW' ? 'likely to extend — gap direction aligns with likely trend' : 'ambiguous — wait for opening range confirmation'}`,
    );
  }

  return lines.join('\n');
}
