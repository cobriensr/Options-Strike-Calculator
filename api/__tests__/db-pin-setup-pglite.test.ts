// @vitest-environment node

/**
 * REAL-SQL test for the strike ranking in getLatestPinSetup (G01-S3).
 *
 * endpoint-pin-setup-status.test.ts mocks the db, so the ORDER BY never runs
 * there. This file runs the function's actual statements against pglite on
 * tables built from the real migrations (#47 gex_strike_0dte, #7
 * spot_exposures).
 *
 * `ORDER BY ABS(call_gamma_oi + put_gamma_oi) DESC LIMIT 25` ranks a strike
 * with a NULL gamma side (a NULL sum) first, because Postgres sorts NULL
 * first in DESC. Such a strike reads as 0 net gamma, yet it took a slot at the
 * top of the 25 and, with enough of them, pushed the real walls out.
 *
 * It also pins the historical settle: the close of the last regular-session
 * SPX bar (`market_time = 'r'`) of the CT date, never a post-market bar,
 * including on a half day, where the post-market bars start at 12:00 CT. The
 * candles come from #52, #54, #112, #113 and #114 (index_candles_1m).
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

const { pgRef } = vi.hoisted(() => ({
  pgRef: { current: null as PGlite | null },
}));

vi.mock('../_lib/db.js', async (importOriginal) => {
  const { neonOverPglite } = await import('./pglite-migrations');
  return {
    ...(await importOriginal<typeof import('../_lib/db.js')>()),
    getDb: () => {
      const pg = pgRef.current;
      if (!pg) throw new Error('pglite not started');
      return neonOverPglite(pg);
    },
  };
});

import { applyMigration } from './pglite-migrations';
import { getLatestPinSetup } from '../_lib/db-pin-setup.js';

let pg: PGlite;

/** One gex_strike_0dte row at the current minute (inside the 5-day live window). */
async function seedStrike(
  strike: number,
  callGammaOi: number | null,
  putGammaOi: number | null,
): Promise<void> {
  await pg.query(
    `INSERT INTO gex_strike_0dte
       (date, timestamp, strike, price, call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi)
     VALUES (CURRENT_DATE, date_trunc('minute', NOW()), $1, 7505, $2, $3, 0, 0)`,
    [strike, callGammaOi, putGammaOi],
  );
}

beforeAll(async () => {
  pg = await PGlite.create();
  pgRef.current = pg;
  for (const id of [7, 47, 52, 54, 112, 113, 114]) {
    await applyMigration(pg, id);
  }
  // Three real walls, then 26 strikes whose call side is missing (a NULL sum):
  // more than the 25 the query returns.
  await seedStrike(7500, 3e9, -1e9); // net +2e9
  await seedStrike(7510, 1e9, -2.5e9); // net -1.5e9
  await seedStrike(7490, 1e9, 0); // net +1e9
  for (let i = 0; i < 26; i += 1) {
    await seedStrike(6000 + i * 5, null, 4e9);
  }
}, 60_000);

afterAll(async () => {
  pgRef.current = null;
  await pg.close();
});

describe('getLatestPinSetup strike ranking', () => {
  it('ranks the strikes with a net gamma ahead of those with a NULL side', async () => {
    const snapshot = await getLatestPinSetup();

    expect(snapshot.strikes).toHaveLength(25);
    // The three real walls fill the first three slots by |net| (2e9, 1.5e9,
    // 1e9), not the NULL-sum strikes that Postgres sorts first in DESC.
    const top = snapshot.strikes.slice(0, 3);
    expect(top.map((s) => s.strike)).toEqual([7500, 7510, 7490]);
    expect(top.map((s) => s.netGammaM)).toEqual([2000, -1500, 1000]);
    // Every other slot is a NULL-sum strike, which reads as 0 net gamma.
    expect(snapshot.strikes.slice(3).every((s) => s.netGammaM === 0)).toBe(
      true,
    );
  });
});

// Every day below is a December or November one, so CT is UTC-6 (CST): 08:30
// CT = 14:30Z, 14:59 CT = 20:59Z, 15:00 CT = 21:00Z. Each test owns its CT
// date, so the gex_strike_0dte snapshot it seeds is never another test's.

