// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse, isolationScopeStub } from './helpers';

// ── Mocks ─────────────────────────────────────────────────────
// The guard now runs inside withDbReader, which imports it directly from
// `../_lib/guest-auth.js`. Mock THAT module so the wrapper's guard call is
// intercepted (mocking the `api-helpers.js` re-export barrel would not).
vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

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

import handler, { _internal } from '../interval-ba-feed.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/guest-auth.js';
import { Sentry } from '../_lib/sentry.js';

const RAW_ROW = {
  id: 1,
  option_chain: 'SPXW260327C05800000',
  ticker: 'SPXW',
  option_type: 'C',
  strike: '5800.000',
  expiry: new Date('2026-03-27T00:00:00Z'),
  bucket_start: new Date('2026-03-27T17:05:00Z'),
  bucket_end: new Date('2026-03-27T17:10:00Z'),
  fired_at: new Date('2026-03-27T17:06:24Z'),
  ratio_pct: '85.50',
  ask_premium: '1200000.00',
  total_premium: '1400000.00',
  trade_count: 8,
  top_trade_premium: '600000.00',
  top_trade_size: 1000,
  top_trade_executed_at: new Date('2026-03-27T17:06:23Z'),
  top_trade_is_sweep: true,
  top_trade_is_floor: false,
  underlying_price: '5795.00',
  confluence_tickers: null,
};

