// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const { mockCronGuard, mockIsTradingDayET } = vi.hoisted(() => ({
  mockCronGuard: vi.fn(),
  mockIsTradingDayET: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: mockCronGuard,
  isTradingDayET: mockIsTradingDayET,
}));

vi.mock('../_lib/cron-instrumentation.js', () => ({
  withCronCheckin: (_name: string, fn: unknown) => fn,
}));

import handler from '../cron/audit-gexbot-health.js';
import { reportCronRun } from '../_lib/axiom.js';
import logger from '../_lib/logger.js';
import { Sentry, metrics } from '../_lib/sentry.js';

/** One aggregate row matching the handler's SELECT shape. */
function healthRow(
  over: Partial<{
    rows_all: number;
    zg_null_all: number;
    sgo_null_all: number;
    drr_null_all: number;
    rows_spx: number;
    zg_null_spx: number;
  }> = {},
) {
  return {
    rows_all: 7000,
    zg_null_all: 0,
    sgo_null_all: 0,
    drr_null_all: 0,
    rows_spx: 440,
    zg_null_spx: 0,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCronGuard.mockReturnValue({ apiKey: '' });
  mockIsTradingDayET.mockReturnValue(true); // default: today is a trading day
  process.env.CRON_SECRET = 'test-secret';
});

