// @vitest-environment node

/**
 * The live index-candle cron's prior-session ratio over REAL SQL: the
 * handler's stored-rows read, its prior-session read (a join of
 * index_candles_1m to etf_candles_1m) and its fenced writes run unchanged
 * against pglite (real Postgres in WASM), on the tables as the real migrations
 * build them (#52, #54, #112-#114, #123, #216 and #94). Only Schwab, UW, the
 * alerts, the logger, Sentry and Axiom are mocked, at their modules. The
 * session time zone is not New York's.
 *
 * The mocked-database cron test (fetch-spx-candles-1m.test.ts) can only match
 * the read's SQL text. Here the stored rows decide which pairs the read
 * returns: it takes Schwab's regular minutes of earlier days only, the latest
 * 30, each joined to its own ETF's bar of the same start. The 2026-12-09
 * outage, replayed on 12-10: Schwab and /quotes down at the open.
 *
 * Spec: docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md,
 * section 3.
 */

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
import { PGlite } from '@electric-sql/pglite';

import { cronHealthEvent, mockRequest, mockResponse } from './helpers';
import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({ sql: null as unknown }));

vi.mock('../_lib/db.js', () => ({
  getDb: () => holder.sql,
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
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

const { mockUwFetch, mockSchwabFetch, mockCronGuard, mockWait, mockAlert } =
  vi.hoisted(() => ({
    mockUwFetch: vi.fn(),
    mockSchwabFetch: vi.fn(),
    mockCronGuard: vi.fn(),
    mockWait: vi.fn(),
    mockAlert: vi.fn(),
  }));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: mockUwFetch,
  schwabFetch: mockSchwabFetch,
  cronGuard: mockCronGuard,
  checkDataQuality: vi.fn(),
  withRetry: (fn: () => unknown) => fn(),
}));

vi.mock('../_lib/minute-boundary.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/minute-boundary.js')>();
  return { ...actual, waitForMinuteBoundary: mockWait };
});

vi.mock('../_lib/index-candle-alerts.js', () => ({
  alertOncePerSession: mockAlert,
}));

import handler from '../cron/fetch-spx-candles-1m.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';

// Thursday 2026-12-10, EST: the session opens 14:30Z. The run's clock is
// 09:45:03 ET, so minutes 0-14 have closed.
const TODAY = '2026-12-10';
const PRIOR = '2026-12-09';
const EARLIER = '2026-12-08';
// The read's window starts 14 days before today: 11-26 is in it, 11-25 is not.
const DAYS_AGO_14 = '2026-11-26';
const DAYS_AGO_15 = '2026-11-25';
const TOO_FEW_PAIRS =
  'fetch-spx-candles-1m: too few prior-session pairs for a ratio';
const MIN = 60_000;
const CLOCK = 15;
const SESSION_MINUTES = 390;

type Stored = 'SPX' | 'NDX';
type Etf = 'SPY' | 'QQQ';
const ETF_OF = { SPX: 'SPY', NDX: 'QQQ' } as const;
const RATIO = { SPX: 11, NDX: 55 } as const;

/** Start (epoch ms) and ISO of regular minute `i` of `day` (EST: 14:30Z). */
const at = (day: string, i: number): number =>
  Date.parse(`${day}T14:30:00.000Z`) + i * MIN;
const iso = (day: string, i: number): string =>
  new Date(at(day, i)).toISOString();

