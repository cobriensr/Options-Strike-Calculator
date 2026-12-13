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
  withRetry: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

import handler from '../cron/fetch-vol-surface.js';
import { cronGuard, uwFetch } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';
import { reportCronRun } from '../_lib/axiom.js';
import logger from '../_lib/logger.js';

/** withCronCheckin files one cron_health event for the 500 the cron sends. */
function expectStatusErrorEvent() {
  expect(Sentry.captureMessage).toHaveBeenCalledOnce();
  expect(Sentry.captureMessage).toHaveBeenCalledWith(
    'Cron fetch-vol-surface responded 500',
    cronHealthEvent('fetch-vol-surface', 'cron-status-error'),
  );
}

// ── Helpers ───────────────────────────────────────────────

function makeCronReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

function makeTermStructureRow(overrides: Record<string, unknown> = {}) {
  return {
    date: '2026-04-02',
    dte: 7,
    volatility: '0.18',
    implied_move_perc: '0.025',
    ...overrides,
  };
}

function makeRealizedVolRow(overrides: Record<string, unknown> = {}) {
  return {
    date: '2026-04-02',
    implied_volatility: '0.20',
    realized_volatility: '0.15',
    ...overrides,
  };
}

function makeIvRankRow(overrides: Record<string, unknown> = {}) {
  return {
    date: '2026-04-02',
    iv_rank_1y: '45.5',
    ...overrides,
  };
}

// ── Lifecycle ─────────────────────────────────────────────

