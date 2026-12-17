/**
 * Time to expiry for the strike-IV inversion, used by `fetch-strike-iv` (the
 * live cron). The half-day repair, `scripts/_lib/strike-iv-half-day.ts`, imports
 * only the two constants below. It keeps its own `yearsBetween` (the same year
 * and 60 s floor, for a run that started before the close, where this function
 * returns null from the close on), and a test in `strike-iv-half-day.test.ts`
 * checks that the IVs it stores equal the ones this function gives.
 *
 * T runs to the expiry's real cash close: 16:00 ET on a normal day, 13:00 ET on
 * a half day (`sessionCloseMs`, from the market calendar). Counting every
 * expiry to 16:00 ET made T three hours too long on a half day. With r = 0 and
 * no dividend a price depends on sigma only through sigma * sqrt(T), so a long T
 * stores an IV that is too low by sqrt(T_true / T_used).
 */

import { sessionCloseMs } from '../../src/utils/closed-session.js';

/**
 * The year the cron has always divided by: 365 days. It must not become
 * 365.25, because an 18-day row's T would move by about 18 minutes.
 */
export const STRIKE_IV_YEAR_MS = 365 * 24 * 3600 * 1000;

/** The smallest T the cron prices a still-open contract with: 60 s. */
export const STRIKE_IV_MIN_T_MS = 60_000;

/**
 * Years from `nowMs` to the close of `expiry` (YYYY-MM-DD, an ET date), or null
 * when there is no IV to store: the date is not a trading day, or the close has
 * been reached (`nowMs >= close`), so the contract has expired. The cron runs
 * until 5 minutes after the close, and an expired contract's price is its
 * settlement, not a market: its IV would be noise. Owner decision 2026-12-16.
 *
 * Before the close T is floored at 60 s, so the last minute still inverts.
 */
export function strikeIvTimeToExpiryYears(
  expiry: string,
  nowMs: number,
): number | null {
  const closeMs = sessionCloseMs(expiry);
  if (closeMs == null || nowMs >= closeMs) return null;
  return Math.max(closeMs - nowMs, STRIKE_IV_MIN_T_MS) / STRIKE_IV_YEAR_MS;
}
