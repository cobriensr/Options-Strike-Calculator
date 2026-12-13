// @vitest-environment node

/**
 * REAL-SQL test for the ETF tide delta (`computeEtfTideDivergence`). The query
 * runs in pglite (Postgres in WASM) against a `flow_data` built from the real
 * migration (#4). The mocked tests in uw-deltas.test.ts return `first_flow` and
 * `last_flow` after the SQL has done its arithmetic, so none of them can see
 * the formula.
 *
 * The defect (found 2026-12-12): the query summed NCP and NPP. In this repo both
 * are ask-side minus bid-side premium, so put buying (NPP rising) is bearish and
 * the bullish reading is NCP minus NPP. Under the sum, heavy put buying pushed
 * the SPY and QQQ deltas up and classified as ALIGNED_RISK_ON, which the analyze
 * prompt counts toward "3-of-4 agreement = HIGH CONVICTION".
 *
 * The session runs in America/Chicago, not Neon's UTC: nothing here may depend
 * on the session time zone.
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

let pg: PGlite;

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(pg),
}));
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
}));

import { computeEtfTideDivergence } from '../_lib/uw-deltas.js';

beforeAll(async () => {
  pg = new PGlite();
  await pg.query("SET TIME ZONE 'America/Chicago'");
  await applyMigration(pg, 4);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec('DELETE FROM flow_data');
});

const M = 1_000_000;

// 2026-10-29 is CDT: the 08:30 CT cash open is 13:30Z, and `NOW` is 14:00 CT.
const ET_DATE = '2026-10-29';
const OPEN = '2026-10-29T13:30:00Z';
const LATER = '2026-10-29T15:00:00Z';
const NOW = new Date('2026-10-29T19:00:00Z');

/** One 5-minute candle: cumulative NCP and NPP for the ETF's holdings. */
type Reading = readonly [ts: string, ncp: number | null, npp: number | null];

async function seed(
  source: 'spy_etf_tide' | 'qqq_etf_tide',
  readings: Reading[],
): Promise<void> {
  for (const [ts, ncp, npp] of readings) {
    await pg.query(
      `INSERT INTO flow_data (date, timestamp, source, ncp, npp)
       VALUES ($1::date, $2::timestamptz, $3, $4, $5)`,
      [ET_DATE, ts, source, ncp, npp],
    );
  }
}

/** The same two readings on both ETFs. */
async function seedBoth(readings: Reading[]): Promise<void> {
  await seed('spy_etf_tide', readings);
  await seed('qqq_etf_tide', readings);
}

describe('computeEtfTideDivergence (real SQL)', () => {
  it('puts bought: NPP up $100M with NCP flat reads both deltas as -$100M and risk-off (the sum read risk-on)', async () => {
    await seedBoth([
      [OPEN, 200 * M, 50 * M],
      [LATER, 200 * M, 150 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: -100 * M,
      qqqDelta: -100 * M,
      classification: 'ALIGNED_RISK_OFF',
    });
  });

  it('calls bought: NCP up $100M with NPP flat reads both deltas as +$100M and risk-on', async () => {
    await seedBoth([
      [OPEN, 200 * M, 50 * M],
      [LATER, 300 * M, 50 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: 100 * M,
      qqqDelta: 100 * M,
      classification: 'ALIGNED_RISK_ON',
    });
  });

  it('calls and puts both bought by $100M: the deltas are 0 and the tape is MIXED (the sum read risk-on)', async () => {
    await seedBoth([
      [OPEN, 200 * M, 50 * M],
      [LATER, 300 * M, 150 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: 0,
      qqqDelta: 0,
      classification: 'MIXED',
    });
  });

  it('SPY and QQQ read independently: calls bought on SPY and puts bought on QQQ is SPY_LEADING_BULL', async () => {
    await seed('spy_etf_tide', [
      [OPEN, 200 * M, 50 * M],
      [LATER, 300 * M, 50 * M],
    ]);
    await seed('qqq_etf_tide', [
      [OPEN, 200 * M, 50 * M],
      [LATER, 200 * M, 150 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: 100 * M,
      qqqDelta: -100 * M,
      classification: 'SPY_LEADING_BULL',
    });
  });

  it('a null NPP counts as 0, so the row still reads and the sign still holds', async () => {
    // SPY opens with no NPP on the candle (read as 0) and then $100M of puts are
    // bought. A null that propagated would leave SPY without a first reading
    // and the whole result null.
    await seed('spy_etf_tide', [
      [OPEN, 100 * M, null],
      [LATER, 100 * M, 100 * M],
    ]);
    await seed('qqq_etf_tide', [
      [OPEN, 200 * M, 50 * M],
      [LATER, 200 * M, 150 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: -100 * M,
      qqqDelta: -100 * M,
      classification: 'ALIGNED_RISK_OFF',
    });
  });

  it('a null NCP counts as 0, so the row still reads and the sign still holds', async () => {
    await seed('spy_etf_tide', [
      [OPEN, 200 * M, 50 * M],
      [LATER, 200 * M, 150 * M],
    ]);
    await seed('qqq_etf_tide', [
      [OPEN, null, 50 * M],
      [LATER, null, 150 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: -100 * M,
      qqqDelta: -100 * M,
      classification: 'ALIGNED_RISK_OFF',
    });
  });

  it('a candle before the 08:30 CT open stays out, and one at the open is the first reading', async () => {
    // The 07:30 CT candle holds 0. Were it the first reading, the delta would
    // be +$600M instead of the +$100M since the open.
    await seedBoth([
      ['2026-10-29T12:30:00Z', 0, 0],
      [OPEN, 500 * M, 0],
      [LATER, 600 * M, 0],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: 100 * M,
      qqqDelta: 100 * M,
      classification: 'ALIGNED_RISK_ON',
    });
  });

  it('is null when an ETF has only pre-open candles', async () => {
    await seed('spy_etf_tide', [
      [OPEN, 200 * M, 50 * M],
      [LATER, 300 * M, 50 * M],
    ]);
    await seed('qqq_etf_tide', [['2026-10-29T13:25:00Z', 200 * M, 50 * M]]);

    expect(await computeEtfTideDivergence(NOW)).toBeNull();
  });

  it('a candle after `now` stays out of the last reading', async () => {
    await seedBoth([
      [OPEN, 200 * M, 50 * M],
      [LATER, 300 * M, 50 * M],
      ['2026-10-29T19:00:01Z', 900 * M, 50 * M],
    ]);

    expect(await computeEtfTideDivergence(NOW)).toEqual({
      spyDelta: 100 * M,
      qqqDelta: 100 * M,
      classification: 'ALIGNED_RISK_ON',
    });
  });
});
