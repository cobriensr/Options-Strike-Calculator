/**
 * What `fetch-strike-exposure` (the live cron) and
 * `scripts/backfill-strike-exposure.ts` (a past date) both ask UW for: the
 * ATM window per ticker, the expiries to pull for a day, and the request path.
 * They share it so a backfilled row is shaped like a live one and the two
 * cannot drift (docs/superpowers/plans/2026-11-05-summer-gap-phase3-retrofits.md,
 * P3.5). The cron imports its private helpers from here; its behavior is the
 * same as when they lived in the cron file.
 *
 * Pure functions, no I/O.
 */

import { isTradingDay } from '../../src/data/marketHours.js';
import { strikeWindow, UW_STRIKE_PAGE_LIMIT } from './strike-ladder.js';
import { ZERO_GAMMA_TICKERS, getPrimaryExpiry } from './zero-gamma-tickers.js';

// Narrowed to the runtime iteration set so dropping a ticker from
// `ZERO_GAMMA_TICKERS` without removing its `ATM_RANGE_BY_TICKER` entry —
// or adding one back without an entry — is a compile error. `ZeroGammaTicker`
// stays the wider type for `getPrimaryExpiry` callers in other modules.
export type StrikeExposureTicker = (typeof ZERO_GAMMA_TICKERS)[number];

/**
 * Per-ticker ATM window: the stored range AND the requested
 * `min_strike`/`max_strike`, so nothing is fetched that is then dropped.
 *   - SPX  ±200 pts (~80 strikes at $5). Same range as fetch-gex-0dte.
 *   - SPY  ±20 pts (~3% of ~600)
 *   - QQQ  ±20 pts (~3% of ~500)
 */
export const ATM_RANGE_BY_TICKER: Record<StrikeExposureTicker, number> = {
  SPX: 200,
  SPY: 20,
  QQQ: 20,
};

/**
 * The next trading day after `today` in YYYY-MM-DD format, skipping weekends
 * and NYSE holidays: UW lists no expiry on a closed day, so asking for one
 * (the Friday before a Monday holiday) would be an empty ladder every poll.
 */
export function getNextTradingDay(today: string): string {
  const d = new Date(`${today}T12:00:00Z`);
  // A run of non-trading days is at most four long; ten steps bounds a bad calendar.
  for (let step = 0; step < 10; step++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const iso = d.toISOString().slice(0, 10);
    if (isTradingDay(iso)) return iso;
  }
  throw new Error(
    `getNextTradingDay: no trading day within 10 days of ${today}`,
  );
}

/**
 * Per-ticker expiry list. SPX keeps the dual-expiry (0DTE + 1DTE) pull for
 * the pin research in ml/src/pin_analysis.py, which reads the 1DTE rows;
 * nothing in api/ reads them (see fetch-strike-exposure's header).
 * Other tickers fetch only their primary (zero-gamma) expiry.
 */
export function getExpiriesToFetch(
  ticker: StrikeExposureTicker,
  today: string,
): string[] {
  if (ticker === 'SPX') {
    return [today, getNextTradingDay(today)];
  }
  return [getPrimaryExpiry(ticker, today)];
}

/**
 * The `/spot-exposures/expiry-strike` path for one ticker and expiry: one
 * `limit=500` page of the strikes inside spot ± the ticker's range. The
 * window routes the call through UW's live path (without it UW serves a stale
 * cache, F6) and keeps the ladder well under the page limit. `date` asks for a
 * past ET session (the backfill); the live cron leaves it off.
 */
export function strikeExposurePath(
  ticker: StrikeExposureTicker,
  expiry: string,
  spot: number,
  date?: string,
): string {
  const { minStrike, maxStrike } = strikeWindow(
    spot,
    ATM_RANGE_BY_TICKER[ticker],
  );
  const params = new URLSearchParams({
    'expirations[]': expiry,
    min_strike: String(minStrike),
    max_strike: String(maxStrike),
    limit: String(UW_STRIKE_PAGE_LIMIT),
  });
  if (date !== undefined) params.set('date', date);
  return `/stock/${ticker}/spot-exposures/expiry-strike?${params}`;
}
