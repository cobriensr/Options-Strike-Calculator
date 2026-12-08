/**
 * ES Overnight Gap Analysis
 *
 * Formats the ES futures overnight data (Globex high, low, close and VWAP,
 * from the pre-market row) into structured context for Claude, in SPX terms.
 * ES trades above SPX by its carry, a gap of +10 to +70 pts that is no signal,
 * so the block converts the ES levels by the basis at the session's 8:30 CT
 * bars (ES close minus SPX close) before it sets an SPX price against them.
 * Computes 5 gap signals:
 *
 * 1. Gap Size & Direction (NEGLIGIBLE → EXTREME)
 * 2. Gap Position vs Overnight Range (percentile rank)
 * 3. Overnight Range as % of Straddle Cone
 * 4. Gap vs Overnight VWAP (institutional support/overshoot)
 * 5. Composite Gap Fill Probability (weighted score)
 *
 * The lines fall into four groups, and a missing input drops only the lines
 * that need it (spec: docs/superpowers/specs/2026-12-07-es-spx-basis-design.md):
 *
 * - Levels and range: the Globex levels and the cone lines. Need the Globex
 *   high, low and close; without them there is no block.
 * - Gap: the cash open (the SPX 8:30 CT bar close), the previous close and the
 *   gap between them. Needs `spx830` and `prevClose`.
 * - Position: the percentile in the range and the distance from VWAP. Needs
 *   `es830`, and is read in ES terms (the ES 8:30 close against the ES levels),
 *   which is the SPX print against the shifted levels.
 * - Reading: the VWAP reading, the fill probability and the gap direction.
 *   Needs the Gap and the Position groups.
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

/** The line a missing input prints in place of the lines that need it. */
const MISSING_LINE = {
  CASH_OPEN: '  Cash open (SPX 8:30 CT bar) not available — gap lines omitted.',
  PREV_CLOSE: '  Previous close not available — gap lines omitted.',
  ES_BAR: '  ES 8:30 CT bar not available — position and VWAP lines omitted.',
} as const;

interface GapAnalysisInput {
  /** ES overnight data from the pre-market row */
  preMarket: PreMarketData;
  /** Close of the SPX 1-minute bar that starts at 8:30 CT (the cash open). */
  spx830: number | null;
  /** Close of the ES front-month 1-minute bar that starts at 8:30 CT. */
  es830: number | null;
  /** Previous SPX close */
  prevClose: number | null;
  /**
   * 0DTE ATM straddle cone bounds for the session, sourced from
   * `cone_levels` (compute-cone cron). Optional — when omitted, the
   * "% of straddle cone" line is skipped.
   */
  coneUpper?: number | null;
  coneLower?: number | null;
}