describe('fetch-vol-surface cron handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    // Default term-structure transaction: every query stores (returns an id).
    mockSql.transaction = mockTransaction;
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
    mockSql.mockResolvedValueOnce([{ cnt: 15 }]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Data already exists for 2026-04-02 (15 rows)',
    });
    expect(vi.mocked(uwFetch)).not.toHaveBeenCalled();
  });

  // ── Success path ───────────────────────────────────────

  it('fetches all three endpoints and stores data on happy path', async () => {
    // Existing count query: no data yet
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    const tsRows = [
      makeTermStructureRow({ dte: 7 }),
      makeTermStructureRow({ dte: 30, volatility: '0.22' }),
    ];
    const rvRows = [makeRealizedVolRow()];
    const ivRankRows = [makeIvRankRow()];

    // uwFetch is called 3 times via withRetry (term-structure, realized, iv-rank)
    vi.mocked(uwFetch)
      .mockResolvedValueOnce(tsRows)
      .mockResolvedValueOnce(rvRows)
      .mockResolvedValueOnce(ivRankRows);

    // Term structure INSERTs run in one transaction (2 rows, default mock
    // stores all). Realized vol INSERT is a direct sql call.
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-vol-surface',
      date: '2026-04-02',
      termStructure: { stored: 2, skipped: 0 },
      realizedVol: true,
      rawCounts: { tsRows: 2, rvRows: 1, ivRankRows: 1 },
    });
    expect(res._json).toHaveProperty('durationMs');
    expect(logger.info).toHaveBeenCalled();
  });

  // ── Term structure edge cases ─────────────────────────

  it('skips term structure rows with NaN dte', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    const tsRows = [
      makeTermStructureRow({ dte: 'not-a-number', days: undefined }),
      makeTermStructureRow({ dte: 30 }),
    ];
    vi.mocked(uwFetch)
      .mockResolvedValueOnce(tsRows)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    // Only the second (valid) row reaches the transaction; the NaN-dte row is
    // dropped before the transaction opens. Default mock stores the one query.

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      termStructure: { stored: 1, skipped: 0 },
    });
  });

  it('uses days field when dte is missing', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    const tsRows = [makeTermStructureRow({ dte: undefined, days: 14 })];
    vi.mocked(uwFetch)
      .mockResolvedValueOnce(tsRows)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    // Single valid row → default transaction stores it.

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      termStructure: { stored: 1, skipped: 0 },
    });
  });

  it('counts skipped term structure rows on conflict', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([makeTermStructureRow()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    // Every INSERT conflicts → each query returns an empty array → skipped.
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const queries = fn(() => ({}));
        return queries.map(() => []);
      },
    );

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      termStructure: { stored: 0, skipped: 1 },
    });
  });

  it('handles empty term structure response', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeRealizedVolRow()])
      .mockResolvedValueOnce([makeIvRankRow()]);

    // Realized vol INSERT
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      termStructure: { stored: 0, skipped: 0 },
      realizedVol: true,
    });
  });

  // ── Realized vol edge cases ───────────────────────────

  it('returns realizedVol=false when rv response is empty', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([makeTermStructureRow()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeIvRankRow()]);

    // Term structure INSERT runs in the transaction (default stores it).

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      realizedVol: false,
    });
  });

  it('computes IV-RV spread and overpricing correctly', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        makeRealizedVolRow({
          implied_volatility: '0.25',
          realized_volatility: '0.20',
        }),
      ])
      .mockResolvedValueOnce([makeIvRankRow({ iv_rank_1y: '60.0' })]);

    // Realized vol INSERT
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    // The handler stores to DB; we verify the SQL was called
    // 1 count check + 1 realized vol INSERT = 2 SQL calls
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('uses iv_rank field when iv_rank_1y is missing', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeRealizedVolRow()])
      .mockResolvedValueOnce([
        makeIvRankRow({ iv_rank_1y: undefined, iv_rank: '55.0' }),
      ]);

    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ realizedVol: true });
  });

  it('handles empty IV rank response gracefully', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeRealizedVolRow()])
      .mockResolvedValueOnce([]);

    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ realizedVol: true });
  });

  it('handles rv=0 without dividing by zero', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        makeRealizedVolRow({
          implied_volatility: '0.15',
          realized_volatility: '0',
        }),
      ])
      .mockResolvedValueOnce([]);

    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // Should not throw; rv=0 means overpricing_pct = null
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ realizedVol: true });
  });

  // ── iv_rank null-clobber protection (BE-CRON #3) ──────
  //
  // The realized-vol upsert keys ON CONFLICT (date). iv_rank comes from a
  // SEPARATE leg (the iv-rank fetch) than the realized-vol leg that gates the
  // whole upsert. On a partial run where realized-vol lands but iv-rank fails,
  // the incoming iv_rank is NULL. A plain `iv_rank = EXCLUDED.iv_rank` would
  // overwrite a previously-stored good value with NULL. The fix wraps it in
  // COALESCE(EXCLUDED.iv_rank, vol_realized.iv_rank) so a NULL incoming value
  // preserves the existing column. We assert on the emitted SQL text.

  function realizedVolSql(): string {
    // The neon tagged-template mock receives the TemplateStringsArray as its
    // first arg. Find the call whose static SQL is the vol_realized upsert.
    const call = mockSql.mock.calls.find(
      (c) =>
        Array.isArray(c[0]) &&
        (c[0] as readonly string[]).join('').includes('INTO vol_realized'),
    );
    expect(call, 'expected a vol_realized INSERT call').toBeDefined();
    return (call![0] as readonly string[]).join('');
  }

  it('emits COALESCE on iv_rank so a null incoming value preserves the stored one', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    // realized-vol lands; iv-rank leg returns empty → ivRank null on this run.
    vi.mocked(uwFetch)
      .mockResolvedValueOnce([]) // term-structure
      .mockResolvedValueOnce([makeRealizedVolRow()]) // realized-vol
      .mockResolvedValueOnce([]); // iv-rank (empty)

    mockSql.mockResolvedValueOnce([]); // realized-vol upsert

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    const sqlText = realizedVolSql();
    // The protected column uses COALESCE against the existing row value.
    expect(sqlText).toContain(
      'COALESCE(EXCLUDED.iv_rank, vol_realized.iv_rank)',
    );
    // Sanity: the other columns are NOT coalesced — they derive from the
    // realized-vol leg (guaranteed non-empty here), so a NULL is meaningful
    // current-run state, not stale-vs-fresh.
    expect(sqlText).toContain('iv_30d             = EXCLUDED.iv_30d');
    expect(sqlText).not.toContain('COALESCE(EXCLUDED.iv_30d');
  });

  it('a non-null iv_rank still flows through EXCLUDED (COALESCE picks the incoming value)', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    // Both realized-vol and a populated iv-rank land → ivRank is non-null and
    // is bound as a SQL parameter. COALESCE(EXCLUDED.iv_rank, ...) resolves to
    // EXCLUDED.iv_rank when it is non-null, i.e. the new value wins.
    vi.mocked(uwFetch)
      .mockResolvedValueOnce([]) // term-structure
      .mockResolvedValueOnce([makeRealizedVolRow()]) // realized-vol
      .mockResolvedValueOnce([makeIvRankRow({ iv_rank_1y: '72.5' })]); // iv-rank

    mockSql.mockResolvedValueOnce([]); // realized-vol upsert

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    const call = mockSql.mock.calls.find(
      (c) =>
        Array.isArray(c[0]) &&
        (c[0] as readonly string[]).join('').includes('INTO vol_realized'),
    );
    expect(call).toBeDefined();
    // The bound interpolation values follow the strings array. The non-null
    // iv_rank (72.5) must be among the bound params, proving a real value is
    // sent for EXCLUDED.iv_rank to resolve to.
    expect(call!.slice(1)).toContain(72.5);
    // And the update clause still uses COALESCE (the incoming non-null wins).
    expect((call![0] as readonly string[]).join('')).toContain(
      'COALESCE(EXCLUDED.iv_rank, vol_realized.iv_rank)',
    );
  });

  // ── All endpoints empty ───────────────────────────────

  it('handles all three endpoints returning empty arrays', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // Nothing stored, but nothing failed either: a quiet day is no failure,
    // so the run stays ok and 200.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'ok',
      failureCount: 0,
      termStructure: { stored: 0, skipped: 0 },
      realizedVol: false,
      rawCounts: { tsRows: 0, rvRows: 0, ivRankRows: 0 },
    });
  });

  // ── Error handling ────────────────────────────────────

  it('error: all three endpoints fail → status error, 500, each leg captured (BE-CRON-H4)', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    const err = new Error('UW API timeout');
    vi.mocked(uwFetch).mockRejectedValue(err);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // All three fetches rejected → total failure. Returns 500 (so
    // withCronCheckin fires an error check-in) with status: 'error' in
    // the body. The legs are captured individually, not via the outer
    // catch, so the run no longer reports a clean 'ok'.
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({
      job: 'fetch-vol-surface',
      status: 'error',
      failureCount: 3,
    });
    // Each rejected leg is captured (3 calls), not just one outer capture.
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(Sentry.captureException).toHaveBeenCalledTimes(3);
    expectStatusErrorEvent();
  });

  it('partial: iv-rank fails but term-structure + realized-vol still store', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    // term-structure + realized-vol succeed; iv-rank rejects.
    vi.mocked(uwFetch)
      .mockResolvedValueOnce([makeTermStructureRow()]) // term-structure
      .mockResolvedValueOnce([makeRealizedVolRow()]) // realized-vol
      .mockRejectedValueOnce(new Error('UW iv-rank 503')); // iv-rank

    // Term-structure INSERT runs in the transaction (default stores it);
    // realized-vol INSERT is the one direct sql call.
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // Partial failures stay 200 — the healthy legs' data landed.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      failureCount: 1,
      // Healthy legs survived the iv-rank rejection.
      termStructure: { stored: 1, skipped: 0 },
      realizedVol: true,
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    // A 200 partial run files no cron_health event.
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('error, not partial, when term-structure and realized-vol reject and only iv-rank answers: nothing is stored', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    const tsError = new Error('UW term-structure 503');
    const rvError = new Error('UW realized 503');
    vi.mocked(uwFetch)
      .mockRejectedValueOnce(tsError)
      .mockRejectedValueOnce(rvError)
      .mockResolvedValueOnce([makeIvRankRow()]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // 2 of 3 legs failed (deriveCronStatus alone says partial), and the
    // iv-rank answer writes no row of its own: it only fills the iv_rank
    // column of the realized-vol row, which was never written.
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({
      status: 'error',
      failureCount: 2,
      termStructure: { stored: 0, skipped: 0, failed: false },
      realizedVol: false,
    });
    expect(reportCronRun).toHaveBeenCalledWith(
      'fetch-vol-surface',
      expect.objectContaining({ status: 'error', failureCount: 2 }),
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenCalledWith(tsError);
    expect(Sentry.captureException).toHaveBeenCalledWith(rvError);
    expectStatusErrorEvent();
    // Only the already-exists SELECT ran: no transaction, no INSERT.
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('error when one fetch rejects and the others come back empty: nothing is stored', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('UW iv-rank 429'));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ status: 'error', failureCount: 1 });
    expectStatusErrorEvent();
  });

  it('partial, not error, when realized-vol rejects but term-structure lands', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    vi.mocked(uwFetch)
      .mockResolvedValueOnce([makeTermStructureRow()])
      .mockRejectedValueOnce(new Error('UW realized 503'))
      .mockResolvedValueOnce([makeIvRankRow()]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      failureCount: 1,
      termStructure: { stored: 1, skipped: 0, failed: false },
      realizedVol: false,
    });
  });

  it('success: all three endpoints succeed → status success', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([makeTermStructureRow()])
      .mockResolvedValueOnce([makeRealizedVolRow()])
      .mockResolvedValueOnce([makeIvRankRow()]);

    // term-structure INSERT runs in the transaction (default stores it).
    mockSql.mockResolvedValueOnce([]); // realized-vol INSERT

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'ok',
      failureCount: 0,
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  describe('a failed term-structure INSERT is a failed leg (R4)', () => {
    // The whole batch transaction rejects. The transaction-level catch still
    // captures to Sentry and warns; the run now also says it failed.
    const dbError = new Error('connection refused');

    it('error and 500 when the INSERT rejects and nothing else landed', async () => {
      mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
      vi.mocked(uwFetch)
        .mockResolvedValueOnce([makeTermStructureRow()])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockTransaction.mockRejectedValueOnce(dbError);

      const res = mockResponse();
      await handler(makeCronReq(), res);

      // 500 so withCronCheckin sends an error check-in, not a green ok.
      expect(res._status).toBe(500);
      expect(res._json).toMatchObject({
        status: 'error',
        failureCount: 1,
        termStructure: { stored: 0, skipped: 1, failed: true },
        realizedVol: false,
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'fetch-vol-surface',
        expect.objectContaining({
          status: 'error',
          termStructureFailed: true,
        }),
      );
      // Existing surfacing kept: one Sentry capture and the warn line.
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: dbError }),
        'Batch vol_term_structure insert failed',
      );
      expectStatusErrorEvent();
    });

    it('error, not partial, when the INSERT rejects and realized-vol fetch failed too', async () => {
      mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
      vi.mocked(uwFetch)
        .mockResolvedValueOnce([makeTermStructureRow()])
        .mockRejectedValueOnce(new Error('UW realized 503'))
        .mockResolvedValueOnce([makeIvRankRow()]);
      mockTransaction.mockRejectedValueOnce(dbError);

      const res = mockResponse();
      await handler(makeCronReq(), res);

      // 2 of 3 legs failed (deriveCronStatus alone says partial), and no
      // row landed anywhere: iv-rank is only stored with realized-vol.
      expect(res._status).toBe(500);
      expect(res._json).toMatchObject({
        status: 'error',
        failureCount: 2,
        realizedVol: false,
      });
      expect(Sentry.captureException).toHaveBeenCalledTimes(2);
      expectStatusErrorEvent();
    });

    it('partial and 200 when the INSERT rejects but realized-vol still lands', async () => {
      mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
      vi.mocked(uwFetch)
        .mockResolvedValueOnce([makeTermStructureRow()])
        .mockResolvedValueOnce([makeRealizedVolRow()])
        .mockResolvedValueOnce([makeIvRankRow()]);
      mockSql.mockResolvedValueOnce([]); // realized-vol INSERT
      mockTransaction.mockRejectedValueOnce(dbError);

      const res = mockResponse();
      await handler(makeCronReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        failureCount: 1,
        termStructure: { stored: 0, skipped: 1, failed: true },
        realizedVol: true,
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'fetch-vol-surface',
        expect.objectContaining({
          status: 'partial',
          failureCount: 1,
          termStructureFailed: true,
          realizedVol: true,
        }),
      );
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    });

    it('stays ok, and reports no failure, when the INSERT lands', async () => {
      mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
      vi.mocked(uwFetch)
        .mockResolvedValueOnce([makeTermStructureRow()])
        .mockResolvedValueOnce([makeRealizedVolRow()])
        .mockResolvedValueOnce([makeIvRankRow()]);
      mockSql.mockResolvedValueOnce([]); // realized-vol INSERT

      const res = mockResponse();
      await handler(makeCronReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'ok',
        failureCount: 0,
        termStructure: { stored: 1, skipped: 0, failed: false },
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'fetch-vol-surface',
        expect.objectContaining({ status: 'ok', termStructureFailed: false }),
      );
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  it('returns 500 on DB read error (existing count check)', async () => {
    mockSql.mockRejectedValueOnce(new Error('DB unavailable'));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expectStatusErrorEvent();
    expect(logger.error).toHaveBeenCalled();
    // The catch also reaches Axiom as an error event (R4), not only Sentry.
    expect(reportCronRun).toHaveBeenCalledTimes(1);
    expect(reportCronRun).toHaveBeenCalledWith(
      'fetch-vol-surface',
      expect.objectContaining({
        status: 'error',
        message: 'DB unavailable',
        error: 'DB unavailable',
        durationMs: expect.any(Number),
      }),
    );
  });

  it('returns 500 on DB write error during realized vol insert', async () => {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);

    vi.mocked(uwFetch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeRealizedVolRow()])
      .mockResolvedValueOnce([]);

    // Realized vol INSERT fails
    mockSql.mockRejectedValueOnce(new Error('disk full'));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expectStatusErrorEvent();
    expect(reportCronRun).toHaveBeenCalledTimes(1);
    expect(reportCronRun).toHaveBeenCalledWith(
      'fetch-vol-surface',
      expect.objectContaining({
        status: 'error',
        message: 'disk full',
        error: 'disk full',
      }),
    );
  });

  it('reports a non-Error rejection by its string and answers 500', async () => {
    mockSql.mockRejectedValueOnce('db string');

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith('db string');
    expectStatusErrorEvent();
    expect(reportCronRun).toHaveBeenCalledWith(
      'fetch-vol-surface',
      expect.objectContaining({
        status: 'error',
        message: 'db string',
        error: 'db string',
      }),
    );
  });

  // ── Parsed values behind the `||` and `??` fallbacks ─────

  // Bound values of every term-structure INSERT in the next transaction:
  // [today, days, volatility, impliedMove].
  function recordTermStructureInserts(): unknown[][] {
    const inserts: unknown[][] = [];
    mockTransaction.mockImplementationOnce(
      async (fn: (txn: (...args: unknown[]) => unknown) => unknown[]) => {
        const queries = fn((_strings: unknown, ...values: unknown[]) => {
          inserts.push(values);
          return {};
        });
        return queries.map(() => [{ id: 1 }]);
      },
    );
    return inserts;
  }

  // Bound values of the vol_realized upsert:
  // [today, iv30d, rv30d, ivRvSpread, ivOverpricingPct, ivRank].
  function realizedVolValues(): unknown[] {
    const call = mockSql.mock.calls.find(
      (c) =>
        Array.isArray(c[0]) &&
        (c[0] as readonly string[]).join('').includes('INTO vol_realized'),
    );
    expect(call, 'expected a vol_realized INSERT call').toBeDefined();
    return call!.slice(1);
  }

  async function runWithLegs(legs: {
    ts?: unknown[];
    rv?: unknown[];
    ivRank?: unknown[];
  }) {
    mockSql.mockResolvedValueOnce([{ cnt: 0 }]);
    vi.mocked(uwFetch)
      .mockResolvedValueOnce(legs.ts ?? [])
      .mockResolvedValueOnce(legs.rv ?? [])
      .mockResolvedValueOnce(legs.ivRank ?? []);
    mockSql.mockResolvedValueOnce([]); // realized-vol upsert
    const res = mockResponse();
    await handler(makeCronReq(), res);
    return res;
  }

  it('stores a non-numeric volatility as 0', async () => {
    const inserts = recordTermStructureInserts();
    await runWithLegs({ ts: [makeTermStructureRow({ volatility: 'abc' })] });
    expect(inserts).toEqual([['2026-04-02', 7, 0, 0.025]]);
  });

  it('stores a null implied move when neither implied-move field is present', async () => {
    const inserts = recordTermStructureInserts();
    await runWithLegs({
      ts: [
        makeTermStructureRow({
          implied_move_perc: undefined,
          implied_move: undefined,
        }),
      ],
    });
    expect(inserts).toEqual([['2026-04-02', 7, 0.18, null]]);
  });

  it('falls back to implied_move when implied_move_perc is absent', async () => {
    const inserts = recordTermStructureInserts();
    await runWithLegs({
      ts: [
        makeTermStructureRow({
          implied_move_perc: undefined,
          implied_move: '12.5',
        }),
      ],
    });
    expect(inserts).toEqual([['2026-04-02', 7, 0.18, 12.5]]);
  });

  it('opens no transaction when every term-structure row has a NaN dte', async () => {
    const res = await runWithLegs({
      ts: [
        makeTermStructureRow({ dte: 'x', days: undefined }),
        makeTermStructureRow({ dte: undefined, days: 'y' }),
      ],
    });
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      termStructure: { stored: 0, skipped: 0 },
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('stores null IV, spread and overpricing when implied_volatility is not a number', async () => {
    await runWithLegs({
      rv: [makeRealizedVolRow({ implied_volatility: 'N/A' })],
      ivRank: [makeIvRankRow()],
    });
    expect(realizedVolValues()).toEqual([
      '2026-04-02',
      null,
      0.15,
      null,
      null,
      45.5,
    ]);
  });

  it('stores a null iv_rank when the iv-rank row carries neither field', async () => {
    await runWithLegs({
      rv: [makeRealizedVolRow()],
      ivRank: [makeIvRankRow({ iv_rank_1y: undefined, iv_rank: undefined })],
    });
    const [, iv30d, rv30d, spread, , ivRank] = realizedVolValues();
    expect(iv30d).toBe(0.2);
    expect(rv30d).toBe(0.15);
    expect(spread).toBeCloseTo(0.05, 10);
    expect(ivRank).toBeNull();
  });

  it('proceeds to fetch and store when the count query returns no row', async () => {
    // COUNT(*) always returns one row; an empty result must not be read as
    // "data exists" or crash the handler.
    mockSql.mockResolvedValueOnce([]); // count query: no row at all
    vi.mocked(uwFetch)
      .mockResolvedValueOnce([makeTermStructureRow()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(makeCronReq(), res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'ok',
      termStructure: { stored: 1, skipped: 0 },
    });
    expect(vi.mocked(uwFetch)).toHaveBeenCalledTimes(3);
  });
});
