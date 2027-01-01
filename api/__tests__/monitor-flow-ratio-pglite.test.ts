// @vitest-environment node

/**
 * REAL-SQL test of how old a reading monitor-flow-ratio will compare with.
 *
 * The ratio_roc text says "in ~1min" and the ratio_surge text says "in 5min",
 * so each query has to bound its comparison reading on both sides: after a gap
 * in the readings there is nothing to compare with, and no alert.
 * monitor-flow-ratio.test.ts mocks the sql tag, so only real SQL shows which
 * reading the two queries take. The handler runs here against pglite, on the
 * tables of the real migration #25, and writes its alerts through the real
 * alerts.ts.
 *
 * The clock is the real one: a stored reading is placed a number of seconds
 * before NOW(). Its age only grows while a case runs, so a case that must stay
 * below a bound sits at least 20 s under it, more than the 15 s a test may
 * take.
 *
 * Only the DB handle, the cron helpers (which supply `today` and the UW tick)
 * and the reporters are replaced. Every flow value is made up.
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
  today: '2026-03-24',
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(holder.pg),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

// The run's own reading: |NPP| $100M over |NCP| $20M, a ratio of 5.0.
vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: () => ({ today: holder.today, apiKey: '' }),
  cronJitter: () => Promise.resolve(),
  uwFetch: () =>
    Promise.resolve([
      {
        timestamp: '2026-03-24T16:00:00Z',
        net_call_premium: '20000000',
        net_put_premium: '-100000000',
        underlying_price: '6600',
      },
    ]),
  withRetry: <T>(fn: () => T): T => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));

import handler from '../cron/monitor-flow-ratio.js';
import { reportCronRun } from '../_lib/axiom.js';

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.pg = pg;
  await applyMigration(pg, 25);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await pg.query('TRUNCATE flow_ratio_monitor, market_alerts RESTART IDENTITY');
});

/**
 * Store a reading `secondsAgo` old, in $ millions of premium. `ncp` 0 stands
 * for a reading with no ratio (too little call premium).
 */
async function addReading(
  secondsAgo: number,
  { npp = 20, ncp = 20 }: { npp?: number; ncp?: number } = {},
): Promise<void> {
  await pg.query(
    `INSERT INTO flow_ratio_monitor
       (date, timestamp, abs_npp, abs_ncp, ratio, spx_price)
     VALUES ($1::date, NOW() - make_interval(secs => $2), $3, $4, $5, 6600)`,
    [
      holder.today,
      secondsAgo,
      npp * 1e6,
      ncp * 1e6,
      ncp === 0 ? null : npp / ncp,
    ],
  );
}

/**
 * Run the cron once. Every run must succeed and store its reading, whatever
 * it finds to compare with. Returns the alerts it wrote, by type.
 */
async function run(): Promise<{ type: string; title: string }[]> {
  const res = mockResponse();
  await handler(mockRequest({ method: 'GET' }), res);

  expect(res._status).toBe(200);
  expect(reportCronRun).toHaveBeenCalledWith(
    'monitor-flow-ratio',
    expect.objectContaining({ status: 'ok' }),
  );
  const newest = await pg.query(
    `SELECT ratio::float8 AS ratio FROM flow_ratio_monitor
      ORDER BY timestamp DESC LIMIT 1`,
  );
  expect(newest.rows).toEqual([{ ratio: 5 }]);

  const alerts = await pg.query<{ type: string; title: string }>(
    'SELECT type, title FROM market_alerts ORDER BY type',
  );
  return alerts.rows;
}

const types = (alerts: { type: string }[]) => alerts.map((a) => a.type);

describe('monitor-flow-ratio on real SQL: the age of the comparison reading', () => {
  // One stored reading, ratio 1.0, which crosses both detectors' thresholds
  // against the run's 5.0. ratio_roc takes a reading 30 to 90 s old,
  // ratio_surge one 5 to 6.5 min old.
  it.each([
    { secondsAgo: 10, fired: [] },
    { secondsAgo: 35, fired: ['ratio_roc'] },
    { secondsAgo: 60, fired: ['ratio_roc'] },
    { secondsAgo: 70, fired: ['ratio_roc'] },
    { secondsAgo: 110, fired: [] },
    { secondsAgo: 270, fired: [] },
    { secondsAgo: 305, fired: ['ratio_surge'] },
    { secondsAgo: 365, fired: ['ratio_surge'] },
    { secondsAgo: 405, fired: [] },
    { secondsAgo: 1800, fired: [] },
  ])(
    'with one reading $secondsAgo s old, fires $fired',
    async ({ secondsAgo, fired }) => {
      await addReading(secondsAgo);

      expect(types(await run())).toEqual(fired);
    },
  );
});

describe('monitor-flow-ratio on real SQL: a gap stops one detector only', () => {
  it('fires ratio_roc when the only older reading is from before a gap', async () => {
    await addReading(60);
    await addReading(1800);

    expect(types(await run())).toEqual(['ratio_roc']);
  });

  it('fires ratio_surge when the last minutes of readings are missing', async () => {
    await addReading(120);
    await addReading(330);

    expect(types(await run())).toEqual(['ratio_surge']);
  });
});

describe('monitor-flow-ratio on real SQL: which reading inside the range', () => {
  it.each([
    { older: 370, where: 'also inside the range' },
    { older: 600, where: 'beyond it' },
  ])(
    'ratio_surge compares with the newest, the older one $where',
    async ({ older }) => {
      await addReading(310, { npp: 40 }); // ratio 2.0
      await addReading(older); // ratio 1.0, which would cross too

      expect(await run()).toEqual([
        { type: 'ratio_surge', title: 'BEARISH Ratio Surge: 2.00 -> 5.00' },
      ]);
    },
  );

  it('ratio_roc compares with the newest inside the range', async () => {
    await addReading(40, { npp: 40 }); // ratio 2.0
    await addReading(65); // ratio 1.0, which would cross too

    expect(await run()).toEqual([
      {
        type: 'ratio_roc',
        title: 'EARLY BEARISH: Ratio accelerating 2.00 -> 5.00',
      },
    ]);
  });

  // The title names the ratio compared with: a reading with no ratio, read as
  // 0.00, would fire the same type of alert.
  it.each([
    {
      type: 'ratio_roc',
      empty: 40,
      next: 65,
      title: 'EARLY BEARISH: Ratio accelerating 1.00 -> 5.00',
    },
    {
      type: 'ratio_surge',
      empty: 310,
      next: 350,
      title: 'BEARISH Ratio Surge: 1.00 -> 5.00',
    },
  ])(
    '$type passes over a reading with no ratio',
    async ({ type, empty, next, title }) => {
      await addReading(empty, { ncp: 0 });
      await addReading(next);

      expect(await run()).toEqual([{ type, title }]);
    },
  );
});
