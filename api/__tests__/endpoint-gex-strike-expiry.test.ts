// @vitest-environment node

/**
 * HTTP-level tests for GET /api/gex-strike-expiry.
 *
 * Covers method guard, owner-or-guest gate, Zod validation paths,
 * empty-result path, happy path (with and without `at`), and error
 * propagation. The query helper itself is light enough not to need a
 * separate unit-test file — its behavior is fully exercised through
 * the endpoint here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  // Bypass the retry wrapper at the endpoint test level — retry
  // semantics get unit-tested in db-retry.test.ts where fake timers
  // can advance the backoff sleeps deterministically.
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>) => fn()),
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

import handler, { _resetCacheForTests } from '../gex-strike-expiry.js';
import {
  guardOwnerOrGuestEndpoint,
  isMarketOpen,
  setCacheHeaders,
} from '../_lib/api-helpers.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { _resetTimestampsCache } from '../_lib/db-gex-strike-expiry.js';
import { gexStrikeExpiryQuerySchema } from '../_lib/validation.js';

function fakeRow(strike: number, ts: string, ticker = 'SPY') {
  return {
    ticker,
    expiry: '2026-05-01',
    strike: String(strike),
    ts_minute: ts,
    price: '722.18',
    call_gamma_oi: '174792.59',
    put_gamma_oi: '-1172037.66',
    call_charm_oi: '85658181.72',
    put_charm_oi: '-315259003.37',
    call_vanna_oi: '-6103.51',
    put_vanna_oi: '1337727.64',
    call_gamma_vol: '15596.81',
    put_gamma_vol: '-236.69',
    call_charm_vol: '-326871.58',
    put_charm_vol: '-68457.78',
    call_vanna_vol: '2063.13',
    put_vanna_vol: '845.06',
    call_gamma_ask_vol: '-4064.62',
    call_gamma_bid_vol: '11532.18',
    put_gamma_ask_vol: '-140.95',
    put_gamma_bid_vol: '95.73',
    call_charm_ask_vol: '85184.72',
    call_charm_bid_vol: '-241686.87',
    put_charm_ask_vol: '-59412.37',
    put_charm_bid_vol: '9045.42',
    call_vanna_ask_vol: '-537.66',
    call_vanna_bid_vol: '1525.46',
    put_vanna_ask_vol: '523.79',
    put_vanna_bid_vol: '-321.27',
    // SQL-side LAG ratios: 0.05 → +5% etc. Each value is the ratio
    // returned from `(net_gamma / |LAG(net_gamma, N)|) - 1`; the
    // server multiplies by 100 before responding.
    gamma_delta_1m: '0.0125',
    gamma_delta_5m: '0.04',
    gamma_delta_10m: '0.075',
    gamma_delta_15m: '0.12',
    gamma_delta_30m: '0.22',
  };
}

/**
 * Row shape returned by the REST fallback (legacy `gex_strike_0dte`).
 * Same wire contract as the WS path because the SQL UNION projects the
 * legacy table's `call_gamma_ask` etc. to the WS column names. Charm
 * and vanna bid-ask vol fields don't exist in the legacy schema and
 * project as `NULL` from the UNION, so they're nullable here.
 */
function fakeRestRow(strike: number, ts: string) {
  return {
    ticker: 'SPX',
    expiry: '2026-05-01',
    strike: String(strike),
    ts_minute: ts,
    price: '5650.42',
    call_gamma_oi: '125000.00',
    put_gamma_oi: '-980000.00',
    call_charm_oi: '50000000.00',
    put_charm_oi: '-200000000.00',
    call_vanna_oi: '-4000.00',
    put_vanna_oi: '900000.00',
    call_gamma_vol: '10000.00',
    put_gamma_vol: '-150.00',
    call_charm_vol: '-200000.00',
    put_charm_vol: '-50000.00',
    call_vanna_vol: '1500.00',
    put_vanna_vol: '600.00',
    // Legacy table renames: call_gamma_ask -> call_gamma_ask_vol etc.
    call_gamma_ask_vol: '-3000.00',
    call_gamma_bid_vol: '8000.00',
    put_gamma_ask_vol: '-100.00',
    put_gamma_bid_vol: '60.00',
    // Charm/vanna bid-ask vol absent in legacy table → NULL projection.
    call_charm_ask_vol: null,
    call_charm_bid_vol: null,
    put_charm_ask_vol: null,
    put_charm_bid_vol: null,
    call_vanna_ask_vol: null,
    call_vanna_bid_vol: null,
    put_vanna_ask_vol: null,
    put_vanna_bid_vol: null,
    gamma_delta_1m: '0.01',
    gamma_delta_5m: '0.03',
    gamma_delta_10m: '0.05',
    gamma_delta_15m: '0.08',
    gamma_delta_30m: '0.15',
  };
}