describe('GET /api/interval-ba-feed', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    mockSql.mockReset();
  });

  it('returns 405 for POST', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
  });

  it('returns 401 for non-owner-or-guest', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 when date is missing', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(400);
  });

  it('returns 400 for malformed date', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026/03/27' } }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 400 for malformed time', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', startTime: '8:30am' },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 400 when endTime <= startTime', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: {
          date: '2026-03-27',
          startTime: '12:00',
          endTime: '12:00',
        },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns shaped alerts + summary on success', async () => {
    mockSql.mockResolvedValue([RAW_ROW]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as {
      alerts: Record<string, unknown>[];
      summary: Record<string, number>;
    };
    expect(body.alerts).toHaveLength(1);
    const alert = body.alerts[0]!;
    expect(alert.option_chain).toBe('SPXW260327C05800000');
    expect(alert.strike).toBe(5800);
    expect(alert.ratio_pct).toBe(85.5);
    expect(alert.total_premium).toBe(1400000);
    expect(alert.severity).toBe('extreme');
    expect(alert.expiry).toBe('2026-03-27');
    expect(body.summary).toEqual({
      count: 1,
      total_premium: 1400000,
      extreme: 1,
      critical: 0,
      warning: 0,
    });
  });

  it('filters by option_type when provided', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', optionType: 'P' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    // The SQL branch with the option_type filter was used (1 call).
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('ignores invalid optionType (treats as both)', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', optionType: 'X' },
      }),
      res,
    );
    expect(res._status).toBe(200);
  });

  it('sets Cache-Control: no-store', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._headers['Cache-Control']).toBe('no-store');
  });

  it('returns 500 + captures on DB error', async () => {
    mockSql.mockRejectedValue(new Error('pg down'));
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('soft-degrades a transient DB blip to 503 + Retry-After (no Sentry)', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    const { TransientDbError } = await import('../_lib/db.js');
    mockSql.mockRejectedValue(new TransientDbError(new Error('fetch failed')));
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._status).toBe(503);
    expect(res._json).toMatchObject({ transient: true });
    expect(res._headers['Retry-After']).toBe('5');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  // Phase 5: confluence_tickers pass-through + ?confluenceOnly=1 filter.
  it('coalesces null confluence_tickers to [] in response', async () => {
    mockSql.mockResolvedValue([RAW_ROW]); // confluence_tickers=null
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    const body = res._json as { alerts: Record<string, unknown>[] };
    expect(body.alerts[0]!.confluence_tickers).toEqual([]);
  });

  it('passes populated confluence_tickers through unchanged', async () => {
    mockSql.mockResolvedValue([
      { ...RAW_ROW, confluence_tickers: ['SPY', 'QQQ'] },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    const body = res._json as { alerts: Record<string, unknown>[] };
    expect(body.alerts[0]!.confluence_tickers).toEqual(['SPY', 'QQQ']);
  });

  it('?confluenceOnly=1 binds the confluence gate into the SQL', async () => {
    // SQL now applies the filter — the mock returns only what the
    // filtered query would return (just the partnered row).
    mockSql.mockResolvedValue([
      { ...RAW_ROW, id: 12, confluence_tickers: ['SPY'] },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', confluenceOnly: '1' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    // The SQL template must contain the confluence gate so the LIMIT
    // operates against the filtered set, not the full universe.
    const call = mockSql.mock.calls.at(-1) as unknown[];
    const strings = call[0] as TemplateStringsArray | undefined;
    const sqlText = (strings ?? []).join(' ');
    expect(sqlText).toContain('confluence_tickers IS NOT NULL');
    // Aliased to `a` after the WITH base CTE was introduced for the
    // SPXW→SPX spot fallback.
    expect(sqlText).toContain('cardinality(a.confluence_tickers)');
    const body = res._json as {
      alerts: Array<{ id: number }>;
      summary: { count: number };
    };
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]!.id).toBe(12);
    expect(body.summary.count).toBe(1);
  });

  it('confluenceOnly=1 does NOT apply a JS post-filter (SQL gate is authoritative)', async () => {
    // Regression-proofing: if someone re-adds a JS .filter() on top of
    // the SQL gate, this test fails. We feed the mock a row with empty
    // confluence_tickers — a row that the real SQL gate would never
    // return, but the mock returns regardless. If JS-side filtering is
    // re-introduced, this row gets dropped and the assertion fails.
    mockSql.mockResolvedValue([{ ...RAW_ROW, id: 99, confluence_tickers: [] }]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', confluenceOnly: '1' },
      }),
      res,
    );
    const body = res._json as { alerts: Array<{ id: number }> };
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]!.id).toBe(99);
  });

  it('confluenceOnly with no value or wrong value leaves the gate off (NULL sentinel)', async () => {
    mockSql.mockResolvedValue([
      { ...RAW_ROW, id: 1, confluence_tickers: null },
      { ...RAW_ROW, id: 2, confluence_tickers: ['SPY'] },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', confluenceOnly: 'yes' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    // The gate compiles to `(NULL::text IS NULL OR …)` so Postgres
    // short-circuits to TRUE — every row passes. Verify the bound
    // parameter is null.
    const call = mockSql.mock.calls.at(-1) as unknown[];
    const params = call.slice(1) as Array<unknown>;
    expect(params).toContain(null);
    const body = res._json as { alerts: Array<{ id: number }> };
    expect(body.alerts).toHaveLength(2);
  });

  // SPXW underlying_price fallback — the SELECT COALESCEs the on-row
  // underlying_price with the SPX close of the latest closed 1m bar (the 09:30
  // bar's open inside its first minute) via LEFT JOIN LATERAL on
  // index_price_at. Both query branches (any side, one side) carry a copy.
  it.each([
    ['both sides', {}],
    ['one side', { optionType: 'C' }],
  ])(
    'fills the SPXW underlying_price from index_price_at (%s)',
    async (_label, extraQuery) => {
      mockSql.mockResolvedValue([]);
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-03-27', ...extraQuery },
        }),
        res,
      );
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
      expect(sqlText).toContain('effective_spot AS underlying_price');
      // The old nearest-prior lookup took a bar still forming at fired_at.
      expect(sqlText).not.toContain('c.timestamp <= a.fired_at');
      expect(sqlText).not.toContain('index_candles_1m');
    },
  );

  // Moneyness filter — single-select chip on the UI. Compiles to a
  // `(NULL::text IS NULL OR …)` gate against the COALESCEd spot.
  it('?moneyness=ITM binds the ITM gate into the SQL', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', moneyness: 'ITM' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const call = mockSql.mock.calls.at(-1) as unknown[];
    const params = call.slice(1) as Array<unknown>;
    expect(params).toContain('ITM');
  });

  it('?moneyness=OTM binds the OTM gate into the SQL', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', moneyness: 'OTM' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const call = mockSql.mock.calls.at(-1) as unknown[];
    const params = call.slice(1) as Array<unknown>;
    expect(params).toContain('OTM');
  });

  it('?moneyness with junk value leaves the gate off (NULL sentinel)', async () => {
    mockSql.mockResolvedValue([RAW_ROW]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-03-27', moneyness: 'wat' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const call = mockSql.mock.calls.at(-1) as unknown[];
    const params = call.slice(1) as Array<unknown>;
    // The bound moneyness param is null on bad input, so Postgres
    // short-circuits the gate to TRUE and every row passes.
    expect(params).toContain(null);
    const body = res._json as { alerts: Array<unknown> };
    expect(body.alerts).toHaveLength(1);
  });

  it.each([
    ['250000', 250000],
    ['-5', 0],
    ['abc', 0],
  ])(
    '?minPremium=%s binds %s as the premium floor',
    async (minPremium, bound) => {
      mockSql.mockResolvedValue([]);
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-03-27', minPremium },
        }),
        res,
      );
      expect(res._status).toBe(200);
      const call = mockSql.mock.calls.at(-1) as unknown[];
      const params = call.slice(1) as Array<unknown>;
      expect(params).toContain(bound);
      // A negative or non-numeric floor never reaches the query as is.
      expect(params).not.toContain(-5);
      expect(params.some((p) => typeof p === 'number' && Number.isNaN(p))).toBe(
        false,
      );
    },
  );

  it('answers 400 for a calendar-invalid date that passes the format check', async () => {
    // 2026-02-31 matches YYYY-MM-DD but rolls over, so no CT wall-clock
    // instant exists for it.
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-02-31' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'invalid date' });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('preserves null top-trade fields and underlying price', async () => {
    mockSql.mockResolvedValue([
      {
        ...RAW_ROW,
        top_trade_premium: null,
        top_trade_executed_at: null,
        underlying_price: null,
      },
    ]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._status).toBe(200);
    const alert = (res._json as { alerts: Record<string, unknown>[] })
      .alerts[0]!;
    expect(alert.top_trade_premium).toBeNull();
    expect(alert.top_trade_executed_at).toBeNull();
    expect(alert.underlying_price).toBeNull();
  });

  it('counts a row with no total premium as 0 and a warning', async () => {
    // A mocked row: the column is NOT NULL, but a driver change must not turn
    // the whole feed into NaN.
    mockSql.mockResolvedValue([{ ...RAW_ROW, total_premium: null }]);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-03-27' } }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as {
      alerts: Record<string, unknown>[];
      summary: { total_premium: number; warning: number };
    };
    expect(body.alerts[0]!.total_premium).toBe(0);
    expect(body.alerts[0]!.severity).toBe('warning');
    expect(body.summary.total_premium).toBe(0);
    expect(body.summary.warning).toBe(1);
  });
});

