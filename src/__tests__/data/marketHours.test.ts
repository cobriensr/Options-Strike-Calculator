// @vitest-environment node
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  getMarketCloseHourET,
  getEarlyCloseHourET,
  isHoliday,
  isHalfDay,
  isTradingDay,
  parseIsoDate,
  priorTradingDay,
  tradingDaysBefore,
  cashSessionMinutes,
  currentSessionStage,
  ACTIVE_SESSION_STAGES,
  EARLY_CLOSE_DATES,
  MARKET_CLOSED_DATES,
  type SessionStage,
} from '../../data/marketHours';

describe('getMarketCloseHourET', () => {
  it('returns null for market-closed dates', () => {
    expect(getMarketCloseHourET('2025-12-25')).toBeNull(); // Christmas
    expect(getMarketCloseHourET('2025-11-27')).toBeNull(); // Thanksgiving
    expect(getMarketCloseHourET('2026-01-19')).toBeNull(); // MLK Day
  });

  it('returns 13 for early-close dates', () => {
    expect(getMarketCloseHourET('2025-11-28')).toBe(13); // Black Friday
    expect(getMarketCloseHourET('2025-12-24')).toBe(13); // Christmas Eve
    expect(getMarketCloseHourET('2026-12-24')).toBe(13); // Christmas Eve
  });

  it('returns 16 for normal trading days', () => {
    expect(getMarketCloseHourET('2025-06-02')).toBe(16);
    expect(getMarketCloseHourET('2025-10-15')).toBe(16);
  });
});

describe('getEarlyCloseHourET', () => {
  it('returns 13 for early-close dates', () => {
    expect(getEarlyCloseHourET('2025-07-03')).toBe(13);
    expect(getEarlyCloseHourET('2026-12-24')).toBe(13);
  });

  it('returns undefined for normal trading days', () => {
    expect(getEarlyCloseHourET('2025-06-02')).toBeUndefined();
  });

  it('returns undefined for market-closed dates', () => {
    expect(getEarlyCloseHourET('2025-12-25')).toBeUndefined();
  });
});

describe('isHoliday', () => {
  it('returns true for full-day market closures', () => {
    expect(isHoliday('2025-12-25')).toBe(true); // Christmas
    expect(isHoliday('2025-11-27')).toBe(true); // Thanksgiving
    expect(isHoliday('2026-01-19')).toBe(true); // MLK Day
    expect(isHoliday('2026-07-03')).toBe(true); // Independence Day observed
  });

  it('returns false for half-days (still trading days)', () => {
    expect(isHoliday('2025-11-28')).toBe(false); // Black Friday
    expect(isHoliday('2025-12-24')).toBe(false); // Christmas Eve
    expect(isHoliday('2026-12-24')).toBe(false);
  });

  it('returns false for normal trading days', () => {
    expect(isHoliday('2025-06-02')).toBe(false);
    expect(isHoliday('2026-04-08')).toBe(false);
  });

  it('returns false for weekends not in the closed-dates set', () => {
    // 2026-04-04 is a Saturday — not in the closed-dates set, so not a "holiday"
    // even though it's also not a trading day.
    expect(isHoliday('2026-04-04')).toBe(false);
  });
});

describe('isHalfDay', () => {
  it('returns true for early-close dates', () => {
    expect(isHalfDay('2025-07-03')).toBe(true); // Day before July 4th (Thu)
    expect(isHalfDay('2025-11-28')).toBe(true); // Black Friday
    expect(isHalfDay('2025-12-24')).toBe(true); // Christmas Eve
    expect(isHalfDay('2026-12-24')).toBe(true);
  });

  it('returns false for full-day market closures', () => {
    expect(isHalfDay('2025-12-25')).toBe(false);
    expect(isHalfDay('2025-11-27')).toBe(false);
  });

  it('returns false for normal trading days', () => {
    expect(isHalfDay('2025-06-02')).toBe(false);
    expect(isHalfDay('2026-04-08')).toBe(false);
  });

  it('returns false for 2026-07-03 (observed Independence Day, not a half-day)', () => {
    // July 4, 2026 is a Saturday → July 3 is the observed Independence Day
    // FULL closure, not an early close. Regression test for the data-entry
    // mistake where 2026-07-03 appeared in both EARLY_CLOSE_DATES and
    // MARKET_CLOSED_DATES. The defensive isHalfDay short-circuits on
    // holidays, and the bad EARLY_CLOSE_DATES entry has been removed.
    expect(isHalfDay('2026-07-03')).toBe(false);
    expect(isHoliday('2026-07-03')).toBe(true);
  });
});

