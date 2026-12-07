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
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  await applyMigration(pg, 7);
  await applyMigration(pg, 47);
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
