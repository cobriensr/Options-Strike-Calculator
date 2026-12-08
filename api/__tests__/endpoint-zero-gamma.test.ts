// @vitest-environment node

/**
 * HTTP-level tests for GET /api/zero-gamma (the read endpoint).
 *
 * The sibling file `zero-gamma.test.ts` tests the pure computeZeroGammaLevel()
 * calculator from Task A; this file exercises the request handler: method
 * guard, bot check, owner-gate, Zod validation, and the happy path.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// ── Mocks ────────────────────────────────────────────────

vi.mock('../_lib/api-helpers.js', () => ({
  isMarketOpen: vi.fn(() => false),
  setCacheHeaders: vi.fn(
    (res: { setHeader: (k: string, v: string) => unknown }) => {
      res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=60');
      res.setHeader('Vary', 'Cookie');
    },
  ),
}));

// The withDbReader wrapper imports the guard from guest-auth.js directly, so
// the guard mock must live there for the wrapper's call to be intercepted.
vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

// The wrapper's default reader limiter lives in auth-helpers.js. Keep the rest
// of that module real and spy on the limiter, to pin the limit this route sets.
vi.mock('../_lib/auth-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/auth-helpers.js')>()),
  rejectIfRateLimited: vi.fn().mockResolvedValue(false),
}));

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  TransientDbError: class TransientDbError extends Error {
    constructor(cause: unknown) {
      super(cause instanceof Error ? cause.message : String(cause));
      this.name = 'TransientDbError';
      this.cause = cause;
    }
  },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) =>
      cb({ setTransactionName: vi.fn(), setTag: vi.fn() }),
    ),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()), increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import handler from '../zero-gamma.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/guest-auth.js';
import { isMarketOpen, setCacheHeaders } from '../_lib/api-helpers.js';
import { zeroGammaQuerySchema } from '../_lib/validation.js';
import { rejectIfRateLimited } from '../_lib/auth-helpers.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import { TransientDbError } from '../_lib/db.js';

// ── Tests ─────────────────────────────────────────────────

describe('GET /api/zero-gamma', () => {
  beforeEach(() => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    mockSql.mockReset();
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 405 for POST', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  it('returns 403 when botid detects a bot', async () => {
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

  it('returns 401 for non-owner', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(401);
    // Owner gate must fire before any DB read.
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects invalid ticker with 400', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { ticker: 'not-a-ticker!' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('allows 120 a minute per client, double the reader default, for the three-ticker fan-out', async () => {
    vi.mocked(rejectIfRateLimited).mockClear();
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();

    await handler(req, res);

    expect(rejectIfRateLimited).toHaveBeenCalledTimes(1);
    expect(rejectIfRateLimited).toHaveBeenCalledWith(
      req,
      res,
      'reader:/api/zero-gamma',
      120,
    );
  });

  // These three run the real isOwner (auth-helpers.js is only partly mocked), so
  // the exemption is driven by a real cookie against OWNER_SECRET.
  describe('owner exemption from the reader limit', () => {
    const SECRET = 'reader-limit-test-owner-secret-0123456789';

    beforeEach(() => {
      vi.stubEnv('OWNER_SECRET', SECRET);
      vi.mocked(rejectIfRateLimited).mockClear();
      mockSql.mockResolvedValueOnce([]);
    });

    it('a request carrying the owner cookie is not limited', async () => {
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'GET',
          headers: { cookie: `sc-owner=${SECRET}` },
        }),
        res,
      );

      expect(res._status).toBe(200);
      expect(rejectIfRateLimited).not.toHaveBeenCalled();
    });

    it.each([
      ['a wrong owner cookie', { cookie: 'sc-owner=not-the-owner-secret' }],
      ['no cookie', {}],
    ])('%s is limited at 120', async (_name, headers) => {
      const req = mockRequest({ method: 'GET', headers });
      const res = mockResponse();

      await handler(req, res);

      expect(res._status).toBe(200);
      expect(rejectIfRateLimited).toHaveBeenCalledTimes(1);
      expect(rejectIfRateLimited).toHaveBeenCalledWith(
        req,
        res,
        'reader:/api/zero-gamma',
        120,
      );
    });
  });

  it('returns empty payload for owner when no rows exist', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    const body = res._json as {
      latest: unknown;
      history: unknown[];
    };
    expect(body.latest).toBeNull();
    expect(body.history).toEqual([]);
  });

  it('returns latest + history for owner on happy path', async () => {
    // Rows come back DESC by ts (latest first) — matches the SQL query.
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'SPX',
        spot: '7105.25',
        zero_gamma: '7102.5',
        confidence: '0.82',
        net_gamma_at_spot: '-150000000',
        gamma_curve: [
          { spot: 7100, netGamma: 1_000_000 },
          { spot: 7110, netGamma: -1_000_000 },
        ],
        ts: '2026-04-23T14:30:00Z',
      },
      {
        ticker: 'SPX',
        spot: '7104.0',
        zero_gamma: '7101.0',
        confidence: '0.75',
        net_gamma_at_spot: '-120000000',
        gamma_curve: [
          { spot: 7100, netGamma: 900_000 },
          { spot: 7110, netGamma: -900_000 },
        ],
        ts: '2026-04-23T14:25:00Z',
      },
    ]);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      latest: {
        ticker: string;
        spot: number;
        zeroGamma: number | null;
        confidence: number | null;
        netGammaAtSpot: number | null;
        ts: string;
      };
      history: Array<{ ticker: string; ts: string }>;
    };
    expect(body.latest.ticker).toBe('SPX');
    expect(body.latest.spot).toBe(7105.25);
    expect(body.latest.zeroGamma).toBe(7102.5);
    expect(body.latest.confidence).toBe(0.82);
    expect(body.latest.netGammaAtSpot).toBe(-150_000_000);
    expect(body.latest.ts).toBe('2026-04-23T14:30:00.000Z');
    expect(body.history).toHaveLength(2);
  });

  it('rejects malformed date with 400', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '04/22/2026' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('filters by ET calendar date — boundary row that rolls over to next UTC day', async () => {
    // 2026-04-23T01:00:00Z = 2026-04-22 21:00 ET (a Tuesday afternoon
    // write). The query must match `date=2026-04-22` against the ET date,
    // not the UTC date. Mock returns the row as if the SQL filter accepted
    // it; the assertion is that the handler's query template uses the
    // AT TIME ZONE conversion (a no-op at this layer, but the row coming
    // back without throwing means the handler accepted the date param).
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'SPX',
        spot: '7100.0',
        zero_gamma: '7095.0',
        confidence: '0.6',
        net_gamma_at_spot: '0',
        gamma_curve: [],
        ts: '2026-04-23T01:00:00Z',
      },
    ]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-22' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as {
      latest: { ts: string };
      history: unknown[];
    };
    expect(body.latest.ts).toBe('2026-04-23T01:00:00.000Z');
    expect(body.history).toHaveLength(1);

    // Verify the handler used the ET-converted comparison in its query
    // template. The first arg to the tagged-template `mockSql` call is the
    // strings array; we look for the AT TIME ZONE clause.
    const sqlStrings = (mockSql.mock.calls[0]?.[0] ?? []) as string[];
    const fullSql = sqlStrings.join('?');
    expect(fullSql).toMatch(/AT TIME ZONE 'America\/New_York'/);
  });

  it('uses ASC order and last-of-day as latest when date is provided', async () => {
    // For a date query the handler issues an ASC-ordered SELECT and treats
    // the LAST row as `latest`. Mock returns rows in chronological order.
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'SPX',
        spot: '7100.0',
        zero_gamma: '7095.0',
        confidence: '0.6',
        net_gamma_at_spot: '0',
        gamma_curve: [],
        ts: '2026-04-22T13:30:00Z',
      },
      {
        ticker: 'SPX',
        spot: '7115.0',
        zero_gamma: '7102.0',
        confidence: '0.7',
        net_gamma_at_spot: '0',
        gamma_curve: [],
        ts: '2026-04-22T20:55:00Z',
      },
    ]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-22' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as {
      latest: { spot: number; ts: string };
      history: unknown[];
    };
    // Last of the day = highest ts in the mocked ASC array.
    expect(body.latest.spot).toBe(7115.0);
    expect(body.latest.ts).toBe('2026-04-22T20:55:00.000Z');
    expect(body.history).toHaveLength(2);
  });

  it('returns 500 and captures exception on DB error', async () => {
    const dbError = new Error('connection refused');
    mockSql.mockRejectedValueOnce(dbError);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    expect(logger.error).toHaveBeenCalled();
  });

  it('returns 503 with Retry-After (and skips Sentry) on a transient DB error', async () => {
    mockSql.mockRejectedValueOnce(
      new TransientDbError(new Error('db attempt timeout')),
    );

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(503);
    expect(res._headers['Retry-After']).toBe('5');
    expect(res._json).toEqual({
      error: 'temporarily unavailable',
      transient: true,
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  describe('driver value shapes', () => {
    type Latest = {
      ts: string;
      zeroGamma: number | null;
      confidence: number | null;
      netGammaAtSpot: number | null;
    };

    function row(over: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        ticker: 'SPX',
        spot: '7105.25',
        zero_gamma: '7102.5',
        confidence: '0.82',
        net_gamma_at_spot: '-150000000',
        gamma_curve: [],
        ts: '2026-04-23T14:30:00Z',
        ...over,
      };
    }

    async function latestFor(over: Record<string, unknown>): Promise<Latest> {
      mockSql.mockResolvedValueOnce([row(over)]);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET' }), res);
      expect(res._status).toBe(200);
      return (res._json as { latest: Latest }).latest;
    }

    it('serialises a Date timestamp (the Neon TIMESTAMPTZ shape) as ISO', async () => {
      const latest = await latestFor({
        ts: new Date('2026-04-23T14:30:00Z'),
      });
      expect(latest.ts).toBe('2026-04-23T14:30:00.000Z');
    });

    it('returns an unparsable timestamp string unchanged', async () => {
      const latest = await latestFor({ ts: 'not-a-date' });
      expect(latest.ts).toBe('not-a-date');
    });

    it('keeps null solver outputs as null, not 0', async () => {
      // zero_gamma, confidence and net_gamma_at_spot are NULL when the solver
      // found no crossing.
      const latest = await latestFor({
        zero_gamma: null,
        confidence: null,
        net_gamma_at_spot: null,
      });
      expect(latest.zeroGamma).toBeNull();
      expect(latest.confidence).toBeNull();
      expect(latest.netGammaAtSpot).toBeNull();
    });

    it('passes numeric driver values through', async () => {
      const latest = await latestFor({
        zero_gamma: 7102.5,
        confidence: 0.82,
        net_gamma_at_spot: -150_000_000,
      });
      expect(latest.zeroGamma).toBe(7102.5);
      expect(latest.confidence).toBe(0.82);
      expect(latest.netGammaAtSpot).toBe(-150_000_000);
    });

    it('reads a NaN NUMERIC as null rather than NaN', async () => {
      const latest = await latestFor({ net_gamma_at_spot: 'NaN' });
      expect(latest.netGammaAtSpot).toBeNull();
    });
  });

  it('answers 200 with an empty payload for a date that has no rows', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-23' } }),
      res,
    );
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ latest: null, history: [] });
  });

  it('caches for 30 s (stale 60 s) while the market is open', async () => {
    vi.mocked(isMarketOpen).mockReturnValueOnce(true);
    vi.mocked(setCacheHeaders).mockClear();
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    expect(setCacheHeaders).toHaveBeenCalledWith(res, 30, 60);
  });

  it('caches for 300 s (stale 60 s) while the market is closed', async () => {
    vi.mocked(isMarketOpen).mockReturnValueOnce(false);
    vi.mocked(setCacheHeaders).mockClear();
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    expect(setCacheHeaders).toHaveBeenCalledWith(res, 300, 60);
  });

  it('answers 400 "Invalid query" when a failed parse carries no issue message', async () => {
    // A real failed safeParse always carries an issue; this pins the fallback
    // text for outside input (the guard stays; checked at the module seam).
    const parseSpy = vi
      .spyOn(zeroGammaQuerySchema, 'safeParse')
      .mockReturnValueOnce({
        success: false,
        error: { issues: [] },
      } as never);
    try {
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET', query: {} }), res);
      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid query' });
      expect(res._headers['Cache-Control']).toBe('no-store');
      expect(mockSql).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });
});
