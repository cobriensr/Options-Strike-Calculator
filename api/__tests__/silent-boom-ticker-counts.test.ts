// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
  setCacheHeaders: vi.fn(),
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
  Sentry: { captureException: vi.fn() },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import handler from '../silent-boom-ticker-counts.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';

describe('silent-boom-ticker-counts handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns aggregated counts sorted by count desc', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'NOW',
        count: 6,
        peak_best_pct: '189.5',
        latest_bucket_ct: '2026-05-14T14:48:00Z',
      },
      {
        ticker: 'AMD',
        count: 2,
        peak_best_pct: '42.0',
        latest_bucket_ct: '2026-05-14T14:30:00Z',
      },
    ]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-14' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      date: string;
      tickers: {
        ticker: string;
        count: number;
        peakBestPct: number | null;
        latestBucketCt: string;
      }[];
    };
    expect(body.date).toBe('2026-05-14');
    expect(body.tickers).toHaveLength(2);
    expect(body.tickers[0]?.ticker).toBe('NOW');
    expect(body.tickers[0]?.count).toBe(6);
    expect(body.tickers[0]?.peakBestPct).toBe(189.5);
    expect(body.tickers[1]?.ticker).toBe('AMD');
    expect(body.tickers[1]?.count).toBe(2);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns empty tickers array when no alerts match', async () => {
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { tickers: unknown[] };
    expect(body.tickers).toEqual([]);
  });

  it('echoes filters in the response and forwards optionType', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'NVDA',
        count: 4,
        peak_best_pct: '88.2',
        latest_bucket_ct: '2026-05-14T15:00:00Z',
      },
    ]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-14', optionType: 'C', minScore: '21' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      filters: { optionType: string | null; minScore: number | null };
    };
    expect(body.filters.optionType).toBe('C');
    expect(body.filters.minScore).toBe(21);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns 400 on an invalid ticker query (chip strip should never send ticker, but reject if sent malformed)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: 'not-a-date' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('handles peak_best_pct = null without throwing', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'XYZ',
        count: 1,
        peak_best_pct: null,
        latest_bucket_ct: '2026-05-14T13:30:00Z',
      },
    ]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      tickers: { peakBestPct: number | null }[];
    };
    expect(body.tickers[0]?.peakBestPct).toBeNull();
  });

  it('short-circuits when the owner-or-guest guard rejects', async () => {
    // guard returns truthy -> handler returns early without querying the DB
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValueOnce(true);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    // handler returns before status(200) is set; the guard owns the response
    expect(res._json).toBeNull();
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('serializes a Date latest_bucket_ct to ISO via toIso', async () => {
    const when = new Date('2026-05-14T14:48:00Z');
    mockSql.mockResolvedValueOnce([
      {
        ticker: 'NOW',
        count: 3,
        peak_best_pct: 50,
        latest_bucket_ct: when,
      },
    ]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      tickers: { latestBucketCt: string; peakBestPct: number | null }[];
    };
    expect(body.tickers[0]?.latestBucketCt).toBe('2026-05-14T14:48:00.000Z');
    // numeric peak passes through toNumOrNull's number branch unchanged
    expect(body.tickers[0]?.peakBestPct).toBe(50);
  });

  it('echoes each tod bucket back in filters', async () => {
    const buckets: Array<'AM_open' | 'MID' | 'LUNCH' | 'PM' | 'LATE'> = [
      'AM_open',
      'MID',
      'LUNCH',
      'PM',
      'LATE',
    ];
    for (const tod of buckets) {
      mockSql.mockResolvedValueOnce([]);
      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-05-14', tod },
      });
      const res = mockResponse();
      await handler(req, res);
      expect(res._status).toBe(200);
      const body = res._json as { filters: { tod: string | null } };
      expect(body.filters.tod).toBe(tod);
    }
  });

  it('applies numeric minDte over the legacy dte enum', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      // minDte > 0 wins; dte enum is ignored for the range but still echoed
      query: { date: '2026-05-14', minDte: '7', dte: '1-3' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: { dte: string | null } };
    expect(body.filters.dte).toBe('1-3');
    expect(mockSql).toHaveBeenCalledTimes(1);

    // The enum is only echoed back — the actual DB range must come from
    // minDte (lo=7, hi=100000), NOT the '1-3' enum (lo=1, hi=3). Inspect the
    // interpolated tagged-template values so this fails if precedence regresses.
    const interpolated = mockSql.mock.calls[0]!.slice(1);
    expect(interpolated).toContain(7); // minDte lo wins
    expect(interpolated).not.toContain(3); // '1-3' enum hi would be 3 if it won
  });

  it('echoes each dte enum bucket back in filters', async () => {
    const buckets: Array<'0' | '1-3' | '4+'> = ['0', '1-3', '4+'];
    for (const dte of buckets) {
      mockSql.mockResolvedValueOnce([]);
      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-05-14', dte },
      });
      const res = mockResponse();
      await handler(req, res);
      expect(res._status).toBe(200);
      const body = res._json as { filters: { dte: string | null } };
      expect(body.filters.dte).toBe(dte);
    }
  });

  it('echoes each burst bucket back in filters', async () => {
    const buckets: Array<'red' | 'yellow' | 'grey'> = ['red', 'yellow', 'grey'];
    for (const burst of buckets) {
      mockSql.mockResolvedValueOnce([]);
      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-05-14', burst },
      });
      const res = mockResponse();
      await handler(req, res);
      expect(res._status).toBe(200);
      const body = res._json as { filters: { burst: string | null } };
      expect(body.filters.burst).toBe(burst);
    }
  });

  it('echoes each askPctBand band back in filters', async () => {
    const bands: Array<'70-80' | '80-90' | '90-95' | '95-99' | '100'> = [
      '70-80',
      '80-90',
      '90-95',
      '95-99',
      '100',
    ];
    for (const askPctBand of bands) {
      mockSql.mockResolvedValueOnce([]);
      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-05-14', askPctBand },
      });
      const res = mockResponse();
      await handler(req, res);
      expect(res._status).toBe(200);
      const body = res._json as { filters: { askPctBand: string | null } };
      expect(body.filters.askPctBand).toBe(askPctBand);
    }
  });

  it('applies the entry-price floor (MIN_ALERT_ENTRY_PRICE) for feed parity (Fix 2)', async () => {
    // The feed floors out sub-$0.10 algo prints via
    // `entry_price >= MIN_ALERT_ENTRY_PRICE`; the chip counts omitted
    // this, so counts exceeded the feed. The floor (0.1) must now be
    // bound into the aggregate query.
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const call = mockSql.mock.calls[0] as unknown[];
    const sqlText = (call[0] as TemplateStringsArray).join(' ');
    expect(sqlText).toContain('entry_price >=');
    // 0.1 is bound as a parameter.
    expect(call.slice(1)).toContain(0.1);
  });

  it('mirrors the feed aggressivePremium composite and echoes it (Fix 2)', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-14', aggressivePremium: 'true' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const call = mockSql.mock.calls[0] as unknown[];
    const sqlText = (call[0] as TemplateStringsArray).join(' ');
    // The composite mirrors silent-boom-feed.ts exactly.
    expect(sqlText).toContain('IS NOT TRUE');
    expect(sqlText).toContain('entry_price * spike_volume * 100 >= 100000');
    expect(sqlText).toContain('COALESCE(multi_leg_share, 0) < 0.10');
    expect(sqlText).toContain('underlying_price_at_spike IS NOT NULL');
    // The true boolean is bound so the OR-gated clause is active.
    expect(call.slice(1)).toContain(true);

    const body = res._json as { filters: { aggressivePremium: boolean } };
    expect(body.filters.aggressivePremium).toBe(true);
  });

  it('defaults aggressivePremium=false and binds false into the query (Fix 2)', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: { aggressivePremium: boolean } };
    expect(body.filters.aggressivePremium).toBe(false);
    const call = mockSql.mock.calls[0] as unknown[];
    // false bind → IS NOT TRUE branch matches every row (no-op).
    expect(call.slice(1)).toContain(false);
  });

  it('returns 500 and reports to Sentry when the DB query throws', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    const dbErr = new Error('neon timeout');
    mockSql.mockRejectedValueOnce(dbErr);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(dbErr);
  });

  it('soft-degrades a transient DB blip to 503 + Retry-After', async () => {
    const { TransientDbError } = await import('../_lib/db.js');
    mockSql.mockRejectedValueOnce(
      new TransientDbError(new Error('fetch failed')),
    );

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-14' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(503);
    expect(res._json).toMatchObject({ transient: true });
    expect(res._headers['Retry-After']).toBe('5');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

// The aggregate query's positional binds, from the template in
// api/silent-boom-ticker-counts.ts. The neon tagged template pushes one bind
// per `${}` in source order, and each floor interpolates its value twice (an
// IS NULL guard + the compare), so the indices are not one per filter.
//
//   0 date          1-2 optionType   3 minVolOi       4 minSpikeRatio
//   5-6 minScore    7-8 todLo        9-10 todHi       11-12 dteLo
//   13 dteHiBound   14-15 burstLo    16 burstHiBound  17-18 askPctLo
//   19 askPctHiBound  20 entry floor  21-22 minPremium
//   23-24 minTakeitProb  25 hideLatePm  26 aggressivePremium
const COUNT_BIND = {
  date: 0,
  minPremiumGuard: 21,
  minPremiumCmp: 22,
  minTakeitProbGuard: 23,
  minTakeitProbCmp: 24,
} as const;

async function captureCountBinds(
  query: Record<string, string>,
): Promise<{ binds: unknown[]; filters: Record<string, unknown> }> {
  mockSql.mockResolvedValueOnce([]);
  const res = mockResponse();
  await handler(mockRequest({ method: 'GET', query }), res);
  expect(res._status).toBe(200);
  const body = res._json as { filters: Record<string, unknown> };
  return {
    binds: (mockSql.mock.calls[0] as unknown[]).slice(1),
    filters: body.filters,
  };
}

describe('silent-boom-ticker-counts handler: default date and floors', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('defaults the date to today in New York time when none is given', async () => {
    // Fake only Date: a full fake-timer install would also freeze the
    // microtask-driven awaits in the handler.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 22:00 ET on 05-14 is already 05-15 in UTC: only the ET date passes.
      vi.setSystemTime(new Date('2026-05-15T02:00:00Z'));
      mockSql.mockResolvedValueOnce([]);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET', query: {} }), res);

      expect(res._status).toBe(200);
      expect((res._json as { date: string }).date).toBe('2026-05-14');
      const binds = (mockSql.mock.calls[0] as unknown[]).slice(1);
      expect(binds[COUNT_BIND.date]).toBe('2026-05-14');
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies a positive minPremium floor to both the guard and the compare', async () => {
    const { binds } = await captureCountBinds({
      date: '2026-05-14',
      minPremium: '50000',
    });
    expect(binds[COUNT_BIND.minPremiumGuard]).toBe(50_000);
    expect(binds[COUNT_BIND.minPremiumCmp]).toBe(50_000);
  });

  it('treats minPremium 0 as no floor, binding the same as a request without it', async () => {
    const zero = await captureCountBinds({
      date: '2026-05-14',
      minPremium: '0',
    });
    expect(zero.binds[COUNT_BIND.minPremiumGuard]).toBeNull();
    expect(zero.binds[COUNT_BIND.minPremiumCmp]).toBeNull();

    vi.resetAllMocks();
    const none = await captureCountBinds({ date: '2026-05-14' });
    expect(zero.binds).toEqual(none.binds);
  });

  it('applies a positive minTakeitProb floor and echoes it in filters', async () => {
    const { binds, filters } = await captureCountBinds({
      date: '2026-05-14',
      minTakeitProb: '0.7',
    });
    expect(filters.minTakeitProb).toBe(0.7);
    expect(binds[COUNT_BIND.minTakeitProbGuard]).toBe(0.7);
    expect(binds[COUNT_BIND.minTakeitProbCmp]).toBe(0.7);
  });

  it('treats minTakeitProb 0 as no floor and echoes null', async () => {
    const { binds, filters } = await captureCountBinds({
      date: '2026-05-14',
      minTakeitProb: '0',
    });
    expect(filters.minTakeitProb).toBeNull();
    expect(binds[COUNT_BIND.minTakeitProbGuard]).toBeNull();
    expect(binds[COUNT_BIND.minTakeitProbCmp]).toBeNull();
  });
});
