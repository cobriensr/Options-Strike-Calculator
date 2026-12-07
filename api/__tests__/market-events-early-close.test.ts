// @vitest-environment node

// The half-day list in `market-events.ts` is built once, when the module
// loads, from `EARLY_CLOSE_DATES`. The real calendar holds only 1 PM closes in
// July, November and December, so the arms for any other close hour or month
// need a calendar of their own: a separate file, since a module-level constant
// cannot be swapped per test. Only `EARLY_CLOSE_DATES` is replaced.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/data/marketHours.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/data/marketHours.js')>()),
  EARLY_CLOSE_DATES: new Map([
    ['2026-10-30', 11],
    ['2026-11-27', 13],
  ]),
}));

vi.mock('../_lib/redis.js', () => ({
  redis: { get: vi.fn(), set: vi.fn() },
  limiterRedis: { get: vi.fn(), set: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureMessage: vi.fn(), captureException: vi.fn() },
}));

import { fetchMacroEvents } from '../_lib/market-events.js';

describe('half-day statics from a calendar with other close hours and months', () => {
  // No FRED key: the static events only, one call per day so that no FOMC
  // date falls inside the range.
  it('prints an 11 AM close in the morning, with the generic reason for a month that has none', async () => {
    delete process.env.FRED_API_KEY;

    const { events } = await fetchMacroEvents('2026-10-30', '2026-10-30');

    expect(events).toEqual([
      {
        date: '2026-10-30',
        event: 'EARLY CLOSE',
        description:
          'Market closes at 11:00 AM ET — Early close. Time-to-expiry uses 11:00 AM instead of 4:00 PM.',
        time: '11:00 AM',
        severity: 'high',
        source: 'static',
      },
    ]);
  });

  it('prints a 1 PM close in the afternoon, named for the day after Thanksgiving', async () => {
    delete process.env.FRED_API_KEY;

    const { events } = await fetchMacroEvents('2026-11-27', '2026-11-27');

    expect(events).toEqual([
      {
        date: '2026-11-27',
        event: 'EARLY CLOSE',
        description:
          'Market closes at 1:00 PM ET — Black Friday. Time-to-expiry uses 1:00 PM instead of 4:00 PM.',
        time: '1:00 PM',
        severity: 'high',
        source: 'static',
      },
    ]);
  });
});