/** The ETF's close for minute `i`; it steps by 0.25, so products are exact. */
const etfClose = (ticker: Etf, i: number): number =>
  (ticker === 'SPY' ? 500 : 400) + i * 0.25;

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 123, 216, 94]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'America/Los_Angeles'`);
  holder.sql = neonOverPglite(pg);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions, etf_candles_1m RESTART IDENTITY',
  );
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at(TODAY, CLOCK) + 3_000));
  mockCronGuard.mockReturnValue({ apiKey: 'uwkey', today: TODAY });
  mockWait.mockResolvedValue(14_000);
  mockAlert.mockResolvedValue('sent');

  // Schwab is down whole: /pricehistory and /quotes both answer 403.
  mockSchwabFetch.mockResolvedValue({
    ok: false,
    status: 403,
    error: '[SCHWAB_API_403] Schwab failure',
    code: 'SCHWAB_API_403',
  });
  // UW answers the day so far, newest first, as it does.
  mockUwFetch.mockImplementation((_key: string, path: string) => {
    const ticker = /\/stock\/([A-Z]+)\//.exec(path)![1] as Etf;
    const out = [];
    for (let i = CLOCK; i >= 0; i--) {
      const close = etfClose(ticker, i);
      out.push({
        open: close.toFixed(2),
        high: close.toFixed(2),
        low: close.toFixed(2),
        close: close.toFixed(2),
        volume: 1000 + i,
        total_volume: 9_000_000,
        start_time: iso(TODAY, i),
        end_time: iso(TODAY, i + 1),
        market_time: 'r',
      });
    }
    return Promise.resolve(out);
  });
  process.env.CRON_SECRET = 'test-secret';
});

afterEach(() => {
  vi.useRealTimers();
});

interface IndexSeed {
  symbol: Stored;
  day: string;
  i: number;
  /** The index close is the ETF's close at minute `i` times this. */
  ratio: number;
  source: string | null;
  marketTime?: 'r' | 'pr' | 'po';
}

/** Insert index_candles_1m rows; the ETF side is `seedEtf`'s. */
async function seedIndex(rows: readonly IndexSeed[]): Promise<void> {
  const close = (r: IndexSeed): number =>
    etfClose(ETF_OF[r.symbol], r.i) * r.ratio;
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time, source)
     SELECT s, d, t, c, c, c, c, 100, m, src
     FROM unnest($1::text[], $2::date[], $3::timestamptz[], $4::numeric[],
                 $5::text[], $6::text[]) AS u(s, d, t, c, m, src)`,
    [
      rows.map((r) => r.symbol),
      rows.map((r) => r.day),
      rows.map((r) => iso(r.day, r.i)),
      rows.map(close),
      rows.map((r) => r.marketTime ?? 'r'),
      rows.map((r) => r.source),
    ],
  );
}

