// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';

// ── Mocks (before handler import) ──────────────────────────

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
    // The real checkDataQuality (spread in from api-helpers below) imports
    // this mocked module for its all-zero alert.
    captureMessage: vi.fn(),
  },
}));

vi.mock('../_lib/api-helpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/api-helpers.js')>();
  return {
    ...actual,
    isMarketHours: vi.fn(() => true),
    withRetry: vi.fn((fn: () => unknown) => fn()),
  };
});

vi.mock('../_lib/constants.js', () => ({
  TIMEOUTS: { UW_API: 15_000, SCHWAB_API: 30_000, DEFAULT: 10_000 },
  MARKET_MINUTES: { OPEN: 570, CLOSE: 960 },
  UW_BASE: 'https://api.unusualwhales.com/api',
}));

// ── Handler import (after mocks) ───────────────────────────

import handler from '../cron/fetch-oi-per-strike.js';
import { isMarketHours } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';

// ── Helpers ────────────────────────────────────────────────

// Fixed "market hours" date: Tuesday 10:00 AM ET
const MARKET_TIME = new Date('2026-03-24T14:00:00.000Z');

function makeOiRow(overrides: Partial<Record<string, string | number>> = {}) {
  return {
    strike: '5750',
    call_oi: '12345',
    put_oi: '6789',
    date: '2026-03-24',
    ...overrides,
  };
}

function stubFetch(data: unknown[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data }),
    }),
  );
}

function authRequest() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

// ── Tests ──────────────────────────────────────────────────