describe('isTradingDay', () => {
  it('returns true for normal weekday trading days', () => {
    expect(isTradingDay('2026-04-08')).toBe(true); // Wed
    expect(isTradingDay('2025-06-02')).toBe(true); // Mon
    expect(isTradingDay('2025-10-15')).toBe(true); // Wed
  });

  it('returns true for half-days (still trading days)', () => {
    expect(isTradingDay('2025-11-28')).toBe(true); // Black Friday
    expect(isTradingDay('2025-12-24')).toBe(true); // Christmas Eve
  });

  it('returns false for full-day holidays', () => {
    expect(isTradingDay('2025-12-25')).toBe(false); // Christmas
    expect(isTradingDay('2025-11-27')).toBe(false); // Thanksgiving
    expect(isTradingDay('2026-01-19')).toBe(false); // MLK Day
    expect(isTradingDay('2026-07-03')).toBe(false); // Independence Day observed
  });

  it('returns false for weekends', () => {
    expect(isTradingDay('2026-04-04')).toBe(false); // Sat
    expect(isTradingDay('2026-04-05')).toBe(false); // Sun
    expect(isTradingDay('2025-06-07')).toBe(false); // Sat
    expect(isTradingDay('2025-06-08')).toBe(false); // Sun
  });

  it('returns false for malformed input rather than throwing', () => {
    expect(isTradingDay('')).toBe(false);
    expect(isTradingDay('not-a-date')).toBe(false);
    expect(isTradingDay('2026-13-01')).toBe(false); // invalid month
    expect(isTradingDay('2026-04')).toBe(false); // missing day
    expect(isTradingDay('2026/04/08')).toBe(false); // wrong separator
  });

  it('returns false for well-formed but impossible dates instead of rolling them over', () => {
    // 2026-02-30 used to roll to Mon 2026-03-02 and read as a trading day.
    expect(isTradingDay('2026-02-30')).toBe(false);
    expect(isTradingDay('2026-04-31')).toBe(false);
    expect(isTradingDay('not-a-date')).toBe(false);
  });

  it('requires zero-padded YYYY-MM-DD (every caller formats with 2-digit parts)', () => {
    expect(isTradingDay('2026-4-8')).toBe(false);
  });
});

describe('parseIsoDate', () => {
  it('parses a real zero-padded date to its UTC noon', () => {
    expect(parseIsoDate('2026-10-23')?.toISOString()).toBe(
      '2026-10-23T12:00:00.000Z',
    );
    expect(parseIsoDate('2028-02-29')?.toISOString()).toBe(
      '2028-02-29T12:00:00.000Z',
    );
  });

  it.each([
    ['an impossible day', '2026-02-30'],
    ['a non-leap Feb 29', '2026-02-29'],
    ['a non-padded date', '2026-4-8'],
    ['a timestamp', '2026-10-23T00:00:00Z'],
    ['garbage', 'yesterday'],
    ['an empty string', ''],
  ])('returns null for %s', (_label, input) => {
    expect(parseIsoDate(input)).toBeNull();
  });
});

