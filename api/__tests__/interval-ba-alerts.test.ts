// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse, isolationScopeStub } from './helpers';

// ── Mocks ─────────────────────────────────────────────────────
// The GET handler's owner-or-guest guard runs inside withDbReader (which
// imports from `../_lib/guest-auth.js`); the owner-only POST ack handler
// imports guardOwnerEndpoint from `../_lib/api-helpers.js`. The real auth
// tier is covered in owner-only-writes.test.ts.
const { guardOwnerOrGuestEndpoint, guardOwnerEndpoint } = vi.hoisted(() => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
  guardOwnerEndpoint: vi.fn().mockResolvedValue(false),
}));
vi.mock('../_lib/guest-auth.js', () => ({ guardOwnerOrGuestEndpoint }));
vi.mock('../_lib/api-helpers.js', () => ({ guardOwnerEndpoint }));

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  TransientDbError: class TransientDbError extends Error {
    constructor(cause?: unknown) {
      super('transient');
      this.name = 'TransientDbError';
      this.cause = cause;
    }
  },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) => cb(isolationScopeStub())),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()), increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import getHandler, { _internal } from '../interval-ba-alerts.js';
import ackHandler from '../interval-ba-alerts-ack.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

// Single raw row matching the migration #144 column shape — NUMERIC
// and BIGINT columns arrive from Neon as strings, dates as Date
// instances. The endpoint coerces all of them into JS-native values
// before responding. `id` is BIGSERIAL so it ships as a string; the
// response must convert it to a number so the frontend can round-trip
// it back to /api/interval-ba-alerts-ack (Zod schema rejects strings).
const RAW_ROW = {
  id: '42',
  option_chain: 'SPXW260512C07360000',
  ticker: 'SPXW',
  option_type: 'C',
  strike: '7360.000',
  expiry: new Date('2026-05-12T00:00:00Z'),
  bucket_start: new Date('2026-05-12T17:05:00Z'),
  bucket_end: new Date('2026-05-12T17:10:00Z'),
  fired_at: new Date('2026-05-12T17:08:42Z'),
  ratio_pct: '79.03',
  ask_premium: '1225000.00',
  total_premium: '1550000.00',
  trade_count: 5,
  top_trade_premium: '560040.00',
  top_trade_size: 780,
  top_trade_executed_at: new Date('2026-05-12T17:08:41Z'),
  top_trade_is_sweep: true,
  top_trade_is_floor: false,
  underlying_price: '7355.00',
  confluence_tickers: null,
  acknowledged: false,
};

