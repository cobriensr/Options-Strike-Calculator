// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cronHealthEvent, mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn().mockResolvedValue([]);

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: vi.fn(),
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

// timezone.js is NOT mocked: the real getETMarketOpenUtcIso exercises the DST
// window-end math, and cronGuard (stubbed above, so it supplies `today`)
// never reaches the cron's time gate. The gate has its own test file with the
// real guard: auto-prefill-premarket-gate.test.ts.

import handler, {
  getOvernightEndCT,
  getOvernightStartCT,
} from '../cron/auto-prefill-premarket.js';
import { cronGuard } from '../_lib/api-helpers.js';
import { Sentry } from '../_lib/sentry.js';
import { reportCronRun } from '../_lib/axiom.js';

function makeCronReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

describe('auto-prefill-premarket handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';

    vi.mocked(cronGuard).mockReturnValue({
      apiKey: '',
      today: '2026-04-03',
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Guard ─────────────────────────────────────────────────

  it('returns early when cronGuard returns null (missing CRON_SECRET)', async () => {
    vi.mocked(cronGuard).mockReturnValue(null);
    const res = mockResponse();
    await handler(makeCronReq(), res);

    // Handler returns early, no DB calls
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── No overnight bars ─────────────────────────────────────

  it('skips when no overnight ES bars found', async () => {
    // Query returns no globex_high (null row)
    mockSql.mockResolvedValueOnce([
      {
        globex_high: null,
        globex_low: null,
        globex_close: null,
        vwap: null,
        bar_count: '0',
      },
    ]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'No overnight bars',
    });
    // Only 1 SQL call (the SELECT from futures_bars)
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(reportCronRun).toHaveBeenCalledWith(
      'auto-prefill-premarket',
      expect.objectContaining({
        status: 'skipped',
        reason: 'No overnight bars',
      }),
    );
  });

  // ── DST-aware overnight window end (AUD-M13) ──────────────
  //
  // The window end must be the cash-open INSTANT (8:30 CT / 9:30 ET),
  // covering the full Globex session through the CT cash open in BOTH
  // DST regimes. The bars query is the 1st SQL call; its tagged-template
  // args are [stringsArray, overnightStart, overnightEnd], so call[2] is
  // the window end we assert on.

  function barsQueryEnd(): unknown {
    // mockSql is a tagged-template fn: (strings, ...values).
    return mockSql.mock.calls[0]![2];
  }

  it('covers the CST last Globex hour: window ends 14:30 UTC in winter', async () => {
    // 2026-01-15 is EST/CST. Cash open 8:30 CT = 14:30 UTC. The old
    // hardcoded T13:30:00Z would have excluded 07:30–08:30 CT.
    vi.mocked(cronGuard).mockReturnValue({ apiKey: '', today: '2026-01-15' });
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5700',
        globex_low: '5680',
        globex_close: '5695',
        vwap: '5690',
        bar_count: '10',
      },
    ]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);

    await handler(makeCronReq(), mockResponse());

    expect(barsQueryEnd()).toBe('2026-01-15T14:30:00.000Z');
  });

  it('window ends 13:30 UTC in summer (CDT)', async () => {
    // 2026-07-15 is EDT/CDT. Cash open 8:30 CT = 13:30 UTC.
    vi.mocked(cronGuard).mockReturnValue({ apiKey: '', today: '2026-07-15' });
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5700',
        globex_low: '5680',
        globex_close: '5695',
        vwap: '5690',
        bar_count: '10',
      },
    ]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);

    await handler(makeCronReq(), mockResponse());

    expect(barsQueryEnd()).toBe('2026-07-15T13:30:00.000Z');
  });

  // ── Happy path: existing snapshot ─────────────────────────

  it('computes correct Globex OHLCV and updates existing snapshot', async () => {
    // 1. SELECT from futures_bars → aggregated bar data
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5720.50',
        globex_low: '5685.25',
        globex_close: '5710.00',
        vwap: '5702.375',
        bar_count: '42',
      },
    ]);
    // 2. SELECT id FROM market_snapshots → existing row
    mockSql.mockResolvedValueOnce([{ id: 99 }]);
    // 3. UPDATE market_snapshots ... RETURNING id → the row was writable
    mockSql.mockResolvedValueOnce([{ id: 99 }]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'auto-prefill-premarket',
      stored: true,
      tradeDate: '2026-04-03',
      globexHigh: 5720.5,
      globexLow: 5685.25,
      globexClose: 5710,
      globexVwap: 5702.375,
      barCount: 42,
    });
    // 3 SQL calls: SELECT bars, SELECT snapshot, UPDATE snapshot
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  // ── Hand-saved pre-market data ────────────────────────────
  //
  // The UPDATE only writes rows whose pre_market_data is NULL or carries
  // autoFilled:true. A hand save (POST /api/pre-market) has no autoFilled
  // key, so the guarded UPDATE matches nothing and RETURNING comes back
  // empty. The guard's jsonb semantics run against real Postgres in
  // auto-prefill-premarket-pglite.test.ts; this pins the handler's reaction.

  it('skips, writes nothing else and says why when the row holds a hand save', async () => {
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5720.50',
        globex_low: '5685.25',
        globex_close: '5710.00',
        vwap: '5702.375',
        bar_count: '42',
      },
    ]);
    mockSql.mockResolvedValueOnce([{ id: 99 }]); // target row
    mockSql.mockResolvedValueOnce([]); // guarded UPDATE ... RETURNING: no match

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'skipped',
      skipped: true,
      reason: 'manual_pre_market_data',
      tradeDate: '2026-04-03',
    });
    // bars SELECT, target SELECT, guarded UPDATE — and no INSERT fallback.
    expect(mockSql).toHaveBeenCalledTimes(3);
    const updateSql = (mockSql.mock.calls[2]![0] as string[]).join('?');
    expect(updateSql).toMatch(/UPDATE market_snapshots/);
    expect(updateSql).toMatch(/autoFilled/);
    expect(reportCronRun).toHaveBeenCalledWith(
      'auto-prefill-premarket',
      expect.objectContaining({
        status: 'skipped',
        reason: 'manual_pre_market_data',
      }),
    );
  });

  // ── Happy path: no existing snapshot ──────────────────────

  it('inserts new snapshot when none exists for today', async () => {
    // 1. SELECT from futures_bars
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5700',
        globex_low: '5680',
        globex_close: '5695',
        vwap: '5690.50',
        bar_count: '30',
      },
    ]);
    // 2. SELECT id FROM market_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // 3. INSERT INTO market_snapshots
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'auto-prefill-premarket',
      stored: true,
      globexHigh: 5700,
      globexLow: 5680,
      globexClose: 5695,
      globexVwap: 5690.5,
      barCount: 30,
    });
    // 3 SQL calls: SELECT bars, SELECT snapshot, INSERT snapshot
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  // ── VWAP null handling ────────────────────────────────────

  it('handles null VWAP (zero volume)', async () => {
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5700',
        globex_low: '5680',
        globex_close: '5695',
        vwap: null,
        bar_count: '5',
      },
    ]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      stored: true,
      globexVwap: null,
    });
  });

  // ── Correct number parsing ────────────────────────────────

  it('parses string DB values to correct numeric types', async () => {
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5710.75',
        globex_low: '5690.25',
        globex_close: '5705.50',
        vwap: '5698.123456',
        bar_count: '100',
      },
    ]);
    mockSql.mockResolvedValueOnce([]);
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    const json = res._json as Record<string, unknown>;
    expect(typeof json.globexHigh).toBe('number');
    expect(typeof json.globexLow).toBe('number');
    expect(typeof json.globexClose).toBe('number');
    expect(typeof json.globexVwap).toBe('number');
    expect(typeof json.barCount).toBe('number');
    expect(json.globexHigh).toBe(5710.75);
    expect(json.globexVwap).toBeCloseTo(5698.123456);
  });

  // ── Response includes durationMs ──────────────────────────

  it('includes durationMs in success response', async () => {
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5700',
        globex_low: '5680',
        globex_close: '5690',
        vwap: '5685',
        bar_count: '10',
      },
    ]);
    mockSql.mockResolvedValueOnce([]);
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    const json = res._json as Record<string, unknown>;
    expect(json.durationMs).toBeDefined();
    expect(typeof json.durationMs).toBe('number');
  });

  // ── DB error: bars query fails ────────────────────────────

  it('returns 500 and captures Sentry on DB error', async () => {
    const dbError = new Error('connection refused');
    mockSql.mockRejectedValueOnce(dbError);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.setTag).toHaveBeenCalledWith(
      'cron.job',
      'auto-prefill-premarket',
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    expect(reportCronRun).toHaveBeenCalledWith(
      'auto-prefill-premarket',
      expect.objectContaining({
        status: 'error',
        message: 'connection refused',
      }),
    );
    // The wrapper's cron_health event for the failed run.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron auto-prefill-premarket threw Error',
      cronHealthEvent('auto-prefill-premarket', 'cron-exception'),
    );
  });

  // ── DB error: update fails ────────────────────────────────

  it('returns 500 when snapshot update query fails', async () => {
    mockSql.mockResolvedValueOnce([
      {
        globex_high: '5700',
        globex_low: '5680',
        globex_close: '5690',
        vwap: '5685',
        bar_count: '10',
      },
    ]);
    mockSql.mockResolvedValueOnce([{ id: 1 }]);
    mockSql.mockRejectedValueOnce(new Error('write timeout'));

    const res = mockResponse();
    await handler(makeCronReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron auto-prefill-premarket threw Error',
      cronHealthEvent('auto-prefill-premarket', 'cron-exception'),
    );
  });

  // ── Empty result array ────────────────────────────────────

  it('skips when bars query returns empty array', async () => {
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(makeCronReq(), res);

    // bars[0]?.globex_high is undefined → treated as no data
    expect(res._status).toBe(200);
  });
});

