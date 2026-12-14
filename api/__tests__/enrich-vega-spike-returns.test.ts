// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cronHealthEvent, mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
  },
  metrics: {
    increment: vi.fn(),
    cronDeadlineBudget: vi.fn(),
    cronDeadlineMissing: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

// In production the wrappers write each run's state to Upstash (Phase 1c,
// docs/superpowers/specs/2026-12-12-cron-monitor-trim.md), and this file
// stubs production for the check-ins. A null streak tags an event open.
vi.mock('../_lib/cron-state.js', () => ({
  startCronRun: vi.fn(async (): Promise<void> => undefined),
  endCronRun: vi.fn(async (): Promise<number | null> => null),
  countCronFailure: vi.fn(async (): Promise<number | null> => null),
}));

const { mockCronGuard } = vi.hoisted(() => ({
  mockCronGuard: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: mockCronGuard,
}));

// The real offset probe, spied so one test can make it answer null.
vi.mock('../../src/utils/timezone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/timezone.js')>();
  return {
    ...actual,
    etWallClockToUtcIso: vi.fn(actual.etWallClockToUtcIso),
  };
});

// The real market-hours gate, spied so a test can open it on a clock the
// gate refuses (the EoD tests below pin a Saturday).
vi.mock('../_lib/cron-helpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/cron-helpers.js')>();
  return { ...actual, isMarketHours: vi.fn(actual.isMarketHours) };
});

import handler from '../cron/enrich-vega-spike-returns.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { reportCronRun } from '../_lib/axiom.js';
import { isMarketHours } from '../_lib/cron-helpers.js';
import { _resetDsnCacheForTest } from '../_lib/cron-instrumentation.js';
import { etWallClockToUtcIso } from '../../src/utils/timezone.js';

// The real offset probe, for the one test that lets its first answer through
// and turns the second into null.
const { etWallClockToUtcIso: realEtWallClockToUtcIso } = await vi.importActual<
  typeof import('../../src/utils/timezone.js')
>('../../src/utils/timezone.js');

// ── Fixtures ──────────────────────────────────────────────────

const GUARD = { apiKey: '', today: '2026-04-27' };

const AUTHORIZED_REQ = () =>
  mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });

/**
 * Returns the SQL text for a tagged-template call, joined with `?` so
 * tests can assert on substrings without worrying about parameter slots.
 */
function sqlText(call: unknown[]): string {
  const strings = call[0] as readonly string[];
  return strings.join('?');
}

/**
 * Helper: build a synthetic pending row.
 */
function pendingRow(
  overrides: Partial<{ id: number; ticker: string; timestamp: string }> = {},
) {
  return {
    id: 1,
    ticker: 'SPY',
    timestamp: '2026-04-27T16:00:00.000Z',
    ...overrides,
  };
}

/**
 * Helper: build a candle row at a specific ISO timestamp + close.
 */
function candleRow(timestamp: string, close: number) {
  return { timestamp, close: String(close) };
}

/**
 * Helper: build the single-row result of the EoD-candle SELECT
 * (the cron's second SELECT per pending row — last candle of the
 * spike's trading day for the same ticker).
 */
function eodCandleResult(close: number | null) {
  return close == null ? [] : [{ close: String(close) }];
}

/** The wrapper's one cron_health event for a failed run. */
function expectCronHealth(
  message: string,
  kind: 'cron-exception' | 'cron-status-error',
) {
  expect(Sentry.captureMessage).toHaveBeenCalledOnce();
  expect(Sentry.captureMessage).toHaveBeenCalledWith(
    message,
    cronHealthEvent('enrich-vega-spike-returns', kind),
  );
}

