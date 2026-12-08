// @vitest-environment node

/**
 * REAL-SQL test for fetchSPXCandles: the day's candles and the previous close
 * both come from index_candles_1m, and the previous close is the close of the
 * latest regular-session SPX bar before the ET midnight that opens the date.
 *
 * spx-candles.test.ts mocks `sql` and can only match the SQL text. This file
 * runs the two queries against pglite (real Postgres in WASM), on
 * index_candles_1m built from the real migrations, so Postgres checks what the
 * mock cannot:
 *
 *   - the candles are the date's SPX regular bars only, in time order: a
 *     premarket row, a postmarket row and an NDX row are left out;
 *   - the previous close skips what the session did after the bell (a
 *     postmarket row), another symbol's later row and the date's own bars;
 *   - the bound is the ET midnight of the date, taken as a DATE cast, so it
 *     is 04:00Z on an EDT date and 05:00Z on an EST date, a bar exactly on it
 *     is not before it, and it does not move with the session time zone (the
 *     tests run in Asia/Tokyo, not Neon's UTC).
 *
 * Only the Neon driver is replaced, with a Neon-shaped tagged template over
 * pglite.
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

const holder = vi.hoisted(() => ({ sql: null as unknown }));

vi.mock('@neondatabase/serverless', () => ({ neon: () => holder.sql }));

import { _resetDb } from '../_lib/db.js';
import { fetchSPXCandles } from '../_lib/spx-candles.js';
import { applyMigration, neonOverPglite } from './pglite-migrations.js';

let pg: PGlite;
const originalUrl = process.env.DATABASE_URL;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.sql = neonOverPglite(pg);
  process.env.DATABASE_URL = 'postgres://pglite';
  _resetDb();
  // index_candles_1m: #52 creates spx_candles_1m, #54 adds a column the #112
  // compatibility view reads, #112 renames it and adds `symbol`, #113 and
  // #114 finish it, #123 adds the (symbol, timestamp DESC) index the
  // previous-close read seeks on.
  for (const id of [52, 54, 112, 113, 114, 123]) await applyMigration(pg, id);
}, 60_000);

afterAll(async () => {
  await pg.close();
  process.env.DATABASE_URL = originalUrl;
  _resetDb();
});

beforeEach(async () => {
  await pg.exec(`
    SET TimeZone = 'Asia/Tokyo';
    TRUNCATE index_candles_1m;
  `);
});

// ── Fixtures ─────────────────────────────────────────────────

async function bar(
  iso: string,
  close: number,
  marketTime = 'r',
  symbol = 'SPX',
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, "timestamp", open, high, low, close, volume, market_time)
     VALUES ($1, $2, $3, $4, $4, $4, $4, 100, $5)`,
    [symbol, iso.slice(0, 10), iso, close, marketTime],
  );
}

/** A Monday after a Friday: last regular bar 15:59 ET, then the after-hours. */
const SESSIONS = [
  {
    label: 'EDT',
    date: '2026-10-26',
    friday: '2026-10-23',
    // 15:59 ET and 16:30 ET on the Friday; 09:30 ET and 09:31 ET on the date.
    lastRegular: '2026-10-23T19:59:00.000Z',
    afterHours: '2026-10-23T20:30:00.000Z',
    open: '2026-10-26T13:30:00.000Z',
    next: '2026-10-26T13:31:00.000Z',
    premarket: '2026-10-26T12:00:00.000Z',
  },
  {
    label: 'EST',
    date: '2026-11-09',
    friday: '2026-11-06',
    lastRegular: '2026-11-06T20:59:00.000Z',
    afterHours: '2026-11-06T21:30:00.000Z',
    open: '2026-11-09T14:30:00.000Z',
    next: '2026-11-09T14:31:00.000Z',
    premarket: '2026-11-09T13:00:00.000Z',
  },
] as const;

// ============================================================
// Candles and previous close
// ============================================================

describe.each(SESSIONS)('fetchSPXCandles against Postgres ($label)', (s) => {
  it("reads the date's SPX regular bars in time order and nothing else", async () => {
    // Inserted out of order, with a row of every kind the query must skip.
    await bar(s.next, 7311);
    await bar(s.open, 7310);
    await bar(s.premarket, 7305, 'pr');
    await bar(s.next, 25_010, 'r', 'NDX');
    await bar(s.lastRegular, 7297.07);

    const result = await fetchSPXCandles(s.date);

    expect(result.candles.map((c) => [c.datetime, c.close])).toEqual([
      [Date.parse(s.open), 7310],
      [Date.parse(s.next), 7311],
    ]);
  });

  it("takes the previous close from the prior session's last regular bar", async () => {
    await bar('2026-10-22T19:59:00.000Z', 7200); // an earlier session
    await bar(s.lastRegular, 7297.07);
    await bar(s.afterHours, 7300, 'po'); // after the bell, later, not regular
    await bar(s.lastRegular, 25_000, 'r', 'NDX'); // another symbol, same bar
    await bar(s.afterHours, 25_100, 'r', 'NDX'); // another symbol, later
    await bar(s.open, 7310); // the date's own bar is not "previous"

    const result = await fetchSPXCandles(s.date);

    expect(result.previousClose).toBe(7297.07);
    expect(result.candles).toHaveLength(1);
  });

  it('returns a null previous close when no earlier regular bar exists', async () => {
    await bar(s.open, 7310);
    await bar(s.afterHours, 7300, 'po');

    const result = await fetchSPXCandles(s.date);

    expect(result.previousClose).toBeNull();
    expect(result.candles).toHaveLength(1);
  });

  it('returns the previous close for a date with no candles', async () => {
    await bar(s.lastRegular, 7297.07);

    const result = await fetchSPXCandles(s.date);

    expect(result).toEqual({ candles: [], previousClose: 7297.07 });
  });
});

// ============================================================
// The ET-midnight bound
// ============================================================

describe('the previous-close bound is the ET midnight of the date', () => {
  it.each([
    // ET midnight is 04:00Z while New York is on EDT, 05:00Z on EST.
    { label: 'EDT', date: '2026-10-29', before: '03:00', onTheBound: '04:00' },
    { label: 'EST', date: '2026-11-05', before: '04:00', onTheBound: '05:00' },
  ])(
    'counts a bar before it and not a bar on it ($label)',
    async ({ date, before, onTheBound }) => {
      await bar(`${date}T${before}:00.000Z`, 100);
      await bar(`${date}T${onTheBound}:00.000Z`, 200);

      const result = await fetchSPXCandles(date);

      expect(result.previousClose).toBe(100);
    },
  );
});
