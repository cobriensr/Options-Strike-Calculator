// @vitest-environment node

/**
 * REAL-SQL test of which vega_flow_etf rows monitor-vega-spike judges and what
 * it stores.
 *
 * The table holds two series per ticker: all expiries (`expiry IS NULL`) and,
 * on an expiry day, 0DTE only (`expiry = date`, migration #129). The monitor
 * judges the finished regular-session minutes of the all-expiries series.
 * monitor-vega-spike.test.ts mocks the sql tag, so only real SQL shows which
 * rows reach the rule and which events the confluence UPDATE marks. The handler
 * runs here against pglite, on tables built by the real migrations #92 and
 * #129 (vega_flow_etf) and #93 (vega_spike_events).
 *
 * Only the DB handle, cronGuard (which supplies `today`) and the reporters are
 * replaced. Every flow value is made up, and every time is Central (CT).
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
  /** A statement this answers true for is rejected instead of run. */
  rejects: null as ((text: string) => boolean) | null,
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => {
    const sql = neonOverPglite(holder.pg);
    return (strings: TemplateStringsArray, ...params: unknown[]) =>
      holder.rejects?.(strings.join('?'))
        ? Promise.reject(new Error('statement rejected'))
        : sql(strings, ...params);
  },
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
import { Sentry } from '../_lib/sentry.js';

/** A full session in summer time: the close is 15:00 CT. */
const DAY = '2026-10-12';
/** Black Friday, in winter time: the close is 12:00 CT. */
const HALF_DAY = '2026-11-27';
/** Christmas, a market holiday. */
const HOLIDAY = '2026-12-25';
const CT_OFFSET: Record<string, string> = {
  [DAY]: '-05:00',
  [HALF_DAY]: '-06:00',
  [HOLIDAY]: '-06:00',
};

/** Quiet minutes: magnitudes 1,000 to 40,000, signs alternating. */
function quiet(count: number): number[] {
  return Array.from(
    { length: count },
    (_, i) => (i % 2 === 0 ? 1 : -1) * ((i % 40) + 1) * 1_000,
  );
}

/*
 * The spike used throughout. By hand, over the 40 quiet minutes before it:
 *   prior max  = 40,000
 *   median     = (20,000 + 21,000) / 2 = 20,500
 *   deviations = 500, 1,500, ... 19,500, each twice
 *   MAD        = (9,500 + 10,500) / 2 = 10,000
 *   z score    = 700,000 / 10,000 = 70
 *   ratio      = 700,000 / 40,000 = 17.5
 */
const SPIKE = -700_000;
const ALL_BASELINE = quiet(40);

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
  vi.clearAllMocks();
  holder.today = DAY;
  holder.rejects = null;
  await pg.query('TRUNCATE vega_flow_etf, vega_spike_events RESTART IDENTITY');
});

/** The instant of a CT wall-clock time ('HH:MM') on the test's date. */
function at(clock: string): string {
  return new Date(
    `${holder.today}T${clock}:00${CT_OFFSET[holder.today]}`,
  ).toISOString();
}

/** One row per minute from `from` (CT), SPY all-expiries unless told. */
async function addBars(
  flows: number[],
  from: string,
  {
    ticker = 'SPY',
    expiry = null,
  }: { ticker?: string; expiry?: string | null } = {},
): Promise<void> {
  const start = Date.parse(at(from));
  const timestamps = flows.map((_, i) =>
    new Date(start + i * 60_000).toISOString(),
  );
  await pg.query(
    `INSERT INTO vega_flow_etf
       (ticker, date, timestamp, expiry, dir_vega_flow, otm_dir_vega_flow,
        total_vega_flow, otm_total_vega_flow, dir_delta_flow,
        otm_dir_delta_flow, total_delta_flow, otm_total_delta_flow,
        transactions, volume)
     SELECT $1, $2::date, t.ts, $3::date, t.flow, 0, 0, 0, 0, 0, 0, 0, 1, 1
       FROM unnest($4::timestamptz[], $5::numeric[]) AS t(ts, flow)`,
    [ticker, holder.today, expiry, timestamps, flows],
  );
}

