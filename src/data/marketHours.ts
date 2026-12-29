/**
 * NYSE market hours: early close dates and full market closures.
 * Affects time-to-expiry (T) for 0DTE pricing.
 *
 * Update once per year from: https://www.nyse.com/markets/hours-calendars
 * (2027 entries checked against that page on 2026-10-28; 2028 entries
 * checked on 2026-11-06, when NYSE had not published 2029 yet). A test in
 * marketHours.test.ts fails once the last listed holiday is under 60 days out.
 *
 * MARKET_CLOSED_DATES and EARLY_CLOSE_DATES are copied into
 * uw-stream/src/market_calendar.py (the uw-stream daemon cannot import this
 * file). uw-stream/tests/test_market_calendar.py reads this file and fails
 * when the two differ, so edit both together. It finds each collection by its
 * `export const NAME ... = new Map([` / `new Set([` line and the `]);` that
 * closes it at the start of a line, so keep that shape.
 *
 * EARLY_CLOSE_DATES is also copied into nightly/src/calendar_nyse.py (the
 * nightly service cannot import this file either).
 * nightly/tests/test_calendar_nyse.py reads this file the same way and fails
 * when the two differ.
 *
 * A third Python copy is EARLY_CLOSE_CT in ml/src/spread_regime/extract.py:
 * the 2026 early closes of its study window, as the CT close time.
 * test_early_close_map_matches_the_app_calendar
 * (ml/tests/test_spread_regime_extract.py) reads this file and fails when the
 * 2026 days differ.
 */

/**
 * NYSE early-close days. Map value is the close hour in ET (24h).
 * Currently always `13` (1 PM ET / 12 PM CT) — the only NYSE early-close
 * variant in modern practice.
 *
 * The frontend reads it through the helpers below. `api/_lib/market-events.ts`
 * and `scripts/_lib/strike-iv-half-day.ts` import the map itself, with the
 * explicit `.js` extension (see CLAUDE.md).
 */
export const EARLY_CLOSE_DATES: ReadonlyMap<string, number> = new Map([
  // 2025
  ['2025-07-03', 13], // Day before July 4th (Thursday)
  ['2025-11-28', 13], // Black Friday
  ['2025-12-24', 13], // Christmas Eve
  // 2026
  // NOTE: 2026-07-03 is NOT a half-day. July 4, 2026 falls on a Saturday,
  // so July 3 (Friday) is the observed Independence Day full closure — see
  // MARKET_CLOSED_DATES below.
  ['2026-11-27', 13], // Black Friday
  ['2026-12-24', 13], // Christmas Eve
  // 2027: NYSE lists only the day after Thanksgiving. Jul 2 and Dec 23 are
  // full days; Jul 5 and Dec 24 are the observed closures instead.
  ['2027-11-26', 13], // Black Friday
  // 2028: Dec 24 is a Sunday, so there is no Christmas Eve early close.
  ['2028-07-03', 13], // Day before Independence Day (Monday)
  ['2028-11-24', 13], // Black Friday
]);

/**
 * NYSE full-day market closures. Code outside this file asks through the
 * helpers below (`isHoliday`, `isTradingDay`, `getMarketCloseHourET` and the
 * rest); only tests import the set itself.
 */
