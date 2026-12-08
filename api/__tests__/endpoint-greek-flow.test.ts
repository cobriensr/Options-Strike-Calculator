// @vitest-environment node

/**
 * HTTP-level tests for GET /api/greek-flow.
 *
 * The metrics module is exercised by `greek-flow-metrics.test.ts`; this
 * file covers the request handler: method guard, owner gate, Zod
 * validation, empty-table path, and the happy path with two-ticker
 * window-function rows.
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

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

const mockSetTag = vi.fn();
vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) =>
      cb({ setTransactionName: vi.fn(), setTag: mockSetTag }),
    ),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()) },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import handler from '../greek-flow.js';
import {
  guardOwnerOrGuestEndpoint,
  isMarketOpen,
  setCacheHeaders,
} from '../_lib/api-helpers.js';
import { greekFlowQuerySchema } from '../_lib/validation.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

// Two-row session per ticker, with cumulative columns matching what the
// Postgres window function would emit.
function fakeSessionRows() {
  return [
    {
      ticker: 'QQQ',
      timestamp: '2026-04-28T13:30:00Z',
      transactions: 100,
      volume: 500,
      dir_vega_flow: '10',
      total_vega_flow: '20',
      otm_dir_vega_flow: '5',
      otm_total_vega_flow: '8',
      dir_delta_flow: '3',
      total_delta_flow: '7',
      otm_dir_delta_flow: '1',
      otm_total_delta_flow: '2',
      cum_dir_vega_flow: '10',
      cum_total_vega_flow: '20',
      cum_otm_dir_vega_flow: '5',
      cum_otm_total_vega_flow: '8',
      cum_dir_delta_flow: '3',
      cum_total_delta_flow: '7',
      cum_otm_dir_delta_flow: '1',
      cum_otm_total_delta_flow: '2',
    },
    {
      ticker: 'QQQ',
      timestamp: '2026-04-28T13:31:00Z',
      transactions: 80,
      volume: 400,
      dir_vega_flow: '15',
      total_vega_flow: '25',
      otm_dir_vega_flow: '6',
      otm_total_vega_flow: '9',
      dir_delta_flow: '4',
      total_delta_flow: '8',
      otm_dir_delta_flow: '2',
      otm_total_delta_flow: '3',
      cum_dir_vega_flow: '25',
      cum_total_vega_flow: '45',
      cum_otm_dir_vega_flow: '11',
      cum_otm_total_vega_flow: '17',
      cum_dir_delta_flow: '7',
      cum_total_delta_flow: '15',
      cum_otm_dir_delta_flow: '3',
      cum_otm_total_delta_flow: '5',
    },
    {
      ticker: 'SPY',
      timestamp: '2026-04-28T13:30:00Z',
      transactions: 200,
      volume: 1000,
      dir_vega_flow: '-50',
      total_vega_flow: '-30',
      otm_dir_vega_flow: '-10',
      otm_total_vega_flow: '-20',
      dir_delta_flow: '-5',
      total_delta_flow: '-2',
      otm_dir_delta_flow: '-1',
      otm_total_delta_flow: '-3',
      cum_dir_vega_flow: '-50',
      cum_total_vega_flow: '-30',
      cum_otm_dir_vega_flow: '-10',
      cum_otm_total_vega_flow: '-20',
      cum_dir_delta_flow: '-5',
      cum_total_delta_flow: '-2',
      cum_otm_dir_delta_flow: '-1',
      cum_otm_total_delta_flow: '-3',
    },
    {
      ticker: 'SPY',
      timestamp: '2026-04-28T13:31:00Z',
      transactions: 180,
      volume: 900,
      dir_vega_flow: '-20',
      total_vega_flow: '-10',
      otm_dir_vega_flow: '-5',
      otm_total_vega_flow: '-7',
      dir_delta_flow: '-3',
      total_delta_flow: '-1',
      otm_dir_delta_flow: '-2',
      otm_total_delta_flow: '-1',
      cum_dir_vega_flow: '-70',
      cum_total_vega_flow: '-40',
      cum_otm_dir_vega_flow: '-15',
      cum_otm_total_vega_flow: '-27',
      cum_dir_delta_flow: '-8',
      cum_total_delta_flow: '-3',
      cum_otm_dir_delta_flow: '-3',
      cum_otm_total_delta_flow: '-4',
    },
  ];
}

describe('GET /api/greek-flow', () => {
  beforeEach(() => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    mockSql.mockReset();
    mockSetTag.mockClear();
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  it('returns 405 for POST', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  it('returns 403 when botid blocks the request', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(403).json({ error: 'Access denied' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(403);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects invalid date with 400', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: 'yesterday' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects invalid scope with 400', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { scope: 'weekly' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('answers 400 with the generic text when a failed parse carries no issue', async () => {
    // zod always reports an issue for a failed parse, so only a stubbed parse
    // reaches the handler's fallback message.
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    const parse = vi
      .spyOn(greekFlowQuerySchema, 'safeParse')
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

  it('returns empty-shape payload when the table has no rows', async () => {
    // First query (resolveLatestGreekFlowDate) returns []
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    const body = res._json as {
      date: string | null;
      scope: string;
      tickers: unknown;
    };
    expect(body.date).toBeNull();
    // Default scope = '0dte'.
    expect(body.scope).toBe('0dte');
    expect(body.tickers).toBeDefined();
  });

  it('returns SPY+QQQ rows + metrics + divergence on the happy path', async () => {
    // 1st query: latest date lookup
    mockSql.mockResolvedValueOnce([{ d: '2026-04-28' }]);
    // 2nd query: full session
    mockSql.mockResolvedValueOnce(fakeSessionRows());

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);

    const body = res._json as {
      date: string;
      scope: string;
      tickers: {
        SPY: { rows: unknown[]; metrics: Record<string, unknown> };
        QQQ: { rows: unknown[]; metrics: Record<string, unknown> };
      };
      divergence: Record<
        string,
        { spySign: number; qqqSign: number; diverging: boolean }
      >;
    };

    expect(body.date).toBe('2026-04-28');
    // Default scope is '0dte'.
    expect(body.scope).toBe('0dte');
    expect(body.tickers.SPY.rows).toHaveLength(2);
    expect(body.tickers.QQQ.rows).toHaveLength(2);
    // SPY went deeper negative (-50 → -70), QQQ went higher positive
    // (10 → 25). Opposite signs → diverging on dir_vega_flow.
    expect(body.divergence.dir_vega_flow).toEqual({
      spySign: -1,
      qqqSign: 1,
      diverging: true,
    });
    // Metrics exist for every field.
    expect(Object.keys(body.tickers.SPY.metrics)).toContain('dir_vega_flow');
  });

  it('reports a flat SPY sign when the session holds no SPY rows', async () => {
    // Only QQQ rows came back, so SPY has no last cumulative value to read.
    mockSql.mockResolvedValueOnce(
      fakeSessionRows().filter((r) => r.ticker === 'QQQ'),
    );

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-28' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as {
      tickers: { SPY: { rows: unknown[] }; QQQ: { rows: unknown[] } };
      divergence: Record<
        string,
        { spySign: number; qqqSign: number; diverging: boolean }
      >;
    };
    expect(body.tickers.SPY.rows).toEqual([]);
    expect(body.tickers.QQQ.rows).toHaveLength(2);
    // A missing SPY side is sign 0, which never counts as a divergence.
    // The QQQ cumulatives in the fixture are 25 (dir_vega) and 7 (dir_delta).
    expect(body.divergence.dir_vega_flow).toEqual({
      spySign: 0,
      qqqSign: 1,
      diverging: false,
    });
    expect(body.divergence.dir_delta_flow).toEqual({
      spySign: 0,
      qqqSign: 1,
      diverging: false,
    });
    for (const entry of Object.values(body.divergence)) {
      expect(entry.spySign).toBe(0);
      expect(entry.diverging).toBe(false);
    }
  });

  it('caches for 30 s at the edge and in the browser while the market is open', async () => {
    vi.mocked(isMarketOpen).mockReturnValueOnce(true);
    vi.mocked(isMarketOpen).mockReturnValueOnce(true);
    mockSql.mockResolvedValueOnce(fakeSessionRows());

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-28' } }),
      res,
    );

    expect(res._status).toBe(200);
    expect(setCacheHeaders).toHaveBeenCalledWith(res, 30, 60, 30);
  });

  it('caches for 300 s at the edge and in the browser while the market is closed', async () => {
    mockSql.mockResolvedValueOnce(fakeSessionRows());

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-28' } }),
      res,
    );

    expect(res._status).toBe(200);
    expect(setCacheHeaders).toHaveBeenCalledWith(res, 300, 60, 300);
  });

  it('maps timestamps and prices the way the driver returns them', async () => {
    const [q1, q2, s1, s2] = fakeSessionRows();
    // TIMESTAMPTZ arrives as a Date and NUMERIC (`etf_candles_1m.close`) as a
    // string; a row with no matching candle has no `price` at all.
    mockSql.mockResolvedValueOnce([
      { ...q1, timestamp: new Date('2026-04-28T13:30:00Z'), price: 'NaN' },
      { ...q2, timestamp: 'not-a-time' },
      { ...s1, price: '722.18' },
      { ...s2, price: 722.18 },
    ]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-28' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as {
      tickers: Record<
        'SPY' | 'QQQ',
        { rows: { timestamp: string; price: number | null }[] }
      >;
    };
    const qqq = body.tickers.QQQ.rows;
    const spy = body.tickers.SPY.rows;
    // A Date becomes an ISO string; an unparseable string is kept as it came.
    expect(qqq[0]!.timestamp).toBe('2026-04-28T13:30:00.000Z');
    expect(qqq[1]!.timestamp).toBe('not-a-time');
    // A NaN price and an absent price are both null, never NaN.
    expect(qqq[0]!.price).toBeNull();
    expect(qqq[1]!.price).toBeNull();
    // A numeric string and a JS number both become the number.
    expect(spy[0]!.price).toBe(722.18);
    expect(spy[1]!.price).toBe(722.18);
  });

  it('drops a row for a ticker other than SPY and QQQ', async () => {
    mockSql.mockResolvedValueOnce([
      ...fakeSessionRows(),
      { ...fakeSessionRows()[0]!, ticker: 'IWM' },
    ]);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-28' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as {
      tickers: Record<string, { rows: { ticker: string }[] }>;
    };
    expect(Object.keys(body.tickers).sort()).toEqual(['QQQ', 'SPY']);
    expect(body.tickers.SPY!.rows).toHaveLength(2);
    expect(body.tickers.QQQ!.rows).toHaveLength(2);
    const tickers = [...body.tickers.SPY!.rows, ...body.tickers.QQQ!.rows].map(
      (r) => r.ticker,
    );
    expect(tickers).not.toContain('IWM');
  });

  it('uses the user-provided date instead of falling back to latest', async () => {
    // No latest-date query because date is explicit; only the session
    // fetch fires.
    mockSql.mockResolvedValueOnce(fakeSessionRows());

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-04-25' } }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as { date: string };
    expect(body.date).toBe('2026-04-25');
  });

  it('echoes scope=all when requested and uses NULL expiry filter', async () => {
    mockSql.mockResolvedValueOnce(fakeSessionRows());

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-04-25', scope: 'all' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as { scope: string };
    expect(body.scope).toBe('all');

    // The session query is the second-to-last interpolated value (date),
    // and the last one is expiryFilter. For scope='all', expiryFilter is
    // null; for scope='0dte' it would equal the date.
    const sessionCall = mockSql.mock.calls[0]!;
    const interpolated = sessionCall.slice(1);
    expect(interpolated).toContain('2026-04-25'); // date
    expect(interpolated).toContain(null); // expiryFilter for scope=all
  });

  it('passes date as expiryFilter when scope=0dte (explicit)', async () => {
    mockSql.mockResolvedValueOnce(fakeSessionRows());

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-04-25', scope: '0dte' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const sessionCall = mockSql.mock.calls[0]!;
    const interpolated = sessionCall.slice(1);
    // Both date and expiryFilter are '2026-04-25' for 0dte scope.
    expect(interpolated.filter((v) => v === '2026-04-25')).toHaveLength(2);
    expect(interpolated).not.toContain(null);
  });

  it('returns 500 and reports to Sentry on DB failure', async () => {
    mockSql.mockRejectedValueOnce(new Error('boom'));
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(500);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(1);
  });

  // ── Sentry tagging (lets us slice Sentry by query shape) ──

  it('tags the Sentry transaction with scope and date', async () => {
    mockSql.mockResolvedValueOnce(fakeSessionRows());
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { date: '2026-04-25', scope: 'all' },
      }),
      res,
    );
    expect(res._status).toBe(200);
    expect(mockSetTag).toHaveBeenCalledWith('greek_flow.scope', 'all');
    expect(mockSetTag).toHaveBeenCalledWith('greek_flow.date', '2026-04-25');
  });

  it('tags Sentry date as "latest" when no date param is provided', async () => {
    mockSql.mockResolvedValueOnce([{ d: '2026-04-28' }]);
    mockSql.mockResolvedValueOnce(fakeSessionRows());
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(200);
    expect(mockSetTag).toHaveBeenCalledWith('greek_flow.scope', '0dte');
    expect(mockSetTag).toHaveBeenCalledWith('greek_flow.date', 'latest');
  });
});
