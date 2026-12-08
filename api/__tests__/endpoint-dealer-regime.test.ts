// @vitest-environment node

/**
 * HTTP-level tests for GET /api/dealer-regime.
 *
 * Covers: method guard, owner-or-guest gate, strict-schema rejection of
 * unexpected query params, happy path with mapped numeric rows,
 * empty-table path, and error propagation. The query helper
 * (getLatestDealerRegime) is fully exercised through this endpoint.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
  isMarketOpen: vi.fn(() => false),
  setCacheHeaders: vi.fn(
    (res: { setHeader: (k: string, v: string) => unknown }) => {
      res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=60');
      res.setHeader('Vary', 'Cookie');
    },
  ),
}));

import { isMarketOpen, setCacheHeaders } from '../_lib/api-helpers.js';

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
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import handler from '../dealer-regime.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/api-helpers.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { dealerRegimeQuerySchema } from '../_lib/validation.js';

function fakeRow(
  ticker: 'SPX' | 'SPY' | 'QQQ',
  overrides: Record<string, unknown> = {},
) {
  return {
    ticker,
    ts: '2026-05-01T20:04:33.280Z',
    spot: '7230.0000',
    zero_gamma: '7187.4727',
    confidence: '0.392',
    net_gamma_at_spot: '3500000000.00',
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
  vi.mocked(isMarketOpen).mockReturnValue(false);
  vi.mocked(setCacheHeaders).mockClear();
  mockSql.mockReset();
});

describe('GET /api/dealer-regime', () => {
  // ── Method guard ────────────────────────────────────────────

  it('returns 405 for non-GET methods', async () => {
    const req = mockRequest({ method: 'POST', query: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(res._json).toMatchObject({ error: 'GET only' });
  });

  // ── Auth guard ─────────────────────────────────────────────

  it('short-circuits when owner-or-guest guard rejects', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValueOnce(true);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Validation ─────────────────────────────────────────────

  it('returns 400 when an unexpected query param is supplied', async () => {
    // Strict schema rejects unknown keys (date/at are the only allowed
    // optional params); anything else produces a clean 400.
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when date format is wrong', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: '05/01/2026' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when at parameter is not a valid ISO datetime', async () => {
    const req = mockRequest({ method: 'GET', query: { at: 'noon' } });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('answers 400 with the generic text when a failed parse carries no issue', async () => {
    // zod always reports an issue for a failed parse, so only a stubbed parse
    // reaches the handler's fallback message.
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    const parse = vi
      .spyOn(dealerRegimeQuerySchema, 'safeParse')
      .mockReturnValueOnce({ success: false, error: { issues: [] } } as never);
    const res = mockResponse();

    await handler(mockRequest({ method: 'GET', query: {} }), res);
    parse.mockRestore();

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Invalid query' });
    expect(res._headers['Cache-Control']).toBe('no-store');
    expect(done).toHaveBeenCalledWith({ status: 400 });
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Empty path ─────────────────────────────────────────────

  it('returns 200 with empty rows when table has no data', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      date: null,
      at: null,
      rows: [],
      asOf: expect.any(String),
    });
  });

  it('echoes date + at back in the response when scrubbed', async () => {
    mockSql.mockResolvedValueOnce([fakeRow('SPX')]);
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', at: '2026-05-01T20:00:00Z' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      date: '2026-05-01',
      at: '2026-05-01T20:00:00Z',
    });
  });

  // ── Happy path ─────────────────────────────────────────────

  it('returns mapped rows ordered to match ZERO_GAMMA_TICKERS', async () => {
    // Return out of order; the helper re-orders to match the canonical
    // SPX, SPY, QQQ sequence.
    mockSql.mockResolvedValueOnce([
      fakeRow('QQQ', { spot: '674.0000', zero_gamma: '667.3309' }),
      fakeRow('SPX', { spot: '7230.0000', zero_gamma: null }),
      fakeRow('SPY', { spot: '720.6000', zero_gamma: '705.6628' }),
    ]);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      rows: Array<Record<string, unknown>>;
      asOf: string;
    };
    const rows = body.rows;
    expect(rows.map((r) => r.ticker)).toEqual(['SPX', 'SPY', 'QQQ']);

    // Spot-check numeric coercion on the SPX row (zero_gamma was null).
    expect(rows[0]).toMatchObject({
      ticker: 'SPX',
      spot: 7230,
      zeroGamma: null,
      confidence: 0.392,
      netGammaAtSpot: 3500000000,
    });
    expect(rows[1]).toMatchObject({ ticker: 'SPY', spot: 720.6 });
  });

  it('omits absent tickers without padding the response', async () => {
    // Cron has only run for SPX; the response should contain just SPX.
    mockSql.mockResolvedValueOnce([fakeRow('SPX')]);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { rows: Array<{ ticker: string }> };
    expect(body.rows.map((r) => r.ticker)).toEqual(['SPX']);
  });

  // ── Filter variants ────────────────────────────────────────

  it('runs the date-only query when only date is supplied', async () => {
    mockSql.mockResolvedValueOnce([fakeRow('SPX')]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const [strings, ...params] = mockSql.mock.calls[0]!;
    const text = (strings as string[]).join('?');
    expect(text).toContain('America/New_York');
    expect(text).not.toContain('ts <=');
    expect(params).toContain('2026-05-01');
    expect(res._json).toMatchObject({
      date: '2026-05-01',
      at: null,
      rows: [{ ticker: 'SPX' }],
    });
  });

  it('runs the at-only query when only at is supplied', async () => {
    mockSql.mockResolvedValueOnce([fakeRow('SPX')]);
    const req = mockRequest({
      method: 'GET',
      query: { at: '2026-05-01T20:00:00Z' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const [strings, ...params] = mockSql.mock.calls[0]!;
    const text = (strings as string[]).join('?');
    expect(text).toContain('ts <=');
    expect(text).not.toContain('America/New_York');
    expect(params).toContain('2026-05-01T20:00:00Z');
    expect(res._json).toMatchObject({
      date: null,
      at: '2026-05-01T20:00:00Z',
      rows: [{ ticker: 'SPX' }],
    });
  });

  // ── Row mapping from driver values ─────────────────────────

  it('serializes a Date ts from the driver as an ISO string', async () => {
    mockSql.mockResolvedValueOnce([
      fakeRow('SPX', { ts: new Date('2026-05-01T20:04:33.280Z') }),
    ]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: {} }), res);

    const body = res._json as { rows: Array<{ ts: unknown }> };
    expect(body.rows[0]!.ts).toBe('2026-05-01T20:04:33.280Z');
  });

  it('passes an unparseable ts through verbatim and still maps the other fields', async () => {
    mockSql.mockResolvedValueOnce([fakeRow('SPX', { ts: 'not-a-time' })]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: {} }), res);

    expect(res._status).toBe(200);
    const body = res._json as { rows: Array<Record<string, unknown>> };
    expect(body.rows[0]).toMatchObject({
      ticker: 'SPX',
      ts: 'not-a-time',
      spot: 7230,
      zeroGamma: 7187.4727,
    });
  });

  it('accepts JS numbers for the nullable numeric columns', async () => {
    mockSql.mockResolvedValueOnce([fakeRow('SPX', { zero_gamma: 7187.4727 })]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: {} }), res);

    const body = res._json as { rows: Array<{ zeroGamma: unknown }> };
    expect(body.rows[0]!.zeroGamma).toBe(7187.4727);
  });

  it('maps non-finite NUMERIC strings to null, not NaN', async () => {
    // Postgres NUMERIC can hold NaN; the driver returns it as the string 'NaN'.
    mockSql.mockResolvedValueOnce([
      fakeRow('SPX', { confidence: 'NaN', net_gamma_at_spot: 'abc' }),
    ]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: {} }), res);

    const body = res._json as {
      rows: Array<{ confidence: unknown; netGammaAtSpot: unknown }>;
    };
    expect(body.rows[0]!.confidence).toBeNull();
    expect(body.rows[0]!.netGammaAtSpot).toBeNull();
  });

  // ── Cache headers ──────────────────────────────────────────

  it('uses 30s edge cache during market hours', async () => {
    vi.mocked(isMarketOpen).mockReturnValueOnce(true);
    mockSql.mockResolvedValueOnce([fakeRow('SPX')]);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);
    // setCacheHeaders(res, sMaxAgeSec, swrSec) — match positional args.
    expect(setCacheHeaders).toHaveBeenCalledWith(res, 30, 60);
  });

  it('uses 300s edge cache off-hours', async () => {
    vi.mocked(isMarketOpen).mockReturnValueOnce(false);
    mockSql.mockResolvedValueOnce([fakeRow('SPX')]);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(setCacheHeaders).toHaveBeenCalledWith(res, 300, 60);
  });

  // ── Error propagation ──────────────────────────────────────

  it('returns 500 when the DB query throws', async () => {
    mockSql.mockRejectedValueOnce(new Error('Connection refused'));
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});