/** Rewrite one stored SPY minute, as a later fetch does. */
async function setFlow(clock: string, flow: number): Promise<void> {
  await pg.query(
    `UPDATE vega_flow_etf SET dir_vega_flow = $1
      WHERE ticker = 'SPY' AND expiry IS NULL AND timestamp = $2`,
    [flow, at(clock)],
  );
}

/** The stored events, numbers as numbers, the minute in CT. */
async function events() {
  const { rows } = await pg.query(
    `SELECT ticker,
            to_char(date, 'YYYY-MM-DD') AS date,
            to_char(timestamp AT TIME ZONE 'America/Chicago', 'HH24:MI') AS minute,
            dir_vega_flow::float8 AS dir_vega_flow,
            z_score::float8 AS z_score,
            vs_prior_max::float8 AS vs_prior_max,
            prior_max::float8 AS prior_max,
            baseline_mad::float8 AS baseline_mad,
            bars_elapsed,
            confluence
       FROM vega_spike_events ORDER BY ticker, timestamp`,
  );
  return rows;
}

/** Every column of every stored event. */
async function wholeRows() {
  const { rows } = await pg.query(
    'SELECT * FROM vega_spike_events ORDER BY id',
  );
  return rows;
}

interface TickerBody {
  fired: boolean;
  score: number | null;
  ratio: number | null;
  newRowId?: number;
  timestamp?: Date;
  error?: string;
}

interface RunBody {
  status: string;
  confluence: boolean;
  tickers: { SPY: TickerBody; QQQ: TickerBody };
}

async function invoke() {
  const res = mockResponse();
  await handler(mockRequest({ method: 'GET' }), res);
  return res;
}

/**
 * Run the monitor once. Both tickers must evaluate: a query that throws also
 * stores no event, and would pass a "no event" case.
 */
async function run(
  fired: { SPY?: boolean; QQQ?: boolean } = {},
): Promise<RunBody> {
  const res = await invoke();
  expect(res._status).toBe(200);
  expect(res._json).toMatchObject({
    status: 'ok',
    tickers: {
      SPY: { fired: fired.SPY ?? false },
      QQQ: { fired: fired.QQQ ?? false },
    },
  });
  return res._json as RunBody;
}

/** The `vega_spike.fired` counts sent for `ticker` ('BOTH' for a pair). */
function counts(ticker: string) {
  return vi
    .mocked(Sentry.metrics.count)
    .mock.calls.filter(
      (c) =>
        (c[2] as { attributes?: { ticker?: string } } | undefined)?.attributes
          ?.ticker === ticker,
    );
}

describe('monitor-vega-spike on real SQL: the all-expiries series only', () => {
  it('stores a spike with the numbers of the all-expiries rows alone', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '08:30');
    await addBars([...ZERO_DTE_BASELINE, -5_000, 10], '08:30', {
      expiry: DAY,
    });

    await run({ SPY: true });

    expect(await events()).toEqual([
      {
        ticker: 'SPY',
        date: DAY,
        minute: '09:10',
        dir_vega_flow: -700_000,
        z_score: 70,
        vs_prior_max: 17.5,
        prior_max: 40_000,
        baseline_mad: 10_000,
        bars_elapsed: 40,
        confluence: false,
      },
    ]);
  });

  it('counts minutes, not rows, at the elapsed gate', async () => {
    // 29 baseline minutes and the spike: one short of the gate. With the 29
    // 0DTE minutes of the baseline, 59 rows.
    await addBars([...ALL_BASELINE.slice(0, 29), SPIKE, 2_000], '08:30');
    await addBars(ZERO_DTE_BASELINE.slice(0, 29), '08:30', { expiry: DAY });

    await run();

    expect(await events()).toEqual([]);
  });

  // In the next two cases the 0DTE series runs one minute past the
  // all-expiries one, as when the all-expiries fetch fails for a run. The
  // table's latest row is then a 0DTE row, with no tie for it.
  it('stores nothing for a jump that only the 0DTE series has', async () => {
    await addBars([...ALL_BASELINE, 25_000, 400], '08:30');
    await addBars([...ZERO_DTE_BASELINE, 300, 700_000, 10], '08:30', {
      expiry: DAY,
    });

    await run();

    expect(await events()).toEqual([]);
  });

  it('stores a spike though a later, small 0DTE row is the latest', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '08:30');
    await addBars([...ZERO_DTE_BASELINE, 300, 300, 300], '08:30', {
      expiry: DAY,
    });

    await run({ SPY: true });

    expect(await events()).toEqual([
      expect.objectContaining({ minute: '09:10', dir_vega_flow: -700_000 }),
    ]);
  });

  it('stores nothing, and stays ok, when only 0DTE rows are stored', async () => {
    // A series that passes every gate, all of it 0DTE.
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '08:30', { expiry: DAY });

    await run();

    expect(await events()).toEqual([]);
  });
});

