// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockRequest, mockResponse } from './helpers';

const mockSql = Object.assign(vi.fn(), {
  unsafe: vi.fn((raw: string) => raw),
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureMessage: vi.fn(),
    captureException: vi.fn(),
    setTag: vi.fn(),
    withIsolationScope: vi.fn((cb: (scope: object) => unknown) =>
      cb({ setTransactionName: vi.fn() }),
    ),
  },
  metrics: { request: vi.fn(() => vi.fn()) },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn().mockResolvedValue(undefined),
}));

const { mockCronGuard } = vi.hoisted(() => ({
  mockCronGuard: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: mockCronGuard,
}));

vi.mock('../_lib/cron-instrumentation.js', () => ({
  withCronCheckin: (_name: string, fn: unknown) => fn,
}));

import handler from '../cron/audit-takeit-health.js';
import { reportCronRun } from '../_lib/axiom.js';
import { Sentry } from '../_lib/sentry.js';

const GUARD = { apiKey: '', today: '2026-05-27' };

beforeEach(() => {
  vi.clearAllMocks();
  mockCronGuard.mockReturnValue(GUARD);
  mockSql.unsafe.mockImplementation((raw: string) => raw);
  process.env.CRON_SECRET = 'test-secret';
});

describe('audit-takeit-health cron', () => {
  it('rejects requests when cronGuard returns null', async () => {
    mockCronGuard.mockImplementationOnce(
      (
        _req: unknown,
        res: { status: (code: number) => { json: (v: unknown) => unknown } },
      ) => {
        res.status(401).json({ error: 'Unauthorized' });
        return null;
      },
    );
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  it('computes null_rate and percentiles, writes a row per metric per feed', async () => {
    // Handler runs ONE aggregate SELECT per feed (2 total), then a stream
    // of INSERT-with-ON-CONFLICT per metric per feed (7 metrics × 2 feeds =
    // 14 additional calls). We only mock the two aggregate queries; the
    // remaining calls fall through to the default vi.fn() return (undefined),
    // which is fine for INSERT paths.
    mockSql
      .mockResolvedValueOnce([
        {
          rows_scored: '1000',
          null_count: '30',
          prob_p10: '0.45',
          prob_p50: '0.71',
          prob_p90: '0.85',
          prob_p99: '0.93',
          bundle_versions_seen: '1',
        },
      ]) // lottery agg
      .mockResolvedValueOnce([
        {
          rows_scored: '200',
          null_count: '5',
          prob_p10: '0.55',
          prob_p50: '0.72',
          prob_p90: '0.83',
          prob_p99: '0.91',
          bundle_versions_seen: '1',
        },
      ]); // silent_boom agg

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      lottery: { rows_scored: number; null_rate_pct: number };
      silent_boom: { rows_scored: number; null_rate_pct: number };
    };
    expect(body.lottery).toMatchObject({
      rows_scored: 1000,
      null_rate_pct: 3.0,
    });
    expect(body.silent_boom).toMatchObject({
      rows_scored: 200,
      null_rate_pct: 2.5,
    });
  });

  it('fires Sentry captureMessage when null_rate exceeds threshold', async () => {
    // 60/1000 = 6% null rate, exceeds NULL_RATE_ALERT_PCT = 5%
    mockSql
      .mockResolvedValueOnce([
        {
          rows_scored: '1000',
          null_count: '60',
          prob_p10: '0.40',
          prob_p50: '0.65',
          prob_p90: '0.80',
          prob_p99: '0.90',
          bundle_versions_seen: '1',
        },
      ]) // lottery agg — breaches threshold
      .mockResolvedValueOnce([
        {
          rows_scored: '200',
          null_count: '2',
          prob_p10: '0.50',
          prob_p50: '0.70',
          prob_p90: '0.82',
          prob_p99: '0.90',
          bundle_versions_seen: '1',
        },
      ]); // silent_boom agg — healthy

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('lottery'),
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ 'takeit.feed': 'lottery' }),
      }),
    );
  });

  // The gate compares the raw rate; the text prints it to one decimal. A raw
  // 5.04% prints as "5.0%", which is not "> 5%", so the text says "≥". The
  // threshold is a whole percent, so any raw value above it prints at or above
  // it and the text is true for every alert that fires.
  describe('null_rate_pct at the 5% line', () => {
    const feedAgg = (nullCount: string) => ({
      rows_scored: '10000',
      null_count: nullCount,
      prob_p10: '0.45',
      prob_p50: '0.71',
      prob_p90: '0.85',
      prob_p99: '0.93',
      bundle_versions_seen: '1',
    });

    async function runWithLotteryNullCount(nullCount: string) {
      mockSql
        .mockResolvedValueOnce([feedAgg(nullCount)]) // lottery
        .mockResolvedValueOnce([feedAgg('0')]); // silent_boom: healthy
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      expect(res._status).toBe(200);
    }

    it('fires on a raw 5.04% rate, and its text reads "5.0% ≥ 5%"', async () => {
      await runWithLotteryNullCount('504');

      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'takeit-health: lottery alerts: null_rate_pct 5.0% ≥ 5%',
        expect.objectContaining({
          level: 'warning',
          tags: { 'takeit.feed': 'lottery', 'cron.anomaly': 'takeit-health' },
        }),
      );
    });

    it('does not fire on a raw rate exactly at 5%', async () => {
      await runWithLotteryNullCount('500');

      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });
  });

  it('alerts when the lottery feed saw more than one model bundle in a day', async () => {
    const aggRow = (bundleVersions: string) => ({
      rows_scored: '1000',
      null_count: '30',
      prob_p10: '0.45',
      prob_p50: '0.71',
      prob_p90: '0.85',
      prob_p99: '0.93',
      bundle_versions_seen: bundleVersions,
    });
    mockSql
      .mockResolvedValueOnce([aggRow('2')]) // lottery: two bundles
      .mockResolvedValueOnce([aggRow('1')]); // silent_boom: normal

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit-health: lottery alerts: bundle_versions_seen=2 > 1',
      expect.objectContaining({
        level: 'warning',
        tags: { 'takeit.feed': 'lottery', 'cron.anomaly': 'takeit-health' },
      }),
    );
    const body = res._json as {
      lottery: { alerts: string[] };
      silent_boom: { alerts: string[] };
    };
    expect(body.lottery.alerts).toEqual(['bundle_versions_seen=2 > 1']);
    expect(body.silent_boom.alerts).toEqual([]);
  });

  it('returns 500 and captures exception when DB query throws', async () => {
    mockSql.mockRejectedValueOnce(new Error('neon transient'));

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('reports an error, not ok, when a health-metrics write is rejected', async () => {
    const failure = new Error('insert failed');
    const healthy = {
      rows_scored: '1000',
      null_count: '30',
      prob_p10: '0.45',
      prob_p50: '0.71',
      prob_p90: '0.85',
      prob_p99: '0.93',
      bundle_versions_seen: '1',
    };
    mockSql
      .mockResolvedValueOnce([healthy]) // lottery agg
      .mockResolvedValueOnce([healthy]) // silent_boom agg
      .mockRejectedValueOnce(failure); // first INSERT

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    // The third query is the one that failed, and it is a write.
    expect(mockSql).toHaveBeenCalledTimes(3);
    expect(String(mockSql.mock.calls[2]![0])).toContain(
      'INSERT INTO takeit_health_daily',
    );
    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal server error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
    // One report for the whole run, so no 'ok' went out.
    expect(reportCronRun).toHaveBeenCalledTimes(1);
    expect(reportCronRun).toHaveBeenCalledWith(
      'audit-takeit-health',
      expect.objectContaining({
        status: 'error',
        error: 'Error: insert failed',
      }),
    );
  });

  // The audit judges the day before its clock. Only a trading day is expected
  // to have rows, so a weekend or a NYSE full-day holiday stays quiet.
  describe('empty-day warning', () => {
    const EMPTY_DAY_WARNING =
      'takeit-health: silent_boom alerts: rows_scored=0 on a trading day (possible scoring outage)';

    afterEach(() => {
      vi.useRealTimers();
    });

    async function auditWithEmptySilentBoom(nowIso: string) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(nowIso));
      mockSql
        .mockResolvedValueOnce([
          {
            rows_scored: '1000',
            null_count: '30',
            prob_p10: '0.45',
            prob_p50: '0.71',
            prob_p90: '0.85',
            prob_p99: '0.93',
            bundle_versions_seen: '1',
          },
        ]) // lottery: healthy
        .mockResolvedValueOnce([
          {
            rows_scored: '0',
            null_count: '0',
            prob_p10: null,
            prob_p50: null,
            prob_p90: null,
            prob_p99: null,
            bundle_versions_seen: '0',
          },
        ]); // silent_boom: empty

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      expect(res._status).toBe(200);
      return res;
    }

    function expectEmptyDayWarning() {
      // Only the silent_boom feed warns; the lottery feed is healthy.
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        EMPTY_DAY_WARNING,
        expect.objectContaining({
          level: 'warning',
          tags: {
            'takeit.feed': 'silent_boom',
            'cron.anomaly': 'takeit-health',
          },
        }),
      );
    }

    it('emits an empty-trading-day warning when one feed has 0 rows on a weekday', async () => {
      // Thursday's run judges Wed 2026-05-27.
      const res = await auditWithEmptySilentBoom('2026-05-28T12:00:00Z');

      expect(res._json).toMatchObject({ date: '2026-05-27' });
      expectEmptyDayWarning();
    });

    it('raises no empty-day warning for a market holiday', async () => {
      // Judges Fri 2026-12-25, Christmas.
      const res = await auditWithEmptySilentBoom('2026-12-26T23:30:00Z');

      expect(res._json).toMatchObject({
        date: '2026-12-25',
        silent_boom: { rows_scored: 0, alerts: [] },
      });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('still warns for an empty half day', async () => {
      // Judges Thu 2026-12-24, an early close that is still a trading day.
      const res = await auditWithEmptySilentBoom('2026-12-25T12:00:00Z');

      expect(res._json).toMatchObject({ date: '2026-12-24' });
      expectEmptyDayWarning();
    });

    it('raises no empty-day warning for a Saturday', async () => {
      // Judges Sat 2026-12-26.
      const res = await auditWithEmptySilentBoom('2026-12-27T12:00:00Z');

      expect(res._json).toMatchObject({
        date: '2026-12-26',
        silent_boom: { rows_scored: 0, alerts: [] },
      });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });
  });
});
