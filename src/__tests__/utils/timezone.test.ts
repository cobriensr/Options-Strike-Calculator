import { describe, it, expect, vi } from 'vitest';
import {
  getETTime,
  getCTTime,
  getETDateStr,
  getCTDateStr,
  getETDayOfWeek,
  getCTDayOfWeek,
  isFuturesMarketOpen,
  getETDayOfWeekFromDateStr,
  getETTotalMinutes,
  getCTToETOffsetMinutes,
  convertCTToET,
  getETMarketOpenUtcIso,
  getETCloseUtcIso,
  ctWallClockToUtcIso,
  etWallClockToUtcIso,
  wallClockToUtcIso,
} from '../../utils/timezone';

describe('timezone utilities', () => {
  // Use a fixed UTC timestamp: 2026-03-17 15:30:00 UTC
  // ET = UTC-4 (EDT) → 11:30 AM ET
  // CT = UTC-5 (CDT) → 10:30 AM CT
  const marchDate = new Date('2026-03-17T15:30:00Z');

  // Winter date: 2026-01-15 18:45:00 UTC
  // ET = UTC-5 (EST) → 1:45 PM ET
  // CT = UTC-6 (CST) → 12:45 PM CT
  const janDate = new Date('2026-01-15T18:45:00Z');

  describe('getETTime', () => {
    it('extracts hour and minute in Eastern Time (EDT)', () => {
      const { hour, minute } = getETTime(marchDate);
      expect(hour).toBe(11);
      expect(minute).toBe(30);
    });

    it('extracts hour and minute in Eastern Time (EST)', () => {
      const { hour, minute } = getETTime(janDate);
      expect(hour).toBe(13);
      expect(minute).toBe(45);
    });

    it('handles midnight UTC correctly', () => {
      // 2026-01-16 00:00:00 UTC → EST = 7:00 PM on Jan 15
      const midnight = new Date('2026-01-16T00:00:00Z');
      const { hour, minute } = getETTime(midnight);
      expect(hour).toBe(19);
      expect(minute).toBe(0);
    });
  });

  describe('getCTTime', () => {
    it('extracts hour and minute in Central Time (CDT)', () => {
      const { hour, minute } = getCTTime(marchDate);
      expect(hour).toBe(10);
      expect(minute).toBe(30);
    });

    it('extracts hour and minute in Central Time (CST)', () => {
      const { hour, minute } = getCTTime(janDate);
      expect(hour).toBe(12);
      expect(minute).toBe(45);
    });
  });

  describe('getETDateStr', () => {
    it('returns YYYY-MM-DD in Eastern Time', () => {
      expect(getETDateStr(marchDate)).toBe('2026-03-17');
    });

    it('handles date boundary when UTC date differs from ET date', () => {
      // 2026-03-18 03:00:00 UTC → still March 17 in ET (11:00 PM EDT)
      const lateUTC = new Date('2026-03-18T03:00:00Z');
      expect(getETDateStr(lateUTC)).toBe('2026-03-17');
    });
  });

  describe('getETDayOfWeek', () => {
    it('returns correct day (0=Sun, 6=Sat)', () => {
      // March 17, 2026 is a Tuesday
      expect(getETDayOfWeek(marchDate)).toBe(2);
    });

    it('returns Sunday as 0', () => {
      const sunday = new Date('2026-03-15T15:00:00Z');
      expect(getETDayOfWeek(sunday)).toBe(0);
    });

    it('returns Saturday as 6', () => {
      const saturday = new Date('2026-03-14T15:00:00Z');
      expect(getETDayOfWeek(saturday)).toBe(6);
    });

    it('returns CT weekday for Saturday afternoon CT', () => {
      // 2026-05-09 is a Saturday — sample at 22:05 CT (= 03:05Z Sun in UTC)
      const satNightCT = new Date('2026-05-10T03:05:00Z');
      expect(getCTDayOfWeek(satNightCT)).toBe(6);
      // ET is one hour ahead — but at 03:05Z it's 23:05 ET Saturday too,
      // so this date doesn't expose the cross-midnight CT/ET divergence.
      expect(getETDayOfWeek(satNightCT)).toBe(6);
    });

    it('reports a different day in CT vs ET around CT midnight', () => {
      // 2026-05-09 23:30 CT = Sat → 2026-05-10 00:30 ET = Sun.
      // 23:30 CT in UTC is 04:30Z next day during CDT (UTC-5).
      const ctSatEtSun = new Date('2026-05-10T04:30:00Z');
      expect(getCTDayOfWeek(ctSatEtSun)).toBe(6); // Saturday CT
      expect(getETDayOfWeek(ctSatEtSun)).toBe(0); // Sunday ET
    });

    it("reads the zone's weekday, never date.getDay() (host zone), when the weekday part is present", () => {
      // The stubbed getDay returns 3 (Wednesday) for an instant that is
      // Saturday in CT and Sunday in ET, so a read of the host's weekday
      // fails on any host zone, CT included.
      const instant = new Date('2026-05-10T04:30:00Z');
      vi.spyOn(instant, 'getDay').mockReturnValue(3);
      expect(getCTDayOfWeek(instant)).toBe(6);
      expect(getETDayOfWeek(instant)).toBe(0);
    });

    // The fallback reads date.getDay() (the host's zone). The stubbed getDay
    // returns 5 (Friday) while the instant is a Tuesday in both zones, so the
    // answer can't match by accident on any host zone. The spy is restored in
    // `finally`: a failing assertion must not leak it into later tests.
    describe.each([
      ['getETDayOfWeek', getETDayOfWeek],
      ['getCTDayOfWeek', getCTDayOfWeek],
    ])('%s falls back to date.getDay()', (_name, dayOfWeek) => {
      it.each([
        ['an unrecognized weekday part', 'Unk'],
        ['no weekday part', null],
      ])('when formatToParts returns %s', (_label, weekday) => {
        const tuesday = new Date('2026-03-17T15:30:00Z');
        vi.spyOn(tuesday, 'getDay').mockReturnValue(5);
        const real = Intl.DateTimeFormat.prototype.formatToParts;
        const spy = vi
          .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
          .mockImplementation(function (
            this: Intl.DateTimeFormat,
            date?: Date | number,
          ) {
            const parts = real.call(this, date);
            return weekday === null
              ? parts.filter((part) => part.type !== 'weekday')
              : parts.map((part) =>
                  part.type === 'weekday' ? { ...part, value: weekday } : part,
                );
          });
        try {
          expect(dayOfWeek(tuesday)).toBe(5);
        } finally {
          spy.mockRestore();
        }
      });
    });
  });

  describe('getETDayOfWeekFromDateStr', () => {
    it('returns correct weekday for a YYYY-MM-DD string (Thursday)', () => {
      // 2026-04-09 is a Thursday — dow=4
      expect(getETDayOfWeekFromDateStr('2026-04-09')).toBe(4);
    });

    it('returns correct weekday across the spring-forward DST boundary', () => {
      // 2026-03-08 is the second Sunday of March, the day EDT begins.
      // The TZ-aware helper must return 0 (Sunday) regardless of how
      // EST/EDT shifts that day. A regression that re-hardcodes -05:00
      // would still happen to get this date right, so we also assert the
      // surrounding days to lock in continuity across the boundary.
      expect(getETDayOfWeekFromDateStr('2026-03-07')).toBe(6); // Sat
      expect(getETDayOfWeekFromDateStr('2026-03-08')).toBe(0); // Sun (DST starts)
      expect(getETDayOfWeekFromDateStr('2026-03-09')).toBe(1); // Mon (EDT)
    });

    it('returns null for malformed date strings', () => {
      expect(getETDayOfWeekFromDateStr('not-a-date')).toBeNull();
      expect(getETDayOfWeekFromDateStr('2026-4-9')).toBeNull();
      expect(getETDayOfWeekFromDateStr('')).toBeNull();
    });

    it('returns null for invalid calendar dates (no rollover)', () => {
      expect(getETDayOfWeekFromDateStr('2026-02-30')).toBeNull();
      expect(getETDayOfWeekFromDateStr('2026-13-01')).toBeNull();
    });

    it('returns null for the largest and the smallest digits the pattern passes', () => {
      // Date.UTC accepts month 99 and day 99 (it rolls them over, so the
      // components no longer match), and reads a year under 100 as 19xx.
      expect(getETDayOfWeekFromDateStr('9999-99-99')).toBeNull();
      expect(getETDayOfWeekFromDateStr('0026-04-17')).toBeNull();
      expect(getETDayOfWeekFromDateStr('2026-00-10')).toBeNull();
      expect(getETDayOfWeekFromDateStr('2026-04-00')).toBeNull();
    });

    it('covers all seven weekdays in a single week', () => {
      // 2026-04-05 is a Sunday, 2026-04-11 is a Saturday.
      expect(getETDayOfWeekFromDateStr('2026-04-05')).toBe(0); // Sun
      expect(getETDayOfWeekFromDateStr('2026-04-06')).toBe(1); // Mon
      expect(getETDayOfWeekFromDateStr('2026-04-07')).toBe(2); // Tue
      expect(getETDayOfWeekFromDateStr('2026-04-08')).toBe(3); // Wed
      expect(getETDayOfWeekFromDateStr('2026-04-09')).toBe(4); // Thu
      expect(getETDayOfWeekFromDateStr('2026-04-10')).toBe(5); // Fri
      expect(getETDayOfWeekFromDateStr('2026-04-11')).toBe(6); // Sat
    });
  });

  describe('getETTotalMinutes', () => {
    it('returns total minutes since midnight in ET', () => {
      // 11:30 AM ET = 11 * 60 + 30 = 690
      expect(getETTotalMinutes(marchDate)).toBe(690);
    });

    it('returns 0 at midnight ET', () => {
      // Midnight ET = 5:00 AM UTC (EST)
      const midnightET = new Date('2026-01-15T05:00:00Z');
      expect(getETTotalMinutes(midnightET)).toBe(0);
    });
  });

  describe('getCTToETOffsetMinutes', () => {
    it('returns +60 minutes during EDT/CDT (summer)', () => {
      // 2026-07-15 — both zones in DST. ET=UTC-4, CT=UTC-5 → +60
      const summer = new Date('2026-07-15T15:00:00Z');
      expect(getCTToETOffsetMinutes(summer)).toBe(60);
    });

    it('returns +60 minutes during EST/CST (winter)', () => {
      // 2026-01-15 — both zones on standard time. ET=UTC-5, CT=UTC-6 → +60
      const winter = new Date('2026-01-15T15:00:00Z');
      expect(getCTToETOffsetMinutes(winter)).toBe(60);
    });

    it('correctly returns +120 inside the spring-forward DST mismatch window', () => {
      // 2026-03-08 07:30 UTC: ET has already sprung to EDT (UTC-4) and is
      // at 03:30 AM, but CT has NOT (still CST, UTC-6) and is at 01:30 AM.
      // For ~1 hour each spring, the actual ET-minus-CT wall-clock offset
      // is +120 minutes, NOT +60. The previous hardcoded `+1` would
      // silently produce wrong hours-remaining inside this window. This
      // test pins the TZ-aware behavior so a regression to a hardcoded
      // offset would fail loudly here. (FE-STATE-004)
      const dstMismatch = new Date('2026-03-08T07:30:00Z');
      expect(getCTToETOffsetMinutes(dstMismatch)).toBe(120);
    });

    it('returns +60 once both zones have completed spring-forward', () => {
      // 2026-03-08 09:00 UTC: ET = 05:00 EDT, CT = 04:00 CDT → +60. The
      // mismatch window has closed.
      const afterDst = new Date('2026-03-08T09:00:00Z');
      expect(getCTToETOffsetMinutes(afterDst)).toBe(60);
    });

    it('wraps the day boundary: ET already on the next day reads +60, not -1380', () => {
      // 2026-04-18 04:30 UTC: CT is 23:30 on Apr 17 and ET is 00:30 on
      // Apr 18, so the raw difference is 30 - 1410 = -1380, wrapped to +60.
      expect(getCTToETOffsetMinutes(new Date('2026-04-18T04:30:00Z'))).toBe(60);
    });

    it('wraps the other way when the ET clock reads far ahead of the CT clock', () => {
      // Real zones never put ET more than 12 hours ahead of CT (CT is behind
      // ET), so this takes a stub. The function says it stays correct if
      // zone rules diverge: ET 23:30 against CT 00:30 is 1380 minutes ahead,
      // which wraps to -60 (the CT clock is an hour ahead). Parts are read in
      // the order ET, then CT.
      const spy = vi
        .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
        .mockReturnValueOnce([
          { type: 'hour', value: '23' },
          { type: 'minute', value: '30' },
        ])
        .mockReturnValueOnce([
          { type: 'hour', value: '0' },
          { type: 'minute', value: '30' },
        ]);
      try {
        expect(getCTToETOffsetMinutes(new Date('2026-03-17T15:30:00Z'))).toBe(
          -60,
        );
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('convertCTToET', () => {
    // Pin a fixed instant so the test is deterministic across machines.
    // 2026-04-08 17:00 UTC → mid-day, both zones in DST → offset is +60.
    const anchor = new Date('2026-04-08T17:00:00Z');

    it('converts 9:30 AM CT → 10:30 AM ET (market open)', () => {
      // Smoke-tests the canonical "9:30 CT trader entry" — must produce
      // a valid ET wall clock that downstream market-hours validation
      // accepts as being inside the session. (FE-STATE-003)
      expect(convertCTToET(9, 30, anchor)).toEqual({ hour: 10, minute: 30 });
    });

    it('converts 10:00 AM CT → 11:00 AM ET (mid-morning)', () => {
      expect(convertCTToET(10, 0, anchor)).toEqual({ hour: 11, minute: 0 });
    });

    it('converts 12:00 PM CT → 1:00 PM ET (noon)', () => {
      expect(convertCTToET(12, 0, anchor)).toEqual({ hour: 13, minute: 0 });
    });

    it('converts 2:59 PM CT → 3:59 PM ET (just before CT close)', () => {
      expect(convertCTToET(14, 59, anchor)).toEqual({ hour: 15, minute: 59 });
    });

    it('handles a date precisely at the spring-forward DST boundary', () => {
      // 2026-03-08 — DST starts in both zones at the same UTC instant.
      // 9:30 AM CDT must still convert to 10:30 AM EDT. A naive
      // `+1` offset would also pass this; the value of this test is
      // catching a future regression where someone re-introduces a
      // hardcoded UTC offset and miscalculates the boundary.
      const dstAnchor = new Date('2026-03-08T15:00:00Z'); // Sun, well after 2 AM
      expect(convertCTToET(9, 30, dstAnchor)).toEqual({
        hour: 10,
        minute: 30,
      });
    });
  });

  describe('getETMarketOpenUtcIso', () => {
    it('returns 13:30Z for an EDT date (summer)', () => {
      // 2026-04-17 is after the 2026-03-08 spring-forward → EDT (UTC-4).
      // 9:30 AM ET + 4h = 13:30 UTC.
      expect(getETMarketOpenUtcIso('2026-04-17')).toBe(
        '2026-04-17T13:30:00.000Z',
      );
    });

    it('returns 14:30Z for an EST date (winter)', () => {
      // 2026-01-15 is between the 2025 fall-back and 2026 spring-forward
      // → EST (UTC-5). 9:30 AM ET + 5h = 14:30 UTC.
      expect(getETMarketOpenUtcIso('2026-01-15')).toBe(
        '2026-01-15T14:30:00.000Z',
      );
    });

    it('returns null for malformed input', () => {
      expect(getETMarketOpenUtcIso('not-a-date')).toBeNull();
      expect(getETMarketOpenUtcIso('2026-13-01')).toBeNull();
      expect(getETMarketOpenUtcIso('')).toBeNull();
    });
  });

  describe('getETCloseUtcIso', () => {
    it('returns 20:00Z for an EDT date (summer)', () => {
      // 2026-04-23 is after the 2026-03-08 spring-forward → EDT (UTC-4).
      // 4:00 PM ET + 4h = 20:00 UTC.
      expect(getETCloseUtcIso('2026-04-23')).toBe('2026-04-23T20:00:00.000Z');
    });

    it('returns 21:00Z for an EST date (winter)', () => {
      // 2026-01-15 is between the 2025 fall-back and 2026 spring-forward
      // → EST (UTC-5). 4:00 PM ET + 5h = 21:00 UTC.
      expect(getETCloseUtcIso('2026-01-15')).toBe('2026-01-15T21:00:00.000Z');
    });

    it('handles the spring-forward boundary (second Sunday of March)', () => {
      // 2026 DST starts 2026-03-08. The 7th is still EST; the 8th is EDT.
      expect(getETCloseUtcIso('2026-03-07')).toBe('2026-03-07T21:00:00.000Z');
      expect(getETCloseUtcIso('2026-03-08')).toBe('2026-03-08T20:00:00.000Z');
    });

    it('handles the fall-back boundary (first Sunday of November)', () => {
      // 2026 DST ends 2026-11-01. Oct 31 is still EDT; Nov 1 is EST.
      expect(getETCloseUtcIso('2026-10-31')).toBe('2026-10-31T20:00:00.000Z');
      expect(getETCloseUtcIso('2026-11-01')).toBe('2026-11-01T21:00:00.000Z');
    });

    it('returns null for malformed input', () => {
      expect(getETCloseUtcIso('not-a-date')).toBeNull();
      expect(getETCloseUtcIso('2026-13-01')).toBeNull();
      expect(getETCloseUtcIso('')).toBeNull();
    });
  });

  describe('getCTDateStr', () => {
    it('returns the CT calendar date for a UTC midnight that is still the prior day in CT', () => {
      // 2026-04-17 00:00 UTC -> 2026-04-16 19:00 CDT
      expect(getCTDateStr(new Date('2026-04-17T00:00:00Z'))).toBe('2026-04-16');
    });

    it('returns the CT calendar date for a UTC noon', () => {
      expect(getCTDateStr(new Date('2026-04-17T17:00:00Z'))).toBe('2026-04-17');
    });
  });

  describe('ctWallClockToUtcIso', () => {
    it('returns 14:30Z for 09:30 CT on a CDT date (summer)', () => {
      // 2026-04-17 is during CDT (UTC-5). 9:30 + 5h = 14:30 UTC.
      expect(ctWallClockToUtcIso('2026-04-17', 9 * 60 + 30)).toBe(
        '2026-04-17T14:30:00.000Z',
      );
    });

    it('returns 15:30Z for 09:30 CT on a CST date (winter)', () => {
      // 2026-01-15 is during CST (UTC-6). 9:30 + 6h = 15:30 UTC.
      expect(ctWallClockToUtcIso('2026-01-15', 9 * 60 + 30)).toBe(
        '2026-01-15T15:30:00.000Z',
      );
    });

    it('handles the spring-forward boundary (CT DST start)', () => {
      // 2026 DST starts 2026-03-08. The 7th is CST; the 8th is CDT.
      expect(ctWallClockToUtcIso('2026-03-07', 16 * 60)).toBe(
        '2026-03-07T22:00:00.000Z',
      );
      expect(ctWallClockToUtcIso('2026-03-08', 16 * 60)).toBe(
        '2026-03-08T21:00:00.000Z',
      );
    });

    it('handles the fall-back boundary (CT DST end)', () => {
      // 2026 DST ends 2026-11-01. Oct 31 is CDT; Nov 1 is CST.
      expect(ctWallClockToUtcIso('2026-10-31', 16 * 60)).toBe(
        '2026-10-31T21:00:00.000Z',
      );
      expect(ctWallClockToUtcIso('2026-11-01', 16 * 60)).toBe(
        '2026-11-01T22:00:00.000Z',
      );
    });

    it('returns null for malformed input', () => {
      expect(ctWallClockToUtcIso('not-a-date', 0)).toBeNull();
      expect(ctWallClockToUtcIso('2026-13-01', 0)).toBeNull();
      expect(ctWallClockToUtcIso('', 0)).toBeNull();
    });
  });

  // ── Phase 3f: shared wallClockToUtcIso core ──────────────────────────
  // Direct coverage for the shared implementation that powers both
  // etWallClockToUtcIso and ctWallClockToUtcIso. The wrappers are now
  // 1-line passthroughs, so any divergence between the two surfaces would
  // be caught here at the core level rather than separately per zone.

  describe('wallClockToUtcIso (shared core)', () => {
    // Re-derive the production formatters via the same Intl config so the
    // test exercises the public-facing offset semantics without reaching
    // into the module's private formatter constants.
    const ET = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      timeZoneName: 'shortOffset',
      year: 'numeric',
    });
    const CT = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago',
      timeZoneName: 'shortOffset',
      year: 'numeric',
    });

    it('produces the same result as etWallClockToUtcIso when given the ET formatter', () => {
      const direct = wallClockToUtcIso('2026-04-17', 9 * 60 + 30, ET);
      const wrapper = etWallClockToUtcIso('2026-04-17', 9 * 60 + 30);
      expect(direct).toBe(wrapper);
    });

    it('produces the same result as ctWallClockToUtcIso when given the CT formatter', () => {
      const direct = wallClockToUtcIso('2026-04-17', 16 * 60, CT);
      const wrapper = ctWallClockToUtcIso('2026-04-17', 16 * 60);
      expect(direct).toBe(wrapper);
    });

    it('handles the 2026 spring-forward DST boundary correctly', () => {
      // 2026-03-08 is the US spring-forward day. 9:00 AM CT is solidly
      // after the 2 AM transition, so CT is on CDT (GMT-5).
      // 9:00 AM CDT = 14:00 UTC.
      expect(wallClockToUtcIso('2026-03-08', 9 * 60, CT)).toBe(
        '2026-03-08T14:00:00.000Z',
      );
    });

    it('handles a near-midnight wall-clock that wraps the UTC day', () => {
      // 11:30 PM CDT on 2026-04-17 is 04:30 UTC on 2026-04-18 (CDT = GMT-5).
      const result = wallClockToUtcIso('2026-04-17', 23 * 60 + 30, CT);
      expect(result).toBe('2026-04-18T04:30:00.000Z');
    });

    it('returns null for malformed inputs regardless of formatter', () => {
      expect(wallClockToUtcIso('not-a-date', 0, ET)).toBeNull();
      expect(wallClockToUtcIso('2026-13-01', 0, CT)).toBeNull();
      expect(wallClockToUtcIso('', 0, ET)).toBeNull();
    });

    it('returns null for digits that pass the pattern but are not a date', () => {
      // Date.UTC rolls month 99 over and reads a year under 100 as 19xx; the
      // component check against the reconstructed date rejects both.
      expect(wallClockToUtcIso('9999-99-99', 0, ET)).toBeNull();
      expect(wallClockToUtcIso('0026-04-17', 0, ET)).toBeNull();
      expect(wallClockToUtcIso('2026-04-00', 0, ET)).toBeNull();
    });

    // A valid date, so every null below comes from the offset parse and not
    // from the date checks.
    it.each([
      [
        'a formatter that emits no timeZoneName part',
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York',
          year: 'numeric',
        }),
      ],
      [
        'a formatter whose timeZoneName is "EDT", not a GMT offset',
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York',
          timeZoneName: 'short',
          year: 'numeric',
        }),
      ],
    ])('returns null for %s', (_label, formatter) => {
      expect(
        wallClockToUtcIso('2026-04-17', 9 * 60 + 30, formatter),
      ).toBeNull();
    });

    // Half-hour zones: the ":mm" part of the offset ("GMT+5:30"), on both
    // sides of UTC.
    it.each([
      // 09:30 at GMT+5:30 is 04:00 UTC (570 - 330 = 240 minutes).
      ['Asia/Kolkata', '2026-04-17T04:00:00.000Z'],
      // 09:30 at GMT-2:30 (NDT in April) is 12:00 UTC (570 + 150 = 720).
      ['America/St_Johns', '2026-04-17T12:00:00.000Z'],
    ])('reads the half-hour offset of %s', (timeZone, expected) => {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        timeZoneName: 'shortOffset',
        year: 'numeric',
      });
      expect(wallClockToUtcIso('2026-04-17', 9 * 60 + 30, formatter)).toBe(
        expected,
      );
    });
  });

  describe('isFuturesMarketOpen', () => {
    // CME equity-index futures: Sun 17:00 CT - Fri 16:00 CT, with a daily
    // 16:00-17:00 CT maintenance break Mon-Thu, Saturday closed.
    // All test instants are constructed in UTC and verified to land on
    // the asserted CT wall-clock by getCTDayOfWeek + getCTTime.

    it('returns true Wed mid-day during regular hours', () => {
      // 2026-05-06 (Wed) 14:30 UTC = 09:30 CT (CDT, UTC-5)
      expect(isFuturesMarketOpen(new Date('2026-05-06T14:30:00Z'))).toBe(true);
    });

    it('returns false during the daily 16:00-17:00 CT maint break Mon-Thu', () => {
      // 2026-05-06 (Wed) 21:30 UTC = 16:30 CT
      expect(isFuturesMarketOpen(new Date('2026-05-06T21:30:00Z'))).toBe(false);
    });

    it('returns true once the maint break ends at 17:00 CT', () => {
      // 2026-05-06 (Wed) 22:00 UTC = 17:00 CT
      expect(isFuturesMarketOpen(new Date('2026-05-06T22:00:00Z'))).toBe(true);
    });

    it('returns false on Friday at and after 16:00 CT (weekly close)', () => {
      // 2026-05-08 (Fri) 21:00 UTC = 16:00 CT
      expect(isFuturesMarketOpen(new Date('2026-05-08T21:00:00Z'))).toBe(false);
      // 2026-05-08 (Fri) 23:30 UTC = 18:30 CT
      expect(isFuturesMarketOpen(new Date('2026-05-08T23:30:00Z'))).toBe(false);
    });

    it('returns true on Friday before 16:00 CT', () => {
      // 2026-05-08 (Fri) 20:55 UTC = 15:55 CT
      expect(isFuturesMarketOpen(new Date('2026-05-08T20:55:00Z'))).toBe(true);
    });

    it('returns false all day Saturday', () => {
      // 2026-05-09 (Sat) 14:00 UTC = 09:00 CT
      expect(isFuturesMarketOpen(new Date('2026-05-09T14:00:00Z'))).toBe(false);
      // 2026-05-10 (Sun in UTC) 03:05 UTC = 22:05 CT Saturday
      // (the exact failing-cron timestamp from SENTRY-EMERALD-DESERT-5E)
      expect(isFuturesMarketOpen(new Date('2026-05-10T03:05:00Z'))).toBe(false);
    });

    it('returns false on Sunday before 17:00 CT (weekly open)', () => {
      // 2026-05-10 (Sun) 14:00 UTC = 09:00 CT
      expect(isFuturesMarketOpen(new Date('2026-05-10T14:00:00Z'))).toBe(false);
      // 2026-05-10 (Sun) 21:55 UTC = 16:55 CT
      expect(isFuturesMarketOpen(new Date('2026-05-10T21:55:00Z'))).toBe(false);
    });

    it('returns true on Sunday at and after 17:00 CT', () => {
      // 2026-05-10 (Sun) 22:00 UTC = 17:00 CT
      expect(isFuturesMarketOpen(new Date('2026-05-10T22:00:00Z'))).toBe(true);
      // 2026-05-10 (Sun) 23:30 UTC = 18:30 CT
      expect(isFuturesMarketOpen(new Date('2026-05-10T23:30:00Z'))).toBe(true);
    });

    it('tracks the CST regime (UTC-6): the break and weekly edges shift an hour later in UTC', () => {
      // 2026-12-01 (Tue) 21:59 UTC = 15:59 CST — last minute before the break
      expect(isFuturesMarketOpen(new Date('2026-12-01T21:59:00Z'))).toBe(true);
      // 2026-12-01 (Tue) 22:00 UTC = 16:00 CST — break (this instant is
      // 17:00 CDT, i.e. open, under daylight time)
      expect(isFuturesMarketOpen(new Date('2026-12-01T22:00:00Z'))).toBe(false);
      // 2026-12-01 (Tue) 23:00 UTC = 17:00 CST — reopen
      expect(isFuturesMarketOpen(new Date('2026-12-01T23:00:00Z'))).toBe(true);
      // 2026-12-04 (Fri) 22:00 UTC = 16:00 CST — weekly close
      expect(isFuturesMarketOpen(new Date('2026-12-04T22:00:00Z'))).toBe(false);
      // 2026-12-06 (Sun) 22:59 UTC = 16:59 CST — before the weekly open
      expect(isFuturesMarketOpen(new Date('2026-12-06T22:59:00Z'))).toBe(false);
      // 2026-12-06 (Sun) 23:00 UTC = 17:00 CST — weekly open
      expect(isFuturesMarketOpen(new Date('2026-12-06T23:00:00Z'))).toBe(true);
    });
  });
});