describe('priorTradingDay', () => {
  it('returns the previous weekday on an ordinary week', () => {
    expect(priorTradingDay('2026-04-22')).toBe('2026-04-21'); // Wed → Tue
    expect(priorTradingDay('2026-04-21')).toBe('2026-04-20'); // Tue → Mon
  });

  it('backs over the weekend to Friday', () => {
    expect(priorTradingDay('2026-04-25')).toBe('2026-04-24'); // Sat → Fri
    expect(priorTradingDay('2026-04-26')).toBe('2026-04-24'); // Sun → Fri
    expect(priorTradingDay('2026-04-20')).toBe('2026-04-17'); // Mon → Fri
  });

  it('skips full-day holidays', () => {
    expect(priorTradingDay('2026-05-26')).toBe('2026-05-22'); // Memorial Day Mon
    expect(priorTradingDay('2026-04-04')).toBe('2026-04-02'); // Good Friday
    expect(priorTradingDay('2026-07-06')).toBe('2026-07-02'); // Jul 3 observed
  });

  it('returns half-days, which are trading days', () => {
    expect(priorTradingDay('2026-11-30')).toBe('2026-11-27'); // Black Friday
  });

  it('throws on a malformed date rather than looping', () => {
    expect(() => priorTradingDay('not-a-date')).toThrow(/YYYY-MM-DD/);
  });

  it('throws on a well-formed but impossible date instead of rolling it over', () => {
    // V8 parses 2026-02-30 as 2026-03-02; without the round-trip check
    // this returned 2026-02-27, a cron target nobody asked for.
    expect(() => priorTradingDay('2026-02-30')).toThrow(/YYYY-MM-DD/);
    expect(() => priorTradingDay('2026-04-31')).toThrow(/YYYY-MM-DD/);
  });

  it('throws on an out-of-range month', () => {
    expect(() => priorTradingDay('2026-13-01')).toThrow(/YYYY-MM-DD/);
  });

  it('gives up after ten days when every one of them reads as closed', () => {
    // The real calendar has runs of at most four non-trading days, so this
    // takes a stub: every date reads as a holiday. The spy lives only inside
    // the call, so the assertion machinery never sees it.
    let lookups = 0;
    const callWithEveryDayClosed = () => {
      const has = vi.spyOn(Set.prototype, 'has').mockReturnValue(true);
      try {
        return priorTradingDay('2030-01-20');
      } finally {
        lookups = has.mock.calls.length;
        has.mockRestore();
      }
    };
    expect(callWithEveryDayClosed).toThrow(
      'priorTradingDay: no trading day within 10 days of 2030-01-20',
    );
    // One calendar lookup per step back, ten steps: not nine, not eleven.
    expect(lookups).toBe(10);
  });
});

describe('tradingDaysBefore', () => {
  it('lists the n trading days before a day, nearest first', () => {
    expect(tradingDaysBefore('2026-04-22', 3)).toEqual([
      '2026-04-21',
      '2026-04-20',
      '2026-04-17', // the Friday before the weekend
    ]);
  });

  it('skips a weekend and a full-day holiday (Friday 2026-12-25 is Christmas)', () => {
    expect(tradingDaysBefore('2026-12-28', 3)).toEqual([
      '2026-12-24', // a half day, which counts
      '2026-12-23',
      '2026-12-22',
    ]);
  });

  it('skips Thanksgiving and counts the half day after it', () => {
    expect(tradingDaysBefore('2026-11-27', 2)).toEqual([
      '2026-11-25', // Thursday 2026-11-26 is Thanksgiving
      '2026-11-24',
    ]);
    expect(tradingDaysBefore('2026-11-30', 1)).toEqual(['2026-11-27']);
  });

  it('starts from a day that is not a trading day, as priorTradingDay does', () => {
    expect(tradingDaysBefore('2026-12-26', 2)).toEqual([
      '2026-12-24',
      '2026-12-23',
    ]);
  });

  it('agrees with repeated priorTradingDay', () => {
    const first = priorTradingDay('2026-12-28');
    const second = priorTradingDay(first);
    const third = priorTradingDay(second);
    expect(tradingDaysBefore('2026-12-28', 3)).toEqual([first, second, third]);
  });

  it.each([0, -1, -5])('gives an empty list for n = %i', (n) => {
    expect(tradingDaysBefore('2026-12-28', n)).toEqual([]);
  });

  it('throws on a malformed day, as priorTradingDay does', () => {
    expect(() => tradingDaysBefore('not-a-date', 3)).toThrow(/YYYY-MM-DD/);
    expect(() => tradingDaysBefore('2026-02-30', 3)).toThrow(/YYYY-MM-DD/);
  });
});