beforeEach(() => {
  vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
  mockSql.mockReset();
  // Per-test cache clear — getTimestampsForDay caches across calls,
  // so a cached entry from a prior test would short-circuit the
  // mockSql sequence and silently desynchronize the next assertion.
  // The endpoint-level response cache (per-function-instance dedup +
  // stale-on-error) needs the same treatment — otherwise the second
  // test for the same (ticker, expiry) key returns a cached body.
  _resetTimestampsCache();
  _resetCacheForTests();
});

describe('GET /api/gex-strike-expiry', () => {
  // ── Method guard ────────────────────────────────────────────

  it('returns 405 for non-GET methods', async () => {
    const req = mockRequest({
      method: 'POST',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(res._json).toMatchObject({ error: 'GET only' });
  });

  // ── Auth guard ─────────────────────────────────────────────

  it('short-circuits when owner-or-guest guard rejects', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValueOnce(true);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Validation ─────────────────────────────────────────────

  it('returns 400 when ticker is missing', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 for unsupported ticker', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'IWM', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when expiry format is wrong', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '05/01/2026' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    expect(res._json).toMatchObject({
      error: expect.stringContaining('YYYY-MM-DD'),
    });
  });

  it('returns 400 when at parameter is not a valid ISO datetime', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01', at: 'noon' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  // ── Empty path ─────────────────────────────────────────────

  it('returns 200 with empty rows when table has no data for the date', async () => {
    // Two queries fire in parallel: latest-per-strike + timestamps.
    // Order of resolution doesn't matter, but mockResolvedValueOnce
    // returns by call order, so seed both.
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      ticker: 'SPY',
      expiry: '2026-05-01',
      at: null,
      rows: [],
      timestamps: [],
    });
  });

  // ── Happy path (no `at`) ───────────────────────────────────

  it('returns mapped rows with numeric coercion on the happy path', async () => {
    mockSql
      .mockResolvedValueOnce([
        fakeRow(722, '2026-05-01T20:14:00Z'),
        fakeRow(723, '2026-05-01T20:14:00Z'),
      ])
      .mockResolvedValueOnce([
        { ts_minute: '2026-05-01T20:13:00Z' },
        { ts_minute: '2026-05-01T20:14:00Z' },
      ]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      ticker: 'SPY',
      expiry: '2026-05-01',
      at: null,
    });
    const body = res._json as {
      rows: Array<Record<string, unknown>>;
      timestamps: string[];
    };
    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({
      strike: 722,
      price: 722.18,
      call_gamma_oi: 174792.59,
      put_gamma_oi: -1172037.66,
      // SQL ratios scaled to percent before responding so the wire
      // contract matches the legacy client-side `computeDeltaMap`
      // (0.0125 → 1.25, 0.22 → 22, …).
      gamma_delta_1m: 1.25,
      gamma_delta_5m: 4,
      gamma_delta_10m: 7.5,
      gamma_delta_15m: 12,
      gamma_delta_30m: 22,
    });
    expect(body.timestamps).toEqual([
      '2026-05-01T20:13:00.000Z',
      '2026-05-01T20:14:00.000Z',
    ]);
  });

  // ── Null deltas pass through ───────────────────────────────

  it('preserves null deltas (insufficient LAG history) instead of coercing to 0', async () => {
    const row = fakeRow(722, '2026-05-01T19:30:00Z');
    // Mimic the SQL state where LAG(_, 30) has no comparable row yet.
    row.gamma_delta_30m = null as unknown as string;
    mockSql
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-01T19:30:00Z' }]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { rows: Array<Record<string, unknown>> };
    expect(body.rows[0]?.gamma_delta_30m).toBeNull();
    // Earlier deltas remain populated.
    expect(body.rows[0]?.gamma_delta_1m).toBe(1.25);
  });

  // ── Driver value shapes ────────────────────────────────────

  it('serializes Date columns from the driver as ISO strings', async () => {
    mockSql
      .mockResolvedValueOnce([
        {
          ...fakeRow(722, ''),
          ts_minute: new Date('2026-05-01T20:14:00Z'),
          expiry: new Date('2026-05-01T00:00:00Z'),
        },
      ])
      .mockResolvedValueOnce([{ ts_minute: new Date('2026-05-01T20:13:00Z') }]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { ticker: 'SPY', expiry: '2026-05-01' },
      }),
      res,
    );

    const body = res._json as {
      rows: Array<Record<string, unknown>>;
      timestamps: string[];
    };
    expect(body.rows[0]?.ts_minute).toBe('2026-05-01T20:14:00.000Z');
    expect(body.rows[0]?.expiry).toBe('2026-05-01');
    expect(body.timestamps).toEqual(['2026-05-01T20:13:00.000Z']);
  });

  it('passes an unparseable ts_minute through verbatim', async () => {
    mockSql
      .mockResolvedValueOnce([fakeRow(722, 'not-a-time')])
      .mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { ticker: 'SPY', expiry: '2026-05-01' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as { rows: Array<Record<string, unknown>> };
    expect(body.rows[0]?.ts_minute).toBe('not-a-time');
    expect(body.rows[0]?.strike).toBe(722);
  });

  it('accepts JS numbers for the nullable numeric columns', async () => {
    mockSql
      .mockResolvedValueOnce([
        {
          ...fakeRow(722, '2026-05-01T20:14:00Z'),
          price: 722.18,
          put_gamma_oi: -1172037.66,
        },
      ])
      .mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { ticker: 'SPY', expiry: '2026-05-01' },
      }),
      res,
    );

    const body = res._json as { rows: Array<Record<string, unknown>> };
    expect(body.rows[0]?.price).toBe(722.18);
    expect(body.rows[0]?.put_gamma_oi).toBe(-1172037.66);
  });

  it('maps non-finite NUMERIC strings to null, not NaN or 0', async () => {
    // Postgres NUMERIC can hold NaN; the driver returns it as the string 'NaN'.
    mockSql
      .mockResolvedValueOnce([
        {
          ...fakeRow(722, '2026-05-01T20:14:00Z'),
          call_gamma_oi: 'abc',
          put_gamma_oi: 'NaN',
        },
      ])
      .mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { ticker: 'SPY', expiry: '2026-05-01' },
      }),
      res,
    );

    const body = res._json as { rows: Array<Record<string, unknown>> };
    expect(body.rows[0]?.call_gamma_oi).toBeNull();
    expect(body.rows[0]?.put_gamma_oi).toBeNull();
  });

  // ── Happy path with `at` ───────────────────────────────────

  it('passes the at parameter through to the SQL query', async () => {
    mockSql
      .mockResolvedValueOnce([fakeRow(722, '2026-05-01T19:30:00Z')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-01T19:30:00Z' }]);
    const req = mockRequest({
      method: 'GET',
      query: {
        ticker: 'QQQ',
        expiry: '2026-05-01',
        at: '2026-05-01T19:30:00Z',
      },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      ticker: 'QQQ',
      expiry: '2026-05-01',
      at: '2026-05-01T19:30:00Z',
      timestamps: ['2026-05-01T19:30:00.000Z'],
    });
  });

  // ── Historical fallback (UNION ws + legacy gex_strike_0dte) ────

  it('returns mapped rows for SPX historical date when WS empty / REST populated', async () => {
    // Simulates the post-UNION resolved state: SPX requested, WS table
    // had zero rows for the (ticker, expiry) window, so the rest_series
    // CTE supplied rows from gex_strike_0dte. The endpoint sees the
    // same shape either way — that's the whole point of branching in
    // SQL instead of in the handler.
    mockSql
      .mockResolvedValueOnce([
        fakeRestRow(5650, '2026-04-15T19:30:00Z'),
        fakeRestRow(5655, '2026-04-15T19:30:00Z'),
      ])
      .mockResolvedValueOnce([
        { ts_minute: '2026-04-15T19:29:00Z' },
        { ts_minute: '2026-04-15T19:30:00Z' },
      ]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPX', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      ticker: string;
      rows: Array<Record<string, unknown>>;
      timestamps: string[];
    };
    expect(body.ticker).toBe('SPX');
    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({
      ticker: 'SPX',
      strike: 5650,
      price: 5650.42,
      // Gamma fields populated from legacy table.
      call_gamma_oi: 125000,
      put_gamma_oi: -980000,
      call_gamma_ask_vol: -3000,
      call_gamma_bid_vol: 8000,
      // Charm/vanna bid-ask vol absent in legacy schema → null.
      call_charm_ask_vol: null,
      call_charm_bid_vol: null,
      put_charm_ask_vol: null,
      put_charm_bid_vol: null,
      call_vanna_ask_vol: null,
      call_vanna_bid_vol: null,
      put_vanna_ask_vol: null,
      put_vanna_bid_vol: null,
      // Δ% computed by LAG over the combined CTE — same wire contract
      // as the WS path. Ratios from the mock get scaled to percent.
      gamma_delta_1m: 1,
      gamma_delta_5m: 3,
      gamma_delta_30m: 15,
    });
    expect(body.timestamps).toEqual([
      '2026-04-15T19:29:00.000Z',
      '2026-04-15T19:30:00.000Z',
    ]);
  });

  it('returns SPX rows from WS when WS populated (REST CTE gated off)', async () => {
    // SPX with live WS data. The ws_count gate inside the SQL prevents
    // the rest_series CTE from contributing — the handler can't
    // distinguish; it just sees rows. We assert the response shape is
    // identical to the standard WS happy path for an SPX ticker.
    mockSql
      .mockResolvedValueOnce([fakeRow(5650, '2026-05-03T19:30:00Z', 'SPX')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-03T19:30:00Z' }]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPX', expiry: '2026-05-03' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      ticker: string;
      rows: Array<Record<string, unknown>>;
    };
    expect(body.ticker).toBe('SPX');
    expect(body.rows).toHaveLength(1);
    // Charm/vanna bid-ask vol fields are real numbers (WS path) — not
    // the NULL projection from the REST fallback. Confirms the WS row
    // came through untouched.
    expect(body.rows[0]).toMatchObject({
      ticker: 'SPX',
      call_charm_ask_vol: 85184.72,
      call_vanna_bid_vol: 1525.46,
    });
  });

  it('reads SPX under its stored label SPX', async () => {
    // UW stores the 0DTE SPX chain in ws_gex_strike_expiry as 'SPX', on
    // both the :SPX and :SPXW channels, so the reader binds the requested
    // ticker as is. An alias to 'SPXW' would find zero rows and drop the
    // timestamps query into the legacy gex_strike_0dte 10-min table.
    mockSql
      .mockResolvedValueOnce([fakeRow(5650, '2026-05-03T19:30:00Z', 'SPX')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-03T19:30:00Z' }]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPX', expiry: '2026-05-03' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Both SQL calls (rows + timestamps) bind 'SPX' and never 'SPXW'.
    // The literal 'SPX' also appears in the rest_series CTE's gate, so the
    // absence of 'SPXW' is what shows the WS lookup is not aliased.
    // Asserting per call (not `some`) catches one helper drifting while the
    // other stays right.
    const paramsByCall = mockSql.mock.calls.map((call) => call.slice(1));
    expect(paramsByCall).toHaveLength(2);
    for (const params of paramsByCall) {
      expect(params).toContain('SPX');
      expect(params).not.toContain('SPXW');
    }
  });

  it('reads NDX on the requested expiry, not the front monthly', async () => {
    // 2026-12-11 is a Friday that is not the third one; the front NDX
    // monthly from it is 2026-12-18. uw-stream writes NDX's same-day
    // expiry, so the reader must bind the requested date.
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'NDX', expiry: '2026-12-11' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const paramsByCall = mockSql.mock.calls.map((call) => call.slice(1));
    expect(paramsByCall).toHaveLength(2);
    for (const params of paramsByCall) {
      expect(params).toContain('2026-12-11');
      expect(params).not.toContain('2026-12-18');
    }
  });

  it('returns empty rows for SPY with no WS data (REST CTE gated by ticker)', async () => {
    // SPY can never reach gex_strike_0dte (legacy table is SPX-only,
    // gated by `${ticker} = 'SPX'`). Empty WS for SPY → empty result.
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-04-15' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      ticker: 'SPY',
      expiry: '2026-04-15',
      rows: [],
      timestamps: [],
    });
  });

  it('returns empty rows for NDX historical date (no fallback — REST is SPX-only)', async () => {
    // NDX subscriptions also landed late, but the legacy table has no
    // NDX history. Same SQL gate (`ticker = 'SPX'`) keeps the REST CTE
    // off; result is empty.
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'NDX', expiry: '2026-04-15' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      ticker: 'NDX',
      expiry: '2026-04-15',
      rows: [],
      timestamps: [],
    });
  });

  // ── Historical-date scrubbing regression (effective_at fix) ─────
  //
  // Before the effective_at CTE was added, the lookback window in
  // getLatestGexPerStrikeWithDeltas anchored to NOW() when `at` was
  // null. For any historical expiry that filtered out the entire
  // day's data because `ts_minute >= NOW() - 35min` lands days after
  // the requested expiry. The fix anchors the lookback to
  // MAX(ts_minute) for (ticker, expiry) across both tables when `at`
  // is null, so historical-date scrubbing returns rows again.
  //
  // These tests document the regression scenario at the handler
  // boundary. The actual SQL change is covered by the perf probe
  // at docs/tmp/gex-union-perf-probe/check.mjs.
  //
  // The mockSql here can't see what SQL was generated, so these
  // tests assert the handler still maps and returns rows for the
  // (ticker, at=null, historical-expiry) tuple end-to-end — i.e.
  // the wire contract that the GexLandscape historical scrubber
  // depends on.

  it('returns SPX historical rows with at=null (effective_at falls through to legacy MAX)', async () => {
    mockSql
      .mockResolvedValueOnce([
        fakeRestRow(5650, '2026-05-01T20:04:40Z'),
        fakeRestRow(5655, '2026-05-01T20:04:40Z'),
      ])
      .mockResolvedValueOnce([
        { ts_minute: '2026-05-01T20:03:40Z' },
        { ts_minute: '2026-05-01T20:04:40Z' },
      ]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPX', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      ticker: string;
      at: string | null;
      rows: Array<Record<string, unknown>>;
    };
    expect(body.ticker).toBe('SPX');
    expect(body.at).toBeNull();
    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({
      ticker: 'SPX',
      strike: 5650,
      // Δ% derived in SQL — confirms the lookback window saw
      // history (would be null if effective_at had landed outside
      // the historical day, the pre-fix bug).
      gamma_delta_1m: 1,
      gamma_delta_30m: 15,
    });
  });

  it('returns SPY historical EOD snapshot with at=null (effective_at = MAX(ts_minute) on WS)', async () => {
    mockSql
      .mockResolvedValueOnce([fakeRow(722, '2026-05-01T20:14:00Z', 'SPY')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-01T20:14:00Z' }]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      ticker: string;
      at: string | null;
      rows: Array<Record<string, unknown>>;
    };
    expect(body.ticker).toBe('SPY');
    expect(body.at).toBeNull();
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({
      ticker: 'SPY',
      strike: 722,
      ts_minute: '2026-05-01T20:14:00.000Z',
    });
  });

  // ── Error propagation ──────────────────────────────────────

  it('returns 500 when the DB query throws', async () => {
    // Both parallel queries reject; Promise.all surfaces the first.
    // "Connection refused" (the plain English phrase) is not in the
    // retry regex, so withDbRetry passes the rejection straight through.
    mockSql
      .mockRejectedValueOnce(new Error('Connection refused'))
      .mockRejectedValueOnce(new Error('Connection refused'));
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', expiry: '2026-05-01' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  // ── Timestamps cache ───────────────────────────────────────
  //
  // The 30s in-memory cache for getTimestampsForDay halves the SQL
  // load on the high-cadence panel poll. A second request with the
  // same (ticker, expiry) within the window must NOT re-issue the
  // timestamps query.
  it('serves the second request from the response cache (skips all SQL)', async () => {
    // Request 1: both queries fire. Request 2 hits the per-instance
    // response cache (LIVE_TTL_MS = 15s) — zero additional SQL.
    mockSql
      .mockResolvedValueOnce([fakeRow(722, '2026-05-01T20:14:00Z')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-01T20:14:00Z' }]);

    const baseQuery = { ticker: 'SPY', expiry: '2026-05-01' };
    const res1 = mockResponse();
    await handler(mockRequest({ method: 'GET', query: baseQuery }), res1);
    const res2 = mockResponse();
    await handler(mockRequest({ method: 'GET', query: baseQuery }), res2);

    expect(res1._status).toBe(200);
    expect(res2._status).toBe(200);
    // 2 SQL calls for request 1 + 0 for request 2 = 2 total. Without
    // either cache it would be 4.
    expect(mockSql).toHaveBeenCalledTimes(2);
    // Both responses surface the same payload (same cached entry).
    expect((res2._json as { timestamps: string[] }).timestamps).toEqual([
      '2026-05-01T20:14:00.000Z',
    ]);
  });

  it('does not share cache across (ticker, expiry) pairs', async () => {
    mockSql
      // SPY 2026-05-01: strikes + timestamps
      .mockResolvedValueOnce([fakeRow(722, '2026-05-01T20:14:00Z')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-01T20:14:00Z' }])
      // QQQ 2026-05-01: distinct cache key — both queries must fire
      .mockResolvedValueOnce([fakeRow(530, '2026-05-01T20:14:00Z', 'QQQ')])
      .mockResolvedValueOnce([{ ts_minute: '2026-05-01T20:14:00Z' }]);

    await handler(
      mockRequest({
        method: 'GET',
        query: { ticker: 'SPY', expiry: '2026-05-01' },
      }),
      mockResponse(),
    );
    await handler(
      mockRequest({
        method: 'GET',
        query: { ticker: 'QQQ', expiry: '2026-05-01' },
      }),
      mockResponse(),
    );

    // 4 SQL calls — neither key was cached.
    expect(mockSql).toHaveBeenCalledTimes(4);
  });

  it('caps the timestamps cache at 256 keys, evicting the oldest (D2)', async () => {
    // `at` comes from the query string, so with neither the sweep nor the
    // cap every distinct value would add an entry for the life of the
    // Fluid Compute instance.
    const isTimestampsQuery = (strings: TemplateStringsArray) =>
      strings.join('').includes('ws_ts');
    mockSql.mockImplementation(async (strings: TemplateStringsArray) =>
      isTimestampsQuery(strings) ? [{ ts_minute: '2026-05-01T14:30:00Z' }] : [],
    );
    const timestampQueries = () =>
      mockSql.mock.calls.filter(([strings]) => isTimestampsQuery(strings))
        .length;
    const atFor = (i: number) =>
      new Date(Date.UTC(2026, 4, 1, 13, 30) + i * 60_000).toISOString();
    const request = async (at: string) => {
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { ticker: 'SPY', expiry: '2026-05-01', at },
        }),
        res,
      );
      expect(res._status).toBe(200);
    };

    // 257 distinct keys: one more than the cap.
    for (let i = 0; i <= 256; i++) await request(atFor(i));
    expect(timestampQueries()).toBe(257);

    // Drop only the endpoint's response cache so the next requests reach
    // getTimestampsForDay; every key is still inside its 30 s TTL.
    _resetCacheForTests();

    // The newest key is still cached...
    await request(atFor(256));
    expect(timestampQueries()).toBe(257);
    // ...and so is the second-oldest: exactly one entry was evicted. This
    // must run before key 0 is re-inserted, which would evict key 1.
    await request(atFor(1));
    expect(timestampQueries()).toBe(257);
    // ...but the oldest was evicted and costs a fresh query.
    await request(atFor(0));
    expect(timestampQueries()).toBe(258);
  });

  it('answers 400 with the generic text when a failed parse carries no issue', async () => {
    // zod always reports an issue for a failed parse, so only a stubbed parse
    // reaches the handler's fallback message.
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    const parse = vi
      .spyOn(gexStrikeExpiryQuerySchema, 'safeParse')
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

  // ── Response cache: clock, sweep, de-dup, stale-on-error ───

  describe('response cache over time', () => {
    const SPY_QUERY = { ticker: 'SPY', expiry: '2026-05-01' };
    const T0 = new Date('2026-05-01T15:00:00Z');

    function get(query: Record<string, string>) {
      const res = mockResponse();
      return { res, done: handler(mockRequest({ method: 'GET', query }), res) };
    }

    /** One successful fetch's two queries: strikes, then timestamps. */
    function queueFetch(ticker = 'SPY', strike = 722) {
      mockSql
        .mockResolvedValueOnce([
          fakeRow(strike, '2026-05-01T20:14:00Z', ticker),
        ])
        .mockResolvedValueOnce([{ ts_minute: '2026-05-01T20:14:00Z' }]);
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
      vi.mocked(setCacheHeaders).mockClear();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('sweeps an expired entry when a later fetch writes, so its stale body is gone', async () => {
      queueFetch('SPY');
      await get(SPY_QUERY).done;

      // Past the 15 s live TTL: SPY's entry is expired but still in the map.
      vi.setSystemTime(new Date(T0.getTime() + 20_000));
      queueFetch('QQQ', 530);
      await get({ ticker: 'QQQ', expiry: '2026-05-01' }).done;

      // QQQ's write swept SPY out, so a failing refetch has no stale body.
      const refused = new Error('Connection refused');
      mockSql.mockReset().mockRejectedValue(refused);
      vi.mocked(Sentry.captureException).mockClear();
      const spy = get(SPY_QUERY);
      await spy.done;

      expect(spy.res._status).toBe(500);
      expect(spy.res._json).toEqual({ error: 'Internal error' });
      expect(spy.res._headers['X-Cache-Stale']).toBeUndefined();
      expect(Sentry.captureException).toHaveBeenCalledWith(refused);
    });

    it('serves the expired entry, flagged stale, when the refetch fails', async () => {
      queueFetch();
      const first = get(SPY_QUERY);
      await first.done;
      vi.mocked(Sentry.captureException).mockClear();

      vi.setSystemTime(new Date(T0.getTime() + 20_000));
      mockSql.mockReset().mockRejectedValue(new Error('Connection refused'));
      const second = get(SPY_QUERY);
      await second.done;

      expect(second.res._status).toBe(200);
      expect(second.res._json).toEqual(first.res._json);
      expect(second.res._headers['X-Cache-Stale']).toBe('1');
      expect(setCacheHeaders).toHaveBeenLastCalledWith(second.res, 5, 30);
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('shares one fetch between two concurrent requests for the same key', async () => {
      const pending: Array<(rows: unknown[]) => void> = [];
      mockSql.mockImplementation(
        () => new Promise<unknown[]>((resolve) => pending.push(resolve)),
      );

      const first = get(SPY_QUERY);
      const second = get(SPY_QUERY);
      // Strikes and timestamps are issued once, by the first request.
      await vi.waitFor(() => {
        expect(pending).toHaveLength(2);
      });
      pending[0]!([fakeRow(722, '2026-05-01T20:14:00Z')]);
      pending[1]!([{ ts_minute: '2026-05-01T20:14:00Z' }]);
      await Promise.all([first.done, second.done]);

      expect(mockSql).toHaveBeenCalledTimes(2);
      expect(first.res._status).toBe(200);
      expect(second.res._status).toBe(200);
      expect(second.res._json).toEqual(first.res._json);
    });

    it('caches a fresh response for 30 s while the market is open', async () => {
      vi.mocked(isMarketOpen).mockReturnValueOnce(true);
      queueFetch();
      const fetched = get(SPY_QUERY);
      await fetched.done;

      expect(setCacheHeaders).toHaveBeenCalledWith(fetched.res, 30, 60);
    });

    it('caches a served-from-cache response for 30 s while the market is open', async () => {
      queueFetch();
      await get(SPY_QUERY).done;
      vi.mocked(setCacheHeaders).mockClear();

      vi.mocked(isMarketOpen).mockReturnValueOnce(true);
      const hit = get(SPY_QUERY);
      await hit.done;

      expect(mockSql).toHaveBeenCalledTimes(2);
      expect(setCacheHeaders).toHaveBeenCalledWith(hit.res, 30, 60);
    });
  });
});
