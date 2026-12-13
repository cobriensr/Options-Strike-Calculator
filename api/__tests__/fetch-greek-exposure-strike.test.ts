// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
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
    captureException: vi.fn(),
    setTag: vi.fn(),
    captureMessage: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockUwFetch, mockCronGuard, mockCheckDataQuality } = vi.hoisted(() => ({
  mockUwFetch: vi.fn(),
  mockCronGuard: vi.fn(),
  mockCheckDataQuality: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: mockUwFetch,
  cronGuard: mockCronGuard,
  checkDataQuality: mockCheckDataQuality,
  withRetry: vi.fn((fn: () => unknown) => fn()),
}));

import handler from '../cron/fetch-greek-exposure-strike.js';

// ── Fixture factory ──────────────────────────────────────────

const makeStrikeRow = (
  strike = '6800',
  callGex = '6105.1409',
  putGex = '-699.9181',
) => ({
  date: '2026-04-10',
  expiry: '2026-04-10',
  strike,
  dte: 0,
  call_gex: callGex,
  put_gex: putGex,
  call_delta: '394699.3301',
  put_delta: '-75428.0846',
  call_charm: '-1025514.4594',
  put_charm: '-117569.0952',
  call_vanna: '165653.1431',
  put_vanna: '18991.1969',
});

// ── Helpers ──────────────────────────────────────────────────

/** Default guard result returned by a passing cronGuard mock */
const GUARD = { apiKey: 'test-uw-key', today: '2026-04-10' };

