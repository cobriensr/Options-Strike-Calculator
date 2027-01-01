/**
 * Test helper: one gex_target_features ladder in pglite, for the real-SQL
 * tests of the Periscope lottery's GEX rules. All data is made up.
 */

import type { PGlite } from '@electric-sql/pglite';

import { getETDateStr } from '../../../src/utils/timezone.js';

export interface LadderRow {
  strike: number;
  /** A string seeds the NUMERIC with its scale kept: '0.00' stays '0.00'. */
  gex: number | string;
  callRatio?: number;
}

/**
 * One ladder at `at`: `rows` plus filler strikes (5000, 5005, …), so the
 * ladder holds exactly `nonZero` non-zero rows of `mode`. `date` is the ET
 * date of `at` unless `date` is given. Throws if `rows` alone has more than
 * `nonZero` non-zero rows.
 */
export async function seedLadder(
  pg: PGlite,
  opts: {
    at: string;
    nonZero: number;
    rows?: LadderRow[];
    mode?: 'oi' | 'vol' | 'dir';
    date?: string;
  },
): Promise<void> {
  const { at, nonZero, rows = [], mode = 'oi' } = opts;
  const date = opts.date ?? getETDateStr(new Date(at));

  const given = rows.filter((row) => Number(row.gex) !== 0).length;
  if (given > nonZero) {
    throw new Error(
      `seedLadder: ${given} non-zero rows given, ${nonZero} asked for`,
    );
  }
  const fillers: LadderRow[] = Array.from(
    { length: nonZero - given },
    (_, i) => ({ strike: 5000 + 5 * i, gex: 1e8 + i, callRatio: 0.5 }),
  );

  for (const { strike, gex, callRatio = 0.8 } of [...rows, ...fillers]) {
    await pg.query(
      `INSERT INTO gex_target_features
         (date, timestamp, mode, math_version, strike, gex_dollars, call_ratio,
          dist_from_spot, spot_price, minutes_after_noon_ct)
       VALUES ($1, $2, $3, 'v1', $4, $5, $6, 0, 7050, 0)`,
      [date, at, mode, strike, gex, callRatio],
    );
  }
}