export const MARKET_CLOSED_DATES: ReadonlySet<string> = new Set([
  // 2025
  '2025-04-18', // Good Friday
  '2025-05-26', // Memorial Day
  '2025-06-19', // Juneteenth
  '2025-07-04', // Independence Day
  '2025-09-01', // Labor Day
  '2025-11-27', // Thanksgiving
  '2025-12-25', // Christmas
  // 2026
  '2026-01-01', // New Year's Day
  '2026-01-19', // MLK Day
  '2026-02-16', // Presidents Day
  '2026-04-03', // Good Friday
  '2026-05-25', // Memorial Day
  '2026-06-19', // Juneteenth
  '2026-07-03', // Independence Day (observed)
  '2026-09-07', // Labor Day
  '2026-11-26', // Thanksgiving
  '2026-12-25', // Christmas
  // 2027: NYSE does not observe 2028-01-01 (a Saturday) on 2027-12-31.
  '2027-01-01', // New Year's Day
  '2027-01-18', // MLK Day
  '2027-02-15', // Washington's Birthday
  '2027-03-26', // Good Friday
  '2027-05-31', // Memorial Day
  '2027-06-18', // Juneteenth (observed; Jun 19 is a Saturday)
  '2027-07-05', // Independence Day (observed; Jul 4 is a Sunday)
  '2027-09-06', // Labor Day
  '2027-11-25', // Thanksgiving
  '2027-12-24', // Christmas (observed; Dec 25 is a Saturday)
  // 2028: New Year's Day (a Saturday) is not observed, so no closure.
  '2028-01-17', // MLK Day
  '2028-02-21', // Washington's Birthday
  '2028-04-14', // Good Friday
  '2028-05-29', // Memorial Day
  '2028-06-19', // Juneteenth
  '2028-07-04', // Independence Day
  '2028-09-04', // Labor Day
  '2028-11-23', // Thanksgiving
  '2028-12-25', // Christmas
]);

/**
 * Get the market close hour (ET, 24h) for a given date.
 * Returns 13 for early close days, 16 for normal days, null for closed days.
 */
export function getMarketCloseHourET(date: string): number | null {
  if (MARKET_CLOSED_DATES.has(date)) return null;
  return EARLY_CLOSE_DATES.get(date) ?? 16;
}

/**
 * Get the early close hour if applicable, or undefined for normal days.
 * Designed for passing to useCalculation's earlyCloseHourET parameter.
 */
export function getEarlyCloseHourET(date: string): number | undefined {
  return EARLY_CLOSE_DATES.get(date);
}

/**
 * Returns true if `date` is a NYSE-closed full holiday (e.g., Christmas,
 * Thanksgiving). Half-days return false because they are still trading days.
 *
 * Date format: 'YYYY-MM-DD' (calendar day, no timezone — half-days and
 * holidays are calendar-day-defined, not timestamp-defined).
 */
export function isHoliday(date: string): boolean {
  return MARKET_CLOSED_DATES.has(date);
}

/**
 * Returns true if `date` is a NYSE early-close day (1 PM ET close, e.g.,
 * Black Friday, Christmas Eve). These are still trading days but with
 * a 3.5h session instead of the usual 6.5h.
 *
 * Defensive: a date that appears in both sets (data-entry mistake) is
 * treated as a holiday, never a half-day. This guards against future
 * copy-paste errors in `EARLY_CLOSE_DATES` (see the 2026-07-03 incident).
 */
export function isHalfDay(date: string): boolean {
  if (MARKET_CLOSED_DATES.has(date)) return false;
  return EARLY_CLOSE_DATES.has(date);
}

/**
 * User's intraday trading schedule stage for the given moment.
 *
 * Reflects the five-phase workflow from `user_trading_schedule.md`:
 *   1. opening-range  8:30-9:00 CT   — establishing opening range, no trades
 *   2. credit-spreads 9:00-11:30 CT  — sell 0DTE credit spreads
 *   3. directional    11:30-1:00 CT  — buy 7DTE ~50Δ directional
 *   4. bwb            1:00-2:30 CT   — open 0DTE broken wing butterfly
 *   5. flat           2:55-3:00 CT   — close all non-0DTE positions
 *
 * Plus surrounding states:
 *   - pre-market   before 8:30 CT on a trading day
 *   - late-bwb     2:30-2:55 CT gap (managing BWB, no new positions)
 *   - post-close   after 3:00 CT on a trading day
 *   - half-day     NYSE early-close day — the five-phase schedule runs past
 *                  the noon CT close, so the helper returns this single
 *                  stage rather than guessing which phases to compress.
 *   - closed       Weekend or full-day NYSE holiday
 */
export type SessionStage =
  | 'pre-market'
  | 'opening-range'
  | 'credit-spreads'
  | 'directional'
  | 'bwb'
  | 'late-bwb'
  | 'flat'
  | 'post-close'
  | 'half-day'
  | 'closed';

