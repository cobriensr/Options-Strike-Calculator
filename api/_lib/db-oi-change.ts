/**
 * OI Change data access and Claude formatting.
 *
 * Fetches daily OI change data from the oi_changes table and formats
 * it as structured context for Claude's analysis.
 */

import { getDb } from './db.js';
import { fmtDp } from './format-helpers.js';

// ── Types ───────────────────────────────────────────────────

export interface OiChangeRow {
  optionSymbol: string;
  strike: number;
  isCall: boolean;
  oiDiff: number;
  currOi: number;
  lastOi: number;
  avgPrice: number;
  prevAskVolume: number;
  prevBidVolume: number;
  prevMultiLegVolume: number;
  prevTotalPremium: number;
}

// ── Fetch ────────────────────────────────────────────────────

/**
 * Get OI change rows for a given date, ordered by absolute OI diff.
 * Returns the top 30 most significant changes.
 */
export async function getOiChangeData(date: string): Promise<OiChangeRow[]> {
  const sql = getDb();
  const rows = await sql`
    SELECT option_symbol, strike, is_call,
           oi_diff, curr_oi, last_oi, avg_price,
           prev_ask_volume, prev_bid_volume,
           prev_multi_leg_volume, prev_total_premium
    FROM oi_changes
    WHERE date = ${date}
    ORDER BY ABS(oi_diff) DESC
    LIMIT 30
  `;

  return rows.map((r) => ({
    optionSymbol: r.option_symbol as string,
    strike: Number(r.strike),
    isCall: r.is_call as boolean,
    oiDiff: Number(r.oi_diff),
    currOi: Number(r.curr_oi),
    lastOi: Number(r.last_oi),
    avgPrice: Number(r.avg_price),
    prevAskVolume: Number(r.prev_ask_volume),
    prevBidVolume: Number(r.prev_bid_volume),
    prevMultiLegVolume: Number(r.prev_multi_leg_volume),
    prevTotalPremium: Number(r.prev_total_premium),
  }));
}

// ── Format for Claude ────────────────────────────────────────

/**
 * Format OI change data as a structured text block for Claude's context.
 *
 * Includes summary stats, aggressor direction, multi-leg percentage,
 * and a top-10 contracts table with distance from ATM when available.
 *
 * @param rows - OI change rows (ordered by absolute OI diff descending)
 * @param currentSpx - Current SPX price for distance calculation
 * @returns Formatted text block, or null if no rows
 */
export function formatOiChangeForClaude(
  rows: OiChangeRow[],
  currentSpx?: number,
): string | null {
  if (rows.length === 0) return null;

  const lines: string[] = [];

  // ── Summary stats ──────────────────────────────────────
  let netCallOi = 0;
  let netPutOi = 0;
  let callPremium = 0;
  let putPremium = 0;
  let totalAskVol = 0;
  let totalBidVol = 0;
  let totalMultiLeg = 0;
  let totalVolume = 0;

  for (const row of rows) {
    if (row.isCall) {
      netCallOi += row.oiDiff;
      callPremium += row.prevTotalPremium;
    } else {
      netPutOi += row.oiDiff;
      putPremium += row.prevTotalPremium;
    }
    totalAskVol += row.prevAskVolume;
    totalBidVol += row.prevBidVolume;
    totalMultiLeg += row.prevMultiLegVolume;
    totalVolume +=
      row.prevAskVolume + row.prevBidVolume + row.prevMultiLegVolume;
  }

  const netPremium = callPremium + putPremium;

  lines.push(
    `SPX OI Change Analysis (from API — prior day positioning):`,
    `  Total: ${rows.length} contracts with meaningful OI changes`,
    `  Net OI Change: ${fmtSigned(netCallOi)} calls, ${fmtSigned(netPutOi)} puts`,
    `  Net Premium: ${fmtPremium(netPremium)} (calls ${fmtPremium(callPremium)}, puts ${fmtPremium(putPremium)})`,
  );

  lines.push(aggressorLine(totalAskVol, totalBidVol));

  // ── Multi-leg percentage ───────────────────────────────
  const multiLegPct =
    totalVolume > 0 ? ((totalMultiLeg / totalVolume) * 100).toFixed(0) : '0';
  let multiLegNote: string;
  if (Number(multiLegPct) > 50) {
    multiLegNote = 'heavy institutional spread activity';
  } else if (Number(multiLegPct) > 25) {
    multiLegNote = 'moderate institutional spread activity';
  } else {
    multiLegNote = 'mostly directional or single-leg activity';
  }
  lines.push(
    `  Multi-leg: ${multiLegPct}% of volume — ${multiLegNote}`,
    '',
    '  Top Contracts by Absolute OI Change:',
  );

  const top10 = rows.slice(0, 10);
  for (const row of top10) {
    const tag = row.isCall ? 'C' : 'P';
    const oiStr = fmtSigned(row.oiDiff);
    const premStr = fmtPremium(row.prevTotalPremium);

    const askBid = contractAskBid(row.prevAskVolume, row.prevBidVolume);

    let distStr = '';
    if (currentSpx != null) {
      const dist = row.strike - currentSpx;
      if (Math.abs(dist) < 3) {
        distStr = ' (ATM)';
      } else if (dist > 0) {
        distStr = ` (${Math.round(dist)} pts above)`;
      } else {
        distStr = ` (${Math.round(Math.abs(dist))} pts below)`;
      }
    }

    lines.push(
      `    SPX ${row.strike}${tag}${distStr}: ${oiStr} OI | ${premStr} premium | ${askBid}`,
    );
  }

  return lines.join('\n');
}