describe('fetch-oi-per-strike handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    mockSql.transaction = mockTransaction;
    // Default: every INSERT in the transaction stores a row.
    mockTransaction.mockImplementation(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        return queries.map(() => [{ id: 1 }]);
      },
    );
    vi.mocked(isMarketHours).mockReturnValue(true);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';
    process.env.UW_API_KEY = 'test-uw-key';
    vi.setSystemTime(MARKET_TIME);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // ── Method guard ────────────────────────────────────────

  it('returns 405 for non-GET requests', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(res._json).toMatchObject({ error: 'GET only' });
  });

  // ── Auth guard ──────────────────────────────────────────

  it('returns 401 when authorization header is missing', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(res._json).toMatchObject({ error: 'Unauthorized' });
  });

  it('returns 401 when authorization header is wrong', async () => {
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(res._json).toMatchObject({ error: 'Unauthorized' });
  });

  // ── Market hours guard ──────────────────────────────────

  it('skips outside market hours', async () => {
    // Set time outside market hours (6:00 AM ET) so real cronGuard skips
    vi.setSystemTime(new Date('2026-03-24T11:00:00.000Z'));
    const res = mockResponse();
    await handler(authRequest(), res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
  });

  // ── Missing API key ─────────────────────────────────────

  it('returns 500 when UW_API_KEY is not set', async () => {
    delete process.env.UW_API_KEY;
    const res = mockResponse();
    await handler(authRequest(), res);
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'UW_API_KEY not configured' });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-per-strike could not start: responded 500',
      cronHealthEvent('fetch-oi-per-strike', 'cron-guard-failed'),
    );
  });

  // ── Data already exists ─────────────────────────────────

  it('skips when data already exists for today', async () => {
    // First sql call: COUNT query returns existing data
    mockSql.mockResolvedValueOnce([{ cnt: 50 }]);
    stubFetch();

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: expect.stringContaining('Data already exists'),
    });
    // fetch should NOT have been called
    expect(fetch).not.toHaveBeenCalled();
  });

  // ── Happy path ──────────────────────────────────────────

  it('fetches and stores OI data successfully', async () => {
    const rows = [
      makeOiRow({ strike: '5700', call_oi: '1000', put_oi: '2000' }),
      makeOiRow({ strike: '5750', call_oi: '3000', put_oi: '4000' }),
      makeOiRow({ strike: '5800', call_oi: '5000', put_oi: '6000' }),
    ];

    // First call: COUNT query returns 0 (no existing data)
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    // INSERTs run inside a single transaction (mocked to store all rows).

    stubFetch(rows);

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-oi-per-strike',
      total: 3,
      stored: 3,
      skipped: 0,
      durationMs: expect.any(Number),
    });
    // One transaction for all INSERTs (stored=3 <= 10, no QC query)
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // ── Empty API response ──────────────────────────────────

  it('handles empty API response (0 rows)', async () => {
    // COUNT returns 0
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    stubFetch([]);

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-oi-per-strike',
      total: 0,
      stored: 0,
      skipped: 0,
    });
    // Only the COUNT query, no INSERTs
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  // ── Error handling ──────────────────────────────────────

  it('returns 500 and captures to Sentry on fetch error', async () => {
    // COUNT returns 0
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => 'Server error',
      }),
    );

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.setTag).toHaveBeenCalledWith(
      'cron.job',
      'fetch-oi-per-strike',
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-per-strike threw Error',
      cronHealthEvent('fetch-oi-per-strike', 'cron-exception'),
    );
  });

  // ── String vs numeric values ────────────────────────────

  it('handles rows with string vs numeric values for call_oi/put_oi/strike', async () => {
    const rows = [
      // String values (typical API response)
      makeOiRow({ strike: '5700', call_oi: '1000', put_oi: '2000' }),
      // Numeric values
      makeOiRow({ strike: 5750, call_oi: 3000, put_oi: 4000 }),
      // Mixed: string strike, numeric OI
      makeOiRow({ strike: '5800', call_oi: 5000, put_oi: 6000 }),
    ];

    // COUNT returns 0; INSERTs run inside the mocked transaction.
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    stubFetch(rows);

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-oi-per-strike',
      total: 3,
      stored: 3,
      skipped: 0,
    });
    // One transaction wraps all INSERTs
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  // ── DB conflict (ON CONFLICT DO NOTHING) ────────────────

  it('counts skipped rows when INSERT returns empty (conflict)', async () => {
    const rows = [makeOiRow({ strike: '5700' }), makeOiRow({ strike: '5750' })];

    // COUNT returns 0
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    // Transaction: first INSERT stores (returns id), second hits the
    // ON CONFLICT DO NOTHING and returns an empty array.
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        return queries.map((_q, i) => (i === 0 ? [{ id: 1 }] : []));
      },
    );

    stubFetch(rows);

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      stored: 1,
      skipped: 1,
      total: 2,
    });
  });

  // ── DB error (transaction abort) ────────────────────────

  it('reports status error, not success, and captures to Sentry when the transaction aborts', async () => {
    // COUNT returns 0
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    // The whole transaction rejects (e.g. one INSERT fails → batch aborts).
    const lost = new Error('DB connection lost');
    mockTransaction.mockRejectedValueOnce(lost);

    stubFetch([makeOiRow({ strike: '5700' }), makeOiRow({ strike: '5750' })]);

    const res = mockResponse();
    await handler(authRequest(), res);

    // storeStrikes catches the abort internally rather than crashing the
    // cron, but the run must say it failed (R4): status error, not success.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-oi-per-strike',
      status: 'error',
      message: 'batch insert failed',
      total: 2,
      stored: 0,
      skipped: 2,
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(lost);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-per-strike returned status error',
      cronHealthEvent('fetch-oi-per-strike', 'cron-status-error'),
    );
  });

  // ── Unparseable OI values ───────────────────────────────

  it('binds 0 for an unparseable call_oi / put_oi (garbage, empty) and keeps the parsed strike', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    const sink: unknown[][] = [];
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txn = (_strings: unknown, ...values: unknown[]) => {
          sink.push(values);
          return {};
        };
        return fn(txn).map(() => [{ id: 1 }]);
      },
    );
    stubFetch([makeOiRow({ call_oi: 'n/a', put_oi: '' })]);

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success', stored: 1 });
    // Bound order: [date, strike, callOi, putOi]
    expect(sink).toEqual([['2026-03-24', 5750, 0, 0]]);
  });

  // ── Existing-count read ─────────────────────────────────

  it('treats an empty count result as no rows yet, and goes on to fetch and store', async () => {
    // COUNT(*) always answers one row; a driver that answers none (the
    // default mockSql here) is read as 0 existing rows, not as a skip.
    stubFetch([makeOiRow()]);

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(res._json).toMatchObject({
      status: 'success',
      total: 1,
      stored: 1,
      skipped: 0,
    });
  });

  // ── Data-quality check (stored > 10) ────────────────────

  describe('data-quality check', () => {
    const elevenRows = () =>
      Array.from({ length: 11 }, (_, i) =>
        makeOiRow({ strike: String(5000 + i * 5) }),
      );

    it('runs the all-zero SELECT after a run that stored more than 10 strikes, and stays quiet when the OI is real', async () => {
      mockSql
        .mockResolvedValueOnce([{ cnt: 0 }])
        .mockResolvedValueOnce([{ total: '11', nonzero: '11' }]);
      stubFetch(elevenRows());

      const res = mockResponse();
      await handler(authRequest(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ status: 'success', stored: 11 });
      // The COUNT, then the quality SELECT.
      expect(mockSql).toHaveBeenCalledTimes(2);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('raises the data-quality alert when all 11 stored rows have zero OI, and still answers 200 success', async () => {
      mockSql
        .mockResolvedValueOnce([{ cnt: 0 }])
        .mockResolvedValueOnce([{ total: '11', nonzero: '0' }]);
      stubFetch(elevenRows());

      const res = mockResponse();
      await handler(authRequest(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ status: 'success', stored: 11 });
      expect(Sentry.setTag).toHaveBeenCalledWith(
        'cron.job',
        'fetch-oi-per-strike',
      );
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Data quality alert: oi_per_strike has 11 rows but ALL values are zero/null for 2026-03-24',
        'warning',
      );
    });
  });

  // ── Network error ───────────────────────────────────────

  it('returns 500 when fetch throws a network error', async () => {
    // COUNT returns 0
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('Network error')),
    );

    const res = mockResponse();
    await handler(authRequest(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-per-strike threw Error',
      cronHealthEvent('fetch-oi-per-strike', 'cron-exception'),
    );
  });
});