/**
 * The five stages that correspond to active phases in the user's schedule.
 * A consumer can use this to ask "is this an actionable stage?" — the other
 * stage values (pre-market, late-bwb, post-close, half-day, closed) all
 * indicate "do not open new positions."
 */
export const ACTIVE_SESSION_STAGES: ReadonlySet<SessionStage> = new Set([
  'opening-range',
  'credit-spreads',
  'directional',
  'bwb',
  'flat',
]);

/**
 * Parse a strict, zero-padded 'YYYY-MM-DD' calendar date to its UTC noon,
 * or null when it isn't one. UTC noon keeps `getUTCDay` on the calendar
 * weekday whatever the runtime's timezone.
 *
 * The round-trip through `toISOString` rejects dates the JS engine would
 * otherwise roll over (2026-02-30 → 2026-03-02, 2026-04-31 → 05-01); the
 * NaN check runs first because `toISOString` throws on an invalid Date.
 *
 * Exported as the shared strict-date check (e.g. a cron's `?date=` param).
 */
export function parseIsoDate(date: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10) === date ? d : null;
}

/**
 * Returns true if `date` is a US equity trading day — i.e., a weekday
 * (Mon-Fri) that is not a NYSE-closed holiday. Half-days ARE trading days
 * (just shorter), so this returns true for them.
 *
 * Date format: zero-padded 'YYYY-MM-DD' (what every caller's Intl
 * formatter produces). Returns false for malformed or impossible dates
 * (e.g. 2026-02-30) rather than throwing — callers treat "not a trading
 * day" as skip/closed, which is the safe reading of bad input.
 */
export function isTradingDay(date: string): boolean {
  // Holidays first — also catches the calendar-day-defined "weekend
  // observation" cases like 2026-07-03 (Independence Day observed).
  if (MARKET_CLOSED_DATES.has(date)) return false;

  const d = parseIsoDate(date);
  if (!d) return false;

  const dow = d.getUTCDay(); // 0 = Sun, 6 = Sat
  return dow !== 0 && dow !== 6;
}

/**
 * The most recent trading day strictly before `date` ('YYYY-MM-DD'),
 * skipping weekends and NYSE full-day holidays. Half-days count.
 *
 * Holidays come from `MARKET_CLOSED_DATES`, which only lists the years
 * that have been entered — outside them a holiday reads as a trading day.
 *
 * Throws on malformed input: a caller computing a cron target date has
 * no sensible fallback.
 */
export function priorTradingDay(date: string): string {
  const d = parseIsoDate(date);
  if (!d) {
    throw new Error(`priorTradingDay: expected YYYY-MM-DD, got "${date}"`);
  }
  // A run of non-trading days is at most four long (holiday next to a
  // weekend), so ten steps is a generous bound against a bad calendar.
  for (let step = 0; step < 10; step++) {
    d.setUTCDate(d.getUTCDate() - 1);
    const iso = d.toISOString().slice(0, 10);
    if (isTradingDay(iso)) return iso;
  }
  throw new Error(`priorTradingDay: no trading day within 10 days of ${date}`);
}

/**
 * The `n` trading days strictly before `date` ('YYYY-MM-DD'), nearest first:
 * `priorTradingDay` applied `n` times, each step from the day before. So
 * `tradingDaysBefore(d, 3)` is look 1, 2 and 3 of the net-flow repair's
 * three-day re-check. `n <= 0` gives `[]`. Throws on a malformed `date`, as
 * `priorTradingDay` does.
 */
export function tradingDaysBefore(date: string, n: number): string[] {
  const days: string[] = [];
  let day = date;
  for (let i = 0; i < n; i++) {
    day = priorTradingDay(day);
    days.push(day);
  }
  return days;
}

/** 9:30 ET, the cash open, in ET minutes after midnight. */
export const CASH_OPEN_MIN_ET = 9 * 60 + 30;

/**
 * Minutes after the cash close at which the GEXBot panels make their one
 * final fetch of a session. The server's closed-response cache rule
 * (`closedCacheSeconds`) and the client's timer both read it, so a closed
 * response cached before the last capture landed can never answer that fetch.
 */
export const CLOSED_FINAL_FETCH_OFFSET_MIN = 3;

