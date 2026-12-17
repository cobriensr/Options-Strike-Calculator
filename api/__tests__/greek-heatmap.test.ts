// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/db.js')>();
  return {
    getDb: vi.fn(() => mockSql),
    // Faithful (no-backoff) stand-in for withDbRetry: skip the retry
    // sleeps but still wrap an exhausted retryable failure in a real
    // TransientDbError, exactly as production does — that wrapper is what
    // sendDbErrorResponse classifies as transient (503).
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
    // Real class + classifier — drive the transient/500 split.
    TransientDbError: actual.TransientDbError,
    isRetryableDbError: actual.isRetryableDbError,
  };
});

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), setTag: vi.fn() },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockGuard, mockSetCacheHeaders } = vi.hoisted(() => ({
  mockGuard: vi.fn(),
  mockSetCacheHeaders: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: mockGuard,
  setCacheHeaders: mockSetCacheHeaders,
}));

import handler from '../greek-heatmap.js';
import { buildIntradayRange } from '../_lib/db-greek-heatmap.js';
import { Sentry } from '../_lib/sentry.js';

function gexRow(
  strike: number,
  callGammaOi: number,
  putGammaOi: number,
  callCharmOi: number,
  putCharmOi: number,
  callVannaOi: number,
  putVannaOi: number,
  price: string,
  tsIso: string,
) {
  return {
    strike: String(strike),
    ts_minute: new Date(tsIso),
    price,
    call_gamma_oi: String(callGammaOi),
    put_gamma_oi: String(putGammaOi),
    call_charm_oi: String(callCharmOi),
    put_charm_oi: String(putCharmOi),
    call_vanna_oi: String(callVannaOi),
    put_vanna_oi: String(putVannaOi),
  };
}