describe('GET /api/interval-ba-alerts', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    mockSql.mockReset();
  });

  it('returns 405 for POST', async () => {
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'POST' }), res);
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
    await getHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(403);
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
    await getHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns shaped alerts for today when no since param', async () => {
    mockSql.mockResolvedValue([RAW_ROW]);

    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as { alerts: Record<string, unknown>[] };
    expect(body.alerts).toHaveLength(1);
    const alert = body.alerts[0]!;
    // BIGSERIAL id coerced from string to JS number so the frontend
    // can JSON.stringify it back to the ack endpoint.
    expect(alert.id).toBe(42);
    // NUMERIC columns coerced to JS numbers.
    expect(alert.strike).toBe(7360);
    expect(alert.ratio_pct).toBe(79.03);
    expect(alert.ask_premium).toBe(1225000);
    expect(alert.total_premium).toBe(1550000);
    expect(alert.top_trade_premium).toBe(560040);
    expect(alert.underlying_price).toBe(7355);
    // Date columns ISO-stringified.
    expect(alert.bucket_start).toBe('2026-05-12T17:05:00.000Z');
    expect(alert.expiry).toBe('2026-05-12');
    // Severity derived from total_premium >= $1M → extreme.
    expect(alert.severity).toBe('extreme');
    // Identity fields pass through.
    expect(alert.option_chain).toBe('SPXW260512C07360000');
    expect(alert.option_type).toBe('C');
    expect(alert.top_trade_is_sweep).toBe(true);
  });

  it('uses ?since= branch when timestamp provided', async () => {
    mockSql.mockResolvedValue([]);
    const since = '2026-05-12T17:00:00Z';

    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET', query: { since } }), res);

    expect(res._status).toBe(200);
    // The SQL tag receives the raw template — we just assert it was called
    // (one call to sql for the query). Branch selection is exercised by
    // not crashing on the alt path.
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it("limits the since query to today's ET expiry", async () => {
    // Rebuilt history and tape-added rows carry past-day expiries but a fired_at
    // later than an open tab's cursor. Without the expiry bound the chime would
    // fire for them. 02:30Z is still the previous ET day (22:30 EDT), so a UTC
    // date slice would bind '2026-05-13' and fail this.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-13T02:30:00Z'));
    try {
      mockSql.mockResolvedValue([]);
      const since = '2026-05-12T17:00:00Z';

      const res = mockResponse();
      await getHandler(mockRequest({ method: 'GET', query: { since } }), res);

      expect(res._status).toBe(200);
      expect(mockSql).toHaveBeenCalledTimes(1);
      const call = mockSql.mock.calls[0] as unknown[];
      const strings = call[0] as TemplateStringsArray;
      // Placeholders in order: the cursor, then today's ET expiry.
      expect(strings.join('?')).toMatch(
        /WHERE a\.fired_at > \?\s+AND a\.expiry = \?/,
      );
      expect(call.slice(1)).toEqual([since, '2026-05-12']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns 400 for a malformed ?since= without touching the DB (AUD-M42)', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await getHandler(
      mockRequest({ method: 'GET', query: { since: 'not-a-timestamp' } }),
      res,
    );

    expect(res._status).toBe(400);
    expect((res._json as { error: string }).error).toContain('since');
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('sets Cache-Control: no-store header', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    expect(res._headers['Cache-Control']).toBe('no-store');
  });

  it('returns { alerts: [] } when no rows', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ alerts: [] });
  });

  it('returns 500 and captures exception on DB error', async () => {
    const dbError = new Error('connection refused');
    mockSql.mockRejectedValue(dbError);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    expect(logger.error).toHaveBeenCalled();
  });

  it('soft-degrades a transient DB blip to 503 + Retry-After (no Sentry)', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    const { TransientDbError } = await import('../_lib/db.js');
    mockSql.mockRejectedValue(new TransientDbError(new Error('fetch failed')));
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(503);
    expect(res._json).toMatchObject({ transient: true });
    expect(res._headers['Retry-After']).toBe('5');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('coalesces null confluence_tickers to empty array', async () => {
    // Legacy rows pre-Phase-3 surface with confluence_tickers=null in
    // the raw row; the API should expose them as [] so the frontend
    // can rely on a stable string[] shape.
    mockSql.mockResolvedValue([{ ...RAW_ROW, confluence_tickers: null }]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    const body = res._json as { alerts: Record<string, unknown>[] };
    expect(body.alerts[0]!.confluence_tickers).toEqual([]);
  });

  it('passes through populated confluence_tickers array', async () => {
    mockSql.mockResolvedValue([
      { ...RAW_ROW, confluence_tickers: ['QQQ', 'SPY'] },
    ]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    const body = res._json as { alerts: Record<string, unknown>[] };
    expect(body.alerts[0]!.confluence_tickers).toEqual(['QQQ', 'SPY']);
  });

  // The live endpoint mirrors the historical-feed contract: a LEFT JOIN LATERAL
  // on index_price_at supplies the SPX close of the latest closed 1m bar (the
  // 09:30 bar's open inside its first minute) so SPXW rows render an ITM/OTM
  // pill consistent with SPY/QQQ rows (UW does not emit a spot for SPXW
  // ticks). Both query branches (banner poll and full list) carry a copy.
  it.each([
    ['full list', {}],
    ['since poll', { since: '2026-05-12T17:00:00Z' }],
  ])(
    'fills the SPXW underlying_price from index_price_at (%s)',
    async (_label, query) => {
      mockSql.mockResolvedValue([]);
      const res = mockResponse();
      await getHandler(mockRequest({ method: 'GET', query }), res);
      expect(res._status).toBe(200);
      expect(mockSql).toHaveBeenCalledTimes(1);
      const call = mockSql.mock.calls.at(-1) as unknown[];
      const strings = call[0] as TemplateStringsArray | undefined;
      const sqlText = (strings ?? []).join(' ');
      expect(sqlText).toContain("index_price_at('SPX', a.expiry, a.fired_at)");
      expect(sqlText).toContain("a.ticker = 'SPXW'");
      expect(sqlText).toMatch(
        /LEFT JOIN LATERAL \(\s*SELECT price AS close\s+FROM index_price_at\('SPX', a\.expiry, a\.fired_at\)\s+WHERE a\.ticker = 'SPXW'\s*\) spx ON TRUE/,
      );
      expect(sqlText).toContain('COALESCE(a.underlying_price, spx.close)');
      // The old nearest-prior lookup took a bar still forming at fired_at.
      expect(sqlText).not.toContain('c.timestamp <= a.fired_at');
      expect(sqlText).not.toContain('index_candles_1m');
    },
  );

  it('preserves null top_trade_* and underlying_price', async () => {
    mockSql.mockResolvedValue([
      {
        ...RAW_ROW,
        top_trade_premium: null,
        top_trade_size: null,
        top_trade_executed_at: null,
        top_trade_is_sweep: null,
        top_trade_is_floor: null,
        underlying_price: null,
      },
    ]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);
    const body = res._json as { alerts: Record<string, unknown>[] };
    const alert = body.alerts[0]!;
    expect(alert.top_trade_premium).toBeNull();
    expect(alert.top_trade_size).toBeNull();
    expect(alert.top_trade_executed_at).toBeNull();
    expect(alert.underlying_price).toBeNull();
  });

  it('reads numbers and ISO strings the same as the driver strings and Dates', async () => {
    // The driver's production shapes are a numeric string and a Date; a number
    // or an ISO string must come out the same.
    mockSql.mockResolvedValue([
      {
        ...RAW_ROW,
        id: 42,
        strike: 7360,
        ratio_pct: 79.03,
        ask_premium: 1225000,
        total_premium: 1550000,
        top_trade_premium: 560040,
        underlying_price: 7355,
        expiry: '2026-05-12T00:00:00.000Z',
        bucket_start: '2026-05-12T17:05:00.000Z',
        bucket_end: '2026-05-12T17:10:00.000Z',
        fired_at: '2026-05-12T17:08:42Z',
        top_trade_executed_at: '2026-05-12T17:08:41Z',
      },
    ]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as { alerts: Record<string, unknown>[] };
    const alert = body.alerts[0]!;
    expect(alert.id).toBe(42);
    expect(alert.strike).toBe(7360);
    expect(alert.ratio_pct).toBe(79.03);
    expect(alert.ask_premium).toBe(1225000);
    expect(alert.total_premium).toBe(1550000);
    expect(alert.top_trade_premium).toBe(560040);
    expect(alert.underlying_price).toBe(7355);
    expect(alert.severity).toBe('extreme');
    // An ISO expiry string is cut to its date; the other strings pass through.
    expect(alert.expiry).toBe('2026-05-12');
    expect(alert.bucket_start).toBe('2026-05-12T17:05:00.000Z');
    expect(alert.bucket_end).toBe('2026-05-12T17:10:00.000Z');
    expect(alert.fired_at).toBe('2026-05-12T17:08:42Z');
    expect(alert.top_trade_executed_at).toBe('2026-05-12T17:08:41Z');
  });

  it('falls back to 0, an empty string and null for values of no known shape', async () => {
    // A mocked row: the real columns are NOT NULL or Dates, so these shapes
    // never leave Postgres, but a driver change must not crash the feed.
    mockSql.mockResolvedValue([
      {
        ...RAW_ROW,
        total_premium: null,
        bucket_end: undefined,
        fired_at: null,
        top_trade_executed_at: 5,
      },
    ]);
    const res = mockResponse();
    await getHandler(mockRequest({ method: 'GET' }), res);

    expect(res._status).toBe(200);
    const body = res._json as { alerts: Record<string, unknown>[] };
    const alert = body.alerts[0]!;
    expect(alert.total_premium).toBe(0);
    expect(alert.severity).toBe('warning');
    expect(alert.bucket_end).toBe('');
    expect(alert.fired_at).toBe('');
    expect(alert.top_trade_executed_at).toBeNull();
  });
});

describe('severity derivation', () => {
  it('< $500K → warning', () => {
    expect(_internal.deriveSeverity(250_000)).toBe('warning');
    expect(_internal.deriveSeverity(499_999)).toBe('warning');
  });

  it('$500K <= total < $1M → critical', () => {
    expect(_internal.deriveSeverity(500_000)).toBe('critical');
    expect(_internal.deriveSeverity(999_999)).toBe('critical');
  });

  it('>= $1M → extreme', () => {
    expect(_internal.deriveSeverity(1_000_000)).toBe('extreme');
    expect(_internal.deriveSeverity(5_000_000)).toBe('extreme');
  });
});

describe('POST /api/interval-ba-alerts-ack', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(guardOwnerEndpoint).mockResolvedValue(false);
    mockSql.mockReset();
  });

  it('returns 405 for GET', async () => {
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'POST only' });
  });

  it('returns 401 for a non-owner (via guard)', async () => {
    vi.mocked(guardOwnerEndpoint).mockImplementation(async (_req, res) => {
      res.status(401).json({ error: 'Not authenticated' });
      return true;
    });
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: { id: 1 } }), res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid body (no id)', async () => {
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: {} }), res);
    expect(res._status).toBe(400);
    const body = res._json as { error: string; issues?: unknown };
    expect(body.error).toBe('Invalid request body');
    expect(body.issues).toBeDefined();
  });

  it('returns 400 for non-integer id', async () => {
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: { id: 1.5 } }), res);
    expect(res._status).toBe(400);
  });

  it('returns 400 for negative id', async () => {
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: { id: -1 } }), res);
    expect(res._status).toBe(400);
  });

  it('acknowledges and returns id when row exists', async () => {
    mockSql.mockResolvedValue([{ id: 42 }]);
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: { id: 42 } }), res);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ acknowledged: 42 });
    expect(res._headers['Cache-Control']).toBe('no-store');
  });

  it('returns 404 when row missing', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: { id: 999 } }), res);
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Alert not found' });
  });

  it('returns 500 and captures exception on DB error', async () => {
    const dbError = new Error('connection refused');
    mockSql.mockRejectedValue(dbError);
    const res = mockResponse();
    await ackHandler(mockRequest({ method: 'POST', body: { id: 1 } }), res);
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
  });
});