describe('cashSessionMinutes', () => {
  it('is 390 on a full session (09:30–16:00 ET)', () => {
    expect(cashSessionMinutes('2026-04-21')).toBe(390);
  });

  it('is 210 on an early-close half day (09:30–13:00 ET)', () => {
    expect(cashSessionMinutes('2026-11-27')).toBe(210);
    expect(cashSessionMinutes('2025-12-24')).toBe(210);
  });

  it('is 0 on weekends, holidays and malformed input', () => {
    expect(cashSessionMinutes('2026-04-25')).toBe(0); // Sat
    expect(cashSessionMinutes('2026-07-03')).toBe(0); // holiday
    expect(cashSessionMinutes('garbage')).toBe(0);
  });

  it('is 0 for rolled-over dates, not a full session', () => {
    expect(cashSessionMinutes('2026-02-30')).toBe(0);
    expect(cashSessionMinutes('2026-04-31')).toBe(0);
  });

  it('falls back to a full 390-minute session if the calendar has no close hour for a trading day', () => {
    // isTradingDay and getMarketCloseHourET read the same holiday set, so a
    // trading day always has a close hour; the fallback is a safety net for
    // the two drifting apart. The stub makes the first lookup (isTradingDay)
    // say "not a holiday" and the second (the close-hour lookup) say
    // "holiday". The spy lives only inside the call.
    const callWithCalendarsDisagreeing = () => {
      const has = vi
        .spyOn(Set.prototype, 'has')
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true);
      try {
        return cashSessionMinutes('2026-04-21');
      } finally {
        has.mockRestore();
      }
    };
    expect(callWithCalendarsDisagreeing()).toBe(390);
  });
});

describe('currentSessionStage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Set the system clock to a specific CT hour/minute on a given
   * weekday in March 2026. Mirrors the pattern in
   * TradingScheduleSection.test.tsx: March 2026 is CDT (UTC-5), and
   * 2026-03-31 is a Tuesday, so we build UTC = `hour + 5`.
   */
  function mockCT(hour: number, minute: number, weekdayOffsetFromTue = 0) {
    // 2026-03-31 is Tuesday; advance or retreat by weekdayOffsetFromTue.
    // Monday = -1, Tue = 0, Wed = 1, Thu = 2, Fri = 3.
    const utc = new Date(
      Date.UTC(2026, 2, 31 + weekdayOffsetFromTue, hour + 5, minute, 0),
    );
    vi.setSystemTime(utc);
  }

  it('returns "closed" on weekends', () => {
    // 2026-03-28 is a Saturday, 10:00 CT (= 15:00 UTC in CDT)
    vi.setSystemTime(new Date(Date.UTC(2026, 2, 28, 15, 0, 0)));
    expect(currentSessionStage()).toBe('closed');
  });

  it('returns "closed" on Sunday', () => {
    // 2026-03-29 is a Sunday
    vi.setSystemTime(new Date(Date.UTC(2026, 2, 29, 15, 0, 0)));
    expect(currentSessionStage()).toBe('closed');
  });

  it('returns "closed" on full-day holidays', () => {
    // 2026-01-19 is MLK Day (Monday). 10:00 CT = 16:00 UTC in CST.
    vi.setSystemTime(new Date(Date.UTC(2026, 0, 19, 16, 0, 0)));
    expect(currentSessionStage()).toBe('closed');
  });

  it('returns "half-day" on NYSE early-close days', () => {
    // 2026-11-27 is Black Friday. 10:00 CT = 16:00 UTC in CST.
    vi.setSystemTime(new Date(Date.UTC(2026, 10, 27, 16, 0, 0)));
    expect(currentSessionStage()).toBe('half-day');
  });

  it('returns "pre-market" before 8:30 CT on a trading day', () => {
    mockCT(7, 0);
    expect(currentSessionStage()).toBe('pre-market');
  });

  it('returns "pre-market" at exactly 8:29 CT', () => {
    mockCT(8, 29);
    expect(currentSessionStage()).toBe('pre-market');
  });

  it('returns "opening-range" at exactly 8:30 CT', () => {
    mockCT(8, 30);
    expect(currentSessionStage()).toBe('opening-range');
  });

  it('returns "opening-range" at 8:45 CT', () => {
    mockCT(8, 45);
    expect(currentSessionStage()).toBe('opening-range');
  });

  it('returns "credit-spreads" at exactly 9:00 CT', () => {
    mockCT(9, 0);
    expect(currentSessionStage()).toBe('credit-spreads');
  });

  it('returns "credit-spreads" at 10:00 CT', () => {
    mockCT(10, 0);
    expect(currentSessionStage()).toBe('credit-spreads');
  });

  it('returns "credit-spreads" at 11:29 CT (last minute)', () => {
    mockCT(11, 29);
    expect(currentSessionStage()).toBe('credit-spreads');
  });

  it('returns "directional" at exactly 11:30 CT', () => {
    mockCT(11, 30);
    expect(currentSessionStage()).toBe('directional');
  });

  it('returns "directional" at 12:00 CT', () => {
    mockCT(12, 0);
    expect(currentSessionStage()).toBe('directional');
  });

  it('returns "bwb" at exactly 1:00 PM CT', () => {
    mockCT(13, 0);
    expect(currentSessionStage()).toBe('bwb');
  });

  it('returns "bwb" at 2:00 PM CT', () => {
    mockCT(14, 0);
    expect(currentSessionStage()).toBe('bwb');
  });

  it('returns "late-bwb" at exactly 2:30 PM CT', () => {
    mockCT(14, 30);
    expect(currentSessionStage()).toBe('late-bwb');
  });

  it('returns "late-bwb" at 2:40 PM CT (middle of the gap)', () => {
    mockCT(14, 40);
    expect(currentSessionStage()).toBe('late-bwb');
  });

  it('returns "late-bwb" at 2:54 PM CT (last minute before flat)', () => {
    mockCT(14, 54);
    expect(currentSessionStage()).toBe('late-bwb');
  });

  it('returns "flat" at exactly 2:55 PM CT', () => {
    mockCT(14, 55);
    expect(currentSessionStage()).toBe('flat');
  });

  it('returns "flat" at 2:59 PM CT', () => {
    mockCT(14, 59);
    expect(currentSessionStage()).toBe('flat');
  });

  it('returns "post-close" at exactly 3:00 PM CT', () => {
    mockCT(15, 0);
    expect(currentSessionStage()).toBe('post-close');
  });

  it('returns "post-close" at 4:00 PM CT', () => {
    mockCT(16, 0);
    expect(currentSessionStage()).toBe('post-close');
  });

  it('accepts an explicit Date argument instead of reading the system clock', () => {
    // Sunday April 5, 2026 at any time → closed
    const sundayInstant = new Date(Date.UTC(2026, 3, 5, 15, 0, 0));
    expect(currentSessionStage(sundayInstant)).toBe('closed');

    // Monday April 6, 2026 at 10:00 CT = 15:00 UTC in CDT → credit-spreads
    const mondayInstant = new Date(Date.UTC(2026, 3, 6, 15, 0, 0));
    expect(currentSessionStage(mondayInstant)).toBe('credit-spreads');
  });
});

