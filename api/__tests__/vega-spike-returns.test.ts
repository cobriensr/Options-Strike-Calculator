// @vitest-environment node

/**
 * The shared forward-return code: `enrichRow` on real SQL (pglite, tables from
 * the real migrations #93, #94 and #96) and `eodSettledBeforeIso` as an input
 * and output table. The cron's own tests
 * (enrich-vega-spike-returns*.test.ts) cover how it is used; the history
 * rebuild (scripts/_lib/vega-spike-repair.ts) calls `enrichRow` too. Every
 * price is made up.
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

import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(holder.pg),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

import { enrichRow, eodSettledBeforeIso } from '../_lib/vega-spike-returns.js';

// 2026-10-12 is a Monday in EDT: the session closes at 20:00Z.
const DAY = '2026-10-12';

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
  // Long after DAY's close, so the end-of-day return is due.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-13T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

async function addSpike(timestamp: string): Promise<number> {
  const rows = await pg.query<{ id: number }>(
    `INSERT INTO vega_spike_events
       (ticker, date, timestamp, dir_vega_flow, z_score, vs_prior_max,
        prior_max, baseline_mad, bars_elapsed)
     VALUES ('SPY', $1, $2, 1, 1, 1, 1, 1, 45)
     RETURNING id`,
    [DAY, timestamp],
  );
  return Number(rows.rows[0]?.id);
}

async function addCandle(timestamp: string, close: number): Promise<void> {
  await pg.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
     VALUES ('SPY', $1, $2, $2, $2, $2, 1)`,
    [timestamp, close],
  );
}

async function returnsOf(id: number) {
  const { rows } = await pg.query<Record<string, number | null>>(
    `SELECT fwd_return_5m::float8 AS r5, fwd_return_15m::float8 AS r15,
            fwd_return_30m::float8 AS r30, fwd_return_eod::float8 AS reod
       FROM vega_spike_events WHERE id = $1`,
    [id],
  );
  return rows[0];
}

describe('enrichRow', () => {
  it('writes the returns the candles can give and leaves the others empty', async () => {
    const at = `${DAY}T14:00:00Z`;
    const id = await addSpike(at);
    await addCandle(at, 100);
    await addCandle(`${DAY}T14:05:00Z`, 101);
    await addCandle(`${DAY}T14:15:00Z`, 102);
    // No candle 30 minutes later.
    await addCandle(`${DAY}T19:59:00Z`, 104);

    expect(await enrichRow({ id, ticker: 'SPY', timestamp: at })).toBe(true);

    const got = await returnsOf(id);
    expect(got?.r5).toBeCloseTo(0.01, 10);
    expect(got?.r15).toBeCloseTo(0.02, 10);
    expect(got?.r30).toBeNull();
    expect(got?.reod).toBeCloseTo(0.04, 10);
  });

  it('answers false and writes nothing when the minute has no candle', async () => {
    const at = `${DAY}T14:00:00Z`;
    const id = await addSpike(at);
    await addCandle(`${DAY}T14:05:00Z`, 101);

    expect(await enrichRow({ id, ticker: 'SPY', timestamp: at })).toBe(false);

    expect(await returnsOf(id)).toEqual({
      r5: null,
      r15: null,
      r30: null,
      reod: null,
    });
  });
});

describe('eodSettledBeforeIso', () => {
  it.each([
    ['during the session', `${DAY}T15:00:00Z`, `${DAY}T04:00:00.000Z`],
    [
      'four minutes after the close',
      `${DAY}T20:04:00Z`,
      `${DAY}T04:00:00.000Z`,
    ],
    [
      'five minutes after the close',
      `${DAY}T20:05:00Z`,
      `${DAY}T20:05:00.000Z`,
    ],
    ['on a weekend', '2026-10-10T15:00:00Z', '2026-10-10T15:00:00.000Z'],
    [
      'on a half day, four minutes after its close',
      '2026-11-27T18:04:00Z',
      '2026-11-27T05:00:00.000Z',
    ],
    [
      'on a half day, five minutes after its close',
      '2026-11-27T18:05:00Z',
      '2026-11-27T18:05:00.000Z',
    ],
  ])('%s', (_when, now, expected) => {
    expect(eodSettledBeforeIso(new Date(now))).toBe(expected);
  });
});
