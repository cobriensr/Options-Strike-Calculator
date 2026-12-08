// @vitest-environment node

/**
 * REAL-SQL test for `getPriorSettlement`: which row it reads, and what type
 * the settlement comes back as.
 *
 * The mocked tests in db-analyses.test.ts match the SQL text. What this proves
 * is the behavior of that SQL on the `outcomes` table the real `initDb()`
 * builds: `settlement` is DECIMAL(10,2), which the Neon driver would hand back
 * as a string without the `::float8` cast, and `date` is a DATE column that
 * the prior trading day is compared against.
 *
 * Only the Neon driver is replaced: `getDb()` gets a Neon-shaped tagged
 * template over pglite, so `initDb`, `withDbRetry` and `getPriorSettlement`
 * run as in production (the pattern of outcomes-fill-only-pglite.test.ts).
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

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { _resetDb, getPriorSettlement, initDb } from '../_lib/db.js';

let pg: PGlite;
const originalUrl = process.env.DATABASE_URL;

/** Neon-shaped tagged template over pglite: resolves to the rows. */
function taggedSql(db: PGlite) {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
    return (await db.query(text, values)).rows;
  };
}

beforeAll(async () => {
  pg = await PGlite.create();
  holder.sql = taggedSql(pg);
  process.env.DATABASE_URL = 'postgres://pglite';
  _resetDb();
  await initDb();
});

afterAll(async () => {
  await pg.close();
  _resetDb();
  process.env.DATABASE_URL = originalUrl;
});

beforeEach(async () => {
  await pg.query('TRUNCATE outcomes RESTART IDENTITY');
});

/** Store a day's settlement (null leaves the column NULL). */
async function seed(date: string, settlement: number | null): Promise<void> {
  await pg.query('INSERT INTO outcomes (date, settlement) VALUES ($1, $2)', [
    date,
    settlement,
  ]);
}

describe('getPriorSettlement against Postgres (pglite)', () => {
  it('reads the prior Friday for a Monday, not the weekend or the day itself', async () => {
    // Friday 2026-12-04 is the one that counts; every other row is a decoy.
    await seed('2026-12-03', 6001.5);
    await seed('2026-12-04', 6789.25);
    await seed('2026-12-06', 6002.5);
    await seed('2026-12-07', 6003.5);

    expect(await getPriorSettlement('2026-12-07')).toBe(6789.25);
  });

  it('skips a holiday: the day after Thanksgiving reads the Wednesday before', async () => {
    // 2026-11-26 was closed; a row on it would be a wrong read.
    await seed('2026-11-24', 6001.5);
    await seed('2026-11-25', 6789.25);
    await seed('2026-11-26', 6002.5);

    expect(await getPriorSettlement('2026-11-27')).toBe(6789.25);
  });

  it('returns the DECIMAL settlement as a number', async () => {
    await seed('2026-12-04', 6789.25);

    const settlement = await getPriorSettlement('2026-12-07');

    expect(typeof settlement).toBe('number');
    expect(settlement).toBe(6789.25);
  });

  it('returns null when the prior day has a NULL settlement', async () => {
    await seed('2026-12-04', null);

    expect(await getPriorSettlement('2026-12-07')).toBeNull();
  });

  it('returns null when the prior day has no row, whatever the other days hold', async () => {
    await seed('2026-12-03', 6001.5);
    await seed('2026-12-07', 6003.5);

    expect(await getPriorSettlement('2026-12-07')).toBeNull();
  });

  it('returns null when the table is empty', async () => {
    expect(await getPriorSettlement('2026-12-07')).toBeNull();
  });
});
