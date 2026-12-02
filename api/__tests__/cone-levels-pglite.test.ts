// @vitest-environment node

/**
 * REAL-SQL test for the stored-cone reader and its as-of gate.
 *
 * A cone is computed at about 08:32 CT, so a read made "as of" 08:15 CT, by a
 * backtest or a replay of an earlier slice, must not see it. The gate is one
 * comparison in SQL, `calc_time <= asOf`, so this file runs the reader's
 * ACTUAL statement against pglite (real Postgres in WASM), on the table built
 * by the real migration #138. A mocked `sql` could only match the SQL text.
 *
 * The gate is run under two session time zones: `asOf` is an absolute instant
 * ('...Z'), so the answer must not depend on the zone of the connection.
 *
 * Only the DB handle is replaced.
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

import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(holder.pg),
}));

import { fetchConeLevels } from '../_lib/cone-levels.js';

beforeAll(async () => {
  holder.pg = await PGlite.create();
  await applyMigration(holder.pg, 138);
}, 60_000);

afterAll(async () => {
  await holder.pg.close();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await holder.pg.query('TRUNCATE cone_levels');
});

/** 2026-11-27: the cone is computed at 08:32:03 CT, which is 14:32:03Z. */
const CALC_1127 = '2026-11-27T14:32:03.000Z';

async function seedCone(
  date: string,
  calcTime: string,
  bounds: { upper: string; lower: string; width: string; asym: string },
  spot: string,
): Promise<void> {
  await holder.pg.query(
    `INSERT INTO cone_levels (date, calc_time, spot_at_calc, atm_strike,
                              call_premium, put_premium, cone_upper,
                              cone_lower, cone_width, asymmetry_pts)
     VALUES ($1, $2, $3, 7265, 24.9, 25.75, $4, $5, $6, $7)`,
    [
      date,
      calcTime,
      spot,
      bounds.upper,
      bounds.lower,
      bounds.width,
      bounds.asym,
    ],
  );
}

const CONE_1127 = {
  upper: '7315.65',
  lower: '7214.35',
  width: '101.30',
  asym: '0.85',
};
const CONE_1124 = {
  upper: '7228.65',
  lower: '7151.35',
  width: '77.30',
  asym: '-1.35',
};

describe('fetchConeLevels', () => {
  it('returns the stored row as numbers: NUMERIC arrives as text', async () => {
    await seedCone('2026-11-27', CALC_1127, CONE_1127, '7264.40');

    expect(await fetchConeLevels('2026-11-27')).toEqual({
      coneUpper: 7315.65,
      coneLower: 7214.35,
      coneWidth: 101.3,
      asymmetryPts: 0.85,
      spotAtCalc: 7264.4,
    });
  });

  it('is null for a date with no row', async () => {
    await seedCone('2026-11-27', CALC_1127, CONE_1127, '7264.40');

    expect(await fetchConeLevels('2026-11-28')).toBeNull();
  });

  it('reads the row of the date it is asked for, a past date included', async () => {
    await seedCone(
      '2026-11-24',
      '2026-11-24T14:32:05.000Z',
      CONE_1124,
      '7191.20',
    );
    await seedCone('2026-11-27', CALC_1127, CONE_1127, '7264.40');

    expect((await fetchConeLevels('2026-11-24'))?.coneUpper).toBe(7228.65);
    expect((await fetchConeLevels('2026-11-27'))?.coneUpper).toBe(7315.65);
  });

  it('rejects with the database error, not null: "no cone" is not "could not read it"', async () => {
    await seedCone('2026-11-27', CALC_1127, CONE_1127, '7264.40');
    vi.spyOn(holder.pg, 'query').mockRejectedValueOnce(
      new Error('connection reset by peer'),
    );

    await expect(fetchConeLevels('2026-11-27')).rejects.toThrow(
      'connection reset by peer',
    );
  });

  describe.each(['UTC', 'America/Los_Angeles'])(
    'as-of gate, session time zone %s',
    (zone) => {
      beforeEach(async () => {
        await holder.pg.query(`SET TimeZone = '${zone}'`);
        await seedCone('2026-11-27', CALC_1127, CONE_1127, '7264.40');
      });

      it.each([
        // 08:15 CT, an entry minute's :59 second: the cone does not exist yet.
        ['08:15 CT, before the calc', '2026-11-27T14:15:59.000Z'],
        ['one millisecond before the calc', '2026-11-27T14:32:02.999Z'],
        // 08:31 CT: the minute before the calc minute.
        ['08:31 CT', '2026-11-27T14:31:59.000Z'],
        ['the day before', '2026-11-26T21:00:00.000Z'],
      ])('gives null as of %s', async (_label, asOf) => {
        expect(await fetchConeLevels('2026-11-27', asOf)).toBeNull();
      });

      it.each([
        ['the calc instant itself', CALC_1127],
        // 08:32 CT entry minute, :59: the calc (at :03) is inside it.
        ['08:32 CT', '2026-11-27T14:32:59.000Z'],
        ['14:55 CT', '2026-11-27T20:55:59.000Z'],
        ['the next day', '2026-11-28T15:00:00.000Z'],
      ])('gives the row as of %s', async (_label, asOf) => {
        expect((await fetchConeLevels('2026-11-27', asOf))?.coneUpper).toBe(
          7315.65,
        );
      });

      it('gives the row with no asOf: a live run, or an entry time that did not parse', async () => {
        expect((await fetchConeLevels('2026-11-27'))?.coneUpper).toBe(7315.65);
        expect(
          (await fetchConeLevels('2026-11-27', undefined))?.coneUpper,
        ).toBe(7315.65);
      });
    },
  );
});
