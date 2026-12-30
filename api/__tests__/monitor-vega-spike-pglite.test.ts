// @vitest-environment node

/**
 * REAL-SQL test of which vega_flow_etf rows monitor-vega-spike judges.
 *
 * The table holds two series per ticker: all expiries (`expiry IS NULL`) and,
 * on an expiry day, 0DTE only (`expiry = date`, migration #129). The monitor
 * judges the all-expiries series alone. monitor-vega-spike.test.ts mocks the
 * sql tag, so only real SQL shows which rows reach detectSpike. The handler
 * runs here against pglite, on tables built by the real migrations #92 and
 * #129 (vega_flow_etf) and #93 (vega_spike_events).
 *
 * Only the DB handle, cronGuard (which supplies `today`) and the reporters are
 * replaced.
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

import { mockRequest, mockResponse } from './helpers';
import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
  today: '2026-10-12',
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(holder.pg),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: () => ({ today: holder.today, apiKey: '' }),
  withRetry: <T>(fn: () => T): T => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    metrics: { count: vi.fn() },
  },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));

import handler from '../cron/monitor-vega-spike.js';

const DAY = holder.today;

/*
 * Every flow value is made up. The all-expiries baseline is 40 minutes of
 * magnitudes 1,000 to 40,000 (signs alternating), and the spike after it is
 * -700,000. By hand, over those 40:
 *   prior max  = 40,000
 *   median     = (20,000 + 21,000) / 2 = 20,500
 *   deviations = 500, 1,500, ... 19,500, each twice
 *   MAD        = (9,500 + 10,500) / 2 = 10,000
 *   z score    = 700,000 / 10,000 = 70
 *   ratio      = 700,000 / 40,000 = 17.5
 */
const ALL_BASELINE = Array.from(
  { length: 40 },
  (_, i) => (i % 2 === 0 ? 1 : -1) * (i + 1) * 1_000,
);
const ALL_SPIKE = -700_000;

/** The 0DTE series over the same minutes: 10 to 400. */
const ZERO_DTE_BASELINE = Array.from({ length: 40 }, (_, i) => (i + 1) * 10);

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.pg = pg;
  for (const id of [92, 129, 93]) await applyMigration(pg, id);
  await pg.query(`SET TimeZone = 'UTC'`);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query('TRUNCATE vega_flow_etf, vega_spike_events RESTART IDENTITY');
});

/** One SPY bar, `minute` minutes after 13:30 UTC on DAY. */
async function addBar(
  minute: number,
  expiry: string | null,
  flow: number,
): Promise<void> {
  const timestamp = new Date(
    Date.parse(`${DAY}T13:30:00Z`) + minute * 60_000,
  ).toISOString();
  await pg.query(
    `INSERT INTO vega_flow_etf
       (ticker, date, timestamp, expiry, dir_vega_flow, otm_dir_vega_flow,
        total_vega_flow, otm_total_vega_flow, dir_delta_flow,
        otm_dir_delta_flow, total_delta_flow, otm_total_delta_flow,
        transactions, volume)
     VALUES ('SPY', $1, $2, $3, $4, 0, 0, 0, 0, 0, 0, 0, 1, 1)`,
    [DAY, timestamp, expiry, flow],
  );
}

/**
 * Both series, a row each per minute. The order the two rows of a minute go in
 * is the case's to choose: a query that reads both has no tie-break for them.
 */
async function addSession(
  allExpiries: number[],
  zeroDte: number[],
  insert: 'all-expiries first' | '0DTE first',
): Promise<void> {
  expect(zeroDte).toHaveLength(allExpiries.length);
  for (const [minute, flow] of allExpiries.entries()) {
    const pair: Array<[string | null, number]> = [
      [null, flow],
      [DAY, zeroDte[minute]!],
    ];
    if (insert === '0DTE first') pair.reverse();
    for (const [expiry, value] of pair) await addBar(minute, expiry, value);
  }
}

/** The stored events, numbers as numbers. */
async function events() {
  const { rows } = await pg.query(
    `SELECT ticker,
            to_char(date, 'YYYY-MM-DD') AS date,
            to_char(timestamp, 'HH24:MI') AS minute,
            dir_vega_flow::float8 AS dir_vega_flow,
            z_score::float8 AS z_score,
            vs_prior_max::float8 AS vs_prior_max,
            prior_max::float8 AS prior_max,
            baseline_mad::float8 AS baseline_mad,
            bars_elapsed
       FROM vega_spike_events ORDER BY ticker, timestamp`,
  );
  return rows;
}

/**
 * Run the monitor once. Both tickers must evaluate: a query that throws also
 * stores no event, and would pass a "no event" case.
 */
async function run(spyFired: boolean): Promise<void> {
  const res = mockResponse();
  await handler(mockRequest({ method: 'GET' }), res);
  expect(res._status).toBe(200);
  expect(res._json).toMatchObject({
    status: 'ok',
    tickers: { SPY: { fired: spyFired }, QQQ: { fired: false } },
  });
}

describe('monitor-vega-spike on real SQL: the all-expiries series only', () => {
  it('stores a spike with the numbers of the all-expiries rows alone', async () => {
    await addSession(
      [...ALL_BASELINE, ALL_SPIKE],
      [...ZERO_DTE_BASELINE, -5_000],
      'all-expiries first',
    );

    await run(true);

    expect(await events()).toEqual([
      {
        ticker: 'SPY',
        date: DAY,
        minute: '14:10',
        dir_vega_flow: -700_000,
        z_score: 70,
        vs_prior_max: 17.5,
        prior_max: 40_000,
        baseline_mad: 10_000,
        bars_elapsed: 40,
      },
    ]);
  });

  it('counts minutes, not rows, at the elapsed gate', async () => {
    // 29 baseline minutes and the spike: one short of the gate. 60 rows.
    await addSession(
      [...ALL_BASELINE.slice(0, 29), ALL_SPIKE],
      ZERO_DTE_BASELINE.slice(0, 30),
      '0DTE first',
    );

    await run(false);

    expect(await events()).toEqual([]);
  });

  it('stores nothing for a jump that only the 0DTE series has', async () => {
    await addSession(
      [...ALL_BASELINE, 25_000],
      [...ZERO_DTE_BASELINE, 700_000],
      'all-expiries first',
    );

    await run(false);

    expect(await events()).toEqual([]);
  });

  it('stores a spike whose minute also holds a small 0DTE row', async () => {
    await addSession(
      [...ALL_BASELINE, ALL_SPIKE],
      [...ZERO_DTE_BASELINE, 300],
      'all-expiries first',
    );

    await run(true);

    expect(await events()).toEqual([
      expect.objectContaining({ minute: '14:10', dir_vega_flow: -700_000 }),
    ]);
  });

  it('stores nothing, and stays ok, when only 0DTE rows are stored', async () => {
    // A series that passes every gate, all of it 0DTE.
    for (const [minute, flow] of [...ALL_BASELINE, ALL_SPIKE].entries()) {
      await addBar(minute, DAY, flow);
    }

    await run(false);

    expect(await events()).toEqual([]);
  });
});