describe('shapeRow', () => {
  it('passes ISO strings through and cuts the expiry to its date', () => {
    const shaped = _internal.shapeRow({
      ...RAW_ROW,
      expiry: '2026-03-27T00:00:00.000Z',
      bucket_start: '2026-03-27T17:05:00.000Z',
      bucket_end: '2026-03-27T17:10:00.000Z',
      fired_at: '2026-03-27T17:06:24Z',
    });
    expect(shaped.expiry).toBe('2026-03-27');
    expect(shaped.bucket_start).toBe('2026-03-27T17:05:00.000Z');
    expect(shaped.bucket_end).toBe('2026-03-27T17:10:00.000Z');
    expect(shaped.fired_at).toBe('2026-03-27T17:06:24Z');
  });

  it('turns a timestamp of no known shape into an empty string', () => {
    // Mock-only: the columns are NOT NULL TIMESTAMPTZ and arrive as Dates.
    const shaped = _internal.shapeRow({
      ...RAW_ROW,
      bucket_end: undefined as unknown as string,
    });
    expect(shaped.bucket_end).toBe('');
  });

  it('coerces BIGSERIAL id string to number', () => {
    // Neon's serverless driver returns BIGINT as a string to preserve
    // precision. The FeedAlert contract types id as number, so the
    // shape function must coerce — otherwise downstream code that
    // round-trips the id (e.g. a future bulk-ack POST) would ship a
    // quoted string and trip Zod number checks.
    const shaped = _internal.shapeRow({ ...RAW_ROW, id: '12345' });
    expect(shaped.id).toBe(12345);
    expect(typeof shaped.id).toBe('number');
  });
});

describe('parseTimeToMinutes', () => {
  it.each([
    ['00:00', 0],
    ['08:30', 510],
    ['15:00', 900],
    ['23:59', 1439],
    // The handler's TIME_RE check keeps these out; the helper still reads a
    // missing minutes part as 0.
    ['8', 480],
  ])('%s is %i minutes after midnight', (time, minutes) => {
    expect(_internal.parseTimeToMinutes(time)).toBe(minutes);
  });
});

describe('summary derivation', () => {
  it('counts by severity bucket', () => {
    const make = (tp: number) =>
      _internal.shapeRow({ ...RAW_ROW, total_premium: tp });
    const alerts = [
      make(2_000_000), // extreme
      make(900_000), // critical
      make(700_000), // critical
      make(300_000), // warning
      make(50_000), // warning
    ];
    const s = _internal.buildSummary(alerts);
    expect(s).toEqual({
      count: 5,
      total_premium: 2_000_000 + 900_000 + 700_000 + 300_000 + 50_000,
      extreme: 1,
      critical: 2,
      warning: 2,
    });
  });
});
