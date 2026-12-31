// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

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
    metrics: { count: vi.fn() },
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

const { mockCronGuard, mockWithRetry } = vi.hoisted(() => ({
  mockCronGuard: vi.fn(),
  mockWithRetry: vi.fn(<T>(fn: () => T) => fn()),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: mockCronGuard,
  withRetry: mockWithRetry,
}));

import handler from '../cron/monitor-vega-spike.js';
import { Sentry } from '../_lib/sentry.js';
import { reportCronRun } from '../_lib/axiom.js';
import logger from '../_lib/logger.js';

// ── Constants (mirrored so tests are self-contained) ──────────

const Z_THRESHOLD = 6.0; // VEGA_SPIKE_Z_SCORE_THRESHOLD

// ── Fixture helpers ───────────────────────────────────────────

const GUARD = { apiKey: '', today: '2026-04-27' };

const AUTHORIZED_REQ = () =>
  mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });

/**
 * What a bar read returns for one ticker: `count` minutes, then one newer,
 * empty minute. The cron leaves the newest bar out, so the last of the `count`
 * is the latest one it judges.
 *
 * @param count      - number of minutes the rule sees
 * @param flowValue  - dir_vega_flow assigned to each of them
 * @param lastFlow   - if provided, the last of them gets this value instead
 */
function storedBars(
  count: number,
  flowValue: number,
  lastFlow?: number,
): Array<{ timestamp: string; dir_vega_flow: string }> {
  const flows = Array.from({ length: count }, () => flowValue);
  if (lastFlow !== undefined) flows[count - 1] = lastFlow;
  flows.push(0); // the newer minute

  return flows.map((flow, i) => ({
    timestamp: new Date(
      Date.parse('2026-04-27T14:00:00Z') + i * 60_000,
    ).toISOString(),
    dir_vega_flow: String(flow),
  }));
}

/** The text of every query the handler ran that holds `fragment`. */
function queries(fragment: string): string[] {
  return mockSql.mock.calls
    .map((c) => (c[0] as readonly string[]).join(''))
    .filter((text) => text.includes(fragment));
}

/** The `vega_spike.fired` counts sent for `ticker` ('BOTH' for a pair). */
function counts(ticker: string) {
  return vi
    .mocked(Sentry.metrics.count)
    .mock.calls.filter(
      (c) =>
        (c[2] as { attributes?: { ticker?: string } } | undefined)?.attributes
          ?.ticker === ticker,
    );
}

/** The rows the confluence UPDATE returns for one SPY and QQQ pair. */
const MARKED_PAIR = [
  { ticker: 'SPY', timestamp: new Date('2026-04-27T14:30:00Z') },
  { ticker: 'QQQ', timestamp: new Date('2026-04-27T14:30:00Z') },
];

// ── Handler tests ─────────────────────────────────────────────