// ── Helpers ──────────────────────────────────────────────────

/**
 * The "Aggressor:" line, from the total ask and bid volume of the sample.
 *
 * Two-sided volume prints the ask/bid ratio to one decimal, and the label
 * reads that printed figure (call 6): a raw 1.54 prints "1.5x" and is not
 * "> 1.5"; bid over ask is the inverse of the printed figure. One-sided
 * volume has no ratio to print ("INFx" or "0.0x" beside BALANCED said the
 * opposite of the data), so volume at one side only takes that side's label
 * and names the missing side in words ("no bid volume"), and no volume at all
 * has no label. The wording says what is absent, not that everything sits at
 * one side: the totals are ask and bid volume only, with multi-leg volume in a
 * separate bucket.
 */
function aggressorLine(totalAskVol: number, totalBidVol: number): string {
  const line = (label: string, figure: string, note: string): string =>
    `  Aggressor: ${label} (${figure}) — ${note}`;
  const askNote = 'new positions opened aggressively';
  const bidNote = 'defensive or closing activity';

  const hasAsk = totalAskVol > 0;
  const hasBid = totalBidVol > 0;
  if (!hasAsk && !hasBid) return '  Aggressor: n/a (no ask or bid volume)';
  if (!hasBid) return line('ASK-DOMINATED', 'no bid volume', askNote);
  if (!hasAsk) return line('BID-DOMINATED', 'no ask volume', bidNote);

  const ratio = (totalAskVol / totalBidVol).toFixed(1);
  const figure = `${ratio}x ask/bid`;
  if (Number(ratio) > 1.5) return line('ASK-DOMINATED', figure, askNote);
  if (1 / Number(ratio) > 1.5) return line('BID-DOMINATED', figure, bidNote);
  return line('BALANCED', figure, 'no clear aggressor bias');
}

/**
 * One contract's ask/bid tag. Two-sided volume is tagged from the ratio as
 * printed, to one decimal (call 6); one-sided volume has no ratio, so it reads
 * "ask-only" or "bid-only" (not "bid-heavy (0.0x)"), and none reads "no vol
 * data".
 */
function contractAskBid(askVol: number, bidVol: number): string {
  const hasAsk = askVol > 0;
  const hasBid = bidVol > 0;
  if (!hasAsk && !hasBid) return 'no vol data';
  if (!hasBid) return 'ask-only';
  if (!hasAsk) return 'bid-only';

  const ratio = (askVol / bidVol).toFixed(1);
  if (Number(ratio) > 1.5) return `ask-heavy (${ratio}x)`;
  if (Number(ratio) < 0.67) return `bid-heavy (${ratio}x)`;
  return `balanced (${ratio}x)`;
}

/**
 * A count with a sign and commas: "+1,234", "-1,234", "0". The sign comes from
 * the printed magnitude, so a figure that prints as zero has no side (call 6):
 * 0.0004 and -0.0004 both read "0" (`toLocaleString` would print the second as
 * "-0"). The locale is pinned to en-US: under a default locale with non-Latin
 * digits the digit test below would never match and every sign would drop.
 */
function fmtSigned(value: number): string {
  const magnitude = Math.abs(value).toLocaleString('en-US');
  if (!/[1-9]/.test(magnitude)) return magnitude;
  return `${value < 0 ? '-' : '+'}${magnitude}`;
}

/**
 * A premium for display (e.g., 142500000 -> "$142.5M"), unsigned. The unit
 * comes from the rounded figure (`fmtDp`), so 999,500 prints "$1.0M", not
 * "$1000K" (call 6).
 */
function fmtPremium(value: number): string {
  return `$${fmtDp(value)}`;
}
