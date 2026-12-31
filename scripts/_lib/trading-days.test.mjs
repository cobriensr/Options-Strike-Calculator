// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  getTradingDays,
  getTradingDaysBeforeToday,
  getTradingDaysForward,
  ctDateStr,
} from './trading-days.mjs';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// The test's own Chicago clock, so a sweep checks the helper's zone against a
// fixed one and not against the helper's own ctDateStr.
const CHICAGO_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function weekday(dateStr) {
  // Same midday-CT anchor the helper uses.
  return new Date(`${dateStr}T18:00:00Z`).getUTCDay();
}

/** Calendar days from `a` to `b`, both YYYY-MM-DD. */
function daysBetween(a, b) {
  return (Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY_MS;
}

/** The newest Mon–Fri date strictly before `dateStr` (YYYY-MM-DD). */
function weekdayBefore(dateStr) {
  let ms = Date.parse(`${dateStr}T12:00:00Z`);
  let day;
  do {
    ms -= DAY_MS;
    day = new Date(ms).toISOString().slice(0, 10);
  } while (weekday(day) === 0 || weekday(day) === 6);
  return day;
}

/**
 * Consecutive dates are one day apart, or three when the later one is a Monday.
 * A skipped weekday breaks that. A Saturday straight after its Friday does not,
 * so callers also check the weekday range.
 */
function expectNoSkippedWeekday(dates) {
  for (let i = 1; i < dates.length; i += 1) {
    const gap = daysBetween(dates[i - 1], dates[i]);
    expect(gap === 1 || (gap === 3 && weekday(dates[i]) === 1)).toBe(true);
  }
}

// The hourly sweeps run over a spring-forward week, a fall-back week and a
// December week, so both the CDT and the CST offset are covered.
const SWEEP_WEEKS = [
  ['spring forward 2026-03-08', '2026-03-04T00:00:00Z'],
  ['fall back 2026-11-01', '2026-10-28T00:00:00Z'],
  ['December', '2026-12-22T00:00:00Z'],
];

afterEach(() => {
  vi.useRealTimers();
});

describe('getTradingDays', () => {
  it('returns `count` ascending ISO dates, all weekdays, distinct', () => {
    const out = getTradingDays(10);
    expect(out).toHaveLength(10);
    expect(new Set(out).size).toBe(10);
    expect([...out].sort((a, b) => a.localeCompare(b))).toEqual(out);
    for (const d of out) {
      expect(d).toMatch(ISO_DATE);
      expect(weekday(d)).toBeGreaterThanOrEqual(1);
      expect(weekday(d)).toBeLessThanOrEqual(5);
    }
  });

  it('never returns a date after today in CT', () => {
    // Pinned, so CT midnight cannot fall between the two clock reads. Monday
    // 23:59:59 CDT: tomorrow is a weekday, so a list running a day long shows.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-09T04:59:59Z'));
    const today = ctDateStr();
    for (const d of getTradingDays(20)) expect(d <= today).toBe(true);
  });
});

// AUD-C4 regression: a script run from CT after 18:00 CST / 19:00 CDT, when the
// UTC date is already tomorrow. The old per-script copies read the local
// weekday but printed the UTC date, so they labeled Friday data Saturday and
// dropped every Monday. The clock is faked, and the helper reads no local zone,
// so these hold on any machine's TZ.
describe('getTradingDays in the CT evening', () => {
  it.each([
    [
      'Mon 19:00 CST, UTC already Tue',
      '2026-12-29T01:00:00Z',
      5,
      ['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-28'],
    ],
    [
      'Fri 20:00 CDT, UTC already Sat',
      '2026-06-06T01:00:00Z',
      3,
      ['2026-06-03', '2026-06-04', '2026-06-05'],
    ],
    [
      'Mon 19:30 CDT, UTC already Tue: Monday stays',
      '2026-06-09T00:30:00Z',
      2,
      ['2026-06-05', '2026-06-08'],
    ],
    [
      'Sun 20:00 CDT, UTC already Mon: Sunday is not Monday',
      '2026-06-08T01:00:00Z',
      2,
      ['2026-06-04', '2026-06-05'],
    ],
    [
      'Sun 23:59:59 CDT, the last second before Monday',
      '2026-06-08T04:59:59Z',
      1,
      ['2026-06-05'],
    ],
    [
      'Mon 00:00:00 CDT, the first second of Monday',
      '2026-06-08T05:00:00Z',
      1,
      ['2026-06-08'],
    ],
    [
      'Tue 09:00 CDT, UTC and CT agree',
      '2026-06-09T14:00:00Z',
      3,
      ['2026-06-05', '2026-06-08', '2026-06-09'],
    ],
  ])('%s', (_label, now, count, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    expect(getTradingDays(count)).toEqual(expected);
  });

  it.each(SWEEP_WEEKS)(
    'never emits a weekend date or skips a Monday, every hour of the %s week',
    (_label, start) => {
      vi.useFakeTimers();
      for (let h = 0; h < 8 * 24; h += 1) {
        const now = new Date(Date.parse(start) + h * HOUR_MS);
        vi.setSystemTime(now);
        const out = getTradingDays(8);
        const today = CHICAGO_DATE.format(now);
        expect(out).toHaveLength(8);
        // Today's CT date is the last entry on a weekday, else the Friday before.
        if (weekday(today) >= 1 && weekday(today) <= 5) {
          expect(out.at(-1)).toBe(today);
        } else {
          expect(out.at(-1)).toBe(weekdayBefore(today));
        }
        for (const d of out) {
          expect(weekday(d)).toBeGreaterThanOrEqual(1);
          expect(weekday(d)).toBeLessThanOrEqual(5);
        }
        expectNoSkippedWeekday(out);
      }
    },
  );
});

describe('getTradingDaysBeforeToday', () => {
  it.each([
    [
      'a weekday evening leaves today out, even with the UTC date a day ahead',
      '2026-12-29T01:00:00Z',
      3,
      ['2026-12-23', '2026-12-24', '2026-12-25'],
    ],
    [
      'a weekday morning leaves today out',
      '2026-06-09T14:00:00Z',
      2,
      ['2026-06-05', '2026-06-08'],
    ],
    [
      'a Saturday has no trading day to leave out, so it starts at Friday',
      '2026-06-06T17:00:00Z',
      2,
      ['2026-06-04', '2026-06-05'],
    ],
    [
      'a Sunday evening, UTC already Monday, still starts at Friday',
      '2026-06-08T01:00:00Z',
      2,
      ['2026-06-04', '2026-06-05'],
    ],
    ['a count of zero is empty on a Tuesday', '2026-06-09T14:00:00Z', 0, []],
    ['a count of zero is empty on a Saturday', '2026-06-06T17:00:00Z', 0, []],
  ])('%s', (_label, now, count, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    expect(getTradingDaysBeforeToday(count)).toEqual(expected);
  });

  it.each(SWEEP_WEEKS)(
    'returns the `count` newest weekdays before today in CT, every hour of the %s week',
    (_label, start) => {
      vi.useFakeTimers();
      for (let h = 0; h < 8 * 24; h += 1) {
        const now = new Date(Date.parse(start) + h * HOUR_MS);
        vi.setSystemTime(now);
        const out = getTradingDaysBeforeToday(4);
        const today = CHICAGO_DATE.format(now);
        expect(out).toHaveLength(4);
        expect([...out].sort((a, b) => a.localeCompare(b))).toEqual(out);
        expect(out.at(-1)).toBe(weekdayBefore(today));
        for (const d of out) {
          expect(d < today).toBe(true);
          expect(weekday(d)).toBeGreaterThanOrEqual(1);
          expect(weekday(d)).toBeLessThanOrEqual(5);
        }
        expectNoSkippedWeekday(out);
      }
    },
  );
});

describe('getTradingDaysForward', () => {
  it('walks forward from a weekday start, inclusive', () => {
    // 2026-06-01 is a Monday.
    expect(getTradingDaysForward('2026-06-01', 5)).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
      '2026-06-04',
      '2026-06-05',
    ]);
  });

  it('skips weekends', () => {
    // Fri 2026-06-05 -> skip Sat/Sun -> Mon 06-08, Tue 06-09.
    expect(getTradingDaysForward('2026-06-05', 3)).toEqual([
      '2026-06-05',
      '2026-06-08',
      '2026-06-09',
    ]);
  });

  it('skips a weekend start date', () => {
    // Sat 2026-06-06 -> first trading day is Mon 06-08.
    expect(getTradingDaysForward('2026-06-06', 2)).toEqual([
      '2026-06-08',
      '2026-06-09',
    ]);
  });

  it('does not return dates past today in CT', () => {
    // A far-future start yields nothing (capped at today).
    expect(getTradingDaysForward('2999-01-01', 5)).toEqual([]);
  });
});
