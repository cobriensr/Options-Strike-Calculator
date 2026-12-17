// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  STRIKE_IV_MIN_T_MS,
  STRIKE_IV_YEAR_MS,
  strikeIvTimeToExpiryYears,
} from '../_lib/strike-iv-time.js';

const HOUR_MS = 3_600_000;

describe('STRIKE_IV_YEAR_MS and STRIKE_IV_MIN_T_MS', () => {
  it('keep the values the cron has always used', () => {
    // 365 days, not 365.25: an 18-day row's T would move by about 18 minutes.
    expect(STRIKE_IV_YEAR_MS).toBe(365 * 24 * 3600 * 1000);
    expect(STRIKE_IV_MIN_T_MS).toBe(60_000);
  });
});

describe('strikeIvTimeToExpiryYears', () => {
  it.each([
    {
      name: 'a half day is counted to 13:00 ET (18:00Z in EST), 2 h from 11:00 ET',
      expiry: '2026-11-27',
      now: '2026-11-27T16:00:00.000Z',
      hours: 2,
    },
    {
      name: 'a half day seen from days earlier is counted to 18:00Z, not 21:00Z',
      expiry: '2026-12-24',
      now: '2026-12-16T15:30:00.000Z',
      hours: 8 * 24 + 2.5,
    },
    {
      name: 'a normal EST day is counted to 16:00 ET (21:00Z)',
      expiry: '2026-12-16',
      now: '2026-12-16T15:00:00.000Z',
      hours: 6,
    },
    {
      name: 'a normal EDT day is counted to 16:00 ET (20:00Z)',
      expiry: '2026-04-24',
      now: '2026-04-24T14:30:00.000Z',
      hours: 5.5,
    },
    {
      name: 'a normal day a week out is counted to its own 21:00Z close',
      expiry: '2026-12-04',
      now: '2026-11-27T16:00:00.000Z',
      hours: 7 * 24 + 5,
    },
  ])('$name', ({ expiry, now, hours }) => {
    const years = strikeIvTimeToExpiryYears(expiry, Date.parse(now));

    expect(years).toBe((hours * HOUR_MS) / STRIKE_IV_YEAR_MS);
  });

  it.each([
    ['a full holiday (Christmas)', '2026-12-25'],
    ['Thanksgiving', '2026-11-26'],
    ['a Saturday', '2026-12-19'],
    ['a Sunday', '2026-12-20'],
    ['a malformed date', 'not-a-date'],
    ['an impossible date', '2026-02-30'],
  ])('is null for %s, which has no session to expire in', (_name, expiry) => {
    expect(
      strikeIvTimeToExpiryYears(expiry, Date.parse('2026-12-16T15:00:00.000Z')),
    ).toBeNull();
  });

  describe('around the close of a half day (18:00:00.000Z)', () => {
    const CLOSE_MS = Date.parse('2026-11-27T18:00:00.000Z');
    const FLOOR_YEARS = STRIKE_IV_MIN_T_MS / STRIKE_IV_YEAR_MS;

    it.each([
      ['1 s before the close', 1_000],
      ['30 s before the close', 30_000],
      ['59.999 s before the close', 59_999],
      ['1 ms before the close', 1],
    ])('floors T at 60 s: %s', (_name, msBefore) => {
      expect(strikeIvTimeToExpiryYears('2026-11-27', CLOSE_MS - msBefore)).toBe(
        FLOOR_YEARS,
      );
    });

    it('does not floor a time just past 60 s', () => {
      expect(strikeIvTimeToExpiryYears('2026-11-27', CLOSE_MS - 61_000)).toBe(
        61_000 / STRIKE_IV_YEAR_MS,
      );
    });

    it.each([
      ['at the close', 0],
      ['1 ms after the close', -1],
      ['2 minutes after the close', -120_000],
      ['the next day', -24 * HOUR_MS],
    ])('is null %s: the contract has expired', (_name, msBefore) => {
      expect(
        strikeIvTimeToExpiryYears('2026-11-27', CLOSE_MS - msBefore),
      ).toBeNull();
    });
  });
});
