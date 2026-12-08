// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// ── Mocks ────────────────────────────────────────────────

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) => cb({ setTransactionName: vi.fn() })),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()) },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn() },
}));

import handler from '../darkpool-levels.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

// ── Helpers ───────────────────────────────────────────────

function makeDbRow(overrides: Record<string, unknown> = {}) {
  return {
    level: 6575,
    total_premium: '1300000000',
    trade_count: 13,
    total_shares: 2000000,
    latest_time: '2026-04-02T16:30:00Z',
    updated_at: '2026-04-02T16:35:00Z',
    // The real query attaches MAX(updated_at) OVER () to every row.
    // Tests that care about meta.lastUpdated override this; others
    // inherit the default which mirrors the row's own updated_at.
    max_updated_at: '2026-04-02T16:35:00Z',
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────

describe('GET /api/darkpool-levels', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    mockSql.mockReset();
  });

  it('echoes ?symbol=NDX in the response body', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { symbol: 'NDX' } }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as { symbol: string };
    expect(body.symbol).toBe('NDX');
  });

  it('defaults symbol to SPX for garbage ?symbol= param', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { symbol: 'garbage' } }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as { symbol: string };
    expect(body.symbol).toBe('SPX');
  });

  it('returns 405 for POST', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  it('returns 403 when bot detected (via guard)', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(403).json({ error: 'Access denied' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'Access denied' });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 401 for non-owner (via guard)', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('uses date query param when provided', async () => {
    mockSql.mockResolvedValue([makeDbRow()]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-28' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as { date: string };
    expect(body.date).toBe('2026-03-28');
  });

  it('rejects invalid date format', async () => {
    mockSql.mockResolvedValue([]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: 'not-a-date' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as { date: string };
    expect(body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('returns levels sorted by premium', async () => {
    const rows = [
      makeDbRow({
        level: 6575,
        total_premium: '1300000000',
      }),
      makeDbRow({
        level: 6555,
        total_premium: '248000000',
      }),
    ];
    mockSql.mockResolvedValue(rows);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      levels: Array<Record<string, unknown>>;
      date: string;
    };
    expect(body.levels).toHaveLength(2);
    expect(body.date).toBeDefined();

    expect(body.levels[0]).toMatchObject({
      spxLevel: 6575,
      totalPremium: 1_300_000_000,
      tradeCount: 13,
    });

    expect(body.levels[1]).toMatchObject({
      spxLevel: 6555,
      totalPremium: 248_000_000,
    });
  });

  it('converts string DB values to numbers', async () => {
    mockSql.mockResolvedValue([makeDbRow()]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    const level = (res._json as { levels: Array<Record<string, unknown>> })
      .levels[0]!;
    expect(typeof level.spxLevel).toBe('number');
    expect(typeof level.totalPremium).toBe('number');
    expect(typeof level.tradeCount).toBe('number');
    expect(typeof level.totalShares).toBe('number');
  });

  it('returns empty levels when no data for today', async () => {
    mockSql.mockResolvedValue([]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as { levels: unknown[] };
    expect(body.levels).toEqual([]);
  });

  it('sets Cache-Control: no-store header', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._headers['Cache-Control']).toBe('no-store');
  });

  it('returns 500 and captures exception on DB error', async () => {
    const dbError = new Error('connection refused');
    mockSql.mockRejectedValue(dbError);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    expect(logger.error).toHaveBeenCalled();
  });

  it('calls scope.setTransactionName', async () => {
    const setTransactionName = vi.fn();
    (Sentry.withIsolationScope as ReturnType<typeof vi.fn>).mockImplementation(
      (
        cb: (scope: {
          setTransactionName: typeof setTransactionName;
        }) => unknown,
      ) => cb({ setTransactionName }),
    );
    mockSql.mockResolvedValue([]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(setTransactionName).toHaveBeenCalledWith('GET /api/darkpool-levels');
  });

  it('includes latestTime and updatedAt in response', async () => {
    mockSql.mockResolvedValue([
      makeDbRow({
        latest_time: '2026-04-02T18:00:00Z',
        updated_at: '2026-04-02T18:05:00Z',
      }),
    ]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    const level = (res._json as { levels: Array<Record<string, unknown>> })
      .levels[0]!;
    expect(level.latestTime).toBe('2026-04-02T18:00:00Z');
    expect(level.updatedAt).toBe('2026-04-02T18:05:00Z');
  });

  // Regression: the badge on the dark pool panel used to derive its
  // timestamp from levels[0].updatedAt (the highest-premium row). On
  // days where the top row is a big anchor level that gets its only
  // prints early, that timestamp freezes while the cron is still
  // writing lower-ranked levels. The endpoint now surfaces
  // MAX(updated_at) across all rows via a window column, so the badge
  // reflects the cron's actual last successful write.
  it('returns meta.lastUpdated from the max_updated_at window column', async () => {
    // Top row is a stale anchor level; a smaller level was UPSERTed
    // much more recently, and its updated_at is what the window emits.
    mockSql.mockResolvedValue([
      makeDbRow({
        level: 6575,
        total_premium: '1300000000',
        updated_at: '2026-04-02T13:30:00Z',
        max_updated_at: '2026-04-02T19:58:00Z',
      }),
      makeDbRow({
        level: 6555,
        total_premium: '248000000',
        updated_at: '2026-04-02T19:58:00Z',
        max_updated_at: '2026-04-02T19:58:00Z',
      }),
    ]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      meta: { lastUpdated: string | null };
    };
    expect(body.meta.lastUpdated).toBe('2026-04-02T19:58:00Z');
  });

  it('returns meta.lastUpdated as null when no rows match', async () => {
    mockSql.mockResolvedValue([]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    const body = res._json as { meta: { lastUpdated: string | null } };
    expect(body.meta.lastUpdated).toBeNull();
  });

  describe('?time= cutoff', () => {
    /** The values bound into the one query the handler ran. */
    function boundValues(): unknown[] {
      return (mockSql.mock.calls[0] as unknown[]).slice(1);
    }

    it('binds a valid HH:MM as the as-of cutoff for the date', async () => {
      mockSql.mockResolvedValue([]);

      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-04-02', time: '10:30' },
        }),
        mockResponse(),
      );

      expect(boundValues()).toContain('2026-04-02 10:30:00');
    });

    it('ignores a time that is not HH:MM and runs the whole-day query', async () => {
      mockSql.mockResolvedValue([]);

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-04-02', time: '1030' },
        }),
        res,
      );

      expect(res._status).toBe(200);
      expect(
        boundValues().filter(
          (v) => typeof v === 'string' && /\d{2}:\d{2}:00$/.test(v),
        ),
      ).toEqual([]);
    });
  });

  it('omits the SPX-only spxLevel alias for another selector', async () => {
    mockSql.mockResolvedValue([makeDbRow()]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { symbol: 'NDX' } }),
      res,
    );

    const body = res._json as { levels: Array<Record<string, unknown>> };
    expect(body.levels).toHaveLength(1);
    expect(body.levels[0]!.level).toBe(6575);
    expect(body.levels[0]).not.toHaveProperty('spxLevel');
  });
});