/**
 * 10:00 ET, in ET minutes after midnight: the 30-minute opening range ends
 * here. A 5-minute bar belongs to the range when it starts before this.
 */
export const OPENING_RANGE_END_MIN_ET = 10 * 60;

/**
 * Expected one-minute bars in the cash session on `date`: 390 on a full
 * day (09:30–16:00 ET), 210 on an early-close half day (09:30–13:00 ET),
 * 0 on weekends, holidays and malformed dates. Used to tell a complete
 * day of SPX bars from a partial one.
 */
export function cashSessionMinutes(date: string): number {
  if (!isTradingDay(date)) return 0;
  const closeHour = getMarketCloseHourET(date) ?? 16;
  return closeHour * 60 - CASH_OPEN_MIN_ET;
}

// ── Session-stage phase boundaries (Central Time minutes-of-day) ────

const STAGE_BOUNDS = {
  /** 8:30 CT — NYSE open (9:30 ET) */
  openingRangeStart: 8 * 60 + 30,
  /** 9:00 CT — end of opening-range observation */
  creditSpreadsStart: 9 * 60,
  /** 11:30 CT — end of credit-spread window */
  directionalStart: 11 * 60 + 30,
  /** 1:00 PM CT — end of directional window */
  bwbStart: 13 * 60,
  /** 2:30 PM CT — end of BWB-opening window */
  lateBwbStart: 14 * 60 + 30,
  /** 2:55 PM CT — beginning of the 5-minute flat window */
  flatStart: 14 * 60 + 55,
  /** 3:00 PM CT — NYSE close (4:00 PM ET), end of flat window */
  postCloseStart: 15 * 60,
} as const;

/**
 * Extract the CT calendar date (YYYY-MM-DD) and time-of-day minutes
 * from a Date using Intl.DateTimeFormat. Chosen over the
 * `new Date(toLocaleString(...))` shortcut because the latter parses
 * a timezone-naive string back through the system's local timezone,
 * which produces a Date object whose underlying UTC instant is wrong.
 *
 * Intl.DateTimeFormat.formatToParts is how timezone.ts does this.
 */
function getCTCalendarAndMinutes(instant: Date): {
  dateStr: string;
  minutes: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(instant);

  const pick = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  // hour12: false still returns '24' at midnight in some locales — normalize.
  const rawHour = pick('hour');
  const hour = rawHour === '24' ? 0 : Number(rawHour);
  const minute = Number(pick('minute'));

  return {
    dateStr: `${year}-${month}-${day}`,
    minutes: hour * 60 + minute,
  };
}

/**
 * Classify the current (or given) instant into one of the user's five
 * trading phases or a surrounding state. See `SessionStage` for the
 * full enum and `user_trading_schedule.md` for the workflow rationale.
 *
 * The returned stage is determined entirely by the CT wall-clock time
 * and the calendar-day type (trading day / half-day / holiday).
 *
 * Half-days return `'half-day'` as a conservative default: the
 * five-phase schedule runs past the noon CT close on half-days, and
 * the user hasn't defined which phases should compress. Consumers
 * that want to show a half-day-specific schedule should check
 * `isHalfDay(date)` and render a different flow.
 *
 * @param now  Instant to classify. Defaults to `new Date()`.
 */
export function currentSessionStage(now: Date = new Date()): SessionStage {
  const { dateStr, minutes } = getCTCalendarAndMinutes(now);

  if (!isTradingDay(dateStr)) return 'closed';
  if (isHalfDay(dateStr)) return 'half-day';

  if (minutes < STAGE_BOUNDS.openingRangeStart) return 'pre-market';
  if (minutes < STAGE_BOUNDS.creditSpreadsStart) return 'opening-range';
  if (minutes < STAGE_BOUNDS.directionalStart) return 'credit-spreads';
  if (minutes < STAGE_BOUNDS.bwbStart) return 'directional';
  if (minutes < STAGE_BOUNDS.lateBwbStart) return 'bwb';
  if (minutes < STAGE_BOUNDS.flatStart) return 'late-bwb';
  if (minutes < STAGE_BOUNDS.postCloseStart) return 'flat';
  return 'post-close';
}