describe('audit-gexbot-health cron', () => {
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
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('does not alert when zero_gamma is populating (low NULL rate)', async () => {
    mockSql.mockResolvedValueOnce([healthRow()]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ success: true, zgNullAllPct: 0 });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('alerts when the classic-basic merge regresses (overall zero_gamma all NULL)', async () => {
    mockSql.mockResolvedValueOnce([
      healthRow({ zg_null_all: 7000, zg_null_spx: 440 }),
    ]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const calls = (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock
      .calls as [string, { level: string; tags: Record<string, string> }][];
    // Overall and SPX are separate root causes: one capture each.
    expect(calls).toHaveLength(2);
    const [msg, opts] = calls[0]!;
    expect(msg).toMatch(/zero_gamma NULL 100\.0% overall/);
    expect(opts.level).toBe('warning');
    expect(opts.tags['cron.anomaly']).toBe('gexbot-health');
    expect(opts).toMatchObject({
      fingerprint: ['gexbot-health', 'zero-gamma-null-overall'],
    });
    expect(calls[1]![0]).toMatch(/zero_gamma NULL 100\.0% for SPX/);
    expect(calls[1]![1]).toMatchObject({
      fingerprint: ['gexbot-health', 'zero-gamma-null-spx'],
    });
  });

  it('alerts on an SPX-only break even when the overall rate stays low', async () => {
    // SPX fully NULL (440/440) but only 440/7000 overall = 6.3% — below the
    // overall threshold, so the SPX-specific check is what catches it.
    mockSql.mockResolvedValueOnce([
      healthRow({ zg_null_all: 440, zg_null_spx: 440 }),
    ]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    const [msg] = (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string];
    expect(msg).toMatch(/zero_gamma NULL 100\.0% for SPX/);
    expect(msg).not.toMatch(/overall/);
    expect(
      (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[1],
    ).toMatchObject({ fingerprint: ['gexbot-health', 'zero-gamma-null-spx'] });
  });

  // The gate compares the raw rate; the text prints it to one decimal. A raw
  // 50.04% prints as "50.0%", which is not "> 50%", so the text says "≥".
  // Both thresholds are whole percents, so any raw value above the line
  // prints at or above it and the text is true for every alert that fires.
  it.each([
    {
      label: 'overall',
      row: { rows_all: 10000, zg_null_all: 5004, rows_spx: 440 },
      kind: 'zero-gamma-null-overall',
      text: 'gexbot-health: zero_gamma NULL 50.0% overall ≥ 50% (classic-basic merge regressed?)',
    },
    {
      label: 'SPX',
      row: {
        rows_all: 20000,
        zg_null_all: 0,
        rows_spx: 10000,
        zg_null_spx: 5004,
      },
      kind: 'zero-gamma-null-spx',
      text: 'gexbot-health: zero_gamma NULL 50.0% for SPX ≥ 50%',
    },
  ])(
    'fires on a raw $label rate just above the line, and its text reads "50.0% ≥ 50%"',
    async ({ row, kind, text }) => {
      mockSql.mockResolvedValueOnce([healthRow(row)]);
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
        text,
        expect.objectContaining({ fingerprint: ['gexbot-health', kind] }),
      );
    },
  );

  it.each([
    {
      label: 'overall',
      row: { rows_all: 10000, zg_null_all: 5000, rows_spx: 440 },
    },
    {
      label: 'SPX',
      row: {
        rows_all: 20000,
        zg_null_all: 0,
        rows_spx: 10000,
        zg_null_spx: 5000,
      },
    },
  ])(
    'does not fire on a raw $label rate exactly at the 50% line',
    async ({ row }) => {
      mockSql.mockResolvedValueOnce([healthRow(row)]);
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ success: true });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    },
  );

  it('alerts on a capture outage (zero snapshots in the window)', async () => {
    mockSql.mockResolvedValueOnce([healthRow({ rows_all: 0, rows_spx: 0 })]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    const [msg] = (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string];
    expect(msg).toMatch(/no gexbot_snapshots in last 12h/);
    expect(
      (Sentry.captureMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[1],
    ).toMatchObject({ fingerprint: ['gexbot-health', 'no-snapshots'] });
  });

  it('does NOT alert on zero snapshots when today is a market holiday', async () => {
    // GexBot is gated to the cash session; a weekday holiday produces 0 rows
    // by design. The cron still runs (it is not market-gated), so the holiday
    // guard is what prevents ~10 false "outage" pages per year.
    mockIsTradingDayET.mockReturnValue(false);
    mockSql.mockResolvedValueOnce([healthRow({ rows_all: 0, rows_spx: 0 })]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('skips the SPX check (no crash, no alert) when SPX has zero rows but overall is healthy', async () => {
    // Overall populating fine; SPX simply absent from the window. The
    // `rowsSpx > 0` guard must prevent a divide-by-zero false SPX alert.
    mockSql.mockResolvedValueOnce([
      healthRow({
        rows_all: 7000,
        zg_null_all: 0,
        rows_spx: 0,
        zg_null_spx: 0,
      }),
    ]);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ success: true, zgNullSpxPct: 0 });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  describe('when the health query fails (R4)', () => {
    const failure = new Error('neon down');

    /** The `done` the handler's `metrics.request` call handed back. */
    function doneOfRun() {
      return vi.mocked(metrics.request).mock.results[0]?.value as ReturnType<
        typeof vi.fn
      >;
    }

    it('answers 500 and reports the error, never success', async () => {
      mockSql.mockRejectedValueOnce(failure);
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );

      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'Internal server error' });
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(failure);
      expect(logger.error).toHaveBeenCalledWith(
        { err: failure, durationMs: expect.any(Number) },
        'audit-gexbot-health error',
      );
      expect(reportCronRun).toHaveBeenCalledTimes(1);
      expect(reportCronRun).toHaveBeenCalledWith('audit-gexbot-health', {
        status: 'error',
        error: 'Error: neon down',
        durationMs: expect.any(Number),
      });
      expect(doneOfRun()).toHaveBeenCalledWith({
        status: 500,
        error: 'unhandled',
      });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('still answers 500 when the Axiom report itself rejects', async () => {
      mockSql.mockRejectedValueOnce(failure);
      vi.mocked(reportCronRun).mockRejectedValueOnce(new Error('axiom down'));
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );

      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'Internal server error' });
      expect(reportCronRun).toHaveBeenCalledTimes(1);
      // The swallowed report failure is not captured as the run's error.
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(failure);
      expect(doneOfRun()).toHaveBeenCalledWith({
        status: 500,
        error: 'unhandled',
      });
    });
  });
});
