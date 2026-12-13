// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cronHealthEvent, mockRequest, mockResponse } from './helpers';

const mockTransaction = vi.fn();
const mockSql = vi.fn().mockResolvedValue([]) as ReturnType<typeof vi.fn> & {
  transaction: typeof mockTransaction;
};
mockSql.transaction = mockTransaction;

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: vi.fn(),
  cronGuard: vi.fn(),
  checkDataQuality: vi.fn(),
  withRetry: vi.fn((fn: () => unknown) => fn()),
}));

import handler from '../cron/fetch-oi-change.js';
import { cronGuard, uwFetch, checkDataQuality } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

// ── Helpers ───────────────────────────────────────────────

function makeCronReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

function makeOiRow(overrides: Record<string, unknown> = {}) {
  return {
    option_symbol: 'SPXW  260403C06500000',
    oi_diff_plain: '1500',
    curr_oi: '25000',
    last_oi: '23500',
    avg_price: '12.50',
    prev_ask_volume: '800',
    prev_bid_volume: '600',
    prev_multi_leg_volume: '200',
    prev_total_premium: '5000000',
    ...overrides,
  };
}

/**
 * Build a transaction mock implementation that captures the bound values
 * of each INSERT issued inside the transaction. Neon's tagged-template
 * signature is (strings, ...values); bound order for oi_changes is:
 *   0 date, 1 option_symbol, 2 strike, 3 isCall, 4 oiDiff, ...
 * Every query resolves to [{ id: 1 }] (stored).
 */
function captureTransaction(sink: Array<Record<string, unknown>>) {
  return async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
    const txnFn = (..._args: unknown[]) => {
      const values = _args.slice(1);
      sink.push({
        date: values[0],
        option_symbol: values[1],
        strike: values[2],
        isCall: values[3],
        oiDiff: values[4],
        currOi: values[5],
        lastOi: values[6],
        avgPrice: values[7],
        prevAskVolume: values[8],
        prevBidVolume: values[9],
        prevMultiLegVolume: values[10],
        prevTotalPremium: values[11],
      });
      return {};
    };
    const queries = fn(txnFn);
    return queries.map(() => [{ id: 1 }]);
  };
}

// ── Lifecycle ─────────────────────────────────────────────

