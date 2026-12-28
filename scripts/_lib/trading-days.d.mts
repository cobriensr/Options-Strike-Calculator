/**
 * Types for scripts/_lib/trading-days.mjs, for the TypeScript scripts that
 * import it (scripts/backfill-zero-gamma.ts, scripts/entry-time-analysis.ts).
 * Keep in step with the module. Every date is a CT (America/Chicago)
 * YYYY-MM-DD string.
 */

/** The CT calendar date of `instant` (default now). */
export function ctDateStr(instant?: Date): string;

/**
 * The most recent `count` Mon-Fri dates ending at today in CT, ascending.
 * Today is the last one when it is a weekday. Holidays are not known.
 */
export function getTradingDays(count: number): string[];

/**
 * The most recent `count` Mon-Fri dates before today in CT, ascending. Today
 * is left out even when it is a weekday.
 */
export function getTradingDaysBeforeToday(count: number): string[];

/**
 * Mon-Fri dates from `startDate` forward, up to `count`, never past today in
 * CT, ascending.
 */
export function getTradingDaysForward(
  startDate: string,
  count: number,
): string[];
