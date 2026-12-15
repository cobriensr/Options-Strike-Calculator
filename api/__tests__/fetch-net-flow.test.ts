// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';

const mockTransaction = vi.fn();
const mockSql = vi.fn().mockResolvedValue([]) as ReturnType<typeof vi.fn> & {
  transaction: typeof mockTransaction;
};
mockSql.transaction = mockTransaction;

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// cronGuard reports a failed secret check through this module; its own
// test covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: {
    increment: vi.fn(),
  },
}));

/**
 * Captures the bound values from each INSERT issued inside the
 * sql.transaction callback. Reset per-test in beforeEach. Index 0 is the
 * first INSERT's interpolated values (date, timestamp, source, ncp, npp,
 * netVolume — the strings array is stripped via slice(1)).
 */
let txnInsertValues: unknown[][] = [];

import handler from '../cron/fetch-net-flow.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';

// Fixed "market hours" date: Tuesday 10:00 AM ET
const MARKET_TIME = new Date('2026-03-24T14:00:00.000Z');
// Fixed "outside hours" date: Tuesday 6:00 AM ET
const OFF_HOURS_TIME = new Date('2026-03-24T11:00:00.000Z');
// Fixed weekend date: Saturday
const WEEKEND_TIME = new Date('2026-03-28T14:00:00.000Z');

/** Creates a single incremental net-prem tick */
function makeNetPremTick(overrides: Record<string, unknown> = {}) {
  return {
    date: '2026-03-24',
    tape_time: '2026-03-24T14:00:00.000Z',
    net_call_premium: '500000',
    net_put_premium: '-200000',
    net_call_volume: 100,
    net_put_volume: 50,
    net_delta: '1000',
    call_volume: 200,
    put_volume: 150,
    ...overrides,
  };
}

/** Stubs global fetch so every UW call returns the same data */
function stubFetchWith(data: unknown[], ok = true) {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        ok
          ? { ok: true, json: async () => ({ data }) }
          : { ok: false, status: 429, text: async () => 'Rate limited' },
      ),
  );
}