/** The block, and whether every 8:30 input and the previous close were there. */
export interface OvernightBlock {
  text: string;
  /**
   * True when the Gap group's inputs (`spx830`, `prevClose`) and the Position
   * group's input (`es830`) are all present. A null VWAP or a zero range is a
   * property of the Globex row and does not count.
   */
  complete: boolean;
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
 * What the position and VWAP lines call the open in a block in ES terms: the
 * ES 8:30 bar close, an ES price, which the reader must not set against SPX.
 */
const ES_OPEN_LABEL = ' (ES 8:30 CT bar close)';

/** The header line, in SPX terms when the basis is known. */
function sessionHeader(printedBasis: number | null): string {
  const title = 'ES Overnight Session (Globex 5:00 PM – 8:30 AM CT)';
  if (printedBasis == null) {
    return `${title}, in ES terms (8:30 basis unavailable; ES trades above SPX by its carry, so these levels are not comparable to SPX prices):`;
  }
  // SPX = ES − basis, so a negative basis reads as an addition. A basis that
  // prints "-0.00" has no sign (Number("-0.00") is -0, which is not < 0).
  const sign = printedBasis < 0 ? '+' : '−';
  return `${title}, in SPX terms (ES ${sign} ${Math.abs(printedBasis).toFixed(2)} pt basis at the 8:30 CT bar close):`;
}

/** The gap between the SPX 8:30 close and the previous close, as printed. */
interface GapReading {
  /** Raw gap in points; the fill-score factors read it. */
  gapPts: number;
  absGap: number;
  gapDir: 'UP' | 'DOWN' | 'FLAT';
  lines: string[];
}

function readGap(spx830: number, prevClose: number): GapReading {
  const gapPts = spx830 - prevClose;
  const gapPct = (gapPts / prevClose) * 100;
  const absGap = Math.abs(gapPts);
  // Every label beside a printed figure reads the figure as printed (owner
  // rule 2026-12-07): a gap that prints "0.0 pts" is FLAT, and one that prints
  // "5.0 pts" is SMALL, whatever the raw value. The fill-score factors below
  // keep the raw values: they are model inputs, not labels (the printed
  // probability label reads the printed score).
  const absGapStr = absGap.toFixed(1);
  const absGapPrinted = Number(absGapStr);
  let gapDir: GapReading['gapDir'] = 'FLAT';
  if (absGapPrinted > 0) gapDir = gapPts > 0 ? 'UP' : 'DOWN';

  let gapSize: string;
  if (absGapPrinted < GAP_THRESHOLDS.NEGLIGIBLE) gapSize = 'NEGLIGIBLE';
  else if (absGapPrinted < GAP_THRESHOLDS.SMALL) gapSize = 'SMALL';
  else if (absGapPrinted < GAP_THRESHOLDS.MODERATE) gapSize = 'MODERATE';
  else if (absGapPrinted < GAP_THRESHOLDS.LARGE) gapSize = 'LARGE';
  else gapSize = 'EXTREME';

  return {
    gapPts,
    absGap,
    gapDir,
    lines: [
      `  Cash Open (SPX 8:30 CT bar close): ${spx830.toFixed(2)} | Prev Close: ${prevClose.toFixed(2)} | Gap: ${gapDir} ${absGapStr} pts (${Math.abs(gapPct).toFixed(2)}%)`,
      `  Gap Size: ${gapSize}`,
    ],
  };
}

/**
 * "Open Position: 60th percentile of overnight range (MID-RANGE — …)", with
 * `openLabel` after "Open Position" in a block in ES terms.
 */
function positionLine(pctRank: number, openLabel: string): string {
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
  return `  Open Position${openLabel}: ${pctRankPrinted}${ordinalSuffix(pctRankPrinted)} percentile of overnight range (${positionDesc})`;
}

/**
 * "Open vs VWAP: 1.0 pts below", with its reading in brackets when the gap is
 * known (the reading takes the gap's side), and `openLabel` after "Open vs
 * VWAP" in a block in ES terms.
 */
function vwapLine(
  vwapDist: number,
  gapDir: GapReading['gapDir'] | null,
  openLabel: string,
) {
  const vwapDistStr = Math.abs(vwapDist).toFixed(1);
  const vwapDistPrinted = Number(vwapDistStr);
  // A distance that prints "0.0 pts" has no side.
  const vwapDir =
    vwapDistPrinted === 0 ? 'from VWAP' : vwapDist > 0 ? 'above' : 'below';
  const distance = `  Open vs VWAP${openLabel}: ${vwapDistStr} pts ${vwapDir}`;
  if (gapDir == null) return distance;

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
  return `${distance} (${vwapInterp})`;
}

/** The composite fill score from the three factors the block can read. */
function fillScoreOf(
  gap: GapReading,
  pctRank: number | null,
  vwapDist: number | null,
): number {
  let fillScore = 0;

  // Size factor
  if (gap.absGap < 10) fillScore += FILL_SCORE.SMALL_GAP;
  else if (gap.absGap < 20) fillScore += FILL_SCORE.MEDIUM_GAP;
  else if (gap.absGap < 40) fillScore += 0;
  else fillScore += FILL_SCORE.LARGE_GAP_PENALTY;

  // Position factor
  if (pctRank !== null) {
    if (pctRank > 90 || pctRank < 10) fillScore += FILL_SCORE.EXTREME_POSITION;
    else if (pctRank > 70 || pctRank < 30) fillScore += FILL_SCORE.NEAR_EXTREME;
    else fillScore += FILL_SCORE.MID_RANGE_PENALTY;
  }

  // VWAP factor
  if (vwapDist !== null) {
    if (gap.gapPts > 0 && vwapDist > 0) fillScore += FILL_SCORE.SUPPORTED;
    if (gap.gapPts > 0 && vwapDist <= 0) fillScore += FILL_SCORE.OVERSHOOT;
    if (gap.gapPts < 0 && vwapDist < 0) fillScore += FILL_SCORE.SUPPORTED;
    if (gap.gapPts < 0 && vwapDist >= 0) fillScore += FILL_SCORE.OVERSHOOT;
  }
  return fillScore;
}

/** What the gap direction implies for the first 30 minutes, by fill label. */
function gapDirectionNote(fillProb: string): string {
  if (fillProb === 'HIGH') {
    return 'likely to fill — watch for reversal in first 30 min';
  }
  if (fillProb === 'LOW') {
    return 'likely to extend — gap direction aligns with likely trend';
  }
  return 'ambiguous — wait for opening range confirmation';
}

/**
 * Format ES overnight data as structured text for Claude, in SPX terms when
 * both 8:30 bars are known. Returns null if the Globex row has no high, low or
 * close.
 */
export function formatOvernightForClaude(
  input: GapAnalysisInput,
): OvernightBlock | null {
  const { preMarket } = input;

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
  const spx830 = input.spx830 ?? null;
  const es830 = input.es830 ?? null;
  const prevClose = input.prevClose ?? null;
  const coneUpper = input.coneUpper ?? null;
  const coneLower = input.coneLower ?? null;
  const coneWidth =
    coneUpper != null && coneLower != null ? coneUpper - coneLower : null;

  const gap =
    spx830 != null && prevClose != null ? readGap(spx830, prevClose) : null;

  const lines: string[] = [];

  // ── Levels and range ────────────────────────────────────
  // The basis is the printed one, to two decimals like the levels, and the
  // levels shift by it, so the printed basis reproduces every printed level.
  const printedBasis =
    spx830 != null && es830 != null
      ? Number((es830 - spx830).toFixed(2))
      : null;
  const level = (v: number): string =>
    (printedBasis == null ? v : v - printedBasis).toFixed(2);
  const globexRange = gh - gl;

  lines.push(
    sessionHeader(printedBasis),
    `  High: ${level(gh)} | Low: ${level(gl)} | Close: ${level(gc)}`,
    `  Range: ${globexRange.toFixed(1)} pts`,
  );
  if (gv != null) {
    lines.push(`  VWAP: ${level(gv)}`);
  }

  if (coneWidth != null && coneWidth > 0) {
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

  // ── Gap and position ────────────────────────────────────
  lines.push('', 'Gap Analysis:');

  if (gap != null) {
    lines.push(...gap.lines);
  } else {
    if (spx830 == null) lines.push(MISSING_LINE.CASH_OPEN);
    if (prevClose == null) lines.push(MISSING_LINE.PREV_CLOSE);
  }

  // The position reads in ES terms: the ES 8:30 close against the ES levels,
  // which is the SPX print against the shifted levels.
  const pctRank =
    es830 != null && globexRange > 0
      ? ((es830 - gl) / globexRange) * 100
      : null;
  const vwapDist = es830 != null && gv != null ? es830 - gv : null;

  // The header says "in ES terms" when the basis is unavailable, and the two
  // lines then name the ES bar as the open they measure.
  const openLabel = printedBasis == null ? ES_OPEN_LABEL : '';

  if (es830 == null) {
    lines.push(MISSING_LINE.ES_BAR);
  } else {
    if (pctRank !== null) lines.push(positionLine(pctRank, openLabel));
    if (vwapDist !== null) {
      lines.push(vwapLine(vwapDist, gap?.gapDir ?? null, openLabel));
    }
  }

  // ── Reading ─────────────────────────────────────────────
  const reading = gap != null && es830 != null ? gap : null;
  let fillProb = 'LOW';
  if (reading != null) {
    const fillScore = fillScoreOf(reading, pctRank, vwapDist);
    if (fillScore > FILL_SCORE.HIGH_THRESHOLD) fillProb = 'HIGH';
    else if (fillScore > FILL_SCORE.MODERATE_THRESHOLD) fillProb = 'MODERATE';
    lines.push('', `  Gap Fill Probability: ${fillProb} (score: ${fillScore})`);
  }

  // ── Implication for 0DTE ────────────────────────────────
  // The header prints only when a line sits under it.
  const implications: string[] = [];
  if (coneWidth != null && coneWidth > 0) {
    const remainingPct = Math.max(0, 100 - (globexRange / coneWidth) * 100);
    implications.push(
      `    ${remainingPct.toFixed(0)}% of straddle cone remaining for cash session`,
    );
  }
  if (reading != null && reading.gapDir !== 'FLAT') {
    implications.push(
      `    Gap direction (${reading.gapDir}) ${gapDirectionNote(fillProb)}`,
    );
  }
  if (implications.length > 0) {
    lines.push('', '  Implication for 0DTE:', ...implications);
  }

  return {
    text: lines.join('\n'),
    complete: gap != null && es830 != null,
  };
}