// A separate block with no fake timers: vitest's fake clock wraps
// Intl.DateTimeFormat, and a spy on the native prototype would then miss the
// formatter the code under test builds.
describe('currentSessionStage with a stubbed CT clock', () => {
  // 2026-04-21 is a Tuesday, a full trading day.
  const tuesday = new Date('2026-04-21T15:00:00Z');

  // The parts of the CT clock reading, as Intl.DateTimeFormat.formatToParts
  // returns them. Node 24 prints midnight as hour "00", so the "24" some ICU
  // builds print needs a stub.
  function ctParts(hour: string, minute: string): Intl.DateTimeFormatPart[] {
    return [
      { type: 'month', value: '04' },
      { type: 'literal', value: '/' },
      { type: 'day', value: '21' },
      { type: 'literal', value: '/' },
      { type: 'year', value: '2026' },
      { type: 'literal', value: ', ' },
      { type: 'hour', value: hour },
      { type: 'literal', value: ':' },
      { type: 'minute', value: minute },
    ];
  }

  it('reads an hour of "24" (some ICU builds, at midnight) as 0: pre-market, not post-close', () => {
    // "24:05" read as hour 24 would be minute 1445, past the 15:00 CT close.
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
      .mockReturnValueOnce(ctParts('24', '05'));
    try {
      expect(currentSessionStage(tuesday)).toBe('pre-market');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('reads the same hour of "00" the same way (the real Node 24 output)', () => {
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
      .mockReturnValueOnce(ctParts('00', '05'));
    try {
      expect(currentSessionStage(tuesday)).toBe('pre-market');
    } finally {
      spy.mockRestore();
    }
  });

  it('reads a clock with no parts as closed rather than throwing', () => {
    // A formatter that returned nothing gives the date "--": not a trading
    // day, so the stage is "closed".
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
      .mockReturnValueOnce([]);
    try {
      expect(currentSessionStage(tuesday)).toBe('closed');
    } finally {
      spy.mockRestore();
    }
  });

  // The empty-parts test above reads "closed" whether or not a missing part
  // falls back to '' (both dates are not trading days). A date that is a
  // trading day, with one clock part missing, tells them apart: a missing
  // part reads as 0 (Number('') is 0), where `Number(undefined)` would be
  // NaN and every stage test would fall through to 'post-close'.
  it.each([
    ['minute', '10', '05', 'credit-spreads'],
    ['hour', '10', '05', 'pre-market'],
  ])(
    'reads a missing %s part as 0, not NaN',
    (missing, hour, minute, expected) => {
      const parts = ctParts(hour, minute).filter((p) => p.type !== missing);
      const spy = vi
        .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
        .mockReturnValueOnce(parts);
      try {
        // Minute missing: 10:00 CT, credit-spreads. Hour missing: 0:05 CT,
        // pre-market.
        expect(currentSessionStage(tuesday)).toBe(expected);
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe('ACTIVE_SESSION_STAGES', () => {
  it('contains exactly the five actionable user-schedule phases', () => {
    const actionable: SessionStage[] = [
      'opening-range',
      'credit-spreads',
      'directional',
      'bwb',
      'flat',
    ];
    expect(ACTIVE_SESSION_STAGES.size).toBe(actionable.length);
    for (const stage of actionable) {
      expect(ACTIVE_SESSION_STAGES.has(stage)).toBe(true);
    }
  });

  it('does not include non-actionable stages', () => {
    const nonActionable: SessionStage[] = [
      'pre-market',
      'late-bwb',
      'post-close',
      'half-day',
      'closed',
    ];
    for (const stage of nonActionable) {
      expect(ACTIVE_SESSION_STAGES.has(stage)).toBe(false);
    }
  });
});

describe('2027 NYSE calendar', () => {
  // Source: https://www.nyse.com/markets/hours-calendars (checked 2026-10-28).
  const HOLIDAYS_2027 = [
    ['2027-01-01', "New Year's Day"],
    ['2027-01-18', 'MLK Day'],
    ['2027-02-15', "Washington's Birthday"],
    ['2027-03-26', 'Good Friday'],
    ['2027-05-31', 'Memorial Day'],
    ['2027-06-18', 'Juneteenth (observed, Jun 19 is a Saturday)'],
    ['2027-07-05', 'Independence Day (observed, Jul 4 is a Sunday)'],
    ['2027-09-06', 'Labor Day'],
    ['2027-11-25', 'Thanksgiving'],
    ['2027-12-24', 'Christmas (observed, Dec 25 is a Saturday)'],
  ] as const;

  it.each(HOLIDAYS_2027)('treats %s (%s) as a full closure', (date) => {
    expect(isHoliday(date)).toBe(true);
    expect(isTradingDay(date)).toBe(false);
    expect(getMarketCloseHourET(date)).toBeNull();
    expect(cashSessionMinutes(date)).toBe(0);
  });

  it('treats the day after Thanksgiving 2027 as a 1 PM ET early close', () => {
    expect(isHalfDay('2027-11-26')).toBe(true);
    expect(isTradingDay('2027-11-26')).toBe(true);
    expect(getEarlyCloseHourET('2027-11-26')).toBe(13);
    expect(cashSessionMinutes('2027-11-26')).toBe(210);
  });

  it.each(['2027-07-02', '2027-12-23', '2027-12-31'])(
    'treats %s as an ordinary full trading day',
    (date) => {
      expect(isTradingDay(date)).toBe(true);
      expect(isHalfDay(date)).toBe(false);
      expect(getMarketCloseHourET(date)).toBe(16);
      expect(cashSessionMinutes(date)).toBe(390);
    },
  );

  it('skips the 2027 holidays when walking back to the prior trading day', () => {
    expect(priorTradingDay('2027-01-04')).toBe('2026-12-31'); // Fri Jan 1 closed
    expect(priorTradingDay('2027-07-06')).toBe('2027-07-02'); // Mon Jul 5 closed
    expect(priorTradingDay('2027-12-27')).toBe('2027-12-23'); // Fri Dec 24 closed
  });
});

describe('2028 NYSE calendar', () => {
  // Source: https://www.nyse.com/markets/hours-calendars (checked 2026-11-06).
  // The weekday is part of the table so a mistyped date fails here.
  const HOLIDAYS_2028 = [
    ['2028-01-17', 'Mon', 'MLK Day'],
    ['2028-02-21', 'Mon', "Washington's Birthday"],
    ['2028-04-14', 'Fri', 'Good Friday'],
    ['2028-05-29', 'Mon', 'Memorial Day'],
    ['2028-06-19', 'Mon', 'Juneteenth'],
    ['2028-07-04', 'Tue', 'Independence Day'],
    ['2028-09-04', 'Mon', 'Labor Day'],
    ['2028-11-23', 'Thu', 'Thanksgiving'],
    ['2028-12-25', 'Mon', 'Christmas'],
  ] as const;
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

  it.each(HOLIDAYS_2028)(
    'treats %s (%s, %s) as a full closure',
    (date, weekday) => {
      expect(WEEKDAYS[parseIsoDate(date)?.getUTCDay() ?? -1]).toBe(weekday);
      expect(isHoliday(date)).toBe(true);
      expect(isTradingDay(date)).toBe(false);
      expect(getMarketCloseHourET(date)).toBeNull();
      expect(cashSessionMinutes(date)).toBe(0);
    },
  );

  it('lists exactly the nine 2028 closures NYSE publishes', () => {
    const listed = [...MARKET_CLOSED_DATES].filter((d) =>
      d.startsWith('2028-'),
    );
    expect(listed.sort()).toEqual(HOLIDAYS_2028.map(([date]) => date));
  });

  it.each([
    ['2028-07-03', 'Mon, the day before Independence Day'],
    ['2028-11-24', 'Fri, the day after Thanksgiving'],
  ])('treats %s (%s) as a 1 PM ET early close', (date) => {
    expect(isHalfDay(date)).toBe(true);
    expect(isTradingDay(date)).toBe(true);
    expect(getEarlyCloseHourET(date)).toBe(13);
    expect(getMarketCloseHourET(date)).toBe(13);
    expect(cashSessionMinutes(date)).toBe(210);
  });

  it('lists exactly two 2028 early closes', () => {
    const listed = [...EARLY_CLOSE_DATES.keys()].filter((d) =>
      d.startsWith('2028-'),
    );
    expect(listed.sort()).toEqual(['2028-07-03', '2028-11-24']);
  });

  it('has no Christmas Eve early close, because 2028-12-24 is a Sunday', () => {
    expect(getEarlyCloseHourET('2028-12-24')).toBeUndefined();
    expect(isTradingDay('2028-12-24')).toBe(false);
  });

  it('treats Friday 2028-12-22 as an ordinary full trading day', () => {
    expect(isTradingDay('2028-12-22')).toBe(true);
    expect(isHalfDay('2028-12-22')).toBe(false);
    expect(getMarketCloseHourET('2028-12-22')).toBe(16);
    expect(cashSessionMinutes('2028-12-22')).toBe(390);
  });

  it('does not observe New Year 2028 (a Saturday) on Friday 2027-12-31', () => {
    expect(isHoliday('2027-12-31')).toBe(false);
    expect(isTradingDay('2027-12-31')).toBe(true);
    expect(isTradingDay('2028-01-01')).toBe(false); // Saturday
  });

  it('skips the 2028 holidays when walking back to the prior trading day', () => {
    expect(priorTradingDay('2028-01-18')).toBe('2028-01-14'); // Mon Jan 17 closed
    expect(priorTradingDay('2028-07-05')).toBe('2028-07-03'); // Tue Jul 4 closed
    expect(priorTradingDay('2028-11-27')).toBe('2028-11-24'); // half day counts
  });
});

describe('calendar horizon', () => {
  // Fails 60 days before the last listed holiday, so CI goes red with two
  // months to spare before the calendar runs out and holidays read as
  // trading days. Fix: add next year's dates to src/data/marketHours.ts.
  it('lists a holiday at least 60 days after today', () => {
    const last = [...MARKET_CLOSED_DATES].sort().at(-1);
    expect(last).toBeDefined();
    const lastMs = Date.parse(`${last}T00:00:00Z`);
    const daysLeft = (lastMs - Date.now()) / 86_400_000;
    expect(daysLeft).toBeGreaterThanOrEqual(60);
  });
});
