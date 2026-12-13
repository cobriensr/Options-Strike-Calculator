// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

const { mockSql, mockSentryCapture, mockSentryMessage } = vi.hoisted(() => ({
  mockSql: vi.fn().mockResolvedValue([]),
  mockSentryCapture: vi.fn(),
  mockSentryMessage: vi.fn(),
}));

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// cronGuard reports a failed secret check through this module; its own
// test covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: mockSentryCapture,
    captureMessage: mockSentryMessage,
  },
  metrics: { uwRateLimit: vi.fn(), gexbotRateLimit: vi.fn() },
}));

import handler from '../cron/fetch-gexbot-strikes.js';
import { GEXBOT_TICKERS, STATE_CATEGORIES } from '../_lib/gexbot-client.js';

/**
 * An all-failed run sends the cron's one suppression summary, plus the
 * wrapper's one cron_health event for the returned error.
 */
function expectSummaryAndHealthEvent() {
  const calls = mockSentryMessage.mock.calls;
  expect(calls.filter((c) => !isCronHealthCall(c))).toHaveLength(1);
  expect(calls.filter(isCronHealthCall)).toEqual([
    [
      'Cron fetch-gexbot-strikes returned status error',
      cronHealthEvent('fetch-gexbot-strikes', 'cron-status-error'),
    ],
  ]);
}

const MARKET_TIME = new Date('2026-03-24T14:00:00.000Z');
const WEEKEND_TIME = new Date('2026-03-28T14:00:00.000Z');
// 15:55 ET (EDT) — last minutes before the 16:00 ET cash close.
const PRE_CLOSE_TIME = new Date('2026-03-24T19:55:00.000Z');
// 16:30 ET (EDT) — GexBot's snapshot is frozen at the close by now.
const POST_CLOSE_TIME = new Date('2026-03-24T20:30:00.000Z');
const TOTAL_TASKS = GEXBOT_TICKERS.length * STATE_CATEGORIES.length; // 128

function makeStateBody(ticker: string, category: string) {
  return {
    timestamp: 1_700_000_000,
    ticker,
    category,
    spot: 100.5,
    strikes: [
      [100, 50, 0.1, [0.09, 0.08, 0.07]],
      [101, 60, 0.12, [0.11, 0.1, 0.09]],
    ],
  };
}

function stubFetchHappyPath() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = String(input);
      const segs = url.split('/');
      const ticker =
        segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
      const category = segs[segs.length - 1] ?? 'gamma_zero';
      return {
        ok: true,
        status: 200,
        json: async () => makeStateBody(ticker, category),
      } as Response;
    }),
  );
}

/**
 * Default sql double: the capture INSERT (RETURNING 1) echoes one row per
 * input row, as Postgres does when nothing conflicts.
 */
const insertEcho = async (strings: unknown, ...args: unknown[]) =>
  Array.isArray(strings) && strings.join('').includes('RETURNING 1')
    ? Array.from({ length: (args[0] as unknown[]).length }, () => ({}))
    : [];

