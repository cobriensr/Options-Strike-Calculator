/**
 * A small crontab evaluator for the `vercel.json` schedules, read in UTC.
 *
 * It serves three callers: the cron-schedules drift test (`parseCron`), the
 * cron watchdog (`previousTick`, `nextTick` and `countTicks`, 1d) and the
 * failure-streak thresholds in cron-jobs.ts (`tightestSpan`).
 *
 * Only crontabs that repeat every week are accepted. Day-of-month and month
 * must be `*`, because a schedule that skips weeks (a monthly job) would break
 * the one-week tick list below, so such a crontab throws instead of being
 * evaluated wrongly. The minute, hour and day-of-week fields accept `*`, `N`,
 * `a-b`, `*\/N`, `a-b/N` and comma lists of those. Day-of-week runs 0-6 with
 * Sunday as 0; names (`MON`) and 7 are rejected.
 *
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c
 * (the evaluator) and Phase 1d item 3.2 (`countTicks`; `nextTick` names the
 * first tick of a gap that `countTicks` counted).
 */

const MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const WEEK_MS = MINUTES_PER_WEEK * MINUTE_MS;

/**
 * 1970-01-04 00:00 UTC, the first Sunday after the Unix epoch. `countTicks`
 * lays the endless weekly tick sequence on a grid of whole weeks from here, so
 * that a week's minutes are numbered as `weekTicks` numbers them (0 = Sunday
 * 00:00 UTC).
 */
const FIRST_SUNDAY_MS = Date.UTC(1970, 0, 4);

/** One comma-separated part: `*`, `N` or `a-b`, then an optional `/step`. */
const FIELD_PART = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

function invalidField(field: string, why: string): Error {
  return new Error(`Invalid crontab field "${field}": ${why}`);
}

/**
 * Expand one crontab field into the explicit set of values it matches over
 * [lo, hi]. It handles `*`, `*\/N` steps, `a-b` ranges (with an optional
 * `/N` step), comma lists and single values, and combinations of them.
 * `N/step` runs from N to `hi`. It keeps gaps (`13,15,17` expands to
 * {13, 15, 17}, not {13..17}), which a min/max-bounds parser would flatten.
 * It throws on anything it can't read or that falls outside [lo, hi].
 */
export function expandField(
  field: string,
  lo: number,
  hi: number,
): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const match = FIELD_PART.exec(part);
    if (match == null) throw invalidField(field, `cannot read "${part}"`);
    const [, star, from, to, stepText] = match;
    const step = stepText == null ? 1 : Number.parseInt(stepText, 10);
    if (step < 1) throw invalidField(field, 'a step must be at least 1');
    let rangeLo = lo;
    let rangeHi = hi;
    if (star == null && from != null) {
      rangeLo = Number.parseInt(from, 10);
      if (to != null) rangeHi = Number.parseInt(to, 10);
      else if (stepText == null) rangeHi = rangeLo;
    }
    if (rangeLo < lo || rangeHi > hi || rangeLo > rangeHi) {
      throw invalidField(field, `"${part}" is outside ${lo}-${hi}`);
    }
    for (let v = rangeLo; v <= rangeHi; v += step) out.add(v);
  }
  return out;
}

export interface ParsedCron {
  /** The raw minute field, as written. */
  minute: string;
  /** Hours the schedule fires, expanded to an explicit, gap-aware set. */
  hours: Set<number>;
  /** Minutes within the hour the schedule fires (steps and lists expanded). */
  minutes: Set<number>;
  /** Days of the week the schedule fires, 0 = Sunday. */
  daysOfWeek: Set<number>;
  /** The day-of-month, month and day-of-week fields as written, joined by a space. */
  rest: string;
}

/**
 * Parse a 5-field crontab. It throws unless there are exactly five fields,
 * day-of-month and month are `*`, and every minute, hour and day-of-week value
 * is in range (the error for a bad value names its field, not the crontab).
 */
