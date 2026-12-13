// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cronHealthEvent, mockRequest, mockResponse } from './helpers';

const mockSql = Object.assign(vi.fn().mockResolvedValue([]), {
  transaction: vi.fn(),
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: vi.fn(),
  cronJitter: vi.fn(() => Promise.resolve()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
  mapWithConcurrency: vi.fn(
    async <T, R>(
      items: readonly T[],
      _limit: number,
      worker: (item: T, idx: number) => Promise<R>,
    ) => Promise.all(items.map((it, i) => worker(it, i))),
  ),
  cronGuard: vi.fn((req, res) => {
    if (req.method !== 'GET') {
      res.status(405).json({ error: 'GET only' });
      return null;
    }
    const secret = process.env.CRON_SECRET;
    if (!secret) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${secret}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    if (!process.env.UW_API_KEY) {
      res.status(500).json({ error: 'UW_API_KEY missing' });
      return null;
    }
    const now = new Date();
    const utcDay = now.getUTCDay();
    const utcHour = now.getUTCHours();
    const isMarketHours =
      utcDay >= 1 && utcDay <= 5 && utcHour >= 13 && utcHour <= 21;
    if (!isMarketHours) {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    }
    return {
      apiKey: process.env.UW_API_KEY,
      today: now.toISOString().slice(0, 10),
    };
  }),
}));

import handler from '../cron/fetch-strike-trade-volume.js';
import { uwFetch } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

const MARKET_TIME = new Date('2026-04-24T14:30:00.000Z');
const OFF_HOURS_TIME = new Date('2026-04-24T11:00:00.000Z');

interface UwRow {
  ticker: string;
  strike: string;
  timestamp: string;
  call_volume: string;
  call_volume_ask_side: string;
  call_volume_bid_side: string;
  put_volume: string;
  put_volume_ask_side: string;
  put_volume_bid_side: string;
}

function makeRow(over: Partial<UwRow> = {}): UwRow {
  return {
    ticker: 'SPX',
    strike: '7100',
    timestamp: '2026-04-24T14:30:00Z',
    call_volume: '100',
    call_volume_ask_side: '60',
    call_volume_bid_side: '40',
    put_volume: '50',
    put_volume_ask_side: '20',
    put_volume_bid_side: '30',
    ...over,
  };
}

function authedReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

