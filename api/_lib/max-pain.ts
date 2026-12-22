/**
 * SPX Max Pain
 *
 * Fetches max pain levels per expiration from the Unusual Whales API.
 * Max pain is the strike where total option holder losses are maximized (and
 * MM profits are maximized). UW's SPX endpoint lists monthly expirations only,
 * so callers get the day's own (0DTE) value only on a monthly's expiry day,
 * and the nearest monthly otherwise.
 *
 * The analyze guidance assumes the 0DTE max pain:
 * On neutral/low-gamma days, settlement gravitates toward max pain.
 * On high-gamma days, the dominant gamma wall typically overrides max pain.
 * On bearish GEX days, the straddle cone lower boundary overrides both.
 *
 * Called at analysis time (fetchMaxPainContext) and by the after-close
 * build-features cron (addMaxPainFeatures).
 * Uses the existing UW_API_KEY.
 */
import logger from './logger.js';
import { metrics, Sentry } from './sentry.js';
import type { UwFetchOutcome } from './uw-result.js';
import { uwFetch, parseUwHttpStatus } from './api-helpers.js';

// ── Types ───────────────────────────────────────────────────

export interface MaxPainEntry {
  expiry: string;
  max_pain: string;
}

// ── Fetch ────────────────────────────────────────────────────

/**
 * Fetch max pain for every expiration UW lists (SPX: monthlies only).
 *
 * Returns a discriminated union so callers can distinguish:
 *   - `ok`    — entries successfully fetched
 *   - `empty` — fetch succeeded but no entries returned (quiet market)
 *   - `error` — non-OK response or network throw (data unavailable)
 */
export async function fetchMaxPain(
  apiKey: string,
  date?: string,
): Promise<UwFetchOutcome<MaxPainEntry[]>> {
  try {
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    const qs = params.toString();
    const suffix = qs ? `?${qs}` : '';

    const entries = await uwFetch<MaxPainEntry>(
      apiKey,
      `/stock/SPX/max-pain${suffix}`,
    );
    if (entries.length === 0) return { kind: 'empty' };
    return { kind: 'ok', data: entries };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'network error';
    // uwFetch throws "UW API <status>: <body>" for non-OK responses.
    // Anything else is a network/timeout/abort.
    const status = parseUwHttpStatus(msg);
    if (status != null) {
      logger.warn(
        { status, body: msg.slice(0, 200) },
        'Max pain API returned non-OK',
      );
      metrics.increment('max_pain.fetch_error');
      Sentry.captureException(err);
      return { kind: 'error', reason: `HTTP ${status}` };
    }
    logger.error({ err }, 'Failed to fetch max pain data');
    metrics.increment('max_pain.fetch_error');
    Sentry.captureException(err);
    return { kind: 'error', reason: msg };
  }
}

// ── Format for Claude ────────────────────────────────────────

/**
 * A gap between SPX and a strike as the prompt prints it: whole points. The
 * side word and the interpretation band are read from this figure, not from
 * the raw gap behind it. `dir` is the raw side; it means nothing at 0 pts.
 */
function printedGap(gap: number): { pts: number; dir: 'above' | 'below' } {
  return {
    pts: Number(Math.abs(gap).toFixed(0)),
    dir: gap > 0 ? 'above' : 'below',
  };
}

/**
 * Format max pain data for Claude's context.
 * Highlights the 0DTE max pain as a settlement attractor and shows
 * the next few expirations for multi-day gamma anchor context.
 *
 * @param entries - Max pain entries from UW API
 * @param analysisDate - Today's date (YYYY-MM-DD) to identify the 0DTE expiry
 * @param currentSpx - Current SPX price for distance calculation
 * @returns Formatted text block, or null if no data
 */
export function formatMaxPainForClaude(
  entries: MaxPainEntry[],
  analysisDate: string,
  currentSpx?: number,
): string | null {
  if (entries.length === 0) return null;

  // UW API returns monthly expirations only — find exact 0DTE match
  // first, then fall back to the nearest expiry on or after this date
  // (the dominant OI anchor for settlement gravitational pull).
  const zeroDte =
    entries.find((e) => e.expiry === analysisDate) ??
    entries
      .filter((e) => e.expiry >= analysisDate)
      .sort((a, b) => a.expiry.localeCompare(b.expiry))[0];
  if (!zeroDte) return null;

  const zeroDteStrike = Number.parseFloat(zeroDte.max_pain);
  if (Number.isNaN(zeroDteStrike)) return null;

  const lines: string[] = [];

  // Label reflects whether we matched 0DTE exactly or used nearest monthly
  const isExact = zeroDte.expiry === analysisDate;
  const expiryLabel = isExact ? '0DTE' : `nearest monthly (${zeroDte.expiry})`;
  lines.push(`Max Pain (${expiryLabel}): ${zeroDteStrike.toFixed(0)}`);

  if (currentSpx != null) {
    // The interpretation reads the gap as the line prints it (whole points),
    // so a gap printed "10 pts" is never called "moderately" and one printed
    // "0 pts" names no side.
    const { pts, dir } = printedGap(currentSpx - zeroDteStrike);
    lines.push(
      `  SPX at ${currentSpx.toFixed(1)} is ${pts} pts ${pts === 0 ? 'from' : dir} max pain`,
    );

    // Interpretation
    if (pts <= 10) {
      lines.push(
        '  Price AT max pain — settlement likely near current level on neutral gamma days',
      );
    } else if (pts <= 30) {
      lines.push(
        `  Price moderately ${dir} max pain — gravitational pull toward ${zeroDteStrike.toFixed(0)} increases into final 2 hours if gamma is neutral`,
      );
    } else {
      lines.push(
        `  Price far ${dir} max pain — max pain pull is weak at this distance. Gamma walls and flow direction dominate`,
      );
    }
  }

  // Show next 3 expirations for multi-day context
  const upcoming = entries
    .filter((e) => e.expiry > analysisDate)
    .sort((a, b) => a.expiry.localeCompare(b.expiry))
    .slice(0, 3);

  if (upcoming.length > 0) {
    lines.push('', '  Upcoming expirations:');
    for (const e of upcoming) {
      const strike = Number.parseFloat(e.max_pain);
      if (Number.isNaN(strike)) continue;
      let dist = '';
      if (currentSpx != null) {
        const { pts, dir } = printedGap(currentSpx - strike);
        const side = pts === 0 ? '' : ` ${dir}`;
        dist = ` (${pts} pts${side})`;
      }
      lines.push(`    ${e.expiry}: ${strike.toFixed(0)}${dist}`);
    }
  }

  return lines.join('\n');
}
