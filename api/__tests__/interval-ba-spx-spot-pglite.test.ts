// @vitest-environment node

/**
 * REAL-SQL test of the SPXW spot fill in the two Interval B/A readers
 * (`api/interval-ba-alerts.ts`, both branches, and `api/interval-ba-feed.ts`,
 * both branches). UW sends no spot on SPXW ticks, so the daemon stores NULL
 * and each reader fills it with a LEFT JOIN LATERAL on `index_price_at`
 * (migration #218), the one definition of the closed-bar rule: the close of
 * the latest regular bar whose minute has ended, or the 09:30 bar's open
 * inside the session's first minute. The mocked handler tests see only the
 * statement text; here the four lateral copies run against the real tables.
 *
 * pglite is real Postgres in WASM. index_candles_1m and interval_ba_alerts
 * come from the real migrations (#52, #54, #112, #113, #114 and #144, #147),
 * and #218 is the function. Only the driver handle, the auth guard, Sentry and
 * the logger are replaced.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { mockRequest, mockResponse, isolationScopeStub } from './helpers';
import { applyMigration, neonOverPglite } from './pglite-migrations';

const { driver } = vi.hoisted(() => ({
  driver: { sql: undefined as unknown },
}));

vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn(async () => false),
}));
vi.mock('../_lib/db.js', () => ({
  getDb: () => driver.sql,
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  TransientDbError: class TransientDbError extends Error {},
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) => cb(isolationScopeStub())),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()), increment: vi.fn() },
}));
vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import alertsHandler from '../interval-ba-alerts.js';
import feedHandler from '../interval-ba-feed.js';

// A Monday on standard time: 09:30 ET = 14:30Z, 10:05:10 ET = 15:05:10Z.
const DAY = '2026-12-07';
const NEXT_DAY = '2026-12-08';
const BASE = 7000;

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 144, 147, 218]) {
    await applyMigration(pg, id);
  }
  driver.sql = neonOverPglite(pg);

  // Minute i of the session (09:30 ET = minute 0) opens at BASE + i and closes
  // at BASE + i + 0.5, so the open, the close and each neighbour differ. The
  // bar of the minute a fire lands in is in the table, as a live bar is while
  // it forms, so a reader that takes it returns the wrong number.
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     SELECT 'SPX', $1::date, $2::timestamptz + i * interval '1 minute',
            $3::numeric + i, $3::numeric + i + 0.5,
            $3::numeric + i, $3::numeric + i + 0.5, 0, 'r'
     FROM generate_series(0, 119) AS i`,
    [DAY, `${DAY}T14:30:00Z`, BASE],
  );
  // The same minutes of another symbol, at prices SPX never reaches.
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     SELECT 'NDX', $1::date, $2::timestamptz + i * interval '1 minute',
            20000, 20000, 20000, 20000, 0, 'r'
     FROM generate_series(0, 119) AS i`,
    [DAY, `${DAY}T14:30:00Z`],
  );

  const alerts: [string, string, 'C' | 'P', string, number | null, string?][] =
    [
      // [option_chain, ticker, side, fired_at, stored underlying_price,
      //  expiry (DAY unless given)]
      ['SPXW-FIRST-MINUTE', 'SPXW', 'C', `${DAY}T14:30:20Z`, null],
      ['SPXW-MID-SESSION', 'SPXW', 'C', `${DAY}T15:05:10Z`, null],
      ['SPXW-ON-MINUTE', 'SPXW', 'C', `${DAY}T15:05:00Z`, null],
      ['SPXW-STORED', 'SPXW', 'C', `${DAY}T15:05:10Z`, 9999],
      ['SPXW-PUT', 'SPXW', 'P', `${DAY}T15:05:10Z`, null],
      ['SPXW-PRE-OPEN', 'SPXW', 'C', `${DAY}T14:29:30Z`, null],
      ['SPY-NO-SPOT', 'SPY', 'C', `${DAY}T15:05:10Z`, null],
      // Fired on DAY for the next day's expiry (not 0DTE), with no stored spot.
      ['SPXW-NEXT-DAY', 'SPXW', 'C', `${DAY}T15:05:10Z`, null, NEXT_DAY],
    ];
  for (const [
    chain,
    ticker,
    side,
    firedAt,
    underlying,
    expiry = DAY,
  ] of alerts) {
    await pg.query(
      `INSERT INTO interval_ba_alerts
         (option_chain, ticker, option_type, strike, expiry, bucket_start,
          bucket_end, fired_at, ratio_pct, ask_premium, total_premium,
          trade_count, underlying_price)
       VALUES ($1, $2, $3, 7000, $4::date, $5::timestamptz - interval '5 minutes',
               $5::timestamptz, $5::timestamptz, 80, 400000, 500000, 3, $6)`,
      [chain, ticker, side, expiry, firedAt, underlying],
    );
  }
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(() => {
  // The alerts reader bounds itself to today's ET expiry. Only Date is faked:
  // pglite's own timers must keep running.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${DAY}T21:00:00Z`));
});

afterEach(() => {
  vi.useRealTimers();
});

/** What each stored row reads as, by contract: the closed-bar rule's answers. */
const EXPECTED_SPOTS: Record<string, number | null> = {
  // No bar has closed in the first minute: the 09:30 bar's open.
  'SPXW-FIRST-MINUTE': 7000,
  // 10:05:10 ET: the 10:04 bar (minute 34) closed, the 10:05 bar is forming.
  'SPXW-MID-SESSION': 7034.5,
  // 10:05:00 ET exactly: the 10:04 bar has just closed.
  'SPXW-ON-MINUTE': 7034.5,
  // A spot the daemon stored is never overwritten.
  'SPXW-STORED': 9999,
  'SPXW-PUT': 7034.5,
  // Before the open nothing has traded.
  'SPXW-PRE-OPEN': null,
  // SPY/QQQ rows skip the lookup.
  'SPY-NO-SPOT': null,
};