export function parseCron(crontab: string): ParsedCron {
  const fields = crontab.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid crontab "${crontab}": expected 5 fields, found ${fields.length}`,
    );
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (dayOfMonth !== '*' || month !== '*') {
    throw new Error(
      `Invalid crontab "${crontab}": day-of-month and month must be "*"`,
    );
  }
  return {
    minute,
    hours: expandField(hour, 0, 23),
    minutes: expandField(minute, 0, 59),
    daysOfWeek: expandField(dayOfWeek, 0, 6),
    rest: `${dayOfMonth} ${month} ${dayOfWeek}`,
  };
}

/**
 * Every tick of the union of the crontabs over one week, as minutes since
 * Sunday 00:00 UTC, ascending and without duplicates.
 */
function weekTicks(crontabs: readonly string[]): number[] {
  const ticks = new Set<number>();
  for (const crontab of crontabs) {
    const { daysOfWeek, hours, minutes } = parseCron(crontab);
    for (const day of daysOfWeek) {
      for (const hour of hours) {
        for (const minute of minutes) {
          ticks.add(day * MINUTES_PER_DAY + hour * 60 + minute);
        }
      }
    }
  }
  return [...ticks].sort((a, b) => a - b);
}

/**
 * The latest UTC minute at or before `at` on which any of the crontabs fires,
 * or `null` when `crontabs` is empty. `at` is floored to its minute and that
 * minute counts (a tick at 13:05 is the answer for 13:05:59).
 *
 * Every crontab repeats weekly, so a non-empty list always has a tick within
 * the past 7 days. The spec's 8-day search limit therefore never binds and is
 * not coded: no tick older than 8 days can be returned.
 */
export function previousTick(
  crontabs: readonly string[],
  at: Date,
): Date | null {
  const atMs = at.getTime();
  if (Number.isNaN(atMs)) throw new RangeError('previousTick: invalid date');
  const ticks = weekTicks(crontabs);
  const lastTick = ticks.at(-1);
  if (lastTick == null) return null;

  const minuteStart = new Date(Math.floor(atMs / MINUTE_MS) * MINUTE_MS);
  const nowInWeek =
    minuteStart.getUTCDay() * MINUTES_PER_DAY +
    minuteStart.getUTCHours() * 60 +
    minuteStart.getUTCMinutes();
  // Start from the last tick of the week before, then take the latest tick
  // that is not after now.
  let previous = lastTick - MINUTES_PER_WEEK;
  for (const tick of ticks) {
    if (tick > nowInWeek) break;
    previous = tick;
  }
  return new Date(minuteStart.getTime() - (nowInWeek - previous) * MINUTE_MS);
}

/**
 * The earliest UTC minute strictly after `after` on which any of the crontabs
 * fires, or `null` when `crontabs` is empty. `after` is compared as it is, in
 * ms, and not floored, as `countTicks` compares its `after`: with `after` at
 * 13:05:00 the tick at 13:05 is not the answer, and at 13:04:59.999 it is. So
 * `countTicks(crontabs, after, nextTick(crontabs, after))` is 1.
 *
 * Every crontab repeats weekly, so a non-empty list always has a tick within
 * the next 7 days and a minute. It throws a `RangeError` for an invalid date,
 * as `previousTick` does, whatever the list holds.
 */
export function nextTick(
  crontabs: readonly string[],
  after: Date,
): Date | null {
  const afterMs = after.getTime();
  if (Number.isNaN(afterMs)) throw new RangeError('nextTick: invalid date');
  const ticks = weekTicks(crontabs);
  const firstTick = ticks[0];
  if (firstTick == null) return null;

  // Ticks are whole minutes, so the first one after `after` is at or after the
  // minute that follows the one `after` falls in.
  const fromMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const from = new Date(fromMs);
  const fromInWeek =
    from.getUTCDay() * MINUTES_PER_DAY +
    from.getUTCHours() * 60 +
    from.getUTCMinutes();
  // The first tick of the week at or after that minute; with none left this
  // week, the week's first tick, next week.
  const next =
    ticks.find((tick) => tick >= fromInWeek) ?? firstTick + MINUTES_PER_WEEK;
  return new Date(fromMs + (next - fromInWeek) * MINUTE_MS);
}

/** How many of the ascending `ticks` are at or before `minute`: a binary search. */
function ticksAtOrBefore(ticks: readonly number[], minute: number): number {
  let lo = 0;
  let hi = ticks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ticks[mid]! <= minute) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * How many ticks of the endless weekly sequence lie at or before `ms`,
 * counted from `FIRST_SUNDAY_MS`: `ticks.length` for each whole week since,
 * plus the ticks of the week `ms` falls in that are at or before it. Only
 * differences of this number mean anything (it is negative before
 * `FIRST_SUNDAY_MS`).
 */
function ticksUpTo(ticks: readonly number[], ms: number): number {
  const sinceSunday = ms - FIRST_SUNDAY_MS;
  const weeks = Math.floor(sinceSunday / WEEK_MS);
  const intoWeekMs = sinceSunday - weeks * WEEK_MS;
  return (
    weeks * ticks.length +
    ticksAtOrBefore(ticks, Math.floor(intoWeekMs / MINUTE_MS))
  );
}

/**
 * The number of ticks of the union of the crontabs in the half-open stretch
 * `(after, upTo]`: those minutes `t` (a UTC minute start on which any crontab
 * fires) with `after < t <= upTo`. Both bounds are compared as they are, in
 * ms, and not floored: with `after` at 08:00:30 a tick at 08:00 is not
 * counted, and with `upTo` at 08:05:00 a tick at 08:05 is.
 *
 * It is 0 for an empty `crontabs` and when `upTo` is not after `after`. It
 * throws a `RangeError` for an invalid date, as `previousTick` does, and an
 * `Error` for a crontab the evaluator rejects.
 *
 * The cost does not depend on the length of the range. Every crontab repeats
 * weekly, so the count of ticks up to an instant is whole weeks times the
 * week's tick count, plus a search in that one week's list (`ticksUpTo`); the
 * answer is the difference of two such counts, the two partial weeks at the
 * ends and everything between counted by multiplication.
 */
export function countTicks(
  crontabs: readonly string[],
  after: Date,
  upTo: Date,
): number {
  const afterMs = after.getTime();
  const upToMs = upTo.getTime();
  if (Number.isNaN(afterMs) || Number.isNaN(upToMs)) {
    throw new RangeError('countTicks: invalid date');
  }
  const ticks = weekTicks(crontabs);
  if (ticks.length === 0 || upToMs <= afterMs) return 0;
  return ticksUpTo(ticks, upToMs) - ticksUpTo(ticks, afterMs);
}

/**
 * The shortest time, in ms, that `n` consecutive ticks of the union of the
 * crontabs span over one week: from the first of the n to the last. The
 * sequence wraps from Saturday 23:59 into Sunday 00:00. It returns `null`
 * when the week has fewer than `n` ticks. `n` must be a whole number of at
 * least 1.
 */
export function tightestSpan(
  crontabs: readonly string[],
  n: number,
): number | null {
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError(
      `tightestSpan: n must be a whole number >= 1, got ${n}`,
    );
  }
  const ticks = weekTicks(crontabs);
  const perWeek = ticks.length;
  if (perWeek < n) return null;

  // Tick k of the endless weekly sequence: the week's tick list repeats every
  // MINUTES_PER_WEEK, which is how Saturday 23:59 runs into Sunday 00:00.
  // `k % perWeek` is always inside the list.
  const tickAt = (k: number): number =>
    ticks[k % perWeek]! + Math.floor(k / perWeek) * MINUTES_PER_WEEK;

  let tightest = Number.POSITIVE_INFINITY;
  for (let first = 0; first < perWeek; first++) {
    tightest = Math.min(tightest, tickAt(first + n - 1) - tickAt(first));
  }
  return tightest * MINUTE_MS;
}