describe('fetch-gexbot-strikes handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockImplementation(insertEcho);
    process.env = { ...originalEnv };
    vi.setSystemTime(MARKET_TIME);
    process.env.CRON_SECRET = 'test-secret';
    process.env.GEXBOT_API_KEY = 'gxk_test_123';
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns 401 when CRON_SECRET header is missing', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  it('skips on weekends', async () => {
    vi.setSystemTime(WEEKEND_TIME);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('skips after the cash close without fetching (GexBot snapshot is frozen)', async () => {
    vi.setSystemTime(POST_CLOSE_TIME);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockSentryCapture).not.toHaveBeenCalled();
  });

  it('returns 500 when GEXBOT_API_KEY is not set', async () => {
    delete process.env.GEXBOT_API_KEY;
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(500);
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron fetch-gexbot-strikes threw Error',
      cronHealthEvent('fetch-gexbot-strikes', 'cron-exception'),
    );
  });

  it('stores 128 captures (16 tickers × 8 state categories)', async () => {
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: TOTAL_TASKS,
      captures: TOTAL_TASKS,
      failed: 0,
    });
    // Single batched UNNEST INSERT for all 128 rows.
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockSentryCapture).not.toHaveBeenCalled();
  });

  it('stores a capture with a NULL source timestamp when the body timestamp is not an integer or is missing', async () => {
    // The first request answers a fractional timestamp, the second none.
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs[segs.length - 1] ?? 'gamma_zero';
        call += 1;
        const body: Record<string, unknown> = makeStateBody(ticker, category);
        if (call === 1) body.timestamp = 1_700_000_000.5;
        if (call === 2) delete body.timestamp;
        return { ok: true, status: 200, json: async () => body } as Response;
      }),
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // A NULL stamp does not drop the capture.
    expect(res._json).toMatchObject({
      status: 'success',
      captures: TOTAL_TASKS,
    });
    const sourceTs = mockSql.mock.calls[0]![4] as Array<number | null>;
    expect(sourceTs).toHaveLength(TOTAL_TASKS);
    expect(sourceTs.filter((t) => t === null)).toHaveLength(2);
    expect(sourceTs.filter((t) => t === 1_700_000_000)).toHaveLength(
      TOTAL_TASKS - 2,
    );
  });

  it('reports rows actually written and the skipped duplicates in metadata', async () => {
    stubFetchHappyPath();
    mockSql.mockResolvedValue(Array.from({ length: 100 }, () => ({})));
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 100,
      captures: TOTAL_TASKS,
      skipped: TOTAL_TASKS - 100,
    });
  });

  it('continues on per-(ticker,category) fetch failures with partial status', async () => {
    // Uses 400 (non-retryable) so withRetry exits on the first attempt —
    // 5xx would trigger backoff and stall under fake timers.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/state/gamma_zero')) {
          return {
            ok: false,
            status: 400,
            text: async () => 'bad request',
          } as Response;
        }
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs[segs.length - 1] ?? 'gamma_zero';
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, category),
        } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: TOTAL_TASKS - 1,
      failed: 1,
    });
    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
  });

  it('emits one Sentry exception per failure and NO summary when failures are below the cap', async () => {
    // Below SENTRY_CAPTURE_CAP=10 → every failure gets its own stack
    // trace and the captureMessage summary stays silent. Guards against
    // an off-by-one in the `failed > SENTRY_CAPTURE_CAP` boundary.
    const FAILING_CATEGORIES = new Set([
      'gamma_zero',
      'delta_zero',
      'vanna_zero',
      'charm_zero',
      'gamma_one',
    ]); // 5 failures × 1 ticker = 5 total
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs[segs.length - 1] ?? 'gamma_zero';
        if (ticker === 'SPX' && FAILING_CATEGORIES.has(category)) {
          return {
            ok: false,
            status: 400,
            text: async () => 'bad request',
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, category),
        } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: TOTAL_TASKS - 5,
      failed: 5,
    });
    expect(mockSentryCapture).toHaveBeenCalledTimes(5);
    expect(mockSentryMessage).not.toHaveBeenCalled();
  });

  it('caps Sentry exceptions at 10 and emits a summary message during a full outage', async () => {
    // Simulate every GEXBot call failing — verifies the
    // SENTRY_CAPTURE_CAP suppression introduced after SENTRY-EMERALD-
    // DESERT-8F (144 events from a single slow minute). Without the
    // cap, 128 simultaneous timeouts would generate 128 captureException
    // calls per tick.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // 400 (non-retryable) avoids stalling on withRetry's backoff
        // under fake timers; the cap behavior is the same regardless
        // of which non-2xx status the upstream returns.
        return {
          ok: false,
          status: 400,
          text: async () => 'bad request',
        } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      rows: 0,
      failed: TOTAL_TASKS,
    });
    // Hard cap on per-tick stack traces, regardless of how many fail.
    expect(mockSentryCapture).toHaveBeenCalledTimes(10);
    // One summary message covering the suppressed remainder.
    expectSummaryAndHealthEvent();
    expect(mockSentryMessage).toHaveBeenCalledWith(
      expect.stringContaining(`additional failures suppressed (cap=10)`),
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['gexbot-failures-suppressed', 'fetch-gexbot-strikes'],
        tags: expect.objectContaining({
          'gexbot.cron': 'strikes',
          'gexbot.summary': 'true',
        }),
      }),
    );
  });

  it('reports a pre-close timeout to Sentry under the stable gexbot-fetch-failure fingerprint', async () => {
    // AbortSignal.timeout surfaces as a DOMException named TimeoutError.
    // withRetry retries it twice (1s + 2s backoff), then the failure must
    // still reach Sentry — grouped by (cron, err.name), not by stack/message.
    vi.useFakeTimers();
    vi.setSystemTime(PRE_CLOSE_TIME);
    let timeoutCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/state/gamma_zero')) {
          timeoutCalls += 1;
          throw new DOMException(
            'The operation was aborted due to timeout',
            'TimeoutError',
          );
        }
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs.at(-1) ?? 'gamma_zero';
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, category),
        } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    const pending = handler(req, res);
    await vi.advanceTimersByTimeAsync(3500);
    await pending;

    expect(timeoutCalls).toBe(3);
    expect(res._json).toMatchObject({ status: 'partial', failed: 1 });
    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'TimeoutError' }),
      expect.objectContaining({
        fingerprint: [
          'gexbot-fetch-failure',
          'fetch-gexbot-strikes',
          'timeout',
        ],
        tags: expect.objectContaining({
          'gexbot.cron': 'strikes',
          'gexbot.ticker': 'SPX',
          'gexbot.category': 'gamma_zero',
          'gexbot.status': 'timeout',
        }),
      }),
    );
  });

  it('captures a malformed 2xx body (res.json() rejects) as a fetch failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs.at(-1) ?? 'gamma_zero';
        if (url.endsWith('/SPX/state/charm_one')) {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('Unexpected token < in JSON');
            },
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, category),
        } as Response;
      }),
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'partial',
      rows: TOTAL_TASKS - 1,
      failed: 1,
    });
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'SyntaxError' }),
      expect.objectContaining({
        fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-strikes', 'other'],
      }),
    );
  });

  describe('Sentry fingerprint carries the failure status class', () => {
    /** SPX/gamma_zero fails with `status`; every other call succeeds. */
    function stubSpxFailure(status: number) {
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/state/gamma_zero')) {
          return {
            ok: false,
            status,
            text: async () => 'upstream said no',
          } as Response;
        }
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs.at(-1) ?? 'gamma_zero';
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, category),
        } as Response;
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    const spxCalls = (fetchMock: ReturnType<typeof vi.fn>): number =>
      fetchMock.mock.calls.filter((c) =>
        String(c[0]).endsWith('/SPX/state/gamma_zero'),
      ).length;

    it('http-429: a persistent 429 is retried, then reported as a warning, and the run is partial', async () => {
      // 3 attempts on a 1 s then 2 s backoff, then the one failure is filed
      // under the stable fingerprint at level warning. The run still says it
      // failed (R4). This stub sends no Retry-After, so the tag says `none`
      // (consistent with a quota, not proof of one), and the vendor's body
      // stays in the message.
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const fetchMock = stubSpxFailure(429);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      const pending = handler(req, res);
      await vi.advanceTimersByTimeAsync(3500);
      await pending;

      expect(spxCalls(fetchMock)).toBe(3);
      expect(res._json).toMatchObject({
        status: 'partial',
        failed: 1,
        rows: TOTAL_TASKS - 1,
      });
      expect(mockSentryCapture).toHaveBeenCalledTimes(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'GexbotHttpError',
          status: 429,
          message: expect.stringContaining('upstream said no'),
        }),
        expect.objectContaining({
          level: 'warning',
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-strikes',
            'http-429',
          ],
          tags: expect.objectContaining({
            'gexbot.status': '429',
            'gexbot.retry_after_ms': 'none',
          }),
        }),
      );
    });

    it('http-429: the exhausted event carries the Retry-After the vendor sent, in ms', async () => {
      // Short-window limit versus pool quota is the question the next 429 has
      // to answer; the tag carries the evidence (the docs put Retry-After on
      // the short-window limit). A 2 s ask is waited out (twice), so all 3
      // attempts run.
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/state/gamma_zero')) {
          return {
            ok: false,
            status: 429,
            headers: { get: (h: string) => (h === 'retry-after' ? '2' : null) },
            text: async () => '{"error": "Rate limit exceeded."}',
          } as unknown as Response;
        }
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, segs.at(-1) ?? ''),
        } as Response;
      });
      vi.stubGlobal('fetch', fetchMock);
      const pending = handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        mockResponse(),
      );
      await vi.advanceTimersByTimeAsync(5000);
      await pending;

      expect(spxCalls(fetchMock)).toBe(3);
      expect(mockSentryCapture).toHaveBeenCalledTimes(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 429,
          retryAfterMs: 2000,
          message: expect.stringContaining('Rate limit exceeded.'),
        }),
        expect.objectContaining({
          tags: expect.objectContaining({ 'gexbot.retry_after_ms': '2000' }),
        }),
      );
    });

    it('http-429: a 429 that the retry clears reports nothing and the run succeeds', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      let spxCallCount = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const url = String(input);
          if (url.endsWith('/SPX/state/gamma_zero')) {
            spxCallCount += 1;
            if (spxCallCount === 1) {
              return {
                ok: false,
                status: 429,
                text: async () => '{"error": "Rate limit exceeded."}',
              } as Response;
            }
          }
          const segs = url.split('/');
          const ticker =
            segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
          return {
            ok: true,
            status: 200,
            json: async () => makeStateBody(ticker, segs.at(-1) ?? ''),
          } as Response;
        }),
      );
      const res = mockResponse();
      const pending = handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      await vi.advanceTimersByTimeAsync(3500);
      await pending;

      expect(spxCallCount).toBe(2);
      expect(res._json).toMatchObject({
        status: 'success',
        rows: TOTAL_TASKS,
        failed: 0,
      });
      expect(mockSentryCapture).not.toHaveBeenCalled();
      expect(mockSentryMessage).not.toHaveBeenCalled();
    });

    it('http-429: every call rate limited ends the run as an error, never a success', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            ({
              ok: false,
              status: 429,
              text: async () => '{"error": "Rate limit exceeded."}',
            }) as Response,
        ),
      );
      const res = mockResponse();
      const pending = handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      // 128 calls in waves of 32, each wave 1 s + 2 s of backoff.
      await vi.advanceTimersByTimeAsync(20_000);
      await pending;

      expect(res._json).toMatchObject({
        status: 'error',
        rows: 0,
        failed: TOTAL_TASKS,
      });
      // Capped at 10 events a tick, all warnings, one summary message.
      expect(mockSentryCapture).toHaveBeenCalledTimes(10);
      for (const call of mockSentryCapture.mock.calls) {
        expect(call[1]).toMatchObject({ level: 'warning' });
      }
      expectSummaryAndHealthEvent();
    });

    it('http-4xx: a 403 is tagged 403', async () => {
      stubSpxFailure(403);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 403 }),
        expect.objectContaining({
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-strikes',
            'http-4xx',
          ],
          tags: expect.objectContaining({ 'gexbot.status': '403' }),
        }),
      );
      // The Retry-After tag answers the 429 question only.
      const tags = mockSentryCapture.mock.calls[0]?.[1]?.tags ?? {};
      expect(Object.keys(tags)).not.toContain('gexbot.retry_after_ms');
    });

    it('no-data: a state 404 stays http-4xx (only maxchange 404 is no-data)', async () => {
      stubSpxFailure(404);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 404 }),
        expect.objectContaining({
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-strikes',
            'http-4xx',
          ],
        }),
      );
    });

    it('no-data: a 500 "null or zero length" is not retried and gets its own class', async () => {
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/state/gamma_zero')) {
          return {
            ok: false,
            status: 500,
            text: async () =>
              'Failed to get redis chart data: null or zero length',
          } as Response;
        }
        const segs = url.split('/');
        const ticker =
          segs.find((s) => GEXBOT_TICKERS.includes(s as never)) ?? 'SPX';
        const category = segs.at(-1) ?? 'gamma_zero';
        return {
          ok: true,
          status: 200,
          json: async () => makeStateBody(ticker, category),
        } as Response;
      });
      vi.stubGlobal('fetch', fetchMock);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(spxCalls(fetchMock)).toBe(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 500 }),
        expect.objectContaining({
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-strikes',
            'no-data',
          ],
          tags: expect.objectContaining({ 'gexbot.status': '500' }),
        }),
      );
    });

    it('http-5xx: a persistent 503 is retried, then tagged 503', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      const fetchMock = stubSpxFailure(503);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      const pending = handler(req, mockResponse());
      await vi.advanceTimersByTimeAsync(3500);
      await pending;

      expect(spxCalls(fetchMock)).toBe(3);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503 }),
        expect.objectContaining({
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-strikes',
            'http-5xx',
          ],
          tags: expect.objectContaining({ 'gexbot.status': '503' }),
        }),
      );
    });
  });

  it('returns 500 and reports to Sentry when the capture INSERT rejects', async () => {
    stubFetchHappyPath();
    mockSql.mockRejectedValueOnce(new Error('neon: connection terminated'));
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'neon: connection terminated' }),
    );
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron fetch-gexbot-strikes threw Error',
      cronHealthEvent('fetch-gexbot-strikes', 'cron-exception'),
    );
  });
});
