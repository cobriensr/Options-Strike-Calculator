// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: { request: vi.fn(() => vi.fn()), increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('../_lib/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/db.js')>();
  return {
    getDb: vi.fn(),
    withDbRetry: async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        if (actual.isRetryableDbError(err)) {
          throw new actual.TransientDbError(err);
        }
        throw err;
      }
    },
    TransientDbError: actual.TransientDbError,
    isRetryableDbError: actual.isRetryableDbError,
  };
});

import handler from '../journal/status.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/api-helpers.js';
import { getDb } from '../_lib/db.js';

describe('GET /api/journal/status', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns 405 for non-GET methods', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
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
  });

  it('returns connection status and table counts', async () => {
    process.env.DATABASE_URL = 'postgres://test';

    const now = new Date().toISOString();
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ now }]) // SELECT NOW()
      .mockResolvedValueOnce([
        { name: 'analyses', count: 5 },
        { name: 'market_snapshots', count: 10 },
        { name: 'outcomes', count: 2 },
        { name: 'positions', count: 0 },
      ]) // pg_stat_user_tables
      .mockResolvedValueOnce([{ latest: 18 }]); // MAX(id) from schema_migrations
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const json = res._json as Record<string, unknown>;
    expect(json.connected).toBe(true);
    expect(json.serverTime).toBe(now);
    expect(json.latestMigration).toBe(18);
    expect(json.tables).toEqual({
      analyses: 5,
      market_snapshots: 10,
      outcomes: 2,
      positions: 0,
    });
    expect((json.envVarsFound as string[]).includes('DATABASE_URL')).toBe(true);
  });

  it('filters pg_stat rows to the diagnostic allowlist', async () => {
    process.env.DATABASE_URL = 'postgres://test';
    const now = new Date().toISOString();
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ now }])
      .mockResolvedValueOnce([
        { name: 'analyses', count: 5 },
        // Pretend Postgres also has internal tables a guest shouldn't see
        { name: 'pg_internal_secret_table', count: 999 },
        { name: 'futures_trade_ticks', count: 12345 }, // not on allowlist
        { name: 'index_candles_1m', count: 80 },
      ])
      .mockResolvedValueOnce([{ latest: 18 }]);
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const json = res._json as Record<string, unknown>;
    // Allowlisted rows present
    expect((json.tables as Record<string, number>).analyses).toBe(5);
    expect((json.tables as Record<string, number>).index_candles_1m).toBe(80);
    // Non-allowlisted rows must NOT appear
    expect(
      (json.tables as Record<string, unknown>).pg_internal_secret_table,
    ).toBeUndefined();
    expect(
      (json.tables as Record<string, unknown>).futures_trade_ticks,
    ).toBeUndefined();
  });

  it('allowlists ws_flow_alerts beside its REST predecessor flow_alerts', async () => {
    // The whale-flow signal reads ws_flow_alerts; flow_alerts keeps the retired
    // cron's history.
    process.env.DATABASE_URL = 'postgres://test';
    const now = new Date().toISOString();
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ now }])
      .mockResolvedValueOnce([
        { name: 'flow_alerts', count: 41 },
        { name: 'ws_flow_alerts', count: 5200 },
      ])
      .mockResolvedValueOnce([{ latest: 18 }]);
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    expect((res._json as { tables: unknown }).tables).toEqual({
      flow_alerts: 41,
      ws_flow_alerts: 5200,
    });
  });

  it('allowlists the two live IV websocket tables', async () => {
    process.env.DATABASE_URL = 'postgres://test';
    const now = new Date().toISOString();
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ now }])
      .mockResolvedValueOnce([
        { name: 'ws_interpolated_iv', count: 3500 },
        { name: 'ws_iv_term_structure', count: 35000 },
      ])
      .mockResolvedValueOnce([{ latest: 219 }]);
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    expect((res._json as { tables: unknown }).tables).toEqual({
      ws_interpolated_iv: 3500,
      ws_iv_term_structure: 35000,
    });
  });

  it('no longer allowlists the dropped TRACE tables', async () => {
    // trace_predictions was dropped in migration #69 and trace_live_analyses
    // in #128. Were either recreated by hand, it must not reach a guest.
    process.env.DATABASE_URL = 'postgres://test';
    const now = new Date().toISOString();
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ now }])
      .mockResolvedValueOnce([
        { name: 'analyses', count: 5 },
        { name: 'trace_live_analyses', count: 7 },
        { name: 'trace_predictions', count: 3 },
      ])
      .mockResolvedValueOnce([{ latest: 18 }]);
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    expect((res._json as { tables: unknown }).tables).toEqual({ analyses: 5 });
  });

  it('reports which env vars are set', async () => {
    process.env.DATABASE_URL = 'x';
    process.env.NEON_DATABASE_URL = 'y';
    delete process.env.POSTGRES_URL;
    delete process.env.POSTGRES_PRISMA_URL;
    delete process.env.POSTGRES_URL_NON_POOLING;

    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ now: '' }]) // SELECT NOW()
      .mockResolvedValueOnce([]) // pg_stat_user_tables (empty)
      .mockResolvedValueOnce([{ latest: null }]); // schema_migrations
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    const json = res._json as { envVarsFound: string[] };
    expect(json.envVarsFound).toContain('DATABASE_URL');
    expect(json.envVarsFound).toContain('NEON_DATABASE_URL');
    expect(json.envVarsFound).not.toContain('POSTGRES_URL');
  });

  it('returns 500 with error on database failure', async () => {
    process.env.DATABASE_URL = 'postgres://test';

    vi.mocked(getDb).mockImplementation(() => {
      throw new Error('Connection refused');
    });

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(500);
    const json = res._json as Record<string, unknown>;
    expect(json.connected).toBe(false);
    expect(json.error).toBe('Database connection failed');
  });

  it('returns generic error for non-Error throws', async () => {
    vi.mocked(getDb).mockImplementation(() => {
      throw 'weird error'; // NOSONAR -- intentionally testing non-Error throw
    });

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(500);
    expect((res._json as { error: string }).error).toBe(
      'Database connection failed',
    );
  });

  // Health/diagnostic endpoint contract: a transient blip must NOT
  // soft-degrade to a 503 (which drops `connected: false`). A health check
  // reports DB-down state explicitly, so a transient timeout — like any
  // other DB failure — surfaces as a hard 500 with `connected: false`.
  it('hard-500s with connected:false on a transient db timeout (no soft-degrade)', async () => {
    process.env.DATABASE_URL = 'postgres://test';
    const mockSql = vi.fn().mockRejectedValue(new Error('db attempt timeout'));
    vi.mocked(getDb).mockReturnValue(mockSql as never);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(500);
    expect(res._headers['Retry-After']).toBeUndefined();
    expect(res._json).toEqual({
      connected: false,
      error: 'Database connection failed',
    });
  });
});
