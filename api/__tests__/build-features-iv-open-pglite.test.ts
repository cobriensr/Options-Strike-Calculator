// @vitest-environment node

/**
 * REAL-SQL test of which iv_monitor reading the feature build takes as the
 * day's first. Two reads take it: `engineerMonitorFeatures` (`iv_open` and the
 * other iv columns) and `addVolSurfaceFeatures` (the three `iv_ts_*`). Both
 * must ignore a reading stamped before the cash open, 08:30 CT, and keep one
 * stamped exactly at it. The mocked tests of the two functions cannot see a
 * bound in the SQL, so they run here against pglite, on the tables of the real
 * migrations #25 and #32.
 *
 * The session's time zone is neither New York nor UTC, so a bound that leaned
 * on it would show. Every value is made up.
 */

import { PGlite } from '@electric-sql/pglite';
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

import { applyMigration, neonOverPglite } from './pglite-migrations';

const { mockCaptureException } = vi.hoisted(() => ({
  mockCaptureException: vi.fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: mockCaptureException,
    captureMessage: vi.fn(),
  },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { engineerMonitorFeatures } from '../_lib/build-features-monitor.js';
import { addVolSurfaceFeatures } from '../_lib/build-features-phase2.js';
import type { FeatureRow } from '../_lib/build-features-types.js';

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  await applyMigration(pg, 25);
  await applyMigration(pg, 32);
  await pg.query("SET TimeZone = 'Asia/Tokyo'");
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await pg.query('TRUNCATE iv_monitor, vol_term_structure');
});

// addVolSurfaceFeatures swallows a failed read: without this, a query that
// errored would look like a date with no reading.
afterEach(() => {
  expect(mockCaptureException).not.toHaveBeenCalled();
});

/** One made-up reading, stamped at a Central wall-clock time of `date`. */
async function addReading(
  date: string,
  timeCt: string,
  offset: string,
  volatility: number,
): Promise<void> {
  await pg.query(
    `INSERT INTO iv_monitor (date, timestamp, volatility, spx_price)
     VALUES ($1, $2, $3, 660)`,
    [date, `${date}T${timeCt}${offset}`, volatility],
  );
}

async function monitorFeatures(date: string): Promise<FeatureRow> {
  const features: FeatureRow = {};
  await expect(
    engineerMonitorFeatures(neonOverPglite(pg) as never, date, features),
  ).resolves.toEqual({ morningReadOk: true });
  return features;
}

/** The vol surface of `date`, against a 30-day point at 0.18. */
async function volSurfaceFeatures(date: string): Promise<FeatureRow> {
  await pg.query(
    `INSERT INTO vol_term_structure (date, days, volatility)
     VALUES ($1, 30, 0.18)`,
    [date],
  );
  const features: FeatureRow = {};
  await addVolSurfaceFeatures(neonOverPglite(pg) as never, date, features);
  return features;
}

const ivKeys = (features: FeatureRow): string[] =>
  Object.keys(features).filter((k) => k.startsWith('iv_'));

describe.each([
  { season: 'a summer date', date: '2026-04-14', offset: '-05:00' },
  { season: 'a winter date', date: '2026-02-17', offset: '-06:00' },
])('the first iv_monitor reading of $season', ({ date, offset }) => {
  const add = (timeCt: string, volatility: number) =>
    addReading(date, timeCt, offset, volatility);

  describe('engineerMonitorFeatures', () => {
    it('takes the 08:30 CT reading, not the 08:25 CT one', async () => {
      await add('08:25:00', 0.31);
      await add('08:30:00', 0.22);

      expect((await monitorFeatures(date)).iv_open).toBe(0.22);
    });

    it('gives no iv value when the only reading is before the open', async () => {
      await add('08:29:59', 0.31);

      expect(ivKeys(await monitorFeatures(date))).toEqual([]);
    });

    it('keeps a reading stamped exactly at the open', async () => {
      await add('08:30:00', 0.22);

      expect((await monitorFeatures(date)).iv_open).toBe(0.22);
    });

    it('leaves a pre-open reading out of the whole-day values too', async () => {
      // A full session, one reading a minute from 08:30 to 14:59 CT, all 0.2.
      await pg.query(
        `INSERT INTO iv_monitor (date, timestamp, volatility, spx_price)
         SELECT $1::date, $2::timestamptz + make_interval(mins => i), 0.2, 660
           FROM generate_series(0, 389) AS i`,
        [date, `${date}T08:30:00${offset}`],
      );
      await add('08:25:00', 0.9);

      const features = await monitorFeatures(date);

      expect(features.iv_max).toBe(0.2);
      expect(features.iv_range).toBe(0);
    });

    it('still takes a reading from after the close', async () => {
      await add('15:05:00', 0.22);

      expect((await monitorFeatures(date)).iv_open).toBe(0.22);
    });
  });

  describe('addVolSurfaceFeatures', () => {
    it('takes the 08:30 CT reading, not the 08:25 CT one', async () => {
      await add('08:25:00', 0.31);
      await add('08:30:00', 0.22);

      const features = await volSurfaceFeatures(date);

      expect(features.iv_ts_spread).toBe(0.04);
      expect(features.iv_ts_contango).toBe(false);
      expect(features.iv_ts_slope_0d_30d).toBe(0.2222);
    });

    it('gives no iv value when the only reading is before the open', async () => {
      await add('08:29:59', 0.31);

      expect(ivKeys(await volSurfaceFeatures(date))).toEqual([]);
    });

    it('keeps a reading stamped exactly at the open', async () => {
      await add('08:30:00', 0.22);

      expect((await volSurfaceFeatures(date)).iv_ts_spread).toBe(0.04);
    });

    it('still takes a reading from after the close', async () => {
      await add('15:05:00', 0.22);

      expect((await volSurfaceFeatures(date)).iv_ts_spread).toBe(0.04);
    });
  });
});