describe('enrich-vega-spike-returns handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCronGuard.mockReturnValue(GUARD);
    // The morning after the fixtures' 2026-04-27 session: fwd_return_eod is
    // written only once a spike's session has closed and settled.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-28T14:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Guard delegation ───────────────────────────────────────

  it('exits early when cronGuard returns null (auth/method failure)', async () => {
    mockCronGuard.mockReturnValue(null);
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 401 when CRON_SECRET header is wrong (delegated to cronGuard)', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    });
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer wrongsecret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('passes requireApiKey: false to cronGuard (no UW key needed), and leaves the time window to the handler', async () => {
    mockSql.mockResolvedValueOnce([]); // pending rows: empty
    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    expect(mockCronGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      // deferSkipResponse is the wrapper's own flag (skip check-in before
      // the skip response); requireApiKey is this cron's. marketHours is off
      // in cronGuard because the handler's own gate lets `?date=` through.
      { marketHours: false, requireApiKey: false, deferSkipResponse: true },
    );
  });

  // ── Market-hours gate: the handler's, since a ?date= run bypasses it ──

  /** A GET with the owner's secret and the given query. */
  const reqWith = (query: Record<string, unknown> = {}) =>
    mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
      query: query as never,
    });

  // 2026-04-27 is a Monday in EDT, 2026-01-14 a Wednesday in EST,
  // 2026-05-25 is Memorial Day, 2026-04-25 a Saturday.
  it.each([
    {
      label: 'EDT 09:24 ET, a minute before the gate opens',
      at: '2026-04-27T13:24:00Z',
      runs: false,
    },
    {
      label: 'EDT 09:25 ET, the gate opens',
      at: '2026-04-27T13:25:00Z',
      runs: true,
    },
    {
      label: 'EDT 16:05 ET, the last minute of the gate',
      at: '2026-04-27T20:05:59Z',
      runs: true,
    },
    {
      label: 'EDT 16:06 ET, past close + 5',
      at: '2026-04-27T20:06:00Z',
      runs: false,
    },
    { label: 'EST 09:24 ET', at: '2026-01-14T14:24:00Z', runs: false },
    { label: 'EST 09:25 ET', at: '2026-01-14T14:25:00Z', runs: true },
    { label: 'a Saturday', at: '2026-04-25T15:00:00Z', runs: false },
    {
      label: 'a market holiday (Memorial Day)',
      at: '2026-05-25T15:00:00Z',
      runs: false,
    },
  ])(
    'applies the market-hours gate to the scheduled run: $label',
    async ({ at, runs }) => {
      vi.setSystemTime(new Date(at));
      mockSql.mockResolvedValueOnce([]);

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(res._status).toBe(200);
      if (runs) {
        expect(res._json).toMatchObject({ status: 'success', pending: 0 });
        expect(mockSql).toHaveBeenCalledTimes(1);
      } else {
        // The 200 skipped answer, with cronGuard's own reason text.
        expect(res._json).toMatchObject({
          job: 'enrich-vega-spike-returns',
          status: 'skipped',
          skipped: true,
          reason: 'Outside time window',
        });
        expect(mockSql).not.toHaveBeenCalled();
        expect(reportCronRun).toHaveBeenCalledWith(
          'enrich-vega-spike-returns',
          expect.objectContaining({
            status: 'skipped',
            message: 'Outside time window',
          }),
        );
      }
    },
  );

  it('still lets ?force=1 past the market-hours gate, as cronGuard does', async () => {
    vi.setSystemTime(new Date('2026-04-25T15:00:00Z')); // a Saturday
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(reqWith({ force: '1' }), res);

    // The default pending query ran (no date), outside market hours.
    expect(res._json).toMatchObject({ status: 'success', pending: 0 });
    expect(sqlText(mockSql.mock.calls[0]!)).toContain('fwd_return_30m IS NULL');
  });

  describe('the Sentry skip check-in on an out-of-hours run', () => {
    const originalDsn = process.env.SENTRY_DSN;
    const fetchMock = vi.fn();

    beforeEach(() => {
      process.env.SENTRY_DSN = 'https://pubkey@o1.ingest.us.sentry.io/42';
      // Check-ins go out only in production.
      vi.stubEnv('VERCEL_ENV', 'production');
      _resetDsnCacheForTest();
      fetchMock.mockReset();
      fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      if (originalDsn === undefined) delete process.env.SENTRY_DSN;
      else process.env.SENTRY_DSN = originalDsn;
      _resetDsnCacheForTest();
    });

    it('is sent for the skipped tick: an in_progress then an ok under the job slug', async () => {
      vi.setSystemTime(new Date('2026-04-27T20:06:00Z')); // 16:06 ET

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(res._json).toMatchObject({ status: 'skipped' });
      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url: url as string,
        body: JSON.parse((init as { body: string }).body) as {
          monitor_slug: string;
          status: string;
        },
      }));
      expect(calls.map((c) => c.body.monitor_slug)).toEqual([
        'enrich-vega-spike-returns',
        'enrich-vega-spike-returns',
      ]);
      expect(calls[0]!.url).toContain('/cron/enrich-vega-spike-returns/');
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'ok']);
    });
  });

  // ── No pending rows ─────────────────────────────────────────

  it('returns 200 with pending=0 when there are no pending rows', async () => {
    mockSql.mockResolvedValueOnce([]); // pending rows: empty
    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'enrich-vega-spike-returns',
      pending: 0,
      enriched: 0,
      skippedNoCandles: 0,
    });
    // Only one SELECT (pending rows lookup); no per-row queries.
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  // ── Pending rows with all 4 candles ────────────────────────

  it('enriches a pending row when all 4 candles (anchor + t+5/15/30) exist', async () => {
    const row = pendingRow({
      id: 42,
      ticker: 'SPY',
      timestamp: '2026-04-27T16:00:00.000Z',
    });

    mockSql
      // 1) pending rows
      .mockResolvedValueOnce([row])
      // 2) candle SELECT for the row
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:00:00.000Z', 527.5),
        candleRow('2026-04-27T16:05:00.000Z', 528.0),
        candleRow('2026-04-27T16:15:00.000Z', 528.5),
        candleRow('2026-04-27T16:30:00.000Z', 529.0),
      ])
      // 3) EoD candle SELECT
      .mockResolvedValueOnce(eodCandleResult(530.5))
      // 4) UPDATE
      .mockResolvedValueOnce([]);

    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      pending: 1,
      enriched: 1,
      skippedNoCandles: 0,
    });

    // Inspect the UPDATE call (4th SQL invocation: pending → SELECT → EoD → UPDATE).
    const updateCall = mockSql.mock.calls[3]!;
    const updateText = sqlText(updateCall);
    expect(updateText).toContain('UPDATE vega_spike_events');
    expect(updateText).toContain('fwd_return_5m');
    expect(updateText).toContain('fwd_return_15m');
    expect(updateText).toContain('fwd_return_30m');
    expect(updateText).toContain('fwd_return_eod');

    // Forward returns must be present and correctly signed/computed.
    // anchor=527.5, t+5=528.0 → r5 = (528.0-527.5)/527.5 ≈ 0.000947867
    const [, ...updateValues] = updateCall as [unknown, ...unknown[]];
    expect(updateValues).toContain(42); // id
    const r5 = updateValues[0] as number;
    const r15 = updateValues[1] as number;
    const r30 = updateValues[2] as number;
    const rEod = updateValues[3] as number;
    expect(r5).toBeCloseTo((528.0 - 527.5) / 527.5, 8);
    expect(r15).toBeCloseTo((528.5 - 527.5) / 527.5, 8);
    expect(r30).toBeCloseTo((529.0 - 527.5) / 527.5, 8);
    expect(rEod).toBeCloseTo((530.5 - 527.5) / 527.5, 8);
  });

  it('computes return correctly: anchor=100, t+5=100.5 → r5 = 0.005', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:00:00.000Z', 100),
        candleRow('2026-04-27T16:05:00.000Z', 100.5),
        candleRow('2026-04-27T16:15:00.000Z', 100.5),
        candleRow('2026-04-27T16:30:00.000Z', 100.5),
      ])
      .mockResolvedValueOnce(eodCandleResult(101))
      .mockResolvedValueOnce([]);

    await handler(AUTHORIZED_REQ(), mockResponse());

    const updateCall = mockSql.mock.calls[3]!;
    const [, ...values] = updateCall as [unknown, ...unknown[]];
    const r5 = values[0] as number;
    expect(r5).toBeCloseTo(0.005, 10);
  });

  it('returns are signed: anchor=100, t+5=99.8 → r5 = -0.002', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:00:00.000Z', 100),
        candleRow('2026-04-27T16:05:00.000Z', 99.8),
        candleRow('2026-04-27T16:15:00.000Z', 99.8),
        candleRow('2026-04-27T16:30:00.000Z', 99.8),
      ])
      .mockResolvedValueOnce(eodCandleResult(99.5))
      .mockResolvedValueOnce([]);

    await handler(AUTHORIZED_REQ(), mockResponse());

    const updateCall = mockSql.mock.calls[3]!;
    const [, ...values] = updateCall as [unknown, ...unknown[]];
    const r5 = values[0] as number;
    expect(r5).toBeCloseTo(-0.002, 10);
  });

  // ── Anchor candle missing ──────────────────────────────────

  it('skips a row when the anchor candle is missing (does NOT update)', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      // candle SELECT returns only forward candles, not the anchor
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:05:00.000Z', 528.0),
        candleRow('2026-04-27T16:15:00.000Z', 528.5),
        candleRow('2026-04-27T16:30:00.000Z', 529.0),
      ]);

    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      pending: 1,
      enriched: 0,
      skippedNoCandles: 1,
    });

    // Only 2 SQL calls: pending lookup + candle SELECT. NO UPDATE.
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  // ── Partial forward candles ────────────────────────────────

  it('writes partial returns when t+15/t+30 candles are missing (spike near close)', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      // anchor + only t+5 present
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:00:00.000Z', 100),
        candleRow('2026-04-27T16:05:00.000Z', 100.5),
      ])
      // EoD lookup also empty (spike near close, no later candles)
      .mockResolvedValueOnce(eodCandleResult(null))
      .mockResolvedValueOnce([]);

    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      pending: 1,
      enriched: 1,
      skippedNoCandles: 0,
    });

    // UPDATE should have r5 populated, r15/r30/rEod = null.
    const updateCall = mockSql.mock.calls[3]!;
    const [, ...values] = updateCall as [unknown, ...unknown[]];
    const r5 = values[0] as number | null;
    const r15 = values[1] as number | null;
    const r30 = values[2] as number | null;
    const rEod = values[3] as number | null;

    expect(r5).toBeCloseTo(0.005, 10);
    expect(r15).toBeNull();
    expect(r30).toBeNull();
    expect(rEod).toBeNull();
  });

  it('writes fwd_return_eod when EoD candle is present but no t+5/t+15/t+30', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      // only anchor present
      .mockResolvedValueOnce([candleRow('2026-04-27T16:00:00.000Z', 100)])
      // EoD candle later in the day
      .mockResolvedValueOnce(eodCandleResult(101.5))
      .mockResolvedValueOnce([]);

    await handler(AUTHORIZED_REQ(), mockResponse());

    const updateCall = mockSql.mock.calls[3]!;
    const [, ...values] = updateCall as [unknown, ...unknown[]];
    const r5 = values[0] as number | null;
    const rEod = values[3] as number | null;
    expect(r5).toBeNull();
    expect(rEod).toBeCloseTo(0.015, 10);
  });

  // ── EoD bound: the regular-session close ───────────────────

  /**
   * A sql fake for one pending row (or several, all returned by the read of
   * the rows to enrich) that applies the cron's own bounds to `candles`: the
   * exact-minute IN list for the 5/15/30 lookups, and
   * `timestamp >= anchor AND timestamp < close` for the EoD bar. ISO
   * strings in toISOString() form compare in time order.
   */
  function fakeDb(
    rows: ReturnType<typeof pendingRow> | ReturnType<typeof pendingRow>[],
    candles: Array<{ timestamp: string; close: number }>,
  ) {
    const found = Array.isArray(rows) ? rows : [rows];
    mockSql.mockImplementation(
      (strings: readonly string[], ...values: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('UPDATE vega_spike_events')) {
          return Promise.resolve([]);
        }
        if (text.includes('FROM vega_spike_events')) {
          return Promise.resolve(found);
        }
        if (text.includes('timestamp IN')) {
          const isos = values.slice(1);
          return Promise.resolve(
            candles
              .filter((c) => isos.includes(c.timestamp))
              .map((c) => candleRow(c.timestamp, c.close)),
          );
        }
        if (text.includes('ORDER BY timestamp DESC')) {
          const [, fromIso, closeIso] = values as [unknown, string, string];
          const hit = candles
            .filter((c) => c.timestamp >= fromIso && c.timestamp < closeIso)
            .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
          return Promise.resolve(eodCandleResult(hit?.close ?? null));
        }
        return Promise.reject(new Error(`unexpected SQL: ${text}`));
      },
    );
  }

  /** The bound values of the UPDATE: [r5, r15, r30, rEod, id]. */
  function updateValues(): unknown[] {
    const call = mockSql.mock.calls.find((c) =>
      sqlText(c).includes('UPDATE vega_spike_events'),
    );
    expect(call).toBeDefined();
    return call!.slice(1);
  }

  it.each([
    {
      day: 'an EDT day (16:00 ET = 20:00Z)',
      spike: '2026-04-27T16:00:00.000Z',
      lastRegular: '2026-04-27T19:59:00.000Z',
      postMarket: '2026-04-27T20:04:00.000Z',
      close: '2026-04-27T20:00:00.000Z',
      now: '2026-04-28T14:00:00.000Z',
    },
    {
      day: 'an EST day (16:00 ET = 21:00Z)',
      spike: '2026-01-15T16:00:00.000Z',
      lastRegular: '2026-01-15T20:59:00.000Z',
      postMarket: '2026-01-15T21:04:00.000Z',
      close: '2026-01-15T21:00:00.000Z',
      now: '2026-01-16T15:00:00.000Z',
    },
    {
      day: 'a half-day (Black Friday, 13:00 ET = 18:00Z)',
      spike: '2026-11-27T16:00:00.000Z',
      lastRegular: '2026-11-27T17:59:00.000Z',
      postMarket: '2026-11-27T18:04:00.000Z',
      close: '2026-11-27T18:00:00.000Z',
      now: '2026-11-30T15:00:00.000Z',
    },
  ])(
    'EoD uses the last regular-session bar and ignores a post-market bar on $day',
    async ({ spike, lastRegular, postMarket, close, now }) => {
      // fetch-etf-candles-1m's gate runs to close + 5, so etf_candles_1m
      // holds post-market bars after the close.
      vi.setSystemTime(new Date(now));
      fakeDb(pendingRow({ timestamp: spike }), [
        { timestamp: spike, close: 100 },
        { timestamp: lastRegular, close: 101 },
        { timestamp: postMarket, close: 105 },
      ]);

      await handler(AUTHORIZED_REQ(), mockResponse());

      const eodCall = mockSql.mock.calls.find((c) =>
        sqlText(c).includes('ORDER BY timestamp DESC'),
      )!;
      expect(sqlText(eodCall)).toMatch(/timestamp < \?::timestamptz/);
      expect(sqlText(eodCall)).not.toMatch(/7 hours/);
      expect(eodCall.slice(1)).toEqual(['SPY', spike, close]);
      // The 15:59 (12:59 on a half-day) close, not the post-market 105.
      expect(updateValues()[3]).toBeCloseTo(0.01, 10);
    },
  );

  it('writes no EoD return for a spike at or after the close', async () => {
    fakeDb(pendingRow({ timestamp: '2026-04-27T20:02:00.000Z' }), [
      { timestamp: '2026-04-27T20:02:00.000Z', close: 100 },
      { timestamp: '2026-04-27T20:04:00.000Z', close: 105 },
    ]);

    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(updateValues()[3]).toBeNull();
    // No session left after the spike, so no EoD lookup at all.
    expect(
      mockSql.mock.calls.some((c) =>
        sqlText(c).includes('ORDER BY timestamp DESC'),
      ),
    ).toBe(false);
  });

  // ── EoD timing: written once the session has closed + 5 min ─

  /** A full set of candles for a 12:00 ET spike on 2026-04-27. */
  const SESSION_CANDLES = [
    { timestamp: '2026-04-27T16:00:00.000Z', close: 100 },
    { timestamp: '2026-04-27T16:05:00.000Z', close: 100.5 },
    { timestamp: '2026-04-27T16:15:00.000Z', close: 101 },
    { timestamp: '2026-04-27T16:30:00.000Z', close: 101.5 },
    { timestamp: '2026-04-27T16:59:00.000Z', close: 103 }, // newest at 13:00 ET
    { timestamp: '2026-04-27T19:59:00.000Z', close: 102 }, // the 15:59 bar
  ];

  const eodLookupRan = () =>
    mockSql.mock.calls.some((c) =>
      sqlText(c).includes('ORDER BY timestamp DESC'),
    );

  it('leaves fwd_return_eod NULL while the session is open, still writing 5/15/30', async () => {
    // Before: EoD was the newest bar at enrichment time (here 13:00 ET's
    // 103, about t+60), frozen once fwd_return_30m was set.
    vi.setSystemTime(new Date('2026-04-27T17:00:00.000Z')); // 13:00 ET
    fakeDb(
      pendingRow({ timestamp: '2026-04-27T16:00:00.000Z' }),
      SESSION_CANDLES.slice(0, 5),
    );

    await handler(AUTHORIZED_REQ(), mockResponse());

    const [r5, r15, r30, rEod] = updateValues();
    expect(r5).toBeCloseTo(0.005, 10);
    expect(r15).toBeCloseTo(0.01, 10);
    expect(r30).toBeCloseTo(0.015, 10);
    expect(rEod).toBeNull();
    expect(eodLookupRan()).toBe(false);
  });

  it.each([
    { label: 'EDT close + 4:59', now: '2026-04-27T20:04:59.000Z', eod: null },
    { label: 'EDT close + 5:00', now: '2026-04-27T20:05:00.000Z', eod: 0.02 },
  ])(
    'writes fwd_return_eod only from close + 5 min ($label)',
    async ({ now, eod }) => {
      vi.setSystemTime(new Date(now));
      fakeDb(
        pendingRow({ timestamp: '2026-04-27T16:00:00.000Z' }),
        SESSION_CANDLES,
      );

      await handler(AUTHORIZED_REQ(), mockResponse());

      const rEod = updateValues()[3];
      if (eod == null) expect(rEod).toBeNull();
      else expect(rEod).toBeCloseTo(eod, 10);
    },
  );

  it.each([
    { label: 'close + 4:59', now: '2026-11-27T18:04:59.000Z', eod: null },
    { label: 'close + 5:00', now: '2026-11-27T18:05:00.000Z', eod: 0.01 },
  ])(
    'on a half-day (13:00 ET close) writes fwd_return_eod only from 13:05 ET ($label)',
    async ({ now, eod }) => {
      vi.setSystemTime(new Date(now));
      fakeDb(pendingRow({ timestamp: '2026-11-27T16:00:00.000Z' }), [
        { timestamp: '2026-11-27T16:00:00.000Z', close: 100 },
        { timestamp: '2026-11-27T17:59:00.000Z', close: 101 }, // 12:59 ET
        { timestamp: '2026-11-27T18:03:00.000Z', close: 105 }, // post-market
      ]);

      await handler(AUTHORIZED_REQ(), mockResponse());

      const rEod = updateValues()[3];
      if (eod == null) expect(rEod).toBeNull();
      else expect(rEod).toBeCloseTo(eod, 10);
    },
  );

  it('writes a previous session’s EoD on the next morning’s run', async () => {
    // A row the 16:05 run missed is picked up the next day (default clock:
    // 2026-04-28 10:00 ET) with that session's 15:59 close.
    fakeDb(
      pendingRow({ timestamp: '2026-04-27T16:00:00.000Z' }),
      SESSION_CANDLES,
    );

    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(updateValues()[3]).toBeCloseTo(0.02, 10);
  });

  it.each([
    {
      label: 'during the session: ET midnight today',
      now: '2026-04-27T17:00:00.000Z',
      bound: '2026-04-27T04:00:00.000Z',
    },
    {
      label: 'from close + 5 min: now',
      now: '2026-04-27T20:05:00.000Z',
      bound: '2026-04-27T20:05:00.000Z',
    },
    {
      label: 'during a half-day (EST): ET midnight today',
      now: '2026-11-27T17:00:00.000Z',
      bound: '2026-11-27T05:00:00.000Z',
    },
    {
      label: 'a half-day from 13:05 ET: now',
      now: '2026-11-27T18:05:00.000Z',
      bound: '2026-11-27T18:05:00.000Z',
    },
    {
      label: 'a day with no session: now',
      now: '2026-04-25T15:00:00.000Z', // Saturday
      bound: '2026-04-25T15:00:00.000Z',
    },
  ])(
    're-selects rows awaiting EoD only from settled sessions ($label)',
    async ({ now, bound }) => {
      // Today's rows wait out the session in SQL, so they can't crowd
      // newer spikes out of the LIMIT 100 while their EoD isn't due.
      vi.setSystemTime(new Date(now));
      // The Saturday row is a clock the market-hours gate refuses; this table
      // is about the re-select bound, so the gate stays out of it.
      vi.mocked(isMarketHours).mockReturnValue(true);
      mockSql.mockResolvedValueOnce([]);

      await handler(AUTHORIZED_REQ(), mockResponse());

      const pendingCall = mockSql.mock.calls[0]!;
      expect(sqlText(pendingCall)).toMatch(
        /fwd_return_30m IS NULL\s+OR \(fwd_return_eod IS NULL AND timestamp < \?::timestamptz\)/,
      );
      expect(pendingCall.slice(1)).toEqual([bound]);
    },
  );

  it('falls back to now as the re-select bound when the ET midnight cannot be resolved', async () => {
    // During the session the bound is ET midnight today. If the offset probe
    // gives no answer for it, the run still has to bound the read: now is the
    // safe side, since a row stays selected until its EoD is written.
    vi.setSystemTime(new Date('2026-04-27T17:00:00.000Z'));
    vi.mocked(etWallClockToUtcIso)
      .mockImplementationOnce(realEtWallClockToUtcIso) // the session close
      .mockReturnValueOnce(null); // ET midnight today
    mockSql.mockResolvedValueOnce([]);

    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(mockSql.mock.calls[0]!.slice(1)).toEqual([
      '2026-04-27T17:00:00.000Z',
    ]);
  });

  // ── Degenerate candle data and calendar edges ──────────────

  const SPIKE = '2026-04-27T16:00:00.000Z';

  it('writes null for EoD, and the 5/15/30 returns it has, when the EoD close is NaN', async () => {
    // Postgres NUMERIC can hold 'NaN', which parseFloat turns into NaN.
    fakeDb(pendingRow({ timestamp: SPIKE }), [
      { timestamp: SPIKE, close: 100 },
      { timestamp: '2026-04-27T16:05:00.000Z', close: 100.5 },
      { timestamp: '2026-04-27T16:15:00.000Z', close: 101 },
      { timestamp: '2026-04-27T16:30:00.000Z', close: 101.5 },
      { timestamp: '2026-04-27T19:59:00.000Z', close: Number.NaN },
    ]);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    const [r5, r15, r30, rEod] = updateValues();
    expect(r5).toBeCloseTo(0.005, 10);
    expect(r15).toBeCloseTo(0.01, 10);
    expect(r30).toBeCloseTo(0.015, 10);
    expect(rEod).toBeNull();
    expect(eodLookupRan()).toBe(true);
    expect(res._json).toMatchObject({ enriched: 1, failed: 0 });
  });

  it('writes only nulls, not Infinity or NaN, when the anchor close is zero', async () => {
    fakeDb(pendingRow({ timestamp: SPIKE }), [
      { timestamp: SPIKE, close: 0 },
      { timestamp: '2026-04-27T16:05:00.000Z', close: 100.5 },
      { timestamp: '2026-04-27T16:15:00.000Z', close: 101 },
    ]);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    // The EoD lookup finds a bar (101), so rEod is null only because of the
    // zero anchor.
    expect(eodLookupRan()).toBe(true);
    expect(updateValues()).toEqual([null, null, null, null, 1]);
    expect(res._json).toMatchObject({ enriched: 1, skippedNoCandles: 0 });
  });

  it('treats a candle whose close does not parse as missing: its return is null and the rest are written', async () => {
    fakeDb(pendingRow({ timestamp: SPIKE }), [
      { timestamp: SPIKE, close: 100 },
      { timestamp: '2026-04-27T16:05:00.000Z', close: Number.NaN },
      { timestamp: '2026-04-27T16:15:00.000Z', close: 101 },
    ]);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    const [r5, r15, r30] = updateValues();
    expect(r5).toBeNull();
    expect(r15).toBeCloseTo(0.01, 10);
    expect(r30).toBeNull();
    expect(res._json).toMatchObject({ enriched: 1, skippedNoCandles: 0 });
  });

  it('skips a row, with no UPDATE, when the anchor candle’s close does not parse', async () => {
    fakeDb(pendingRow({ timestamp: SPIKE }), [
      { timestamp: SPIKE, close: Number.NaN },
      { timestamp: '2026-04-27T16:05:00.000Z', close: 100.5 },
    ]);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._json).toMatchObject({
      enriched: 0,
      skippedNoCandles: 1,
      failed: 0,
    });
    expect(
      mockSql.mock.calls.some((c) =>
        sqlText(c).includes('UPDATE vega_spike_events'),
      ),
    ).toBe(false);
  });

  it('writes a null EoD for a spike on a day with no session, without looking one up', async () => {
    // A manually backfilled or misdated row: 2026-04-25 is a Saturday.
    const saturday = '2026-04-25T15:00:00.000Z';
    fakeDb(pendingRow({ timestamp: saturday }), [
      { timestamp: saturday, close: 100 },
      { timestamp: '2026-04-25T15:05:00.000Z', close: 100.5 },
    ]);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    const [r5, , , rEod] = updateValues();
    expect(r5).toBeCloseTo(0.005, 10);
    expect(rEod).toBeNull();
    expect(eodLookupRan()).toBe(false);
    expect(res._json).toMatchObject({ enriched: 1 });
  });

  // ── 7-day cutoff ───────────────────────────────────────────

  it("pending-rows query includes a 7-day cutoff (NOW() - INTERVAL '7 days')", async () => {
    mockSql.mockResolvedValueOnce([]);
    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(mockSql).toHaveBeenCalledTimes(1);
    const pendingCall = mockSql.mock.calls[0]!;
    const text = sqlText(pendingCall);

    // Must select pending rows by the not-null + 30 min + 7 day window.
    expect(text).toContain('fwd_return_30m IS NULL');
    expect(text).toContain("INTERVAL '30 minutes'");
    expect(text).toContain("INTERVAL '7 days'");
    expect(text).toContain('LIMIT 100');
  });

  // ── UPDATE failure handling ────────────────────────────────

  it('every pending row failing → status error (not partial), enrich_failure per row', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:00:00.000Z', 100),
        candleRow('2026-04-27T16:05:00.000Z', 100.5),
        candleRow('2026-04-27T16:15:00.000Z', 100.5),
        candleRow('2026-04-27T16:30:00.000Z', 100.5),
      ])
      .mockResolvedValueOnce(eodCandleResult(101))
      .mockRejectedValueOnce(new Error('DB UPDATE failed'));

    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    // HTTP stays 200 (the wrapper only 500s on a throw), but 'error' turns
    // the Sentry cron monitor red and lands in Axiom as 'error'.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      pending: 1,
      enriched: 0,
      skippedNoCandles: 0,
      failed: 1,
    });
    expect(metrics.increment).toHaveBeenCalledWith('vega_spike.enrich_failure');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(reportCronRun).toHaveBeenCalledWith(
      'enrich-vega-spike-returns',
      expect.objectContaining({ status: 'error', failed: 1 }),
    );
    expectCronHealth(
      'Cron enrich-vega-spike-returns returned status error',
      'cron-status-error',
    );
  });

  it('some pending rows failing → status partial', async () => {
    const ok = pendingRow({ id: 1, timestamp: '2026-04-27T16:00:00.000Z' });
    const bad = pendingRow({ id: 2, timestamp: '2026-04-27T16:10:00.000Z' });
    fakeDb(ok, [
      { timestamp: '2026-04-27T16:00:00.000Z', close: 100 },
      { timestamp: '2026-04-27T16:10:00.000Z', close: 100 },
    ]);
    const inner = mockSql.getMockImplementation()!;
    mockSql.mockImplementation(
      (strings: readonly string[], ...values: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('FROM vega_spike_events')) {
          return Promise.resolve([ok, bad]);
        }
        if (text.includes('UPDATE vega_spike_events') && values.at(-1) === 2) {
          return Promise.reject(new Error('DB UPDATE failed: row 2'));
        }
        return inner(strings, ...values);
      },
    );

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._json).toMatchObject({
      status: 'partial',
      pending: 2,
      enriched: 1,
      failed: 1,
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'DB UPDATE failed: row 2' }),
      {
        tags: { cron: 'enrich-vega-spike-returns' },
        extra: { failed: 1, pending: 2, failedIds: [2] },
      },
    );
  });

  it('sends ONE Sentry event per run when many rows fail, not one per row', async () => {
    // A Neon outage fails every row: up to 100 rows every 5 minutes used to
    // mean up to 100 Sentry events per run.
    const rows = [1, 2, 3].map((id) =>
      pendingRow({ id, timestamp: `2026-04-27T16:0${id}:00.000Z` }),
    );
    fakeDb(
      rows[0]!,
      rows.map((r) => ({ timestamp: r.timestamp, close: 100 })),
    );
    const inner = mockSql.getMockImplementation()!;
    mockSql.mockImplementation(
      (strings: readonly string[], ...values: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('FROM vega_spike_events')) {
          return Promise.resolve(rows);
        }
        if (text.includes('UPDATE vega_spike_events')) {
          return Promise.reject(
            new Error(`Neon outage: row ${String(values.at(-1))}`),
          );
        }
        return inner(strings, ...values);
      },
    );

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._json).toMatchObject({
      status: 'error',
      pending: 3,
      failed: 3,
    });
    // Per-row signals stay: one warn line and one metric tick per row.
    const failureTicks = vi
      .mocked(metrics.increment)
      .mock.calls.filter(([m]) => m === 'vega_spike.enrich_failure');
    expect(failureTicks).toHaveLength(3);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Neon outage: row 1' }),
      {
        tags: { cron: 'enrich-vega-spike-returns' },
        extra: { failed: 3, pending: 3, failedIds: [1, 2, 3] },
      },
    );
    // The wrapper's cron_health event is also one per run.
    expectCronHealth(
      'Cron enrich-vega-spike-returns returned status error',
      'cron-status-error',
    );
  });

  it('a run whose rows are all skipped for a missing anchor reports success', async () => {
    mockSql.mockResolvedValueOnce([pendingRow()]).mockResolvedValueOnce([]); // no candles at all

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._json).toMatchObject({
      status: 'success',
      pending: 1,
      skippedNoCandles: 1,
      failed: 0,
    });
  });

  it('fires vega_spike.enriched metric per row enriched', async () => {
    const row = pendingRow();
    mockSql
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([
        candleRow('2026-04-27T16:00:00.000Z', 100),
        candleRow('2026-04-27T16:05:00.000Z', 100.5),
        candleRow('2026-04-27T16:15:00.000Z', 100.5),
        candleRow('2026-04-27T16:30:00.000Z', 100.5),
      ])
      .mockResolvedValueOnce(eodCandleResult(101))
      .mockResolvedValueOnce([]);

    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(metrics.increment).toHaveBeenCalledWith('vega_spike.enriched');
  });

  // ── Top-level error handling ───────────────────────────────

  it('returns 500 when the pending-rows SELECT throws', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection refused'));
    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expectCronHealth(
      'Cron enrich-vega-spike-returns threw Error',
      'cron-exception',
    );
  });

  // ── ?date=: redo one past day ──────────────────────────────

  describe('?date= re-run', () => {
    // GUARD.today is 2026-04-27, so the 24th is the Friday before it.
    const DAY = '2026-04-24';
    const SPY_SPIKE = '2026-04-24T15:00:00.000Z'; // 11:00 EDT
    const QQQ_SPIKE = '2026-04-24T16:30:00.000Z'; // 12:30 EDT
    // One price series for both spikes (fakeDb ignores the ticker). The
    // session closed days before the guard's today, so its EoD is due.
    const DAY_CANDLES = [
      { timestamp: SPY_SPIKE, close: 100 },
      { timestamp: '2026-04-24T15:05:00.000Z', close: 100.5 },
      { timestamp: '2026-04-24T15:15:00.000Z', close: 101 },
      { timestamp: '2026-04-24T15:30:00.000Z', close: 101.5 },
      { timestamp: QQQ_SPIKE, close: 102 },
      { timestamp: '2026-04-24T16:35:00.000Z', close: 102.5 },
      { timestamp: '2026-04-24T16:45:00.000Z', close: 103 },
      { timestamp: '2026-04-24T17:00:00.000Z', close: 103.5 },
      { timestamp: '2026-04-24T19:59:00.000Z', close: 104 }, // the 15:59 ET bar
    ];
    const spySpike = () =>
      pendingRow({ id: 7, ticker: 'SPY', timestamp: SPY_SPIKE });
    const qqqSpike = () =>
      pendingRow({ id: 8, ticker: 'QQQ', timestamp: QQQ_SPIKE });

    const SATURDAY = '2026-04-25T15:00:00Z';
    const BAD_FORMAT =
      'enrich-vega-spike-returns: invalid date param (expected YYYY-MM-DD)';

    /** The bound values of every UPDATE, in call order: [r5, r15, r30, rEod, id]. */
    const allUpdates = () =>
      mockSql.mock.calls
        .filter((c) => sqlText(c).includes('UPDATE vega_spike_events'))
        .map((c) => c.slice(1));

    it('reads and writes nothing for a ?date= request that cronGuard refuses: the date is no way past the auth check', async () => {
      mockCronGuard.mockImplementation((_req, res) => {
        res.status(401).json({ error: 'Unauthorized' });
        return null;
      });
      fakeDb([spySpike(), qqqSpike()], DAY_CANDLES);

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer wrongsecret' },
          query: { date: DAY } as never,
        }),
        res,
      );

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
      expect(mockSql).not.toHaveBeenCalled();
      expect(allUpdates()).toEqual([]);
    });

    it('re-enriches every spike of a past date', async () => {
      fakeDb([spySpike(), qqqSpike()], DAY_CANDLES);

      const res = mockResponse();
      await handler(reqWith({ date: DAY }), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        job: 'enrich-vega-spike-returns',
        status: 'success',
        targetDate: DAY,
        pending: 2,
        enriched: 2,
        skippedNoCandles: 0,
        failed: 0,
      });
      // One read of the date's spikes: all of them, whatever their returns
      // hold now, with no 30-minute, 7-day or row bound.
      const read = mockSql.mock.calls[0]!;
      expect(sqlText(read)).toMatch(
        /FROM vega_spike_events\s+WHERE date = \?\s+ORDER BY id/,
      );
      expect(sqlText(read)).not.toMatch(/IS NULL|INTERVAL|LIMIT/);
      expect(read.slice(1)).toEqual([DAY]);
      // Both rows rewritten from the bars as they stand now.
      const [spy, qqq] = allUpdates();
      expect(allUpdates()).toHaveLength(2);
      expect(spy![4]).toBe(7);
      expect(spy!.slice(0, 4)).toEqual([
        expect.closeTo(0.005, 10),
        expect.closeTo(0.01, 10),
        expect.closeTo(0.015, 10),
        expect.closeTo(0.04, 10),
      ]);
      expect(qqq![4]).toBe(8);
      expect(qqq!.slice(0, 4)).toEqual([
        expect.closeTo(0.5 / 102, 10),
        expect.closeTo(1 / 102, 10),
        expect.closeTo(1.5 / 102, 10),
        expect.closeTo(2 / 102, 10),
      ]);
      expect(metrics.increment).toHaveBeenCalledWith('vega_spike.enriched');
    });

    it('rejects a date that is today or later', async () => {
      for (const [date, message] of [
        [
          '2026-04-27',
          'enrich-vega-spike-returns: date 2026-04-27 is not before today (2026-04-27)',
        ],
        [
          '2026-04-28',
          'enrich-vega-spike-returns: date 2026-04-28 is not before today (2026-04-27)',
        ],
      ] as const) {
        vi.clearAllMocks();
        const res = mockResponse();
        await handler(reqWith({ date }), res);

        expect(res._status).toBe(500);
        expect(res._json).toEqual({ error: message });
        expect(Sentry.captureException).toHaveBeenCalledOnce();
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'InvalidDateParamError' }),
        );
        expect(reportCronRun).toHaveBeenCalledWith(
          'enrich-vega-spike-returns',
          expect.objectContaining({ status: 'error' }),
        );
        expectCronHealth(
          'Cron enrich-vega-spike-returns threw InvalidDateParamError',
          'cron-exception',
        );
        // Refused before any read: no spike is touched.
        expect(mockSql).not.toHaveBeenCalled();
      }
    });

    // A date param of any shape is a re-run: a bad one is refused, and never
    // read as "no date" (which would run the scheduled query, or skip a run
    // outside market hours as a 200).
    const MALFORMED: Array<[string, string | string[]]> = [
      ['a non-padded date', '2026-4-24'],
      ['an impossible calendar date', '2026-02-30'],
      ['garbage', 'yesterday'],
      ['a timestamp', '2026-04-24T00:00:00Z'],
      ['an empty string', ''],
      ['a repeated param', ['2026-04-24', '2026-04-23']],
      ['an array holding one date', ['2026-04-24']],
    ];
    const malformedRuns = MALFORMED.flatMap(
      ([label, date]): Array<[string, string | string[], string | null]> => [
        [`${label}, in market hours`, date, null],
        [`${label}, out of market hours`, date, SATURDAY],
      ],
    );
    it.each(malformedRuns)(
      'rejects %s with 500 and names the cause, before any read',
      async (_label, date, clock) => {
        if (clock != null) vi.setSystemTime(new Date(clock));

        const res = mockResponse();
        await handler(reqWith({ date }), res);

        expect(res._status).toBe(500);
        expect(res._json).toEqual({ error: BAD_FORMAT });
        expect(Sentry.captureException).toHaveBeenCalledOnce();
        expectCronHealth(
          'Cron enrich-vega-spike-returns threw InvalidDateParamError',
          'cron-exception',
        );
        expect(mockSql).not.toHaveBeenCalled();
      },
    );

    it('runs outside market hours: the date param bypasses the gate', async () => {
      vi.setSystemTime(new Date(SATURDAY));
      fakeDb([spySpike()], DAY_CANDLES);

      const res = mockResponse();
      await handler(reqWith({ date: DAY }), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        targetDate: DAY,
        enriched: 1,
      });
      expect(res._json).not.toHaveProperty('skipped');
      expect(allUpdates()).toHaveLength(1);
    });

    it('reports failure when the date read fails', async () => {
      mockSql.mockRejectedValueOnce(new Error('connection refused'));

      const res = mockResponse();
      await handler(reqWith({ date: DAY }), res);

      // Not an InvalidDateParamError: the date was valid, so the body is the
      // generic one, and the run is an error, not an empty success.
      expect(res._status).toBe(500);
      expect(res._json).toEqual({
        job: 'enrich-vega-spike-returns',
        error: 'Internal error',
      });
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'connection refused' }),
      );
      expect(reportCronRun).toHaveBeenCalledWith(
        'enrich-vega-spike-returns',
        expect.objectContaining({ status: 'error' }),
      );
      expectCronHealth(
        'Cron enrich-vega-spike-returns threw Error',
        'cron-exception',
      );
      expect(mockSql).toHaveBeenCalledTimes(1);
      // The read that failed was the date's own.
      expect(sqlText(mockSql.mock.calls[0]!)).toContain('WHERE date =');
    });

    it('keeps the default pending query without a date', async () => {
      // No date, or a query that carries other parameters but no date: the
      // scheduled query, and a result without a targetDate.
      for (const query of [{}, { foo: 'bar' }]) {
        vi.clearAllMocks();
        mockSql.mockResolvedValueOnce([]);

        const res = mockResponse();
        await handler(reqWith(query), res);

        expect(res._json).toMatchObject({
          status: 'success',
          pending: 0,
          enriched: 0,
        });
        expect(res._json).not.toHaveProperty('targetDate');
        expect(mockSql).toHaveBeenCalledTimes(1);
        const text = sqlText(mockSql.mock.calls[0]!);
        expect(text).toContain('fwd_return_30m IS NULL');
        expect(text).toContain('fwd_return_eod IS NULL');
        expect(text).toContain("INTERVAL '30 minutes'");
        expect(text).toContain("INTERVAL '7 days'");
        expect(text).toContain('ORDER BY timestamp ASC');
        expect(text).toContain('LIMIT 100');
        expect(text).not.toContain('WHERE date =');
      }
    });

    it('a date with no spikes is a success with zero rows', async () => {
      mockSql.mockResolvedValueOnce([]);

      const res = mockResponse();
      await handler(reqWith({ date: DAY }), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        targetDate: DAY,
        pending: 0,
        enriched: 0,
        skippedNoCandles: 0,
        failed: 0,
      });
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('leaves a spike with no anchor candle as it is, and counts it', async () => {
      fakeDb(
        [spySpike(), qqqSpike()],
        DAY_CANDLES.filter((c) => c.timestamp !== SPY_SPIKE),
      );

      const res = mockResponse();
      await handler(reqWith({ date: DAY }), res);

      expect(res._json).toMatchObject({
        status: 'success',
        targetDate: DAY,
        pending: 2,
        enriched: 1,
        skippedNoCandles: 1,
      });
      expect(allUpdates().map((v) => v.at(-1))).toEqual([8]);
    });

    it('a spike whose write fails makes the run partial, with the date and one Sentry event', async () => {
      fakeDb([spySpike(), qqqSpike()], DAY_CANDLES);
      const inner = mockSql.getMockImplementation()!;
      mockSql.mockImplementation(
        (strings: readonly string[], ...values: unknown[]) => {
          if (
            strings.join('?').includes('UPDATE vega_spike_events') &&
            values.at(-1) === 8
          ) {
            return Promise.reject(new Error('DB UPDATE failed: row 8'));
          }
          return inner(strings, ...values);
        },
      );

      const res = mockResponse();
      await handler(reqWith({ date: DAY }), res);

      expect(res._json).toMatchObject({
        status: 'partial',
        targetDate: DAY,
        pending: 2,
        enriched: 1,
        failed: 1,
      });
      expect(Sentry.captureException).toHaveBeenCalledOnce();
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'DB UPDATE failed: row 8' }),
        {
          tags: { cron: 'enrich-vega-spike-returns' },
          extra: { failed: 1, pending: 2, failedIds: [8] },
        },
      );
    });
  });

  // ── Method guard ───────────────────────────────────────────

  it('returns 405 when method is not GET (delegated to cronGuard)', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(405).json({ error: 'GET only' });
      return null;
    });
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(mockSql).not.toHaveBeenCalled();
  });
});