describe('monitor-vega-spike handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCronGuard.mockReturnValue(GUARD);
    mockWithRetry.mockImplementation(<T>(fn: () => T) => fn());
    // Default: DB returns empty bars (no spike)
    mockSql.mockResolvedValue([]);
  });

  // ── Guard delegation ─────────────────────────────────────

  it('exits early without DB queries when cronGuard returns null', async () => {
    mockCronGuard.mockReturnValue(null);
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Auth guard ───────────────────────────────────────────

  it('returns 401 when CRON_SECRET header is missing', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    });
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);
    expect(res._status).toBe(401);
    expect(res._json).toMatchObject({ error: 'Unauthorized' });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 401 when CRON_SECRET header is wrong', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    });
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrongsecret' },
      }),
      res,
    );
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Market hours gate ────────────────────────────────────

  it('skips when outside market hours', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    });
    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('skips on weekends', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    });
    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('reads no bars on a market holiday reached with ?force=1, and stays ok', async () => {
    mockCronGuard.mockReturnValue({ apiKey: '', today: '2026-12-25' });
    const res = mockResponse();

    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'ok',
      confluence: false,
      tickers: { SPY: { fired: false }, QQQ: { fired: false } },
    });
    expect(queries('FROM vega_flow_etf')).toEqual([]);
  });

  // ── Happy path: SPY spikes, QQQ does not ────────────────

  it('inserts SPY spike row, skips QQQ, returns 200 with correct response shape', async () => {
    const spyBars = storedBars(31, 1_000, 600_000);
    const qqqBars = storedBars(31, 1_000, 200_000); // below QQQ floor of 330K

    // DB call sequence:
    //   1. SELECT bars for SPY  → spyBars
    //   2. INSERT spike for SPY → [{id: 42}]
    //   3. SELECT bars for QQQ  → qqqBars (no spike → no INSERT)
    //   4. UPDATE confluence    → [] (the default)
    mockSql
      .mockResolvedValueOnce(spyBars)
      .mockResolvedValueOnce([{ id: 42 }])
      .mockResolvedValueOnce(qqqBars);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    const body = res._json as Record<string, unknown>;
    expect(body).toMatchObject({
      job: 'monitor-vega-spike',
      confluence: false,
      tickers: {
        SPY: {
          fired: true,
          newRowId: 42,
          timestamp: '2026-04-27T14:30:00.000Z',
        },
        QQQ: { fired: false, score: null, ratio: null },
      },
    });
    const tickers = body.tickers as Record<string, { score: number | null }>;
    expect(tickers['SPY']!.score).toBeGreaterThan(Z_THRESHOLD);
    expect(body).toHaveProperty('durationMs');

    // Both bar reads ask for the all-expiries series alone: the table holds a
    // 0DTE series too (monitor-vega-spike-pglite.test.ts runs it on real SQL).
    const barReads = queries('FROM vega_flow_etf');
    expect(barReads).toHaveLength(2);
    for (const text of barReads) expect(text).toContain('AND expiry IS NULL');

    // Only one INSERT (SPY)
    expect(queries('INSERT INTO vega_spike_events')).toHaveLength(1);
    expect(counts('SPY')).toHaveLength(1);
    expect(counts('QQQ')).toHaveLength(0);
  });

  // ── Confluence ────────────────────────────────────────────
  // Which rows the UPDATE marks is SQL: monitor-vega-spike-pglite.test.ts.

  it('reports confluence and counts BOTH once when the UPDATE marks a pair', async () => {
    mockSql
      .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT
      .mockResolvedValueOnce([{ id: 10 }]) // SPY INSERT
      .mockResolvedValueOnce(storedBars(31, 1_000, 400_000)) // QQQ SELECT
      .mockResolvedValueOnce([{ id: 11 }]) // QQQ INSERT
      .mockResolvedValueOnce(MARKED_PAIR); // UPDATE confluence

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      confluence: true,
      tickers: { SPY: { fired: true }, QQQ: { fired: true } },
    });
    expect(queries('UPDATE vega_spike_events')).toHaveLength(1);
    // One count for the pair, not one for each marked row.
    expect(counts('BOTH')).toEqual([
      [
        'vega_spike.fired',
        1,
        { attributes: { ticker: 'BOTH', confluence: 'true' } },
      ],
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      { marked: MARKED_PAIR },
      'vega spike confluence detected',
    );
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitor-vega-spike',
      expect.objectContaining({ confluence: true }),
    );
  });

  it('reports no confluence, and no BOTH count, when the UPDATE marks no row', async () => {
    mockSql
      .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT
      .mockResolvedValueOnce([{ id: 20 }]) // SPY INSERT
      .mockResolvedValueOnce(storedBars(31, 1_000, 400_000)) // QQQ SELECT
      .mockResolvedValueOnce([{ id: 21 }]); // QQQ INSERT

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ confluence: false });
    expect(queries('UPDATE vega_spike_events')).toHaveLength(1);
    expect(counts('BOTH')).toHaveLength(0);
  });

  // ── ON CONFLICT path ─────────────────────────────────────

  it('reports the hit but no fired metric when INSERT returns empty (duplicate)', async () => {
    mockSql
      .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY bars
      .mockResolvedValueOnce([]) // INSERT → ON CONFLICT, no row returned
      .mockResolvedValueOnce([]); // QQQ bars (empty → no spike)

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      confluence: boolean;
      tickers: Record<string, unknown>;
    };
    // Baseline of 1,000s: MAD 0, so 1. No newRowId or timestamp: nothing new.
    expect(body.tickers['SPY']).toEqual({
      fired: false,
      score: 600_000,
      ratio: 600,
    });
    expect(body.confluence).toBe(false);
    expect(vi.mocked(Sentry.metrics.count)).not.toHaveBeenCalled();
  });

  // ── Per-ticker error isolation ───────────────────────────

  it('logs error for SPY but still evaluates QQQ when SPY query throws', async () => {
    const qqqBars = storedBars(31, 1_000, 200_000); // below QQQ floor
    const spyError = new Error('DB timeout');
    mockSql
      .mockRejectedValueOnce(spyError) // SPY SELECT fails
      .mockResolvedValueOnce(qqqBars); // QQQ SELECT succeeds

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    const body = res._json as Record<string, unknown>;
    const tickers = body.tickers as Record<
      string,
      { fired: boolean; error?: string }
    >;
    expect(tickers['SPY']!.fired).toBe(false);
    expect(tickers['SPY']!.error).toBe('DB timeout');
    expect(tickers['QQQ']!.fired).toBe(false);

    const loggerMod = await import('../_lib/logger.js');
    expect(vi.mocked(loggerMod.default).error).toHaveBeenCalledWith(
      expect.objectContaining({ ticker: 'SPY' }),
      'monitor-vega-spike per-ticker error',
    );
    // The failure also reaches Sentry, tagged with the ticker that failed:
    // a partial run is an ok check-in, so the log line alone would be the
    // only trace of it.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(spyError, {
      tags: { ticker: 'SPY' },
    });
  });

  it('records a non-Error rejection by its string and still evaluates QQQ', async () => {
    mockSql
      .mockRejectedValueOnce('db string') // SPY SELECT fails with a string
      .mockResolvedValueOnce([]); // QQQ SELECT: no bars

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      tickers: Record<string, Record<string, unknown>>;
    };
    expect(body.tickers['SPY']).toEqual({
      fired: false,
      score: null,
      ratio: null,
      error: 'db string',
    });
    expect(body.tickers['QQQ']).toEqual({
      fired: false,
      score: null,
      ratio: null,
    });
    expect(mockSql).toHaveBeenCalledTimes(3); // two bar reads and the UPDATE
    expect(vi.mocked(logger).error).toHaveBeenCalledWith(
      expect.objectContaining({ ticker: 'SPY', err: 'db string' }),
      'monitor-vega-spike per-ticker error',
    );
    expect(Sentry.captureException).toHaveBeenCalledWith('db string', {
      tags: { ticker: 'SPY' },
    });
  });

  // ── Run status when a ticker throws (R4) ─────────────────

  describe('run status when a ticker throws', () => {
    const FIXED_FINGERPRINT = ['monitor-vega-spike', 'all-tickers-failed'];

    it('reports partial, not ok, when SPY throws and QQQ is evaluated', async () => {
      mockSql
        .mockRejectedValueOnce(new Error('SPY bars timeout')) // SPY SELECT
        .mockResolvedValueOnce(storedBars(31, 1_000, 200_000)); // QQQ SELECT

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        job: 'monitor-vega-spike',
        status: 'partial',
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({ status: 'partial', failedTickers: 1 }),
      );
      // One ticker still evaluated: no run-level error capture.
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      // The existing per-ticker log is kept.
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ ticker: 'SPY' }),
        'monitor-vega-spike per-ticker error',
      );
      // One ticker was evaluated, so stored pairs are still marked.
      expect(queries('UPDATE vega_spike_events')).toHaveLength(1);
    });

    it('reports partial, not ok, when QQQ throws and SPY fires', async () => {
      mockSql
        .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT
        .mockResolvedValueOnce([{ id: 42 }]) // SPY INSERT
        .mockRejectedValueOnce(new Error('QQQ bars timeout')); // QQQ SELECT

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ status: 'partial' });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({
          status: 'partial',
          failedTickers: 1,
          spy_fired: true,
          qqq_fired: false,
        }),
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('reports error, 500 and one fingerprinted Sentry event when both tickers throw', async () => {
      const spyError = new Error('SPY bars timeout');
      const qqqError = new Error('QQQ bars timeout');
      mockSql.mockRejectedValueOnce(spyError).mockRejectedValueOnce(qqqError);

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      // 500 so withCronCheckin sends an error check-in, not a green ok.
      expect(res._status).toBe(500);
      expect(res._json).toMatchObject({
        job: 'monitor-vega-spike',
        status: 'error',
        confluence: false,
        tickers: {
          SPY: { error: 'SPY bars timeout' },
          QQQ: { error: 'QQQ bars timeout' },
        },
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({ status: 'error', failedTickers: 2 }),
      );
      // On top of the per-ticker captures, the error run raises its own
      // Sentry event: one message, one fixed fingerprint.
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'monitor-vega-spike: every ticker failed',
        expect.objectContaining({
          level: 'error',
          fingerprint: FIXED_FINGERPRINT,
          extra: {
            errors: { SPY: 'SPY bars timeout', QQQ: 'QQQ bars timeout' },
          },
        }),
      );
      expect(logger.error).toHaveBeenCalledTimes(2);
      // Each failed ticker is captured on its own, tagged by ticker.
      expect(Sentry.captureException).toHaveBeenCalledTimes(2);
      expect(Sentry.captureException).toHaveBeenCalledWith(spyError, {
        tags: { ticker: 'SPY' },
      });
      expect(Sentry.captureException).toHaveBeenCalledWith(qqqError, {
        tags: { ticker: 'QQQ' },
      });
      // Nothing was evaluated, so there is no confluence UPDATE to fail.
      expect(queries('UPDATE vega_spike_events')).toEqual([]);
    });

    // The spike INSERT stores the alert: a rejected one must surface by name,
    // not read as a duplicate or a quiet run.
    function insertCalls() {
      return queries('INSERT INTO vega_spike_events');
    }

    it('reports partial, with the error and no fired metric, when the SPY spike INSERT rejects', async () => {
      mockSql
        .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT: spike
        .mockRejectedValueOnce(new Error('insert failed')) // SPY INSERT
        .mockResolvedValueOnce(storedBars(31, 1_000, 200_000)); // QQQ SELECT: quiet

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(insertCalls()).toHaveLength(1); // the INSERT was reached and rejected
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        tickers: {
          SPY: { fired: false, error: 'insert failed' },
          QQQ: { fired: false },
        },
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({
          status: 'partial',
          failedTickers: 1,
          spy_fired: false,
          qqq_fired: false,
        }),
      );
      // A spike that was not stored is not a fired spike.
      expect(Sentry.metrics.count).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ ticker: 'SPY' }),
        'monitor-vega-spike per-ticker error',
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      // The rejected INSERT is captured by name, tagged with its ticker.
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'insert failed' }),
        { tags: { ticker: 'SPY' } },
      );
    });

    it('reports error, 500 and one fingerprinted event naming both errors when both spike INSERTs reject', async () => {
      mockSql
        .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT: spike
        .mockRejectedValueOnce(new Error('SPY insert failed'))
        .mockResolvedValueOnce(storedBars(31, 1_000, 400_000)) // QQQ SELECT: spike
        .mockRejectedValueOnce(new Error('QQQ insert failed'));

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(insertCalls()).toHaveLength(2);
      expect(res._status).toBe(500);
      expect(res._json).toMatchObject({
        status: 'error',
        confluence: false,
        tickers: {
          SPY: { fired: false, error: 'SPY insert failed' },
          QQQ: { fired: false, error: 'QQQ insert failed' },
        },
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({
          status: 'error',
          failedTickers: 2,
          spy_fired: false,
          qqq_fired: false,
        }),
      );
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'monitor-vega-spike: every ticker failed',
        expect.objectContaining({
          level: 'error',
          fingerprint: FIXED_FINGERPRINT,
          extra: {
            errors: {
              SPY: 'SPY insert failed',
              QQQ: 'QQQ insert failed',
            },
          },
        }),
      );
      expect(Sentry.metrics.count).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledTimes(2);
    });

    it('answers 500 and captures the error, never ok, when the confluence UPDATE rejects', async () => {
      const updateError = new Error('update failed');
      mockSql
        .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT
        .mockResolvedValueOnce([{ id: 10 }]) // SPY INSERT
        .mockResolvedValueOnce(storedBars(31, 1_000, 400_000)) // QQQ SELECT
        .mockResolvedValueOnce([{ id: 11 }]) // QQQ INSERT
        .mockRejectedValueOnce(updateError); // UPDATE confluence

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      // The outer catch answers: not a green run.
      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'Internal error' });
      expect(Sentry.setTag).toHaveBeenCalledWith(
        'cron.job',
        'monitor-vega-spike',
      );
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(updateError);
      expect(reportCronRun).not.toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({ status: 'ok' }),
      );
      // No BOTH/confluence metric for a pair that was not marked.
      expect(counts('BOTH')).toHaveLength(0);
    });

    it('stays ok, with no failed ticker and no Sentry event, when both tickers evaluate', async () => {
      mockSql
        .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT
        .mockResolvedValueOnce([{ id: 42 }]) // SPY INSERT
        .mockResolvedValueOnce(storedBars(31, 1_000, 200_000)); // QQQ SELECT

      const res = mockResponse();
      await handler(AUTHORIZED_REQ(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ status: 'ok' });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitor-vega-spike',
        expect.objectContaining({ status: 'ok', failedTickers: 0 }),
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  // ── Which tickers fired, as Axiom hears it ───────────────

  it('reports SPY as fired and QQQ as not when only SPY spikes', async () => {
    mockSql
      .mockResolvedValueOnce(storedBars(31, 1_000, 600_000)) // SPY SELECT
      .mockResolvedValueOnce([{ id: 42 }]) // SPY INSERT
      .mockResolvedValueOnce(storedBars(31, 1_000, 200_000)); // QQQ SELECT

    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(reportCronRun).toHaveBeenCalledWith(
      'monitor-vega-spike',
      expect.objectContaining({
        spy_fired: true,
        qqq_fired: false,
        confluence: false,
      }),
    );
  });

  it('reports QQQ as fired and SPY as not when only QQQ spikes', async () => {
    mockSql
      .mockResolvedValueOnce(storedBars(31, 1_000, 200_000)) // SPY SELECT: below floor
      .mockResolvedValueOnce(storedBars(31, 1_000, 400_000)) // QQQ SELECT: above 330K
      .mockResolvedValueOnce([{ id: 7 }]); // QQQ INSERT

    await handler(AUTHORIZED_REQ(), mockResponse());

    expect(reportCronRun).toHaveBeenCalledWith(
      'monitor-vega-spike',
      expect.objectContaining({
        spy_fired: false,
        qqq_fired: true,
        confluence: false,
      }),
    );
  });

  // ── Outer error → 500 ────────────────────────────────────

  it('returns 500 and captures Sentry exception on outer error', async () => {
    // Simulate an outer-scope failure by making reportCronRun throw.
    // reportCronRun runs outside the per-ticker loop so it reaches the outer catch.
    const { reportCronRun } = await import('../_lib/axiom.js');
    vi.mocked(reportCronRun).mockRejectedValueOnce(
      new Error('catastrophic failure'),
    );
    // DB returns empty bars (no spike) so per-ticker loop succeeds normally
    mockSql.mockResolvedValue([]);

    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(vi.mocked(Sentry).setTag).toHaveBeenCalledWith(
      'cron.job',
      'monitor-vega-spike',
    );
    expect(vi.mocked(Sentry).captureException).toHaveBeenCalled();
  });

  // ── No bars → no spike ───────────────────────────────────

  it('returns 200 with no spikes when DB has no bars for either ticker', async () => {
    mockSql.mockResolvedValue([]);
    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._status).toBe(200);
    const body = res._json as Record<string, unknown>;
    const tickers = body.tickers as Record<
      string,
      { fired: boolean; score: null }
    >;
    expect(tickers['SPY']!.fired).toBe(false);
    expect(tickers['SPY']!.score).toBeNull();
    expect(tickers['QQQ']!.fired).toBe(false);
    expect(body.confluence).toBe(false);
  });
});
