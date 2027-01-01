// @vitest-environment node

/**
 * REAL-SQL tests for the reads in db-analyses.ts.
 *
 * `getPriorSettlement`: which row it reads, and what type the settlement comes
 * back as. `settlement` is DECIMAL(10,2), which the Neon driver would hand back
 * as a string without the `::float8` cast, and `date` is a DATE column that
 * the prior trading day is compared against.
 *
 * `getPreviousRecommendation`: which row it picks from real `created_at`
 * values, and that its mode filter runs before the row limit.
 *
 * The mocked tests in db-analyses.test.ts don't run the SQL. These run it on
 * the tables the real `initDb()` builds.
 *
 * Only the Neon driver is replaced: `getDb()` gets a Neon-shaped tagged
 * template over pglite, so `initDb`, `withDbRetry` and both reads run as in
 * production (the pattern of outcomes-fill-only-pglite.test.ts).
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

import { parseEntryTimeAsUtc } from '../_lib/analyze-context-helpers.js';
import {
  _resetDb,
  getPreviousRecommendation,
  getPriorSettlement,
  initDb,
} from '../_lib/db.js';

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

describe('getPreviousRecommendation against Postgres (pglite)', () => {
  const DATE = '2026-06-08';

  /** Store one analysis. `structure` names it in the lookup's output. */
  async function seedAnalysis(
    structure: string,
    mode: string,
    entryTime: string,
    createdAt: string,
  ): Promise<void> {
    await pg.query(
      `INSERT INTO analyses (
         date, entry_time, mode, structure, confidence, suggested_delta,
         full_response, created_at
       ) VALUES ($1, $2, $3, $4, 'HIGH', 10, '{}', $5)`,
      [DATE, entryTime, mode, structure, createdAt],
    );
  }

  /** The name of the row the lookup picked for this call, or null. */
  async function picked(
    mode: 'midday' | 'review',
    entryTime?: string,
  ): Promise<string | null> {
    const asOf =
      entryTime === undefined
        ? undefined
        : parseEntryTimeAsUtc(entryTime, DATE);
    const out = await getPreviousRecommendation(DATE, mode, asOf);
    return /Structure: (\S+)/.exec(out ?? '')?.[1] ?? null;
  }

  // The order the rows were saved in is not the order of their entry times,
  // and the review was saved last.
  beforeEach(async () => {
    await pg.query('TRUNCATE analyses RESTART IDENTITY');
    await seedAnalysis(
      'midday-1300',
      'midday',
      '1:00 PM CT',
      '2026-06-08T20:00:00Z',
    );
    await seedAnalysis(
      'midday-1105',
      'midday',
      '11:05 AM CT',
      '2026-06-08T20:01:00Z',
    );
    await seedAnalysis(
      'midday-1030-older',
      'midday',
      '10:30 AM CT',
      '2026-06-08T20:02:00Z',
    );
    await seedAnalysis(
      'midday-1030-newer',
      'midday',
      '10:30 AM CT',
      '2026-06-08T20:03:00Z',
    );
    await seedAnalysis(
      'entry-0905',
      'entry',
      '9:05 AM CT',
      '2026-06-08T20:04:00Z',
    );
    await seedAnalysis(
      'review-1500',
      'review',
      '3:00 PM CT',
      '2026-06-08T20:05:00Z',
    );
  });

  it('a midday at 11:05 reads the newer 10:30 midday, not the run it repeats', async () => {
    expect(await picked('midday', '11:05 AM CT')).toBe('midday-1030-newer');
  });

  it('a midday at 12:00 reads the 11:05 midday, not the later one or the review', async () => {
    expect(await picked('midday', '12:00 PM CT')).toBe('midday-1105');
  });

  it('a review at 3:00 PM reads the 1:00 PM midday', async () => {
    expect(await picked('review', '3:00 PM CT')).toBe('midday-1300');
  });

  // 50 re-runs of a 10:00 midday, saved after the seeded rows, fill the row
  // limit. It keeps the newest saves, so the 11:05 midday falls outside it even
  // though its entry time is later: a trade-off the spec accepts. Without the
  // limit, or keeping the oldest saves, the 11:05 one would be read.
  it('keeps the newest saves when the row limit cuts', async () => {
    for (let i = 0; i < 50; i++) {
      await seedAnalysis(
        `rerun-${i}`,
        'midday',
        '10:00 AM CT',
        new Date(Date.UTC(2026, 5, 8, 21, i)).toISOString(),
      );
    }

    expect(await picked('midday', '12:00 PM CT')).toBe('rerun-49');
  });

  // Without the SQL's mode filter the row limit holds only reviews, so the
  // read comes back empty.
  it('filters reviews in SQL, before the row limit', async () => {
    for (let i = 0; i < 50; i++) {
      await seedAnalysis(
        `later-review-${i}`,
        'review',
        '3:00 PM CT',
        new Date(Date.UTC(2026, 5, 8, 21, i)).toISOString(),
      );
    }

    expect(await picked('midday')).toBe('entry-0905');
  });
});