/** One gex_strike_0dte row (the snapshot the historical read keys on). */
async function seedSnapshot(day: string, timestamp: string): Promise<void> {
  await pg.query(
    `INSERT INTO gex_strike_0dte
       (date, timestamp, strike, price, call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi)
     VALUES ($1::date, $2::timestamptz, 7500, 7505, 1e9, 0, 0, 0)`,
    [day, timestamp],
  );
}

/** One 1-minute bar; `day` is the CT date the bar's start falls on. */
async function seedBar(
  day: string,
  timestamp: string,
  close: number,
  marketTime: 'pr' | 'r' | 'po',
  symbol = 'SPX',
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     VALUES ($1, $2::date, $3::timestamptz, $4, $4, $4, $4, 0, $5)`,
    [symbol, day, timestamp, close, marketTime],
  );
}

describe('getLatestPinSetup settle', () => {
  beforeEach(async () => {
    await pg.exec('DELETE FROM index_candles_1m');
  });

  it('settles on the last regular bar, not the 15:00 post-market bar', async () => {
    await seedSnapshot('2026-12-03', '2026-12-03T20:00:00Z');
    await seedBar('2026-12-03', '2026-12-03T20:58:00Z', 7000.25, 'r');
    // The last regular bar: 14:59 CT, which closes at the 15:00 CT bell.
    await seedBar('2026-12-03', '2026-12-03T20:59:00Z', 7001.5, 'r');
    // The bar that starts at 15:00 CT is post-market (the old time cut-off
    // `<= 15:00` let it in).
    await seedBar('2026-12-03', '2026-12-03T21:00:00Z', 7050.75, 'po');

    const snapshot = await getLatestPinSetup('2026-12-03');

    expect(snapshot.settle).toBe(7001.5);
  });

  it('settles a half day on its last regular bar', async () => {
    // The day after Thanksgiving: the session ends at 12:00 CT, so its last
    // regular bar is 11:59 CT. The post-market bars after it start at 12:00 CT,
    // well before the 15:00 cut-off the old filter used.
    await seedSnapshot('2026-11-27', '2026-11-27T17:30:00Z');
    await seedBar('2026-11-27', '2026-11-27T17:58:00Z', 7099.25, 'r');
    await seedBar('2026-11-27', '2026-11-27T17:59:00Z', 7100.5, 'r');
    await seedBar('2026-11-27', '2026-11-27T18:00:00Z', 7110, 'po');
    await seedBar('2026-11-27', '2026-11-27T20:59:00Z', 7120, 'po');
    await seedBar('2026-11-27', '2026-11-27T21:00:00Z', 7130, 'po');

    const snapshot = await getLatestPinSetup('2026-11-27');

    expect(snapshot.settle).toBe(7100.5);
  });

  it('gives a null settle with no regular bars', async () => {
    // A day with a snapshot but only pre- and post-market bars: the settle is
    // unknown, not a pre- or post-market print.
    await seedSnapshot('2026-11-30', '2026-11-30T20:00:00Z');
    await seedBar('2026-11-30', '2026-11-30T14:00:00Z', 6990, 'pr');
    await seedBar('2026-11-30', '2026-11-30T20:00:00Z', 7000, 'po');

    const snapshot = await getLatestPinSetup('2026-11-30');

    // The snapshot itself is found, so the null is the settle's, not an early
    // return for a day with no snapshot.
    expect(snapshot.snapshotTs).toBe('2026-11-30T20:00:00.000Z');
    expect(snapshot.settle).toBeNull();
  });

  it('reads the SPX bars of the target CT date only', async () => {
    await seedSnapshot('2026-12-01', '2026-12-01T20:00:00Z');
    await seedBar('2026-12-01', '2026-12-01T20:58:00Z', 7000, 'r');
    // Another symbol's regular bar, later than SPX's last.
    await seedBar('2026-12-01', '2026-12-01T20:59:00Z', 25000, 'r', 'NDX');
    // The next session's first regular bar (08:30 CT on 12-02).
    await seedBar('2026-12-02', '2026-12-02T14:30:00Z', 7500, 'r');

    const snapshot = await getLatestPinSetup('2026-12-01');

    expect(snapshot.settle).toBe(7000);
  });
});