describe('getOvernightStartCT', () => {
  // The overnight window opens at the previous TRADING day's 22:00Z: a Monday
  // run reaches back over the weekend to Friday. The start is a constant
  // 22:00Z, which is 5 PM CDT in summer and 4 PM CST in winter. 4-5 PM CT is
  // CME Globex's daily halt, so the extra winter hour holds no bars.
  it.each([
    ['Monday', '2026-04-06', '2026-04-03T22:00:00Z'],
    ['Tuesday', '2026-04-07', '2026-04-06T22:00:00Z'],
    ['Wednesday', '2026-04-08', '2026-04-07T22:00:00Z'],
    ['Thursday', '2026-04-09', '2026-04-08T22:00:00Z'],
    ['Friday', '2026-04-10', '2026-04-09T22:00:00Z'],
    ['Monday across a month end', '2026-06-01', '2026-05-29T22:00:00Z'],
    ['Monday in winter (CST)', '2026-01-12', '2026-01-09T22:00:00Z'],
  ])('%s %s opens the window at %s', (_day, today, expected) => {
    expect(getOvernightStartCT(today)).toBe(expected);
  });
});

describe('getOvernightEndCT', () => {
  it.each([
    ['CDT (summer)', '2026-07-15', '2026-07-15T13:30:00.000Z'],
    ['CST (winter)', '2026-01-15', '2026-01-15T14:30:00.000Z'],
  ])('%s: ends at the cash open in UTC', (_zone, today, expected) => {
    expect(getOvernightEndCT(today)).toBe(expected);
  });

  it('throws on a date that has no cash open, naming the date', () => {
    expect(() => getOvernightEndCT('2026-13-01')).toThrow(
      'Invalid trade date for overnight end: 2026-13-01',
    );
  });
});