// The table in docs/superpowers/specs/2026-12-30-vega-spike-finished-minutes.md,
// "Phase 1", in its order and words. Its last row, findSpikes over a whole day,
// is in vega-spike.test.ts.
describe('monitor-vega-spike on real SQL: finished regular-session minutes', () => {
  it('The newest bar would pass all four gates: no row', async () => {
    await addBars([...ALL_BASELINE, SPIKE], '08:30');

    await run();

    expect(await events()).toEqual([]);
  });

  it('The same bar once a later minute exists: one row, with the finished value', async () => {
    // As first fetched, with the minute still running: part of what it ends
    // with, and already enough to pass all four gates.
    await addBars([...ALL_BASELINE, -500_000], '08:30');
    await run();
    expect(await events()).toEqual([]);

    // The next fetch rewrites that minute and adds the one after it.
    await setFlow('09:10', SPIKE);
    await addBars([2_000], '09:11');
    await run({ SPY: true });

    expect(await events()).toEqual([
      expect.objectContaining({ minute: '09:10', dir_vega_flow: -700_000 }),
    ]);
  });

  /** 115 near-empty minutes before the open, 06:35 to 08:29. */
  const PRE_MARKET = Array.from({ length: 115 }, () => 5);

  it('115 pre-market bars, then a spike at 08:45: no row', async () => {
    await addBars(PRE_MARKET, '06:35');
    await addBars([...quiet(15), SPIKE, 2_000], '08:30');

    await run();

    expect(await events()).toEqual([]);
  });

  it('115 pre-market bars, then a spike at 09:00: one row, 30 bars elapsed, the MAD of session bars only', async () => {
    await addBars(PRE_MARKET, '06:35');
    await addBars([...quiet(30), SPIKE, 2_000], '08:30');

    await run({ SPY: true });

    // Over the 30 session minutes, 1,000 to 30,000: median 15,500, MAD 7,500.
    expect(await events()).toEqual([
      expect.objectContaining({
        minute: '09:00',
        bars_elapsed: 30,
        prior_max: 30_000,
        baseline_mad: 7_500,
        z_score: expect.closeTo(700_000 / 7_500, 8),
        vs_prior_max: expect.closeTo(700_000 / 30_000, 8),
      }),
    ]);
  });

  it('Spike at 14:59, newest bar 15:00: one row', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '14:19');

    await run({ SPY: true });

    expect(await events()).toEqual([
      expect.objectContaining({ minute: '14:59' }),
    ]);
  });

  it('Spike at 15:00: no row', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '14:20');

    await run();

    expect(await events()).toEqual([]);
  });

  it('on a half day, spike at 11:59, newest bar 12:00: one row', async () => {
    holder.today = HALF_DAY;
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '11:19');

    await run({ SPY: true });

    expect(await events()).toEqual([
      expect.objectContaining({ date: HALF_DAY, minute: '11:59' }),
    ]);
  });

  it('on a half day, spike at 12:00: no row', async () => {
    holder.today = HALF_DAY;
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '11:20');

    await run();

    expect(await events()).toEqual([]);
  });

  it('Two runs missed, spike three minutes back: one row', async () => {
    await addBars([...ALL_BASELINE, SPIKE], '08:30');
    await run(); // the spike is the newest bar: not judged yet

    // The next two runs are missed while three more minutes arrive.
    await addBars([2_000, -2_000, 2_000], '09:11');
    await run({ SPY: true });

    expect(await events()).toEqual([
      expect.objectContaining({ minute: '09:10' }),
    ]);
  });

  it('spike five minutes back, the last the look-back reaches: one row', async () => {
    await addBars(
      [...ALL_BASELINE, SPIKE, 2_000, -2_000, 2_000, -2_000, 2_000],
      '08:30',
    );

    await run({ SPY: true });

    expect(await events()).toEqual([
      expect.objectContaining({ minute: '09:10' }),
    ]);
  });

  it('Spike six minutes back: no row', async () => {
    await addBars(
      [...ALL_BASELINE, SPIKE, 2_000, -2_000, 2_000, -2_000, 2_000, -2_000],
      '08:30',
    );

    await run();

    expect(await events()).toEqual([]);
  });

  it('A second run over the same minutes, with a revised value: still one row, the first values', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '08:30');
    await run({ SPY: true });
    const first = await wholeRows();
    expect(first).toHaveLength(1);

    await setFlow('09:10', -900_000);
    const body = await run();

    expect(await wholeRows()).toEqual(first);
    // A duplicate still reports its hit, on the values stored now.
    expect(body.tickers.SPY).toEqual({
      fired: false,
      score: 90,
      ratio: 22.5,
    });
    expect(counts('SPY')).toHaveLength(1); // from the first run alone
  });

  it.each([
    { qqq: '10:01', from: '09:21', flagged: true },
    { qqq: '10:02', from: '09:22', flagged: false },
  ])(
    'SPY at 10:00, QQQ at $qqq, inserted by different runs: confluence $flagged on both',
    async ({ qqq, from, flagged }) => {
      await addBars([...ALL_BASELINE, SPIKE, 2_000], '09:20');
      expect((await run({ SPY: true })).confluence).toBe(false);

      await addBars([...ALL_BASELINE, SPIKE, 2_000], from, { ticker: 'QQQ' });
      const body = await run({ QQQ: true });

      expect(body.confluence).toBe(flagged);
      expect(await events()).toEqual([
        expect.objectContaining({
          ticker: 'QQQ',
          minute: qqq,
          confluence: flagged,
        }),
        expect.objectContaining({
          ticker: 'SPY',
          minute: '10:00',
          confluence: flagged,
        }),
      ]);
      expect(counts('BOTH')).toHaveLength(flagged ? 1 : 0);
    },
  );

  it('Both rows stored, then the confluence UPDATE fails: that run is an error; the next one sets both, counted once', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '09:20');
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '09:21', { ticker: 'QQQ' });
    holder.rejects = (text) => text.includes('UPDATE vega_spike_events');

    const failed = await invoke();

    expect(failed._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'statement rejected' }),
    );
    expect(await events()).toEqual([
      expect.objectContaining({ ticker: 'QQQ', confluence: false }),
      expect.objectContaining({ ticker: 'SPY', confluence: false }),
    ]);

    holder.rejects = null;
    const body = await run(); // nothing new to insert

    expect(body.confluence).toBe(true);
    expect(await events()).toEqual([
      expect.objectContaining({ ticker: 'QQQ', confluence: true }),
      expect.objectContaining({ ticker: 'SPY', confluence: true }),
    ]);

    // Marked rows are left alone: a later run reports and counts nothing.
    expect((await run()).confluence).toBe(false);
    expect(counts('BOTH')).toHaveLength(1);
  });

  it("marks today's rows alone, not an unmarked pair of an earlier day", async () => {
    for (const ticker of ['SPY', 'QQQ']) {
      await pg.query(
        `INSERT INTO vega_spike_events
           (ticker, date, timestamp, dir_vega_flow, z_score, vs_prior_max,
            prior_max, baseline_mad, bars_elapsed)
         VALUES ($1, '2026-10-09', '2026-10-09T15:00:00Z', 1, 1, 1, 1, 1, 30)`,
        [ticker],
      );
    }

    expect((await run()).confluence).toBe(false);

    expect(await events()).toEqual([
      expect.objectContaining({ ticker: 'QQQ', confluence: false }),
      expect.objectContaining({ ticker: 'SPY', confluence: false }),
    ]);
  });

  it('marks a row whose only peer is already marked', async () => {
    for (const [ticker, clock, marked] of [
      ['QQQ', '10:00', true],
      ['SPY', '10:01', false],
    ] as const) {
      await pg.query(
        `INSERT INTO vega_spike_events
           (ticker, date, timestamp, dir_vega_flow, z_score, vs_prior_max,
            prior_max, baseline_mad, bars_elapsed, confluence)
         VALUES ($1, $2::date, $3, 1, 1, 1, 1, 1, 30, $4)`,
        [ticker, DAY, at(clock), marked],
      );
    }

    expect((await run()).confluence).toBe(true);

    expect(await events()).toEqual([
      expect.objectContaining({ ticker: 'QQQ', confluence: true }),
      expect.objectContaining({ ticker: 'SPY', confluence: true }),
    ]);
  });

  it('Only pre-market bars: no row, status ok', async () => {
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '06:35');

    await run();

    expect(await events()).toEqual([]);
  });

  it('No bars: no row, status ok', async () => {
    await run();

    expect(await events()).toEqual([]);
  });

  it('stores nothing on a market holiday reached with ?force=1', async () => {
    holder.today = HOLIDAY;
    await addBars([...ALL_BASELINE, SPIKE, 2_000], '08:30');

    await run();

    expect(await events()).toEqual([]);
  });

  describe('two hits for one ticker in one run', () => {
    // A spike at 10:00, then one over twice its size at 10:02.
    async function addTwoSpikes(): Promise<void> {
      await addBars(
        [...ALL_BASELINE, SPIKE, 2_000, -1_500_000, 2_000],
        '09:20',
      );
    }

    it('stores both oldest first, counts both and answers with the newer', async () => {
      await addTwoSpikes();

      const body = await run({ SPY: true });

      expect(await events()).toEqual([
        expect.objectContaining({ minute: '10:00' }),
        expect.objectContaining({
          minute: '10:02',
          dir_vega_flow: -1_500_000,
        }),
      ]);
      const [older, newer] = await wholeRows(); // by id: the insert order
      expect(older).toMatchObject({ timestamp: new Date(at('10:00')) });
      expect(newer).toMatchObject({ timestamp: new Date(at('10:02')) });
      expect(body.tickers.SPY).toMatchObject({
        newRowId: Number((newer as { id: number }).id),
        ratio: 1_500_000 / 700_000,
      });
      expect(new Date(body.tickers.SPY.timestamp!).toISOString()).toBe(
        at('10:02'),
      );
      expect(counts('SPY')).toHaveLength(2);

      // Both stored: the next run reports the newer hit and nothing as new.
      expect((await run()).tickers.SPY).toEqual({
        fired: false,
        score: body.tickers.SPY.score,
        ratio: 1_500_000 / 700_000,
      });
    });

    it('fails the ticker when the second INSERT rejects, and the next run stores it', async () => {
      await addTwoSpikes();
      let inserts = 0;
      holder.rejects = (text) =>
        text.includes('INSERT INTO vega_spike_events') && ++inserts === 2;

      const failed = await invoke();

      expect(failed._status).toBe(200);
      expect(failed._json).toMatchObject({
        status: 'partial',
        tickers: {
          SPY: { fired: false, error: 'statement rejected' },
          QQQ: { fired: false },
        },
      });
      expect(await events()).toEqual([
        expect.objectContaining({ minute: '10:00' }),
      ]);
      expect(counts('SPY')).toHaveLength(1);

      holder.rejects = null;
      await run({ SPY: true });

      expect(await events()).toEqual([
        expect.objectContaining({ minute: '10:00' }),
        expect.objectContaining({ minute: '10:02' }),
      ]);
      expect(counts('SPY')).toHaveLength(2);
    });
  });
});
