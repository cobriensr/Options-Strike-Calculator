// @vitest-environment node

/**
 * REAL-SQL tests for the rules that stop the Periscope lottery reading a bad or
 * stale GEX row. Spec: docs/superpowers/specs/
 * 2026-12-31-lottery-gex-current-check-design.md.
 *
 * The strike rule (fetchGexTarget): the strike's latest oi row, from any day,
 * gives no reading when its own ladder (same date and timestamp) holds fewer
 * than 10 non-zero oi rows, or when the row is zero. A bad row never hands
 * over to an older one.
 *
 * pglite is real Postgres in WASM. Only the Neon driver is replaced, with a
 * Neon-shaped tagged template. gex_target_features, periscope_snapshots,
 * index_candles_1m and index_price_at come from the real migrations; the other
 * three tables are minimal fixtures.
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
import { fetchGexTarget } from '../_lib/periscope-lottery-finder.js';
import { seedLadder } from './helpers/gex-ladder-pglite.js';
import { applyMigration, neonOverPglite } from './pglite-migrations.js';

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

const FIRE_AT = '2026-07-22T15:00:00.000Z'; // 11:00 EDT
const STRIKE = 7000;

let pg: PGlite;
const originalUrl = process.env.DATABASE_URL;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.sql = neonOverPglite(pg);
  process.env.DATABASE_URL = 'postgres://pglite';
  _resetDb();
  for (const id of [51, 52, 54, 55, 58, 112, 113, 114, 140, 218]) {
    await applyMigration(pg, id);
  }
  await pg.exec(`
    CREATE TABLE ws_option_trades (
      ticker TEXT, expiry DATE, strike NUMERIC, option_type TEXT,
      executed_at TIMESTAMPTZ, canceled BOOLEAN, price NUMERIC
    );
    CREATE TABLE market_snapshots (
      date DATE, entry_time TEXT, created_at TIMESTAMPTZ, vix NUMERIC
    );
    CREATE TABLE net_flow_per_ticker_history (
      ticker TEXT, ts TIMESTAMPTZ, net_call_prem NUMERIC, net_put_prem NUMERIC
    );
  `);
}, 60_000);

afterAll(async () => {
  await pg.close();
  process.env.DATABASE_URL = originalUrl;
  _resetDb();
});

beforeEach(async () => {
  await pg.exec(`
    TRUNCATE periscope_snapshots, index_candles_1m, gex_target_features,
             ws_option_trades, market_snapshots, net_flow_per_ticker_history;
  `);
});

/** The time `offsetMin` minutes from `at`, as an ISO string. */
const iso = (at: string, offsetMin: number): string =>
  new Date(Date.parse(at) + offsetMin * MINUTE).toISOString();

const lookup = () => fetchGexTarget(STRIKE, new Date(FIRE_AT));

describe('fetchGexTarget — the strike rule', () => {
  /** A good ladder 30 minutes back that holds the strike's real row. */
  const olderGoodRow = () =>
    seedLadder(pg, {
      at: iso(FIRE_AT, -30),
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: -5e8 }],
    });

  it('gives bad_ladder when the latest row sits in a ladder with 9 non-zero oi rows, though an older good row lies under it', async () => {
    await olderGoodRow();
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 9,
      rows: [{ strike: STRIKE, gex: -6e8 }],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('reads the same latest row when its ladder has 10 non-zero oi rows', async () => {
    await olderGoodRow();
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: -6e8 }],
    });

    expect(await lookup()).toEqual({
      kind: 'row',
      gexDollars: -6e8,
      callRatio: 0.8,
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('does not count the zero rows that pad a mostly-zero ladder to ten', async () => {
    // pickUniverse fills its top 10 with zero-gex strikes, so the ladder as
    // stored has ten rows and only four of them carry gamma.
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 4,
      rows: [
        { strike: STRIKE, gex: -6e8 },
        ...[7005, 7010, 7015, 7020, 7025, 7030].map((strike) => ({
          strike,
          gex: 0,
          callRatio: 0,
        })),
      ],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it("counts only oi rows in the row's ladder", async () => {
    const at = iso(FIRE_AT, -1);
    await seedLadder(pg, {
      at,
      nonZero: 4,
      rows: [{ strike: STRIKE, gex: -6e8 }],
    });
    await seedLadder(pg, { at, nonZero: 10, mode: 'vol' });
    await seedLadder(pg, { at, nonZero: 10, mode: 'dir' });

    expect(await lookup()).toEqual({ kind: 'bad_ladder', rowTs: new Date(at) });
  });

  it('gives bad_ladder on a zero latest row, with an older good row under it', async () => {
    await olderGoodRow();
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 9,
      rows: [{ strike: STRIKE, gex: 0, callRatio: 0 }],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('gives bad_ladder on a zero latest row even inside a ladder with 10 non-zero rows (the zero guard)', async () => {
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: 0 }],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('reads a row from a good ladder 3 days old (the any-day lookup kept)', async () => {
    const at = new Date(Date.parse(FIRE_AT) - 3 * DAY_MS).toISOString();
    await seedLadder(pg, {
      at,
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: 6e8, callRatio: 0.5 }],
    });

    expect(await lookup()).toEqual({
      kind: 'row',
      gexDollars: 6e8,
      callRatio: 0.5,
      rowTs: new Date(at),
    });
  });

  it("counts the ladder on the row's own ET date, not the UTC date", async () => {
    // 23:30 EDT on 07-21, already 07-22 in UTC, the fire's date.
    const at = '2026-07-22T03:30:00.000Z';
    await seedLadder(pg, {
      at,
      date: '2026-07-21',
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: 6e8 }],
    });

    expect(await lookup()).toEqual({
      kind: 'row',
      gexDollars: 6e8,
      callRatio: 0.8,
      rowTs: new Date(at),
    });
  });

  it('gives none when the strike has no oi row', async () => {
    for (const mode of ['vol', 'dir'] as const) {
      await seedLadder(pg, {
        at: iso(FIRE_AT, -1),
        nonZero: 10,
        mode,
        rows: [{ strike: STRIKE, gex: 8e8 }],
      });
    }

    expect(await lookup()).toEqual({ kind: 'none' });
  });
});
