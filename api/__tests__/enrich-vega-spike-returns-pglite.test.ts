// @vitest-environment node

/**
 * REAL-SQL test for the `?date=` re-run of enrich-vega-spike-returns.
 *
 * enrich-vega-spike-returns.test.ts mocks the sql tag and matches its text.
 * This file runs the handler's ACTUAL statements (the date's spike read, the
 * candle lookups, the UPDATE) against pglite, on tables built by the real
 * migrations #93 and #96 (vega_spike_events) and #94 (etf_candles_1m). It
 * pins what the re-run is for: a day whose bars were corrected after its
 * spikes were enriched gets every spike's returns recomputed, whatever they
 * hold now and however old the day is, and no other day is touched.
 *
 * Only the DB handle, cronGuard (which supplies `today`) and the reporters
 * are replaced.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { mockRequest, mockResponse } from './helpers';
import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
  today: '2026-12-11',
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(holder.pg),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: () => ({ today: holder.today, apiKey: '' }),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { setTag: vi.fn(), captureException: vi.fn() },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));

import handler from '../cron/enrich-vega-spike-returns.js';

// 2026-10-12 is a Monday in EDT: the session closes at 20:00Z.
const DAY = '2026-10-12';
const OTHER_DAY = '2026-10-13';

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.pg = pg;
  for (const id of [93, 94, 96]) await applyMigration(pg, id);
  await pg.query(`SET TimeZone = 'UTC'`);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query('TRUNCATE vega_spike_events, etf_candles_1m RESTART IDENTITY');
});

/** Stale returns, as an earlier run left them from the bars before the fix. */
const STALE = {
  fwd_return_5m: '0.9',
  fwd_return_15m: '0.9',
  fwd_return_30m: '0.9',
  fwd_return_eod: '0.9',
};

async function addSpike(
  ticker: string,
  date: string,
  timestamp: string,
  returns: Record<string, string | null> = STALE,
): Promise<void> {
  await pg.query(
    `INSERT INTO vega_spike_events
       (ticker, date, timestamp, dir_vega_flow, z_score, vs_prior_max,
        prior_max, baseline_mad, bars_elapsed,
        fwd_return_5m, fwd_return_15m, fwd_return_30m, fwd_return_eod)
     VALUES ($1, $2, $3, 1, 1, 1, 1, 1, 45, $4, $5, $6, $7)`,
    [
      ticker,
      date,
      timestamp,
      returns.fwd_return_5m,
      returns.fwd_return_15m,
      returns.fwd_return_30m,
      returns.fwd_return_eod,
    ],
  );
}

async function addBars(
  ticker: string,
  bars: Array<[string, number]>,
): Promise<void> {
  for (const [timestamp, close] of bars) {
    await pg.query(
      `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
       VALUES ($1, $2, $3, $3, $3, $3, 1)`,
      [ticker, timestamp, close],
    );
  }
}

/** Every spike's returns as numbers, by ticker and time. */
async function returns() {
  const { rows } = await pg.query<{
    key: string;
    r5: number | null;
    r15: number | null;
    r30: number | null;
    reod: number | null;
  }>(
    `SELECT ticker || ' ' || to_char(timestamp, 'YYYY-MM-DD"T"HH24:MI') AS key,
            fwd_return_5m::float8 AS r5, fwd_return_15m::float8 AS r15,
            fwd_return_30m::float8 AS r30, fwd_return_eod::float8 AS reod
     FROM vega_spike_events ORDER BY ticker, timestamp`,
  );
  return Object.fromEntries(rows.map(({ key, ...rest }) => [key, rest]));
}

const reqWith = (query: Record<string, unknown>) =>
  mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
    query: query as never,
  });