describe('greek-heatmap endpoint', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGuard.mockResolvedValue(false); // proceed past auth gate
    mockSql.mockResolvedValue([]);
  });

  it('returns top 5 strikes + ATM + regime + net flow for a valid ticker', async () => {
    // 6 strikes feed in; top-5 by |call_gamma + put_gamma| should drop
    // strike 490 (|25k - 10k| = 15k is the smallest abs net). Underlying
    // is 462.50 so among the top-5 (440/450/460/470/480) the ATM is 460.
    mockSql
      .mockResolvedValueOnce([
        gexRow(
          440,
          100_000,
          -50_000,
          1000,
          -500,
          200,
          -100,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          450,
          200_000,
          -100_000,
          2000,
          -1000,
          400,
          -200,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          460,
          50_000,
          -25_000,
          500,
          -250,
          100,
          -50,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          470,
          500_000,
          -300_000,
          5000,
          -3000,
          800,
          -400,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          480,
          150_000,
          -75_000,
          1500,
          -750,
          300,
          -150,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          490,
          25_000,
          -10_000,
          250,
          -100,
          50,
          -25,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
      ])
      .mockResolvedValueOnce([
        {
          ts: new Date('2026-05-15T16:30:00Z'),
          cum_call_prem: '1716.00',
          cum_call_vol: '6',
          cum_put_prem: '1990.00',
          cum_put_vol: '17',
        },
      ]);

    const req = mockRequest({ method: 'GET', query: { ticker: 'TSLA' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      ticker: string;
      topStrikes: { strike: number; netGamma: number }[];
      atmStrike: number;
      underlyingPrice: number;
      regime: string;
      netGexK: number;
      netFlow: { cumulativeCallPrem: number; cumulativePutVol: number };
    };
    expect(body.ticker).toBe('TSLA');
    expect(body.topStrikes).toHaveLength(5);
    expect(body.topStrikes.map((s) => s.strike).sort()).toEqual([
      440, 450, 460, 470, 480,
    ]);
    expect(body.topStrikes.map((s) => s.strike)).not.toContain(490);
    // Highest |netGamma| should sort first (470: 500k - 300k = 200k abs).
    expect(body.topStrikes[0]!.strike).toBe(470);
    expect(body.atmStrike).toBe(460);
    expect(body.underlyingPrice).toBe(462.5);
    // Sum of all net gammas is positive across the chain — Long Γ regime.
    expect(body.regime).toBe('Long Γ');
    expect(body.netGexK).toBeGreaterThan(0);
    expect(body.netFlow.cumulativeCallPrem).toBe(1716);
    expect(body.netFlow.cumulativePutVol).toBe(17);
  });

  it('returns empty snapshot for weekends / holidays with no 0DTE rows', async () => {
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      topStrikes: unknown[];
      atmStrike: null;
      regime: null;
      netFlow: null;
    };
    expect(body.topStrikes).toEqual([]);
    expect(body.atmStrike).toBeNull();
    expect(body.regime).toBeNull();
    expect(body.netFlow).toBeNull();
  });

  it('classifies Short Γ when total net gamma is negative', async () => {
    mockSql
      .mockResolvedValueOnce([
        // Calls smaller than puts across the chain → net negative.
        gexRow(
          440,
          10_000,
          -100_000,
          100,
          -1000,
          20,
          -200,
          '450.00',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          450,
          20_000,
          -200_000,
          200,
          -2000,
          40,
          -400,
          '450.00',
          '2026-05-15T16:00:00Z',
        ),
      ])
      .mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { ticker: 'TSLA' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { regime: string; netGexK: number };
    expect(body.regime).toBe('Short Γ');
    expect(body.netGexK).toBeLessThan(0);
  });

  it('returns neutral (null) regime when total net gamma is exactly zero', async () => {
    mockSql
      .mockResolvedValueOnce([
        // One strike net +100 (call +100 gamma, put 0) and one net -100
        // (call 0, put -100 gamma) → totalNetGamma === 0 exactly.
        gexRow(440, 100, 0, 0, 0, 0, 0, '450.00', '2026-05-15T16:00:00Z'),
        gexRow(450, 0, -100, 0, 0, 0, 0, '450.00', '2026-05-15T16:00:00Z'),
      ])
      .mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { ticker: 'TSLA' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { regime: string | null; netGexK: number };
    expect(body.regime).toBeNull();
    expect(body.netGexK).toBe(0);
  });

  it('rejects ticker outside the alerts universe with 400', async () => {
    const req = mockRequest({ method: 'GET', query: { ticker: 'ZZZZ' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    const body = res._json as { error: string; issues: { message: string }[] };
    expect(body.error).toBe('invalid query');
    expect(body.issues[0]!.message).toMatch(/alerts universe/i);
  });

  it('rejects missing ticker with 400', async () => {
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
  });

  it('rejects lowercase / malformed ticker with 400', async () => {
    const req = mockRequest({ method: 'GET', query: { ticker: 'tsla' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
  });

  it('short-circuits when the auth guard denies', async () => {
    mockGuard.mockResolvedValueOnce(true); // guard already responded
    const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
    const res = mockResponse();
    await handler(req, res);

    // Handler returned before any DB or response work.
    expect(mockSql).not.toHaveBeenCalled();
    expect(res._json).toBeNull();
  });

  it('rejects historical date beyond the 90-day window with 400', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', date: '2024-01-01' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    const body = res._json as { issues: { message: string }[] };
    expect(body.issues.some((i) => /90 days/i.test(i.message))).toBe(true);
  });

  it('rejects malformed date with 400', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', date: 'not-a-date' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('rejects malformed `at` (non-ISO) with 400', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', at: 'not-an-iso' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    const body = res._json as { issues: { message: string }[] };
    expect(body.issues.some((i) => /ISO 8601 UTC/i.test(i.message))).toBe(true);
  });

  it('forwards `at` and emits `intradayRange` in the response', async () => {
    // Three SQL calls in Promise.all interleave order: snapshot query,
    // net-flow query, intradayRange probe.
    mockSql
      .mockResolvedValueOnce([
        gexRow(
          560,
          100_000,
          1000,
          200,
          0,
          0,
          0,
          '562.50',
          '2026-05-15T16:00:00Z',
        ),
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          first: '2026-05-15 13:30:00+00',
          last: '2026-05-15 20:00:00+00',
          distinct_count: 391,
        },
      ]);

    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', at: '2026-05-15T15:00:00.000Z' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      at: string | null;
      intradayRange: { min: string; max: string; count: number } | null;
    };
    expect(body.at).toBe('2026-05-15T15:00:00.000Z');
    expect(body.intradayRange).not.toBeNull();
    expect(body.intradayRange!.count).toBe(391);
    expect(body.intradayRange!.min).toMatch(/^2026-05-15T13:30:00/);
  });

  it('cache headers: 30s/60s for live tip', async () => {
    mockSql.mockResolvedValue([]);
    const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
    const res = mockResponse();
    await handler(req, res);
    // Live tip = today's date + no `at` set → short TTL.
    expect(mockSetCacheHeaders).toHaveBeenCalledWith(res, 30, 60);
  });

  it('cache headers: 3600s/60s when scrubbed via `at`', async () => {
    mockSql.mockResolvedValue([]);
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'SPY', at: '2026-05-15T15:00:00.000Z' },
    });
    const res = mockResponse();
    await handler(req, res);
    // Scrubbed = pinned to a past minute → long TTL.
    expect(mockSetCacheHeaders).toHaveBeenCalledWith(res, 3600, 60);
  });

  it('returns chainStrikes window centered on the ATM strike', async () => {
    mockSql
      .mockResolvedValueOnce([
        // 6 strikes; spot is 462.50 so ATM = 460 (the closest).
        gexRow(
          440,
          100_000,
          1000,
          200,
          0,
          0,
          0,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          450,
          200_000,
          2000,
          400,
          0,
          0,
          0,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          460,
          50_000,
          500,
          100,
          0,
          0,
          0,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          470,
          500_000,
          5000,
          800,
          0,
          0,
          0,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          480,
          150_000,
          1500,
          300,
          0,
          0,
          0,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(490, 25_000, 250, 50, 0, 0, 0, '462.50', '2026-05-15T16:00:00Z'),
      ])
      .mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { ticker: 'TSLA' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      chainStrikes: { strike: number }[];
      topStrikes: { strike: number }[];
      atmStrike: number;
    };
    // All 6 fit within the ATM ± 50 window, so chainStrikes returns
    // every strike (sorted DESC by strike for grid display).
    expect(body.chainStrikes.map((s) => s.strike)).toEqual([
      490, 480, 470, 460, 450, 440,
    ]);
    // topStrikes still independently sorts by |netGamma| DESC, top-5.
    expect(body.topStrikes).toHaveLength(5);
    expect(body.atmStrike).toBe(460);
  });

  it('counts a missing leg as zero in the net and keeps the null on the leg', async () => {
    const ts = '2026-05-15T16:00:00Z';
    mockSql
      .mockResolvedValueOnce([
        // 440: every call-side column NULL.
        {
          ...gexRow(440, 0, -50_000, 0, -500, 0, -100, '462.50', ts),
          call_gamma_oi: null,
          call_charm_oi: null,
          call_vanna_oi: null,
        },
        // 450: every put-side column NULL.
        {
          ...gexRow(450, 200_000, 0, 2000, 0, 400, 0, '462.50', ts),
          put_gamma_oi: null,
          put_charm_oi: null,
          put_vanna_oi: null,
        },
        // 460: a JS number (not the driver's string) and a NaN string.
        {
          ...gexRow(460, 0, 0, 0, 0, 0, 0, '462.50', ts),
          call_gamma_oi: 100_000,
          put_gamma_oi: 'NaN',
        },
      ])
      .mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { ticker: 'TSLA' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as {
      topStrikes: Record<string, number | null>[];
    };
    const at = (strike: number) =>
      body.topStrikes.find((s) => s.strike === strike);
    expect(at(440)).toMatchObject({
      callGammaOi: null,
      putGammaOi: -50_000,
      netGamma: -50_000,
      callCharmOi: null,
      netCharm: -500,
      callVannaOi: null,
      netVanna: -100,
    });
    expect(at(450)).toMatchObject({
      callGammaOi: 200_000,
      putGammaOi: null,
      netGamma: 200_000,
      putCharmOi: null,
      netCharm: 2000,
      putVannaOi: null,
      netVanna: 400,
    });
    // A NaN leg is null, so it cannot poison the sum.
    expect(at(460)).toMatchObject({
      callGammaOi: 100_000,
      putGammaOi: null,
      netGamma: 100_000,
    });
  });

  it('reads the price and asOf from the newest minute, not the first row', async () => {
    mockSql
      .mockResolvedValueOnce([
        gexRow(
          440,
          1000,
          -500,
          10,
          -5,
          2,
          -1,
          '462.50',
          '2026-05-15T16:00:00Z',
        ),
        gexRow(
          450,
          1000,
          -500,
          10,
          -5,
          2,
          -1,
          '463.00',
          '2026-05-15T16:01:00Z',
        ),
      ])
      .mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { ticker: 'TSLA' } }),
      res,
    );

    const body = res._json as { asOf: string; underlyingPrice: number };
    expect(body.asOf).toBe('2026-05-15T16:01:00.000Z');
    expect(body.underlyingPrice).toBe(463);
  });

  it('takes the first of two rows that tie for the newest minute', async () => {
    // The rows of one minute share a price, so a tie never differs in
    // practice. Pinned as the first row, as the `find` this replaced took it.
    mockSql
      .mockResolvedValueOnce([
        gexRow(
          440,
          1000,
          -500,
          10,
          -5,
          2,
          -1,
          '462.50',
          '2026-05-15T16:01:00Z',
        ),
        gexRow(
          450,
          1000,
          -500,
          10,
          -5,
          2,
          -1,
          '463.00',
          '2026-05-15T16:01:00Z',
        ),
      ])
      .mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { ticker: 'TSLA' } }),
      res,
    );

    const body = res._json as { asOf: string; underlyingPrice: number };
    expect(body.asOf).toBe('2026-05-15T16:01:00.000Z');
    expect(body.underlyingPrice).toBe(462.5);
  });

  it('falls back to the middle 100 strikes when the spot is unknown', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      ...gexRow(
        400 + i,
        1000,
        -500,
        10,
        -5,
        2,
        -1,
        '450.00',
        '2026-05-15T16:00:00Z',
      ),
      price: null,
    }));
    mockSql.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { ticker: 'TSLA' } }),
      res,
    );

    const body = res._json as {
      underlyingPrice: number | null;
      atmStrike: number | null;
      chainStrikes: { strike: number }[];
    };
    expect(body.underlyingPrice).toBeNull();
    expect(body.atmStrike).toBeNull();
    // Strikes 519 down to 400; the middle window starts at index 10 and
    // holds 100 entries.
    expect(body.chainStrikes).toHaveLength(100);
    expect(body.chainStrikes[0]!.strike).toBe(509);
    expect(body.chainStrikes.at(-1)!.strike).toBe(410);
  });

  // The net-flow read must keep `ts` bare so an index range scan serves it.
  // `date(ts) = $1` could not use an index (a 49.5 s seq scan of
  // ws_net_flow_per_ticker, 2026-10-28). The bounds are UTC midnights,
  // which is what `date(ts)` meant under Neon's GMT session; the real-SQL
  // equivalence lives in greek-heatmap-net-flow-pglite.test.ts.
  describe('net-flow query predicate', () => {
    function netFlowCall(table: string): {
      text: string;
      values: unknown[];
    } {
      const call = mockSql.mock.calls.find(([strings]) =>
        (strings as TemplateStringsArray).join('?').includes(`FROM ${table}`),
      );
      if (!call) throw new Error(`no query against ${table}`);
      const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
      return { text: strings.join('$'), values };
    }

    function expectSargableUtcDay(text: string) {
      expect(text).not.toMatch(/date\(ts\)/);
      expect(text).toMatch(
        /ts\s+>=\s+\(\$::date::timestamp AT TIME ZONE 'UTC'\)/,
      );
      expect(text).toMatch(
        /ts\s+<\s+\(\(\$::date \+ 1\)::timestamp AT TIME ZONE 'UTC'\)/,
      );
      expect(text).toMatch(/PARTITION BY ticker ORDER BY ts\)/);
      expect(text).toMatch(/ORDER BY ts DESC\s+LIMIT 1/);
    }

    it('bounds the live read on ws_net_flow_per_ticker by a bare-ts UTC-day range', async () => {
      mockSql.mockResolvedValue([]);
      const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
      await handler(req, mockResponse());

      const { text, values } = netFlowCall('ws_net_flow_per_ticker');
      expectSargableUtcDay(text);
      expect(text).toMatch(/WHERE ticker = \$/);
      // Binds: ticker, then the same ET-today date for both bounds.
      const today = values[1];
      expect(values).toEqual(['SPY', today, today]);
      expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('bounds the historical read on net_flow_per_ticker_history the same way (source=rest)', async () => {
      mockSql.mockResolvedValue([]);
      const date = new Date(Date.now() - 5 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const req = mockRequest({
        method: 'GET',
        query: { ticker: 'SPY', date },
      });
      await handler(req, mockResponse());

      const { text, values } = netFlowCall('net_flow_per_ticker_history');
      expectSargableUtcDay(text);
      expect(text).toMatch(/AND source = 'rest'/);
      expect(values).toEqual(['SPY', date, date]);
    });
  });

  // UW stores the 0DTE SPX chain in ws_gex_strike_expiry under 'SPX' (both
  // the :SPX and :SPXW channels carry payload ticker 'SPX'), while the panel
  // asks for 'SPXW'. The archive table strike_exposures holds the same rows
  // under 'SPXW' (rollup-ws-gex-strike-expiry relabels on copy), so only the
  // today branch swaps the label for SPXW. NDXP is the other way: both tables
  // hold it as 'NDX', so both branches swap it.
  describe('ws_gex_strike_expiry ticker label', () => {
    function callsAgainst(table: string): {
      text: string;
      values: unknown[];
    }[] {
      return mockSql.mock.calls
        .map((call) => call as [TemplateStringsArray, ...unknown[]])
        .filter(([strings]) => strings.join('?').includes(`FROM ${table}`))
        .map(([strings, ...values]) => ({ text: strings.join('$'), values }));
    }

    it('reads SPXW today from ws_gex_strike_expiry under the stored label SPX', async () => {
      mockSql.mockResolvedValue([]);
      const req = mockRequest({ method: 'GET', query: { ticker: 'SPXW' } });
      await handler(req, mockResponse());

      const calls = callsAgainst('ws_gex_strike_expiry');
      // Per-strike query, then the intraday-range probe.
      expect(calls).toHaveLength(2);
      expect(calls[0]!.text).toMatch(/DISTINCT ON \(strike\)/);
      expect(calls[1]!.text).toMatch(/COUNT\(DISTINCT ts_minute\)/);
      for (const { values } of calls) {
        expect(values[0]).toBe('SPX');
        expect(values).not.toContain('SPXW');
      }
      // The net-flow read is a different table and keeps the panel label.
      expect(callsAgainst('ws_net_flow_per_ticker')[0]!.values[0]).toBe('SPXW');
    });

    it('keeps SPXW for the strike_exposures history branch', async () => {
      mockSql.mockResolvedValue([]);
      const date = new Date(Date.now() - 5 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const req = mockRequest({
        method: 'GET',
        query: { ticker: 'SPXW', date },
      });
      await handler(req, mockResponse());

      expect(callsAgainst('ws_gex_strike_expiry')).toHaveLength(0);
      const calls = callsAgainst('strike_exposures');
      expect(calls).toHaveLength(2);
      for (const { values } of calls) {
        expect(values[0]).toBe('SPXW');
        expect(values).not.toContain('SPX');
      }
    });

    it('applies the SPX label when scrubbing today with at', async () => {
      mockSql.mockResolvedValue([]);
      const at = '2026-05-15T15:00:00.000Z';
      const req = mockRequest({
        method: 'GET',
        query: { ticker: 'SPXW', at },
      });
      await handler(req, mockResponse());

      const perStrike = callsAgainst('ws_gex_strike_expiry')[0]!;
      expect(perStrike.text).toMatch(/DISTINCT ON \(strike\)/);
      expect(perStrike.values[0]).toBe('SPX');
      // The scrub cutoff is bound too, so this is the `at` form of the query.
      expect(perStrike.values).toContain(at);
      expect(perStrike.values).not.toContain('SPXW');
    });

    it('passes a ticker with no stored-label entry through unchanged', async () => {
      mockSql.mockResolvedValue([]);
      const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
      await handler(req, mockResponse());

      const calls = callsAgainst('ws_gex_strike_expiry');
      expect(calls).toHaveLength(2);
      for (const { values } of calls) expect(values[0]).toBe('SPY');
    });

    // The NDXP channel's payload ticker is 'NDX', so both the live table and
    // the archive hold the chain under 'NDX' (measured 2026-12-14; the rollup
    // relabels only SPX). Unlike SPXW, the archive needs the swap too.
    it('reads NDXP today from ws_gex_strike_expiry under the stored label NDX', async () => {
      mockSql.mockResolvedValue([]);
      const req = mockRequest({ method: 'GET', query: { ticker: 'NDXP' } });
      await handler(req, mockResponse());

      const calls = callsAgainst('ws_gex_strike_expiry');
      expect(calls).toHaveLength(2);
      expect(calls[0]!.text).toMatch(/DISTINCT ON \(strike\)/);
      expect(calls[1]!.text).toMatch(/COUNT\(DISTINCT ts_minute\)/);
      for (const { values } of calls) {
        expect(values[0]).toBe('NDX');
        expect(values).not.toContain('NDXP');
      }
      // The net-flow table stores NDXP under its own label.
      expect(callsAgainst('ws_net_flow_per_ticker')[0]!.values[0]).toBe('NDXP');
    });

    it('reads NDXP history from strike_exposures under the stored label NDX', async () => {
      mockSql.mockResolvedValue([]);
      const date = new Date(Date.now() - 5 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const req = mockRequest({
        method: 'GET',
        query: { ticker: 'NDXP', date },
      });
      await handler(req, mockResponse());

      expect(callsAgainst('ws_gex_strike_expiry')).toHaveLength(0);
      const calls = callsAgainst('strike_exposures');
      // Per-strike query, then the intraday-range probe.
      expect(calls).toHaveLength(2);
      expect(calls[0]!.text).toMatch(/DISTINCT ON \(strike\)/);
      expect(calls[1]!.text).toMatch(/COUNT\(DISTINCT timestamp\)/);
      for (const { values } of calls) {
        expect(values[0]).toBe('NDX');
        expect(values).not.toContain('NDXP');
        // The panel's date stays the bound expiry.
        expect(values).toContain(date);
      }
    });

    // RUTW is read under 'RUT' on the bet that UW serves its chain under the
    // root, as it does SPXW and NDXP. Unconfirmed until the first session after
    // uw-stream joins gex_strike_expiry:RUT. The rollup copies labels as stored
    // (it relabels only SPX), so the archive would hold it under 'RUT' too.
    it.each([
      ['today', 'ws_gex_strike_expiry', undefined],
      [
        'history',
        'strike_exposures',
        new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10),
      ],
    ])(
      'reads RUTW under its stored label RUT on the %s branch (%s)',
      async (_branch, table, date) => {
        mockSql.mockResolvedValue([]);
        const req = mockRequest({
          method: 'GET',
          query:
            date === undefined ? { ticker: 'RUTW' } : { ticker: 'RUTW', date },
        });
        await handler(req, mockResponse());

        const calls = callsAgainst(table);
        expect(calls).toHaveLength(2);
        for (const { values } of calls) {
          expect(values[0]).toBe('RUT');
          expect(values).not.toContain('RUTW');
        }
      },
    );
  });

  it('degrades to 503 + Retry-After on a transient db timeout (no Sentry)', async () => {
    mockSql.mockRejectedValue(new Error('db attempt timeout'));

    const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(503);
    expect(res._headers['Retry-After']).toBe('5');
    expect(res._json).toEqual({
      error: 'temporarily unavailable',
      transient: true,
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('returns 500 + captures Sentry on a generic (non-transient) error', async () => {
    mockSql.mockRejectedValue(new Error('boom'));

    const req = mockRequest({ method: 'GET', query: { ticker: 'SPY' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(res._headers['Retry-After']).toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe('buildIntradayRange', () => {
  it('returns null when the aggregate row has null first/last (zero source rows)', () => {
    expect(buildIntradayRange(undefined)).toBeNull();
    expect(
      buildIntradayRange({ first: null, last: null, distinct_count: 0 }),
    ).toBeNull();
    expect(
      buildIntradayRange({
        first: '2026-05-15 13:30:00+00',
        last: null,
        distinct_count: 1,
      }),
    ).toBeNull();
  });

  it('normalizes Postgres ::text output through new Date().toISOString()', () => {
    const out = buildIntradayRange({
      first: '2026-05-15 13:30:00+00',
      last: '2026-05-15 20:00:00+00',
      distinct_count: 391,
    });
    expect(out).not.toBeNull();
    expect(out!.min).toMatch(/^2026-05-15T13:30:00/);
    expect(out!.max).toMatch(/^2026-05-15T20:00:00/);
    expect(out!.count).toBe(391);
  });
});