describe('fetch-strike-trade-volume handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';
    process.env.UW_API_KEY = 'test-uw-key';
    mockSql.transaction.mockImplementation(
      async (cb: (txn: typeof mockSql) => Promise<unknown[]>[]) => {
        const txn = Object.assign(vi.fn().mockResolvedValue([{ id: 1 }]), {
          transaction: vi.fn(),
        });
        const promises = cb(txn);
        return Promise.all(promises);
      },
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  it('returns 401 when CRON_SECRET header is missing', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(uwFetch).not.toHaveBeenCalled();
  });

  it('skips outside market hours without calling UW', async () => {
    vi.setSystemTime(OFF_HOURS_TIME);
    const res = mockResponse();
    await handler(authedReq(), res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
    expect(uwFetch).not.toHaveBeenCalled();
  });

  it('inserts split call/put rows for the latest minute per strike', async () => {
    const mocked = vi.mocked(uwFetch);
    mocked.mockReset();
    // 17 tickers — first one (SPY, post-2026-04-29 reorder) gets a real
    // response, the rest empty.
    mocked.mockResolvedValueOnce([
      makeRow({ strike: '7100', timestamp: '2026-04-24T14:29:00Z' }),
      makeRow({
        strike: '7100',
        timestamp: '2026-04-24T14:30:00Z',
        call_volume: '200',
        call_volume_ask_side: '150',
        call_volume_bid_side: '50',
        put_volume: '0',
        put_volume_ask_side: '0',
        put_volume_bid_side: '0',
      }),
    ]);
    for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(authedReq(), res);
    expect(res._status).toBe(200);
    const body = res._json as {
      totalInserted: number;
      results: Array<{ ticker: string; rowsInserted: number }>;
    };
    // Latest minute for strike 7100 has call_volume=200, put_volume=0 → 1 call row
    expect(body.totalInserted).toBe(1);
    const spy = body.results.find((r) => r.ticker === 'SPY');
    expect(spy?.rowsInserted).toBe(1);
  });

  it('continues when one ticker errors', async () => {
    const mocked = vi.mocked(uwFetch);
    mocked.mockReset();
    mocked.mockRejectedValueOnce(new Error('UW timeout'));
    for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(authedReq(), res);
    expect(res._status).toBe(200);
    const body = res._json as {
      results: Array<{ ticker: string; skipped: boolean; reason?: string }>;
    };
    // STRIKE_IV_TICKERS[0] = 'SPY' (post-2026-04-29 reorder); SPY rejects.
    const spy = body.results.find((r) => r.ticker === 'SPY');
    expect(spy).toMatchObject({ skipped: true, reason: 'exception' });
    // Other 16 tickers got empty arrays → empty_flow skip; total 17 skipped.
    const skipped = body.results.filter((r) => r.skipped);
    expect(skipped).toHaveLength(17);
  });

  it('returns empty-flow when UW returns []', async () => {
    const mocked = vi.mocked(uwFetch);
    mocked.mockReset();
    for (let i = 0; i < 17; i += 1) mocked.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(authedReq(), res);
    expect(res._status).toBe(200);
    const body = res._json as {
      totalInserted: number;
      results: Array<{ ticker: string; reason?: string }>;
    };
    expect(body.totalInserted).toBe(0);
    expect(body.results.every((r) => r.reason === 'empty_flow')).toBe(true);
  });

  it('skips strikes with zero call AND zero put volume', async () => {
    const mocked = vi.mocked(uwFetch);
    mocked.mockReset();
    mocked.mockResolvedValueOnce([
      makeRow({
        strike: '7000',
        call_volume: '0',
        call_volume_ask_side: '0',
        call_volume_bid_side: '0',
        put_volume: '0',
        put_volume_ask_side: '0',
        put_volume_bid_side: '0',
      }),
    ]);
    for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(authedReq(), res);
    const body = res._json as { totalInserted: number };
    expect(body.totalInserted).toBe(0);
  });

  it('inserts both call and put rows when both have non-zero volume', async () => {
    const mocked = vi.mocked(uwFetch);
    mocked.mockReset();
    mocked.mockResolvedValueOnce([
      makeRow({ strike: '7100' }), // both call_volume=100 and put_volume=50
    ]);
    for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(authedReq(), res);
    const body = res._json as { totalInserted: number };
    expect(body.totalInserted).toBe(2); // 1 call + 1 put
  });

  describe('stored INSERT values and the transaction result', () => {
    // Records the bound values of every INSERT in the transaction, in the
    // order the rows were built: ticker, strike, side, ts, bid, ask, mid, total.
    function recordInserts(txnResult: unknown[] = [{ id: 1 }]) {
      const inserts: unknown[][] = [];
      mockSql.transaction.mockImplementation(
        async (
          cb: (
            txn: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>,
          ) => Promise<unknown>[],
        ) => {
          const txn = (_s: TemplateStringsArray, ...values: unknown[]) => {
            inserts.push(values);
            return Promise.resolve(txnResult);
          };
          return Promise.all(cb(txn));
        },
      );
      return inserts;
    }

    // SPY (STRIKE_IV_TICKERS[0]) gets `rows`, the other 16 tickers get [].
    async function runWithSpyRows(rows: UwRow[]) {
      const mocked = vi.mocked(uwFetch);
      mocked.mockReset();
      mocked.mockResolvedValueOnce(rows);
      for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);
      const res = mockResponse();
      await handler(authedReq(), res);
      return res;
    }

    it('keeps the newer row when the older duplicate arrives second', async () => {
      const inserts = recordInserts();
      // Newest first: the older row for the same strike must not replace it.
      await runWithSpyRows([
        makeRow({
          timestamp: '2026-04-24T14:30:00Z',
          call_volume: '200',
          call_volume_ask_side: '150',
          call_volume_bid_side: '50',
          put_volume: '0',
        }),
        makeRow({
          timestamp: '2026-04-24T14:29:00Z',
          call_volume: '90',
          call_volume_ask_side: '10',
          call_volume_bid_side: '10',
          put_volume: '0',
        }),
      ]);
      expect(inserts).toEqual([
        ['SPY', 7100, 'call', '2026-04-24T14:30:00Z', 50, 150, 0, 200],
      ]);
    });

    it('skips a row whose strike is not a number and stores the others', async () => {
      const inserts = recordInserts();
      const res = await runWithSpyRows([
        makeRow({ strike: 'N/A' }),
        makeRow({ strike: '7100', put_volume: '0' }),
      ]);
      expect(inserts).toEqual([
        ['SPY', 7100, 'call', '2026-04-24T14:30:00Z', 40, 60, 0, 100],
      ]);
      expect((res._json as { totalInserted: number }).totalInserted).toBe(1);
    });

    it('stores a non-numeric ask or bid side as 0 and keeps the volume as mid', async () => {
      const inserts = recordInserts();
      await runWithSpyRows([
        makeRow({
          call_volume_ask_side: 'n/a',
          call_volume_bid_side: 'n/a',
          put_volume_ask_side: 'n/a',
          put_volume_bid_side: 'n/a',
        }),
      ]);
      expect(inserts).toEqual([
        ['SPY', 7100, 'call', '2026-04-24T14:30:00Z', 0, 0, 100, 100],
        ['SPY', 7100, 'put', '2026-04-24T14:30:00Z', 0, 0, 50, 50],
      ]);
    });

    it('counts no inserted row when every INSERT conflicts', async () => {
      // ON CONFLICT DO NOTHING RETURNING id returns [] for a duplicate.
      const inserts = recordInserts([]);
      const res = await runWithSpyRows([makeRow()]);
      expect(inserts).toHaveLength(2); // the INSERTs ran, they just conflicted
      expect(res._status).toBe(200);
      const body = res._json as {
        status: string;
        totalInserted: number;
        results: Array<{ ticker: string; rowsInserted: number }>;
      };
      expect(body.totalInserted).toBe(0);
      expect(body.results.find((r) => r.ticker === 'SPY')?.rowsInserted).toBe(
        0,
      );
      expect(body.status).toBe('success');
    });

    it('reads each ticker from its UW path symbol', async () => {
      await runWithSpyRows([]);
      const paths = vi.mocked(uwFetch).mock.calls.map((c) => c[1]);
      const symbols = paths.map((p) => /^\/stock\/([A-Z]+)\//.exec(p)?.[1]);
      expect(symbols).toEqual([
        'SPY',
        'SPX',
        'NDX',
        'RUT',
        'QQQ',
        'IWM',
        'SMH',
        'NVDA',
        'TSLA',
        'META',
        'MSFT',
        'GOOGL',
        'NFLX',
        'TSM',
        'SNDK',
        'MSTR',
        'MU',
      ]);
    });
  });

  describe('run status when tickers fail (R4: never success after a failure)', () => {
    interface RunBody {
      status: string;
      message?: string;
      totalInserted: number;
      results: Array<{ ticker: string; skipped: boolean; reason?: string }>;
    }

    async function run() {
      const res = mockResponse();
      await handler(authedReq(), res);
      expect(res._status).toBe(200);
      return res._json as RunBody;
    }

    it('reports partial, with the count, when one ticker rejects and the rest are empty', async () => {
      const mocked = vi.mocked(uwFetch);
      mocked.mockReset();
      const boom = new Error('UW timeout');
      mocked.mockRejectedValueOnce(boom);
      for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);

      const body = await run();

      expect(body.status).toBe('partial');
      expect(body.message).toBe('1 of 17 tickers failed');
      // Existing surfacing is kept: one capture and one log line, for SPY.
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(boom);
      expect(Sentry.setTag).toHaveBeenCalledWith(
        'strike_trade_volume.ticker',
        'SPY',
      );
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('reports partial when one ticker fetches but its INSERT transaction rejects', async () => {
      const mocked = vi.mocked(uwFetch);
      mocked.mockReset();
      mocked.mockResolvedValueOnce([makeRow()]);
      for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);
      const dbError = new Error('connection lost');
      mockSql.transaction.mockRejectedValueOnce(dbError);

      const body = await run();

      expect(body.status).toBe('partial');
      expect(body.message).toBe('1 of 17 tickers failed');
      expect(body.totalInserted).toBe(0);
      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      // A partial run is not a cron_health failure.
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('reports error, not partial, when every ticker rejects, with one capture per ticker', async () => {
      const mocked = vi.mocked(uwFetch);
      mocked.mockReset();
      mocked.mockRejectedValue(new Error('UW down'));

      const body = await run();

      expect(body.status).toBe('error');
      expect(body.message).toBe('17 of 17 tickers failed');
      expect(body.results.every((r) => r.reason === 'exception')).toBe(true);
      // The run is red in Sentry because each failed ticker is captured.
      expect(Sentry.captureException).toHaveBeenCalledTimes(17);
      expect(logger.error).toHaveBeenCalledTimes(17);
      // The wrapper adds one cron_health event for the returned error.
      expect(Sentry.captureMessage).toHaveBeenCalledOnce();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron fetch-strike-trade-volume returned status error',
        cronHealthEvent('fetch-strike-trade-volume', 'cron-status-error'),
      );
    });

    it('stays success, with no message and no capture, when every ticker answers empty', async () => {
      const mocked = vi.mocked(uwFetch);
      mocked.mockReset();
      for (let i = 0; i < 17; i += 1) mocked.mockResolvedValueOnce([]);

      const body = await run();

      expect(body.status).toBe('success');
      expect(body.message).toBeUndefined();
      expect(body.results.every((r) => r.reason === 'empty_flow')).toBe(true);
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('stays success when a ticker inserts and the others are empty', async () => {
      const mocked = vi.mocked(uwFetch);
      mocked.mockReset();
      mocked.mockResolvedValueOnce([makeRow()]);
      for (let i = 0; i < 16; i += 1) mocked.mockResolvedValueOnce([]);

      const body = await run();

      expect(body.status).toBe('success');
      expect(body.message).toBeUndefined();
      expect(body.totalInserted).toBe(2);
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });
  });
});