describe('enrich-vega-spike-returns ?date= re-run on real SQL', () => {
  it('recomputes every spike of the date from the corrected bars, whatever its returns hold, and touches no other day', async () => {
    // A day long past the scheduled run's 7-day window, every spike with its
    // four returns already set (stale), plus a spike of the next day.
    await addSpike('SPY', DAY, `${DAY}T14:00:00Z`);
    await addSpike('QQQ', DAY, `${DAY}T14:10:00Z`);
    // No bar at its minute any more: skipped, keeping what it holds.
    await addSpike('QQQ', DAY, `${DAY}T15:00:00Z`);
    await addSpike('SPY', OTHER_DAY, `${OTHER_DAY}T14:00:00Z`);
    // The corrected bars of DAY.
    await addBars('SPY', [
      [`${DAY}T14:00:00Z`, 100],
      [`${DAY}T14:05:00Z`, 100.5],
      [`${DAY}T14:15:00Z`, 101],
      [`${DAY}T14:30:00Z`, 101.5],
      [`${DAY}T19:59:00Z`, 102],
      [`${DAY}T20:03:00Z`, 150], // after the close: not the EoD bar
    ]);
    await addBars('QQQ', [
      [`${DAY}T14:10:00Z`, 200],
      [`${DAY}T14:15:00Z`, 202],
      [`${DAY}T14:25:00Z`, 204],
      [`${DAY}T14:40:00Z`, 206],
      [`${DAY}T19:59:00Z`, 210],
    ]);

    const res = mockResponse();
    await handler(reqWith({ date: DAY }), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      targetDate: DAY,
      pending: 3,
      enriched: 2,
      skippedNoCandles: 1,
      failed: 0,
    });
    const after = await returns();
    const close = (key: string, field: string, value: number) =>
      expect((after[key] as Record<string, number>)[field]).toBeCloseTo(
        value,
        10,
      );
    const spy = `SPY ${DAY}T14:00`;
    close(spy, 'r5', 0.005);
    close(spy, 'r15', 0.01);
    close(spy, 'r30', 0.015);
    close(spy, 'reod', 0.02);
    const qqq = `QQQ ${DAY}T14:10`;
    close(qqq, 'r5', 0.01);
    close(qqq, 'r15', 0.02);
    close(qqq, 'r30', 0.03);
    close(qqq, 'reod', 0.05);
    // The spike with no anchor bar and the other day's spike keep their old returns.
    expect(after[`QQQ ${DAY}T15:00`]).toEqual({
      r5: 0.9,
      r15: 0.9,
      r30: 0.9,
      reod: 0.9,
    });
    expect(after[`SPY ${OTHER_DAY}T14:00`]).toEqual({
      r5: 0.9,
      r15: 0.9,
      r30: 0.9,
      reod: 0.9,
    });
  });

  it('a second run of the same date changes nothing', async () => {
    await addSpike('SPY', DAY, `${DAY}T14:00:00Z`);
    await addBars('SPY', [
      [`${DAY}T14:00:00Z`, 100],
      [`${DAY}T14:05:00Z`, 100.5],
      [`${DAY}T19:59:00Z`, 102],
    ]);
    await handler(reqWith({ date: DAY }), mockResponse());
    const once = await returns();

    const res = mockResponse();
    await handler(reqWith({ date: DAY }), res);

    expect(await returns()).toEqual(once);
    expect(res._json).toMatchObject({ status: 'success', enriched: 1 });
    // The 15- and 30-minute bars are missing: those returns are NULL, not stale.
    expect(once[`SPY ${DAY}T14:00`]).toMatchObject({ r15: null, r30: null });
  });

  it('a date with no spike is a success with zero rows', async () => {
    await addSpike('SPY', OTHER_DAY, `${OTHER_DAY}T14:00:00Z`);

    const res = mockResponse();
    await handler(reqWith({ date: DAY }), res);

    expect(res._json).toMatchObject({
      status: 'success',
      targetDate: DAY,
      pending: 0,
      enriched: 0,
    });
    expect((await returns())[`SPY ${OTHER_DAY}T14:00`]).toEqual({
      r5: 0.9,
      r15: 0.9,
      r30: 0.9,
      reod: 0.9,
    });
  });
});