/** The reader's `underlying_price` by option chain. */
async function spotsFrom(
  handler: typeof alertsHandler,
  query: Record<string, string>,
): Promise<Record<string, number | null>> {
  const res = mockResponse();
  await handler(mockRequest({ method: 'GET', query }), res);
  expect(res._status).toBe(200);
  const body = res._json as {
    alerts: { option_chain: string; underlying_price: number | null }[];
  };
  return Object.fromEntries(
    body.alerts.map((a) => [a.option_chain, a.underlying_price]),
  );
}

describe('SPXW spot fill from index_price_at, real SQL', () => {
  it.each([
    ['alerts: full list', alertsHandler, {}],
    ['alerts: since poll', alertsHandler, { since: `${DAY}T14:00:00Z` }],
    [
      'feed: both sides',
      feedHandler,
      { date: DAY, startTime: '08:00', endTime: '15:00' },
    ],
  ])(
    '%s fills the spot from the latest closed bar',
    async (_label, handler, query) => {
      expect(await spotsFrom(handler, query)).toEqual(EXPECTED_SPOTS);
    },
  );

  it('feed: one side reads the same closed-bar spots', async () => {
    const calls = await spotsFrom(feedHandler, {
      date: DAY,
      startTime: '08:00',
      endTime: '15:00',
      optionType: 'C',
    });
    expect(calls).toEqual(
      Object.fromEntries(
        Object.entries(EXPECTED_SPOTS).filter(
          ([chain]) => chain !== 'SPXW-PUT',
        ),
      ),
    );

    const puts = await spotsFrom(feedHandler, {
      date: DAY,
      startTime: '08:00',
      endTime: '15:00',
      optionType: 'P',
    });
    expect(puts).toEqual({ 'SPXW-PUT': 7034.5 });
  });

  it.each([
    ['alerts: full list', {}],
    ['alerts: since poll', { since: `${DAY}T14:00:00Z` }],
  ])('%s gives a non-0DTE alert no spot fill', async (_label, query) => {
    // The next morning the alert fired on DAY for NEXT_DAY's expiry is in
    // the reader's day. The lookup's day is the alert's own expiry, so it
    // asks for NEXT_DAY's bars as of an instant before they began: no price.
    // A caller that took the day from fired_at would fill 7034.5 from DAY's
    // 10:04 bar. (The feed cannot return such a row: its window is the
    // expiry's own session.)
    vi.setSystemTime(new Date(`${NEXT_DAY}T21:00:00Z`));

    expect(await spotsFrom(alertsHandler, query)).toEqual({
      'SPXW-NEXT-DAY': null,
    });
  });
});