describe('fetch-oi-change cron handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    mockSql.transaction = mockTransaction;
    // Default: every INSERT in the batch returns a new row (stored).
    mockTransaction.mockImplementation(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        return queries.map(() => [{ id: 1 }]);
      },
    );
    process.env = { ...originalEnv, CRON_SECRET: 'test-secret' };

    vi.mocked(cronGuard).mockReturnValue({
      apiKey: 'test-uw-key',
      today: '2026-04-02',
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // ── cronGuard ───────────────────────────────────────────

  it('returns early when cronGuard returns null', async () => {
    vi.mocked(cronGuard).mockReturnValue(null);
    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(vi.mocked(uwFetch)).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Skip when data exists ──────────────────────────────

  it('skips when data already exists for today', async () => {
    // Existing count query
    mockSql.mockResolvedValueOnce([{ cnt: 42 }]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Data already exists for 2026-04-02 (42 rows)',
    });
    expect(vi.mocked(uwFetch)).not.toHaveBeenCalled();
  });

  // ── Success path ───────────────────────────────────────

  it('fetches, stores, and returns success on happy path', async () => {
    // Existing count query: no data yet
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    const rows = [
      makeOiRow(),
      makeOiRow({
        option_symbol: 'SPXW  260403P05800000',
        oi_diff_plain: '-500',
      }),
    ];
    vi.mocked(uwFetch).mockResolvedValue(rows);

    // Default transaction mock returns [{ id: 1 }] per row → both stored.

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-oi-change',
      date: '2026-04-02',
      total: 2,
      stored: 2,
      skipped: 0,
    });
    expect(res._json).toHaveProperty('durationMs');
    expect(logger.info).toHaveBeenCalled();
  });

  it('counts skipped rows when INSERT returns empty (conflict)', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([makeOiRow()]);

    // INSERT returns empty (ON CONFLICT DO NOTHING)
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        return queries.map(() => []);
      },
    );

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      stored: 0,
      skipped: 1,
    });
  });

  // ── Data quality check ────────────────────────────────

  it('runs data quality check when stored > 10', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    // Create 12 rows to trigger quality check
    const rows = Array.from({ length: 12 }, (_, i) =>
      makeOiRow({ option_symbol: `SPXW  260403C0${6500 + i}000` }),
    );
    vi.mocked(uwFetch).mockResolvedValue(rows);

    // All 12 INSERTs succeed via the default transaction mock.

    // Quality check query
    mockSql.mockResolvedValueOnce([{ total: 12, nonzero: 10 }]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ stored: 12 });
    expect(vi.mocked(checkDataQuality)).toHaveBeenCalledWith({
      job: 'fetch-oi-change',
      table: 'oi_changes',
      date: '2026-04-02',
      total: 12,
      nonzero: 10,
    });
  });

  it('skips data quality check when stored <= 10', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    const rows = [makeOiRow()];
    vi.mocked(uwFetch).mockResolvedValue(rows);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(vi.mocked(checkDataQuality)).not.toHaveBeenCalled();
  });

  // ── Empty data ────────────────────────────────────────

  it('handles empty API response gracefully', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    vi.mocked(uwFetch).mockResolvedValue([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      total: 0,
      stored: 0,
      skipped: 0,
    });
  });

  // ── Option symbol parsing ─────────────────────────────

  it('parses call option symbols correctly', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([
      makeOiRow({ option_symbol: 'SPXW  260403C06500000' }),
    ]);

    // Capture the bound values from the INSERT issued inside the transaction.
    const captured: Array<Record<string, unknown>> = [];
    mockTransaction.mockImplementationOnce(captureTransaction(captured));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(captured[0]).toBeDefined();
    expect(captured[0]!.strike).toBe(6500);
    expect(captured[0]!.isCall).toBe(true);
  });

  it('parses put option symbols correctly', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([
      makeOiRow({ option_symbol: 'SPXW  260403P05800000' }),
    ]);

    const captured: Array<Record<string, unknown>> = [];
    mockTransaction.mockImplementationOnce(captureTransaction(captured));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ stored: 1 });
    expect(captured[0]!.strike).toBe(5800);
    expect(captured[0]!.isCall).toBe(false);
  });

  it('handles unparseable option symbols with null strike/isCall', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([
      makeOiRow({ option_symbol: 'INVALID_SYMBOL' }),
    ]);

    const captured: Array<Record<string, unknown>> = [];
    mockTransaction.mockImplementationOnce(captureTransaction(captured));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ stored: 1 });
    expect(captured[0]!.strike).toBeNull();
    expect(captured[0]!.isCall).toBeNull();
  });

  // ── Numeric parsing edge cases ────────────────────────

  it('handles non-numeric field values gracefully', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([
      makeOiRow({
        oi_diff_plain: 'not-a-number',
        curr_oi: '',
        last_oi: null,
        avg_price: '',
        prev_total_premium: 'bad',
      }),
    ]);

    const captured: Array<Record<string, unknown>> = [];
    mockTransaction.mockImplementationOnce(captureTransaction(captured));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ stored: 1 });
    // Every unparseable number binds as 0, except the two price fields,
    // which bind NULL; a good field is unchanged.
    expect(captured[0]).toMatchObject({
      oiDiff: 0,
      currOi: 0,
      lastOi: 0,
      avgPrice: null,
      prevAskVolume: 800,
      prevBidVolume: 600,
      prevMultiLegVolume: 200,
      prevTotalPremium: null,
    });
  });

  it('binds 0 for an unparseable previous-day volume (garbage, null, empty) and keeps a good premium', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([
      makeOiRow({
        prev_ask_volume: 'x',
        prev_bid_volume: null,
        prev_multi_leg_volume: '',
      }),
    ]);

    const captured: Array<Record<string, unknown>> = [];
    mockTransaction.mockImplementationOnce(captureTransaction(captured));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._json).toMatchObject({ stored: 1, skipped: 0 });
    expect(captured[0]).toMatchObject({
      prevAskVolume: 0,
      prevBidVolume: 0,
      prevMultiLegVolume: 0,
      prevTotalPremium: 5000000,
    });
  });

  // ── Existing-count read ───────────────────────────────

  it('treats an empty count result as no rows yet, and goes on to fetch and store', async () => {
    // COUNT(*) always answers one row; a driver that answers none is read as
    // 0 existing rows, not as a crash or a skip.
    mockSql.mockResolvedValueOnce([]);
    vi.mocked(uwFetch).mockResolvedValue([makeOiRow()]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(vi.mocked(uwFetch)).toHaveBeenCalledTimes(1);
    expect(res._json).toMatchObject({
      status: 'success',
      total: 1,
      stored: 1,
      skipped: 0,
    });
  });

  // ── Error handling ────────────────────────────────────

  it('returns 500 and captures exception on API fetch error', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    const err = new Error('UW API timeout');
    vi.mocked(uwFetch).mockRejectedValue(err);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(Sentry.setTag).toHaveBeenCalledWith('cron.job', 'fetch-oi-change');
    expect(logger.error).toHaveBeenCalled();
    // The wrapper's cron_health event for the failed run.
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-change threw Error',
      cronHealthEvent('fetch-oi-change', 'cron-exception'),
    );
  });

  it('reports status error, not success, when the insert transaction aborts (stored:0/skipped:all)', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch).mockResolvedValue([makeOiRow(), makeOiRow()]);
    // The whole batched transaction round-trip fails (e.g. connection drop).
    mockTransaction.mockRejectedValueOnce(new Error('connection refused'));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // storeOiChanges catches the transaction error and reports it to Sentry
    // rather than crashing the cron, but the run must say it failed (R4).
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      message: 'batch insert failed',
      stored: 0,
      skipped: 2,
    });
    expect(Sentry.captureException).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Batch oi_changes insert failed',
    );
    // The returned error files the wrapper's cron_health event.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-change returned status error',
      cronHealthEvent('fetch-oi-change', 'cron-status-error'),
    );
  });

  it('returns 500 on DB read error (existing count check)', async () => {
    mockSql.mockRejectedValueOnce(new Error('DB unavailable'));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-oi-change threw Error',
      cronHealthEvent('fetch-oi-change', 'cron-exception'),
    );
  });
});