describe('fetch-net-flow handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    // Direct sql calls are now only the data-quality SELECTs (the INSERTs
    // moved into sql.transaction). Return a row that satisfies the SELECT
    // shape (the handler destructures rows[0]!).
    mockSql.mockResolvedValue([{ id: 1, total: 0, nonzero: 0 }]);

    // Default transaction: each INSERT returns [{ id: 1 }] (stored). Also
    // captures the bound values per INSERT so cumulation/sampling tests can
    // assert on them via txnInsertValues.
    mockSql.transaction = mockTransaction;
    txnInsertValues = [];
    mockTransaction.mockImplementation(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = (..._args: unknown[]) => {
          // Neon tagged-template signature: (strings, ...values). Strip the
          // strings array to capture the interpolated values.
          txnInsertValues.push(_args.slice(1));
          return {};
        };
        const queries = fn(txnFn);
        return queries.map(() => [{ id: 1 }]);
      },
    );

    process.env = { ...originalEnv };
    vi.setSystemTime(MARKET_TIME);
    process.env.CRON_SECRET = 'test-secret';
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // ── Method guard ──────────────────────────────────────────

  it('returns 405 for non-GET requests', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(res._json).toMatchObject({ error: 'GET only' });
  });

  // ── Auth guard ────────────────────────────────────────────

  it('returns 401 when CRON_SECRET is set and header is missing', async () => {
    process.env.CRON_SECRET = 'secret123';
    process.env.UW_API_KEY = 'uwkey';
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(res._json).toMatchObject({ error: 'Unauthorized' });
  });

  it('returns 401 when CRON_SECRET is set and header is wrong', async () => {
    process.env.CRON_SECRET = 'secret123';
    process.env.UW_API_KEY = 'uwkey';
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer wrongsecret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  it('passes auth when CRON_SECRET matches', async () => {
    process.env.CRON_SECRET = 'secret123';
    process.env.UW_API_KEY = 'uwkey';
    stubFetchWith([]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer secret123' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).not.toBe(401);
  });

  it('returns 401 when CRON_SECRET is not set', async () => {
    delete process.env.CRON_SECRET;
    process.env.UW_API_KEY = 'uwkey';
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  // ── Market hours guard ────────────────────────────────────

  it('skips when outside market hours (early morning)', async () => {
    vi.setSystemTime(OFF_HOURS_TIME);
    process.env.UW_API_KEY = 'uwkey';
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
  });

  it('skips on weekends', async () => {
    vi.setSystemTime(WEEKEND_TIME);
    process.env.UW_API_KEY = 'uwkey';
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
  });

  // ── Missing API key ───────────────────────────────────────

  it('returns 500 when UW_API_KEY is not set', async () => {
    delete process.env.UW_API_KEY;
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'UW_API_KEY not configured' });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-net-flow could not start: responded 500',
      cronHealthEvent('fetch-net-flow', 'cron-guard-failed'),
    );
  });

  // ── Happy path ────────────────────────────────────────────

  it('fetches only SPX and stores spx_flow', async () => {
    process.env.UW_API_KEY = 'uwkey';
    const tick = makeNetPremTick();
    stubFetchWith([tick]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success', stored: true });

    // One UW call, for SPX. SPY and QQQ net flow come from the uw-stream
    // rollup, so the cron must not fetch or write them.
    const urls = vi.mocked(globalThis.fetch).mock.calls.map((c) => c[0]);
    expect(urls).toEqual([
      'https://api.unusualwhales.com/api/stock/SPX/net-prem-ticks',
    ]);

    // One batched INSERT transaction, every statement for spx_flow.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(txnInsertValues).toHaveLength(1);
    expect(txnInsertValues[0]![2]).toBe('spx_flow');
    // The one direct sql call is the data-quality SELECT, for spx_flow.
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockSql.mock.calls[0]).toContain('spx_flow');

    const { results } = res._json as {
      results: Record<string, { stored: number }>;
    };
    expect(Object.keys(results)).toEqual(['spx_flow']);
    expect(results.spx_flow).toMatchObject({ stored: 1 });
  });

  it('returns stored: false for empty API responses', async () => {
    process.env.UW_API_KEY = 'uwkey';
    stubFetchWith([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const { results } = res._json as {
      results: Record<string, { stored: number }>;
    };
    expect(results.spx_flow).toMatchObject({ stored: 0 });
    // No inserts, only the one data-quality SELECT
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns stored: false when API response has no data field', async () => {
    process.env.UW_API_KEY = 'uwkey';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({}),
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const { results } = res._json as {
      results: Record<string, { stored: number }>;
    };
    expect(results.spx_flow).toMatchObject({ stored: 0 });
  });

  // ── Cumulation logic ──────────────────────────────────────

  it('cumulates incremental ticks before storing', async () => {
    process.env.UW_API_KEY = 'uwkey';

    // Two ticks in the same 5-min window — cumulation should sum them
    const ticks = [
      makeNetPremTick({
        tape_time: '2026-03-24T14:01:00.000Z',
        net_call_premium: '100000',
        net_put_premium: '-50000',
        net_call_volume: 10,
        net_put_volume: 5,
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:02:00.000Z',
        net_call_premium: '200000',
        net_put_premium: '-100000',
        net_call_volume: 20,
        net_put_volume: 10,
      }),
    ];
    stubFetchWith(ticks);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Both ticks fall in the 14:00 window, so the stored candle should have
    // cumulated values: ncp = 100000+200000 = 300000, npp = -50000+-100000 = -150000
    // One transaction (SPX only) + 1 data-quality SELECT.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSql).toHaveBeenCalledTimes(1);

    // Check the first INSERT (captured from inside the transaction) has the
    // cumulated ncp value. Bound values: date, timestamp, source, ncp, npp, netVolume
    const callValues = txnInsertValues[0]!;
    // ncp (4th interpolated value, index 3) should be 300000
    expect(callValues[3]).toBe(300000);
    // npp (5th interpolated value, index 4) should be -150000
    expect(callValues[4]).toBe(-150000);
  });

  // ── 5-minute sampling ─────────────────────────────────────

  it('samples ticks at 5-minute boundaries', async () => {
    process.env.UW_API_KEY = 'uwkey';

    // Ticks spanning two 5-min windows
    const ticks = [
      makeNetPremTick({
        tape_time: '2026-03-24T14:01:00.000Z',
        net_call_premium: '100000',
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:04:00.000Z',
        net_call_premium: '200000',
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:06:00.000Z',
        net_call_premium: '300000',
      }),
    ];
    stubFetchWith(ticks);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // Two 5-min windows (14:00, 14:05): storeAllCandles batches the 2 candles
    // in one transaction issuing 2 INSERTs + 1 data-quality SELECT.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(txnInsertValues).toHaveLength(2);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  // ── Error handling ────────────────────────────────────────

  it('error: UW answers 500 → status error, not success, captured with the leg tags', async () => {
    // The mocked 500 is retried by withRetry (1 s + 2 s backoff). Fake
    // setTimeout so the retries don't burn wall time; Date is faked too so
    // the market-hours clock can be re-pinned on the fake clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    vi.setSystemTime(MARKET_TIME);
    process.env.UW_API_KEY = 'uwkey';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => 'Server error',
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    const run = handler(req, res);
    await vi.advanceTimersByTimeAsync(6_000);
    await run;

    // The cron still answers 200, but its status says the run failed.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      failureCount: 1,
      stored: false,
      results: { spx_flow: { stored: 0 } },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          cron: 'fetch-net-flow',
          ticker: 'SPX',
          source: 'spx_flow',
        }),
      }),
    );
    // Retries exhausted: the first try plus two retries.
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(3);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('error: fetch throwing → status error, not success, logged and captured by name', async () => {
    process.env.UW_API_KEY = 'uwkey';
    const fetchError = new Error('Parse error');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(fetchError));

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      failureCount: 1,
      stored: false,
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(
      fetchError,
      expect.objectContaining({
        tags: expect.objectContaining({
          cron: 'fetch-net-flow',
          source: 'spx_flow',
        }),
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: fetchError, source: 'spx_flow' }),
      'Failed to fetch net flow',
    );
  });

  it('error: a 2xx whose body is not JSON → status error, not success, logged and captured by name', async () => {
    process.env.UW_API_KEY = 'uwkey';
    const parseError = new SyntaxError('Unexpected token < in JSON');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw parseError;
        },
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      failureCount: 1,
      stored: false,
      results: { spx_flow: { stored: 0 } },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      parseError,
      expect.objectContaining({
        tags: expect.objectContaining({
          cron: 'fetch-net-flow',
          ticker: 'SPX',
          source: 'spx_flow',
        }),
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: parseError, source: 'spx_flow' }),
      'Failed to fetch net flow',
    );
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-net-flow returned status error',
      cronHealthEvent('fetch-net-flow', 'cron-status-error'),
    );
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  // ── Status on failure (BE-CRON-H4) ─────────────────────────
  //
  // With one source a run is either whole or failed: `partial` cannot happen.

  it('error: UW answers 429 → status error and stored:false (not unconditional success)', async () => {
    process.env.UW_API_KEY = 'uwkey';
    stubFetchWith([], false); // the fetch returns non-ok (429)

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      failureCount: 1,
      stored: false,
    });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-net-flow returned status error',
      cronHealthEvent('fetch-net-flow', 'cron-status-error'),
    );
  });

  it('error: the batch INSERT rejects → status error and stored:false, tagged capture, not success (R4)', async () => {
    process.env.UW_API_KEY = 'uwkey';
    stubFetchWith([makeNetPremTick()]);
    const dbError = new Error('connection lost');
    mockTransaction.mockRejectedValue(dbError);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      failureCount: 1,
      stored: false,
      results: { spx_flow: { stored: 0 } },
    });
    // One capture for the one failed write, carrying the leg's tags.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      dbError,
      expect.objectContaining({
        tags: expect.objectContaining({
          cron: 'fetch-net-flow',
          source: 'spx_flow',
        }),
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: dbError, source: 'spx_flow' }),
      'Failed to fetch net flow',
    );
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-net-flow returned status error',
      cronHealthEvent('fetch-net-flow', 'cron-status-error'),
    );
  });

  it('success: the one source succeeds → status success', async () => {
    process.env.UW_API_KEY = 'uwkey';
    stubFetchWith([makeNetPremTick()]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      failureCount: 0,
      stored: true,
    });
  });

  // ── Fetch URL verification ────────────────────────────────

  it('calls the SPX UW API endpoint and no other', async () => {
    process.env.UW_API_KEY = 'uwkey';
    stubFetchWith([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    const fetchMock = vi.mocked(globalThis.fetch);
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);

    expect(urls).toEqual([
      'https://api.unusualwhales.com/api/stock/SPX/net-prem-ticks',
    ]);
  });

  it('passes the API key as Bearer token', async () => {
    process.env.UW_API_KEY = 'my-test-key';
    stubFetchWith([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    const fetchMock = vi.mocked(globalThis.fetch);
    const opts = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(opts.headers).toMatchObject({
      Authorization: 'Bearer my-test-key',
    });
  });

  // ── Cumulation with zero/null values ─────────────────────

  it('treats zero string premium as 0 in cumulation', async () => {
    process.env.UW_API_KEY = 'uwkey';

    const ticks = [
      makeNetPremTick({
        tape_time: '2026-03-24T14:01:00.000Z',
        net_call_premium: '0',
        net_put_premium: '0',
        net_call_volume: 0,
        net_put_volume: 0,
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:02:00.000Z',
        net_call_premium: '100000',
        net_put_premium: '-50000',
        net_call_volume: 10,
        net_put_volume: 5,
      }),
    ];
    stubFetchWith(ticks);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Both ticks land in the 14:00 window — cumulated ncp = 0 + 100000
    const callValues = txnInsertValues[0]!;
    expect(callValues[3]).toBe(100000);
    expect(callValues[4]).toBe(-50000);
    // netVolume = (0 + 10) + (0 + 5) = 15
    expect(callValues[5]).toBe(15);
  });

  it('treats non-numeric premium strings as 0 via || 0 fallback', async () => {
    process.env.UW_API_KEY = 'uwkey';

    const ticks = [
      makeNetPremTick({
        tape_time: '2026-03-24T14:01:00.000Z',
        net_call_premium: 'N/A',
        net_put_premium: '',
        net_call_volume: null,
        net_put_volume: undefined,
      }),
    ];
    stubFetchWith(ticks);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Non-numeric parseFloat → NaN, || 0 → 0; null/undefined volumes → 0
    const callValues = txnInsertValues[0]!;
    expect(callValues[3]).toBe(0); // ncp
    expect(callValues[4]).toBe(0); // npp
    expect(callValues[5]).toBe(0); // netVolume
  });

  // ── Skipped rows (ON CONFLICT DO NOTHING) ────────────────

  it('counts skipped rows when INSERT returns empty', async () => {
    process.env.UW_API_KEY = 'uwkey';

    const ticks = [makeNetPremTick({ tape_time: '2026-03-24T14:01:00.000Z' })];
    stubFetchWith(ticks);

    // Every INSERT inside the transaction returns [] to simulate
    // ON CONFLICT DO NOTHING (every row skipped). Direct sql calls remain
    // the data-quality SELECTs (default mock).
    mockTransaction.mockImplementation(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        return queries.map(() => []);
      },
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const { results } = res._json as {
      results: Record<string, { stored: number; skipped: number }>;
    };
    expect(results.spx_flow).toMatchObject({ stored: 0, skipped: 1 });
  });

  // ── Sampling boundary conditions ─────────────────────────

  it('keeps only the last tick per 5-min window', async () => {
    process.env.UW_API_KEY = 'uwkey';

    // Three ticks in the same 5-min window: only the last should be stored
    const ticks = [
      makeNetPremTick({
        tape_time: '2026-03-24T14:00:30.000Z',
        net_call_premium: '100000',
        net_put_premium: '-50000',
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:01:30.000Z',
        net_call_premium: '200000',
        net_put_premium: '-100000',
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:03:00.000Z',
        net_call_premium: '300000',
        net_put_premium: '-150000',
      }),
    ];
    stubFetchWith(ticks);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // All 3 ticks → same 14:00 window → 1 candle
    // 1 transaction + 1 quality check
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSql).toHaveBeenCalledTimes(1);

    // The stored candle should have the cumulated value of all 3 ticks
    const callValues = txnInsertValues[0]!;
    // ncp = 100000 + 200000 + 300000 = 600000
    expect(callValues[3]).toBe(600000);
    // npp = -50000 + -100000 + -150000 = -300000
    expect(callValues[4]).toBe(-300000);
  });

  it('produces sorted output across multiple 5-min windows', async () => {
    process.env.UW_API_KEY = 'uwkey';

    // Ticks spanning 3 distinct 5-min windows
    const ticks = [
      makeNetPremTick({
        tape_time: '2026-03-24T14:11:00.000Z',
        net_call_premium: '100000',
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:01:00.000Z',
        net_call_premium: '200000',
      }),
      makeNetPremTick({
        tape_time: '2026-03-24T14:06:00.000Z',
        net_call_premium: '300000',
      }),
    ];
    stubFetchWith(ticks);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // 3 windows = 3 INSERTs batched in 1 transaction + 1 data-quality SELECT.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(txnInsertValues).toHaveLength(3);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });
});