describe('fetch-greek-exposure-strike handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Default: cronGuard passes
    mockCronGuard.mockReturnValue(GUARD);
    // Default: uwFetch returns empty
    mockUwFetch.mockResolvedValue([]);
    // Default: direct-call mockSql (the data-quality SELECT) returns a stored row
    mockSql.mockResolvedValue([{ strike: '6800' }]);
    // Default: transaction runs each per-row query and returns one stored
    // row ([{ strike }]) per INSERT — mirrors Neon's sql.transaction contract.
    mockSql.transaction = mockTransaction;
    mockTransaction.mockImplementation(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        return queries.map(() => [{ strike: '6800' }]);
      },
    );
    mockCheckDataQuality.mockResolvedValue(undefined);
  });

  // ── Auth guard ─────────────────────────────────────────────

  it('returns 401 when cronGuard returns null (not authorized)', async () => {
    // cronGuard already wrote the 401 response and returned null
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    });

    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(401);
    expect(res._json).toMatchObject({ error: 'Unauthorized' });
    // uwFetch must never be called when guard fails
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  // ── Empty API response ─────────────────────────────────────

  it('returns 200 when no rows are fetched (empty API response)', async () => {
    mockUwFetch.mockResolvedValue([]);
    // No INSERT rows needed; data-quality SELECT still runs
    mockSql.mockResolvedValue([{ total: '0', nonzero: '0' }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ fetched: 0, stored: 0, skipped: 0 });
    // Data-quality SELECT still fires even with zero rows
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockCheckDataQuality).toHaveBeenCalledOnce();
  });

  // ── Happy path: store with computed values ─────────────────

  it('returns 200 and stores rows with correct computed values', async () => {
    const row = makeStrikeRow('6800', '6105.1409', '-699.9181');
    mockUwFetch.mockResolvedValue([row]);

    // QC SELECT (direct mockSql call after the transaction)
    mockSql.mockResolvedValue([{ total: '1', nonzero: '1' }]);

    // Capture the interpolated values bound to the per-row INSERT inside the
    // transaction (Neon's tagged-template signature: (strings, ...values)).
    let insertValues: unknown[] = [];
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = (..._args: unknown[]) => {
          insertValues = _args.slice(1);
          return {};
        };
        const queries = fn(txnFn);
        return queries.map(() => [{ strike: '6800' }]);
      },
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ fetched: 1, stored: 1, skipped: 0 });

    // One transaction (the INSERT batch) + one direct QC SELECT.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSql).toHaveBeenCalledTimes(1);

    // Inspect the interpolated values passed to the per-row INSERT template.
    const values = insertValues;

    const callGex = 6105.1409;
    const putGex = -699.9181;
    const expectedNetGex = callGex + putGex;
    const expectedAbsGex = Math.abs(callGex) + Math.abs(putGex);
    const expectedCallGexFraction = callGex / expectedAbsGex;

    // net_gex
    expect(values).toContain(expectedNetGex);
    // abs_gex
    expect(values).toContain(expectedAbsGex);
    // call_gex_fraction
    expect(
      values.some(
        (v: unknown) =>
          typeof v === 'number' &&
          Math.abs((v as number) - expectedCallGexFraction) < 1e-9,
      ),
    ).toBe(true);
  });

  // ── Zero-GEX filter ────────────────────────────────────────

  it('filters out zero-GEX strikes (call_gex and put_gex both 0.0000)', async () => {
    const zeroRow = makeStrikeRow('5000', '0.0000', '0.0000');
    const validRow = makeStrikeRow('6800', '6105.1409', '-699.9181');
    mockUwFetch.mockResolvedValue([zeroRow, validRow]);

    // QC SELECT (direct mockSql call); transaction default stores each row
    mockSql.mockResolvedValue([{ total: '1', nonzero: '1' }]);

    // Capture the number of INSERTs that reached the transaction.
    let insertCount = 0;
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = () => ({});
        const queries = fn(txnFn);
        insertCount = queries.length;
        return queries.map(() => [{ strike: '6800' }]);
      },
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // fetched = 2 (raw from API), stored = 1 (zeroRow excluded before INSERT)
    expect(res._json).toMatchObject({ fetched: 2, stored: 1, skipped: 0 });

    // Only one INSERT should reach the transaction (the valid row); the
    // zero-GEX row is filtered before storeStrikeRows runs.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(insertCount).toBe(1);
  });

  it('keeps a strike where only call_gex is 0.0000 (put_gex is non-zero)', async () => {
    const halfZeroRow = makeStrikeRow('6500', '0.0000', '-1234.5678');
    mockUwFetch.mockResolvedValue([halfZeroRow]);

    // QC SELECT (direct mockSql call); transaction default stores the row
    mockSql.mockResolvedValue([{ total: '1', nonzero: '1' }]);

    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ fetched: 1, stored: 1 });
  });

  // ── Transaction abort → all rows skipped (atomic batch) ────

  it('skips the entire batch when the transaction aborts', async () => {
    const { Sentry } = await import('../_lib/sentry.js');
    const goodRow = makeStrikeRow('6800', '6105.1409', '-699.9181');
    const badRow = makeStrikeRow('6900', '100.0000', '-50.0000');
    mockUwFetch.mockResolvedValue([goodRow, badRow]);

    // The whole transaction rejects — the INSERT batch is atomic, so a single
    // failed row aborts every row (stored = 0, skipped = all). The store
    // helper catches it, reports via Sentry, and returns the all-skipped tuple.
    mockTransaction.mockRejectedValueOnce(new Error('unique violation'));
    // QC SELECT (direct mockSql call) still runs afterward.
    mockSql.mockResolvedValue([{ total: '0', nonzero: '0' }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // A failed write is an error, not a success (R4): the run answers 200 but
    // says it failed, with the Sentry capture kept.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      message: 'batch insert failed',
      fetched: 2,
      stored: 0,
      skipped: 2,
    });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'unique violation' }),
    );
    // The returned error files the wrapper's cron_health event.
    expect(Sentry.captureMessage).toHaveBeenCalledOnce();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-greek-exposure-strike returned status error',
      cronHealthEvent('fetch-greek-exposure-strike', 'cron-status-error'),
    );
    // The data-quality read still ran after the failed write.
    expect(mockCheckDataQuality).toHaveBeenCalledOnce();
  });

  it('answers 500, captures the upstream error and inserts nothing when the UW fetch throws', async () => {
    const { Sentry } = await import('../_lib/sentry.js');
    const outage = new Error('UW 503');
    mockUwFetch.mockRejectedValue(outage);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ job: 'fetch-greek-exposure-strike' });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(outage);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-greek-exposure-strike threw Error',
      cronHealthEvent('fetch-greek-exposure-strike', 'cron-exception'),
    );
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockCheckDataQuality).not.toHaveBeenCalled();
  });

  it('reports success when every strike lands', async () => {
    mockUwFetch.mockResolvedValue([makeStrikeRow()]);
    mockSql.mockResolvedValue([{ total: '1', nonzero: '1' }]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);

    expect(res._json).toMatchObject({ status: 'success', stored: 1 });
    expect(res._json).not.toHaveProperty('message');
  });

  it('counts a strike whose upsert returned no row as skipped, not stored, and still reports success', async () => {
    // RETURNING strike gives one row per upsert on a healthy run. A statement
    // that returns no row (a driver or constraint surprise) is counted as
    // skipped rather than stored; it is not a failed write.
    mockUwFetch.mockResolvedValue([
      makeStrikeRow('6800'),
      makeStrikeRow('6805'),
    ]);
    mockSql.mockResolvedValue([{ total: '2', nonzero: '2' }]);
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        fn(() => ({}));
        return [[{ strike: '6800' }], []];
      },
    );

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      fetched: 2,
      stored: 1,
      skipped: 1,
    });
  });

  // ── Zero GEX spelled other than '0.0000' ───────────────────

  it('stores a strike whose zero GEX is spelled "0" with a null call_gex_fraction', async () => {
    // The string filter only drops '0.0000' on both sides; UW can spell zero
    // another way, and such a strike reaches the INSERT with abs_gex 0.
    mockUwFetch.mockResolvedValue([makeStrikeRow('6800', '0', '0')]);
    mockSql.mockResolvedValue([{ total: '1', nonzero: '0' }]);

    let insertValues: unknown[] = [];
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const txnFn = (..._args: unknown[]) => {
          insertValues = _args.slice(1);
          return {};
        };
        const queries = fn(txnFn);
        return queries.map(() => [{ strike: '6800' }]);
      },
    );

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);

    expect(res._json).toMatchObject({ fetched: 1, stored: 1, skipped: 0 });
    // [net_gex, net_delta, net_charm, net_vanna, abs_gex, call_gex_fraction]
    expect(insertValues.slice(12)).toEqual([
      0,
      394699.3301 + -75428.0846,
      -1025514.4594 + -117569.0952,
      165653.1431 + 18991.1969,
      0,
      null,
    ]);
  });

  // ── The UW extractor ───────────────────────────────────────

  it('hands uwFetch an extractor that returns the body data array, for today and today’s expiry', async () => {
    const row = makeStrikeRow();
    mockUwFetch.mockImplementation(
      async (
        _key: string,
        _path: string,
        extract: (body: { data: unknown }) => unknown,
      ) => extract({ data: [row] }),
    );
    mockSql.mockResolvedValue([{ total: '1', nonzero: '1' }]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);

    expect(res._json).toMatchObject({ fetched: 1, stored: 1 });
    expect(mockUwFetch).toHaveBeenCalledWith(
      'test-uw-key',
      '/stock/SPX/greek-exposure/strike-expiry?date=2026-04-10&expiry=2026-04-10',
      expect.any(Function),
    );
    const extract = mockUwFetch.mock.calls[0]![2] as (body: {
      data: unknown;
    }) => unknown;
    expect(extract({ data: [1, 2] })).toEqual([1, 2]);
  });

  // ── Largest-magnitude GEX strike logging ───────────────────

  it('computes and logs the largest-magnitude GEX strike when rows > 1', async () => {
    const { default: logger } = await import('../_lib/logger.js');
    // Two rows with different total absolute GEX magnitudes
    const smallRow = makeStrikeRow('6700', '100.0000', '-50.0000');
    const largeRow = makeStrikeRow('6800', '6105.1409', '-699.9181');
    mockUwFetch.mockResolvedValue([smallRow, largeRow]);

    // Transaction default stores both rows; QC SELECT is the direct mockSql call
    mockSql.mockResolvedValue([{ total: '2', nonzero: '2' }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Logger should have been called with the largest strike (6800) net GEX info
    expect(vi.mocked(logger).info).toHaveBeenCalledWith(
      expect.objectContaining({ strike: '6800' }),
      'Largest-magnitude strike net GEX',
    );
  });

  // ── DB error ───────────────────────────────────────────────

  it('returns 500 on unexpected DB error and reports via Sentry', async () => {
    const { Sentry } = await import('../_lib/sentry.js');
    const { default: logger } = await import('../_lib/logger.js');

    const row = makeStrikeRow();
    mockUwFetch.mockResolvedValue([row]);

    // Make withRetry (which calls storeStrikeRows) propagate the error by
    // having the INSERT throw and also the QC SELECT throw so the outer try/catch fires.
    // We re-override withRetry for this test to propagate errors as the real impl would.
    const { withRetry } = await import('../_lib/api-helpers.js');
    vi.mocked(withRetry).mockImplementationOnce(async (fn) => {
      // first withRetry call = uwFetch — let it succeed
      return fn();
    });
    vi.mocked(withRetry).mockImplementationOnce(async () => {
      // second withRetry call = storeStrikeRows — throw
      throw new Error('DB connection lost');
    });

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalled();
    expect(Sentry.setTag).toHaveBeenCalledWith(
      'cron.job',
      'fetch-greek-exposure-strike',
    );
    expect(logger.error).toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-greek-exposure-strike threw Error',
      cronHealthEvent('fetch-greek-exposure-strike', 'cron-exception'),
    );
  });
});