/** etf_candles_1m for both tickers over `days`, minutes `from`..`to` of each. */
async function seedEtf(
  days: readonly string[],
  from: number,
  to: number,
): Promise<void> {
  const rows = (['SPY', 'QQQ'] as const).flatMap((ticker) =>
    days.flatMap((day) =>
      Array.from({ length: to - from + 1 }, (_, k) => ({
        ticker,
        day,
        i: from + k,
      })),
    ),
  );
  await pg.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
     SELECT tk, t, c, c, c, c, 1000
     FROM unnest($1::text[], $2::timestamptz[], $3::numeric[]) AS u(tk, t, c)`,
    [
      rows.map((r) => r.ticker),
      rows.map((r) => iso(r.day, r.i)),
      rows.map((r) => etfClose(r.ticker, r.i)),
    ],
  );
}

/** A symbol's minutes `from`..`to` of `day`, one seed each. */
const span = (
  symbol: Stored,
  day: string,
  from: number,
  to: number,
  ratio: number,
  source: string | null,
  marketTime?: IndexSeed['marketTime'],
): IndexSeed[] =>
  Array.from({ length: to - from + 1 }, (_, k) => ({
    symbol,
    day,
    i: from + k,
    ratio,
    source,
    marketTime,
  }));

/** The `etf_live` rows the run stored for `symbol` today, oldest first. */
async function fallbackRows(symbol: Stored) {
  const { rows } = await pg.query<{ timestamp: string; close: string }>(
    `SELECT timestamp, close FROM index_candles_1m
     WHERE symbol = $1 AND date = $2 AND source = 'etf_live'
     ORDER BY timestamp`,
    [symbol, TODAY],
  );
  return rows.map((r) => ({
    ts: new Date(r.timestamp).getTime(),
    close: Number(r.close),
  }));
}

async function run() {
  const res = mockResponse();
  await handler(
    mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    }),
    res,
  );
  return { res, body: res._json as Record<string, any> };
}

describe('fetch-spx-candles-1m prior-session ratio (real SQL)', () => {
  it('seeds each symbol from its own latest 30 Schwab minutes of the earlier days', async () => {
    // The pairs to use are the latest 30 regular Schwab minutes of the earlier
    // days: 12-09 minutes 270-299, ratio 11 / 55. Each other row is one a
    // read missing one of its rules would take, 30 of them to a kind so that
    // kind alone would be the whole latest 30 and move the median:
    //   - 12-09 minutes 300-329, source etf_live (ratio 99);
    //   - 12-09 minutes 330-359, no source (a row from before migration #216,
    //     ratio 98);
    //   - 12-09 minutes 390-419, source schwab but post-market (ratio 97);
    //   - 12-08 minutes 350-389, Schwab's, older than the 30 (ratio 5): the
    //     latest 30 are a descending read's, so an ascending one takes these.
    for (const symbol of ['SPX', 'NDX'] as const) {
      await seedIndex([
        ...span(symbol, EARLIER, 350, 389, 5, 'schwab'),
        ...span(symbol, PRIOR, 270, 299, RATIO[symbol], 'schwab'),
        ...span(symbol, PRIOR, 300, 329, 99, 'etf_live'),
        ...span(symbol, PRIOR, 330, 359, 98, null),
        ...span(symbol, PRIOR, 390, 419, 97, 'schwab', 'po'),
      ]);
    }
    await seedEtf([EARLIER, PRIOR], 0, 419);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      spx: { ratio: 'prior_session', fallbackWritten: CLOCK },
      ndx: { ratio: 'prior_session', fallbackWritten: CLOCK },
    });
    for (const symbol of ['SPX', 'NDX'] as const) {
      const rows = await fallbackRows(symbol);
      expect(rows).toHaveLength(CLOCK);
      rows.forEach((row, i) => {
        expect(row.ts).toBe(at(TODAY, i));
        expect(row.close).toBeCloseTo(
          etfClose(ETF_OF[symbol], i) * RATIO[symbol],
          9,
        );
      });
    }
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("does not count today's own Schwab rows as the prior session", async () => {
    // 4 stored Schwab minutes today (no reference: it needs 5) at ratio 3, and
    // 4 prior-session pairs: 4 pairs are under the minimum. A read that took
    // today's rows too would see 8 and seed from them.
    await seedIndex([
      ...span('SPX', TODAY, 0, 3, 3, 'schwab'),
      ...span('SPX', PRIOR, 376, 379, RATIO.SPX, 'schwab'),
    ]);
    await seedEtf([TODAY, PRIOR], 0, SESSION_MINUTES - 1);

    const { body } = await run();

    expect(body).toMatchObject({
      spx: { ratio: null, fallbackWritten: 0 },
    });
    expect(await fallbackRows('SPX')).toEqual([]);
    // No cron warning: the run stores nothing, so its 500 brings only
    // withCronCheckin's cron_health event.
    expect(vi.mocked(Sentry.captureMessage).mock.calls).toEqual([
      [
        'Cron fetch-spx-candles-1m responded 500',
        cronHealthEvent('fetch-spx-candles-1m', 'cron-status-error'),
      ],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      { symbol: 'SPX', pairs: 4, min: 5 },
      TOO_FEW_PAIRS,
    );
  });

  it('refuses pairs more than 14 days old', async () => {
    // 4 pairs from 12-09 and 30 from 15 days back (11-25, ratio 5): inside the
    // 14-day window only the 4 count, under the minimum. A read with no bound
    // (or a 15-day one) would see 34 pairs and seed from the stale ones.
    await seedIndex([
      ...span('SPX', PRIOR, 376, 379, RATIO.SPX, 'schwab'),
      ...span('SPX', DAYS_AGO_15, 360, 389, 5, 'schwab'),
    ]);
    await seedEtf([PRIOR, DAYS_AGO_15], 0, SESSION_MINUTES - 1);

    const { body } = await run();

    expect(body).toMatchObject({ spx: { ratio: null, fallbackWritten: 0 } });
    expect(await fallbackRows('SPX')).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      { symbol: 'SPX', pairs: 4, min: 5 },
      TOO_FEW_PAIRS,
    );
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-spx-candles-1m responded 500',
      cronHealthEvent('fetch-spx-candles-1m', 'cron-status-error'),
    );
  });

  it('takes pairs exactly 14 days old', async () => {
    // The window's first day (11-26) is inside it.
    await seedIndex(span('SPX', DAYS_AGO_14, 385, 389, RATIO.SPX, 'schwab'));
    await seedEtf([DAYS_AGO_14], 0, SESSION_MINUTES - 1);

    const { body } = await run();

    expect(body).toMatchObject({
      spx: { ratio: 'prior_session', fallbackWritten: CLOCK },
    });
    const rows = await fallbackRows('SPX');
    expect(rows).toHaveLength(CLOCK);
    expect(rows[0]!.close).toBeCloseTo(etfClose('SPY', 0) * RATIO.SPX, 9);
  });
});
