// @vitest-environment node

/**
 * Tests for sentry.ts: the metrics helpers, the scrubbing hooks, and the
 * delivery hold on captures.
 *
 * The file exports a `metrics` object with helper functions that wrap
 * Sentry.metrics calls, and a `Sentry` object whose captures keep the Vercel
 * instance alive while the event is sent. We mock @sentry/node to verify the
 * correct calls are made.
 */

import { Redis } from '@upstash/redis';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

// The suite-wide mock blocks the client's request method. The token redaction
// tests drive the real one against a stubbed fetch (see `blockRedisRequests`
// in db-guard.ts).
vi.mock('@upstash/redis', (importOriginal) => importOriginal());

// vi.hoisted runs before vi.mock hoisting — safe to reference in factory
const {
  mockInit,
  mockMetrics,
  mockHttpIntegration,
  mockCaptureException,
  mockCaptureMessage,
  mockFlush,
  mockSdk,
  mockWaitUntil,
  mockLoggerWarn,
  mockScope,
} = vi.hoisted(() => {
  const flush = vi.fn<(timeout?: number) => Promise<boolean>>();
  return {
    mockInit: vi.fn(),
    mockMetrics: {
      count: vi.fn(),
      distribution: vi.fn(),
      gauge: vi.fn(),
    },
    mockHttpIntegration: vi.fn((options: unknown) => ({
      name: 'Http',
      options,
    })),
    mockCaptureException: vi.fn<(...args: unknown[]) => string>(),
    mockCaptureMessage: vi.fn<(...args: unknown[]) => string>(),
    mockFlush: flush,
    // What the SDK mock's `flush` export reads as. A test sets it to
    // undefined to stand in for an SDK with no flush.
    mockSdk: { flush: flush as typeof flush | undefined },
    mockWaitUntil: vi.fn<(held: Promise<unknown>) => void>(),
    mockLoggerWarn: vi.fn(),
    mockScope: {
      setLevel: vi.fn(),
      setFingerprint: vi.fn(),
      setTag: vi.fn(),
      setExtra: vi.fn(),
    },
  };
});

vi.mock('@sentry/node', () => ({
  init: mockInit,
  metrics: mockMetrics,
  httpIntegration: mockHttpIntegration,
  captureException: mockCaptureException,
  captureMessage: mockCaptureMessage,
  get flush() {
    return mockSdk.flush;
  },
  withScope: (cb: (scope: typeof mockScope) => void) => cb(mockScope),
}));

vi.mock('@vercel/functions', () => ({ waitUntil: mockWaitUntil }));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() },
}));

import { Sentry, metrics } from '../_lib/sentry.js';

type Obj = Record<string, unknown>;

// The hooks, extracted from the mocked Sentry.init call.
const initOptions = mockInit.mock.calls[0]?.[0] as
  | {
      integrations?: unknown[];
      beforeSend?: (event: Obj) => Obj | null;
      beforeSendTransaction?: (event: Obj) => Obj | null;
      beforeSendSpan?: (span: Obj) => Obj;
      beforeBreadcrumb?: (breadcrumb: Obj) => Obj | null;
    }
  | undefined;

// =============================================================
// Sentry.init
// =============================================================

describe('Sentry.init', () => {
  it('was called on module load', () => {
    expect(mockInit).toHaveBeenCalledTimes(1);
    // Vitest runs with NODE_ENV=test, so every trace is sampled here.
    expect(mockInit).toHaveBeenCalledWith(
      expect.objectContaining({ tracesSampleRate: 1 }),
    );
  });

  it('stops the http integration from capturing incoming request bodies', () => {
    expect(mockHttpIntegration).toHaveBeenCalledTimes(1);
    expect(mockHttpIntegration).toHaveBeenCalledWith({
      maxIncomingRequestBodySize: 'none',
    });
    // The configured integration is the one handed to init.
    expect(initOptions?.integrations).toEqual([
      mockHttpIntegration.mock.results[0]?.value,
    ]);
  });

  // Last in this block on purpose: it loads the module a second time, so the
  // two tests above (one init call, calls[0]) must have run first.
  describe('in production', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('samples a quarter of the traces', async () => {
      vi.resetModules();
      vi.stubEnv('NODE_ENV', 'production');

      await import('../_lib/sentry.js');

      expect(mockInit).toHaveBeenCalledTimes(2);
      expect(mockInit.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ tracesSampleRate: 0.25 }),
      );
    });
  });
});

// =============================================================
// The delivery hold on captures
// =============================================================
//
// A capture only queues the event. A handler that replies in the same step
// lets Vercel freeze the instance with the send in flight, so each capture
// hands a flush to `waitUntil` before it returns. Captures close together
// share one flush, which starts 50 ms after the first of them.

const FLUSH_DELAY_MS = 50;

/** A turn of the event loop, long enough for an unhandled rejection to show. */
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Reset the mocks a capture touches to a flush that resolves. */
function resetCaptureMocks(): void {
  mockCaptureException.mockReset().mockReturnValue('event-id-exception');
  mockCaptureMessage.mockReset().mockReturnValue('event-id-message');
  mockFlush.mockReset().mockResolvedValue(true);
  mockSdk.flush = mockFlush;
  mockWaitUntil.mockReset();
  mockLoggerWarn.mockReset();
}

/**
 * Fake the hold's timer only (`setImmediate` stays real, for `nextTurn`), and
 * run it down after each test: the pending flush is module state in
 * sentry.ts, so a test that left one waiting would hand it to the next.
 */
function useHoldTimers(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    resetCaptureMocks();
  });

  afterEach(async () => {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });
}

const runFlushDelay = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
};

/** The promise the `call`-th `waitUntil` (from 0) was given. */
function heldBy(call: number): Promise<unknown> {
  const held = mockWaitUntil.mock.calls[call]?.[0];
  if (!held) throw new Error(`waitUntil call ${call} did not happen`);
  return held;
}

/** Reads true once `held` has resolved. */
function settledFlag(held: Promise<unknown>): () => boolean {
  let settled = false;
  void held.then(() => {
    settled = true;
  });
  return () => settled;
}

describe.each([
  ['captureException', mockCaptureException, 'event-id-exception'],
  ['captureMessage', mockCaptureMessage, 'event-id-message'],
] as const)('Sentry.%s delivery hold', (name, sdkCapture, eventId) => {
  const capture = Sentry[name] as (...args: unknown[]) => string;
  const unhandled = vi.fn();

  useHoldTimers();

  beforeEach(() => {
    unhandled.mockReset();
    process.on('unhandledRejection', unhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', unhandled);
  });

  it('calls the SDK with the same arguments and returns its event id', () => {
    const hint = { level: 'warning' };

    expect(capture('thing', hint)).toBe(eventId);
    expect(capture('thing alone')).toBe(eventId);

    // Strict: a missing argument must not arrive as an explicit undefined.
    expect(sdkCapture.mock.calls).toStrictEqual([
      ['thing', hint],
      ['thing alone'],
    ]);
  });

  it('registers its hold in the same step, after the capture', () => {
    capture('thing');

    // No await between the capture and these: the hold is already registered.
    expect(mockWaitUntil).toHaveBeenCalledTimes(1);
    expect(heldBy(0)).toBeInstanceOf(Promise);
    expect(sdkCapture.mock.invocationCallOrder[0]).toBeLessThan(
      mockWaitUntil.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('starts one flush(2000) 50 ms after the capture', async () => {
    capture('thing');

    await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS - 1);
    expect(mockFlush).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mockFlush.mock.calls).toEqual([[2000]]);
  });

  it('holds the instance until the flush settles', async () => {
    let release: (flushed: boolean) => void = () => {};
    mockFlush.mockReturnValue(
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
    );

    capture('thing');
    const settled = settledFlag(heldBy(0));
    await runFlushDelay();
    await nextTurn();
    expect(settled()).toBe(false);

    release(true);
    await nextTurn();
    expect(settled()).toBe(true);
  });

  const flushError = new Error('flush failed');

  // One row for each way a flush can go wrong.
  it.each([
    {
      how: 'rejects',
      breakFlush: () => {
        mockFlush.mockImplementation(() => Promise.reject(flushError));
      },
      fields: { err: flushError },
      message: 'sentry: flush after capture failed',
    },
    {
      how: 'throws',
      breakFlush: () => {
        mockFlush.mockImplementation(() => {
          throw flushError;
        });
      },
      fields: { err: flushError },
      message: 'sentry: flush after capture failed',
    },
    {
      how: 'is missing from the SDK',
      breakFlush: () => {
        mockSdk.flush = undefined;
      },
      fields: { err: expect.any(TypeError) },
      message: 'sentry: flush after capture failed',
    },
    {
      how: 'runs out of time',
      breakFlush: () => {
        mockFlush.mockResolvedValue(false);
      },
      fields: { timeoutMs: 2000 },
      message: 'sentry: flush after capture timed out',
    },
  ])(
    'logs a flush that $how, and flushes again for the next capture',
    async ({ breakFlush, fields, message }) => {
      breakFlush();

      expect(capture('thing')).toBe(eventId);
      await runFlushDelay();
      await expect(heldBy(0)).resolves.toBeUndefined();
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
      expect(mockLoggerWarn.mock.calls).toEqual([[fields, message]]);

      mockSdk.flush = mockFlush;
      mockFlush.mockReset().mockResolvedValue(true);
      capture('next thing');
      await runFlushDelay();
      expect(mockFlush).toHaveBeenCalledTimes(1);
      expect(heldBy(1)).not.toBe(heldBy(0));
    },
  );

  // Only `false` means the flush ran out of time.
  it('says nothing about a flush that resolves true', async () => {
    mockFlush.mockResolvedValue(true);

    capture('thing');
    await runFlushDelay();
    await heldBy(0);

    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it.each([
    {
      what: 'a flush that rejects',
      arrange: () => {
        mockFlush.mockImplementation(() => Promise.reject(flushError));
      },
    },
    {
      what: 'a flush that runs out of time',
      arrange: () => {
        mockFlush.mockResolvedValue(false);
      },
    },
    {
      what: 'a waitUntil that throws',
      arrange: () => {
        mockWaitUntil.mockImplementation(() => {
          throw new TypeError('waitUntil threw');
        });
      },
    },
  ])(
    'keeps a logger that throws on $what from the caller',
    async ({ arrange }) => {
      arrange();
      mockLoggerWarn.mockImplementation(() => {
        throw new Error('logger threw');
      });

      expect(capture('thing')).toBe(eventId);
      await runFlushDelay();
      await expect(heldBy(0)).resolves.toBeUndefined();
      await nextTurn();

      expect(mockLoggerWarn).toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    },
  );

  it('contains a waitUntil that throws, with no unhandled rejection from the flush', async () => {
    const err = new TypeError('waitUntil threw');
    mockWaitUntil.mockImplementation(() => {
      throw err;
    });
    mockFlush.mockImplementation(() => Promise.reject(flushError));

    expect(capture('thing')).toBe(eventId);
    await runFlushDelay();
    await nextTurn();

    expect(unhandled).not.toHaveBeenCalled();
    expect(mockLoggerWarn.mock.calls).toEqual([
      [{ err }, 'sentry: could not hold the instance after capture'],
      [{ err: flushError }, 'sentry: flush after capture failed'],
    ]);
  });
});

describe('the flush that a burst of captures shares', () => {
  useHoldTimers();

  it("is one flush, with a hold registered in each capture's own step", async () => {
    const burst = [
      () => Sentry.captureException(new Error('first')),
      () => Sentry.captureMessage('second'),
      () => Sentry.captureException(new Error('third')),
      () => Sentry.captureMessage('fourth'),
    ];

    for (const [index, capture] of burst.entries()) {
      capture();
      expect(mockWaitUntil).toHaveBeenCalledTimes(index + 1);
    }
    await runFlushDelay();

    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(new Set(mockWaitUntil.mock.calls.map(([held]) => held)).size).toBe(
      1,
    );
  });

  it('waits from the first capture: a later one does not put the flush off', async () => {
    Sentry.captureMessage('first');
    await vi.advanceTimersByTimeAsync(30);
    Sentry.captureMessage('second');
    await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS - 30);

    expect(mockFlush).toHaveBeenCalledTimes(1);
    await runFlushDelay();
    expect(mockFlush).toHaveBeenCalledTimes(1);
  });

  it('flushes again for a capture made after the flush started, and holds for that one', async () => {
    const release: ((flushed: boolean) => void)[] = [];
    mockFlush.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          release.push(resolve);
        }),
    );

    Sentry.captureMessage('first');
    await runFlushDelay();
    // The first flush has started and not ended.
    Sentry.captureMessage('second');
    await runFlushDelay();
    expect(mockFlush).toHaveBeenCalledTimes(2);

    const firstSettled = settledFlag(heldBy(0));
    const secondSettled = settledFlag(heldBy(1));
    release[0]?.(true);
    await nextTurn();
    expect([firstSettled(), secondSettled()]).toEqual([true, false]);

    release[1]?.(true);
    await nextTurn();
    expect(secondSettled()).toBe(true);
  });
});

describe('the exported Sentry', () => {
  useHoldTimers();

  it('holds the instance for a capture made inside sentry.ts', async () => {
    metrics.uwRateLimitExhausted('/market/{id}/etf-tide', null);

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockWaitUntil).toHaveBeenCalledTimes(1);
    await runFlushDelay();
    expect(mockFlush).toHaveBeenCalledWith(2000);
  });

  // Callers and their tests read the export as the SDK function itself, so a
  // capture may add the hold to a call and change nothing else about it.
  it.each(['captureException', 'captureMessage'] as const)(
    'keeps %s readable as the SDK function',
    (name) => {
      (Sentry[name] as (...args: unknown[]) => string)('thing');

      expect(Sentry[name]).toHaveBeenCalledWith('thing');
    },
  );

  it('has every other member exactly as the SDK exports it', async () => {
    const sdk = (await import('@sentry/node')) as unknown as Obj;
    const exported = Sentry as unknown as Obj;

    expect(Object.keys(exported).sort()).toEqual(Object.keys(sdk).sort());
    for (const key of Object.keys(sdk)) {
      if (key === 'captureException' || key === 'captureMessage') continue;
      expect(exported[key], key).toBe(sdk[key]);
    }
  });
});

// =============================================================
// metrics.request
// =============================================================

describe('metrics.request', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockMetrics.distribution.mockClear();
  });

  it('emits a count on creation', () => {
    metrics.request('/api/quotes');

    expect(mockMetrics.count).toHaveBeenCalledWith('api.request', 1, {
      attributes: { route: '/api/quotes' },
    });
  });

  it('emits duration on end', () => {
    const done = metrics.request('/api/analyze');
    done({ status: 200 });

    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'api.duration_ms',
      expect.any(Number),
      { attributes: { route: '/api/analyze', status: '200' } },
    );
  });

  it('emits error count for 4xx/5xx status', () => {
    const done = metrics.request('/api/quotes');
    done({ status: 500, error: 'Internal' });

    expect(mockMetrics.count).toHaveBeenCalledWith('api.error', 1, {
      attributes: expect.objectContaining({
        route: '/api/quotes',
        status: '500',
        error: 'Internal',
      }),
    });
  });

  it('does not emit error count for 2xx status', () => {
    const done = metrics.request('/api/quotes');
    done({ status: 200 });

    // count called for api.request, but NOT for api.error
    const errorCalls = mockMetrics.count.mock.calls.filter(
      (c) => c[0] === 'api.error',
    );
    expect(errorCalls).toHaveLength(0);
  });

  it('handles end call with no args', () => {
    const done = metrics.request('/api/test');
    done();

    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'api.duration_ms',
      expect.any(Number),
      { attributes: { route: '/api/test' } },
    );
  });
});

// =============================================================
// metrics.schwabCall
// =============================================================

describe('metrics.schwabCall', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockMetrics.distribution.mockClear();
  });

  it('emits duration for successful call', () => {
    const done = metrics.schwabCall('/chains');
    done(true);

    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'schwab.duration_ms',
      expect.any(Number),
      { attributes: { endpoint: '/chains', ok: 'true' } },
    );
  });

  it('emits error count for failed call', () => {
    const done = metrics.schwabCall('/chains');
    done(false);

    expect(mockMetrics.count).toHaveBeenCalledWith('schwab.error', 1, {
      attributes: { endpoint: '/chains', ok: 'false' },
    });
  });

  it('does not emit error count for successful call', () => {
    const done = metrics.schwabCall('/quotes');
    done(true);

    const errorCalls = mockMetrics.count.mock.calls.filter(
      (c) => c[0] === 'schwab.error',
    );
    expect(errorCalls).toHaveLength(0);
  });
});

// =============================================================
// metrics.rateLimited
// =============================================================

describe('metrics.rateLimited', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it('emits rate limit counter', () => {
    metrics.rateLimited('/api/analyze');

    expect(mockMetrics.count).toHaveBeenCalledWith('api.rate_limited', 1, {
      attributes: { route: '/api/analyze' },
    });
  });
});

// =============================================================
// metrics.uwRateLimit / uwRateLimitExhausted / gexbotRateLimit
// =============================================================

describe('metrics.uwRateLimit', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockCaptureMessage.mockClear();
  });

  it('counts one uw.rate_limited with the endpoint as its only attribute, and files nothing', () => {
    metrics.uwRateLimit('/stock/{id}/greek-flow');

    expect(mockMetrics.count).toHaveBeenCalledTimes(1);
    expect(mockMetrics.count).toHaveBeenCalledWith('uw.rate_limited', 1, {
      attributes: { endpoint: '/stock/{id}/greek-flow' },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});

describe('metrics.uwBudget', () => {
  beforeEach(() => {
    mockMetrics.gauge.mockClear();
  });

  it('gauges only the minute budget when the daily headers are absent', () => {
    metrics.uwBudget({
      minuteRemaining: 12,
      dailyLimit: null,
      dailyUsed: null,
    });

    expect(mockMetrics.gauge).toHaveBeenCalledTimes(1);
    expect(mockMetrics.gauge).toHaveBeenCalledWith(
      'uw.budget.minute_remaining',
      12,
    );
  });

  it('gauges only the daily limit when it is the only header', () => {
    metrics.uwBudget({
      minuteRemaining: null,
      dailyLimit: 20000,
      dailyUsed: null,
    });

    expect(mockMetrics.gauge).toHaveBeenCalledTimes(1);
    expect(mockMetrics.gauge).toHaveBeenCalledWith(
      'uw.budget.daily_limit',
      20000,
    );
  });

  it('gauges only the daily usage when it is the only header', () => {
    metrics.uwBudget({
      minuteRemaining: null,
      dailyLimit: null,
      dailyUsed: 5000,
    });

    expect(mockMetrics.gauge).toHaveBeenCalledTimes(1);
    expect(mockMetrics.gauge).toHaveBeenCalledWith(
      'uw.budget.daily_used',
      5000,
    );
  });

  it('gauges nothing when UW sent no budget header', () => {
    metrics.uwBudget({
      minuteRemaining: null,
      dailyLimit: null,
      dailyUsed: null,
    });

    expect(mockMetrics.gauge).not.toHaveBeenCalled();
  });

  it('adds the percent used once the daily limit and usage are both known', () => {
    metrics.uwBudget({
      minuteRemaining: 3,
      dailyLimit: 20000,
      dailyUsed: 5000,
    });

    expect(mockMetrics.gauge.mock.calls).toEqual([
      ['uw.budget.minute_remaining', 3],
      ['uw.budget.daily_limit', 20000],
      ['uw.budget.daily_used', 5000],
      ['uw.budget.daily_pct_used', 25],
    ]);
  });

  it('skips the percent (no NaN or Infinity gauge) when the daily limit is 0', () => {
    metrics.uwBudget({ minuteRemaining: null, dailyLimit: 0, dailyUsed: 5 });

    expect(mockMetrics.gauge.mock.calls).toEqual([
      ['uw.budget.daily_limit', 0],
      ['uw.budget.daily_used', 5],
    ]);
  });

  it('skips the percent when only one of the two daily figures is known', () => {
    metrics.uwBudget({
      minuteRemaining: null,
      dailyLimit: 20000,
      dailyUsed: null,
    });

    expect(mockMetrics.gauge).not.toHaveBeenCalledWith(
      'uw.budget.daily_pct_used',
      expect.anything(),
    );
  });
});

describe('metrics.uwMinuteCount', () => {
  beforeEach(() => {
    mockMetrics.distribution.mockClear();
  });

  it('records the count as a distribution', () => {
    metrics.uwMinuteCount(37);

    expect(mockMetrics.distribution).toHaveBeenCalledTimes(1);
    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'uw.rate_limit.minute_count',
      37,
    );
  });
});

describe('metrics.anthropicCache', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it.each([
    [true, 'true'],
    [false, 'false'],
  ])('counts a prompt-cache result of %s with the model', (hit, attr) => {
    metrics.anthropicCache('claude-opus', hit);

    expect(mockMetrics.count).toHaveBeenCalledTimes(1);
    expect(mockMetrics.count).toHaveBeenCalledWith(
      'anthropic.cache_result',
      1,
      {
        attributes: { model: 'claude-opus', hit: attr },
      },
    );
  });
});

describe('metrics.uwRateLimitExhausted', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockCaptureMessage.mockClear();
    for (const fn of Object.values(mockScope)) fn.mockClear();
  });

  it('files one warning: a message without the endpoint, one fingerprint, the endpoint in a tag', () => {
    metrics.uwRateLimitExhausted('/stock/{id}/greek-flow', '30');

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'UW 429: retries exhausted',
    );
    expect(mockScope.setLevel).toHaveBeenCalledWith('warning');
    expect(mockScope.setFingerprint).toHaveBeenCalledWith([
      'uw-rate-limit-exhausted',
    ]);
    expect(mockScope.setTag).toHaveBeenCalledWith(
      'uw.endpoint',
      '/stock/{id}/greek-flow',
    );
    expect(mockScope.setExtra).toHaveBeenCalledWith('retry_after_s', '30');
  });

  it('sends no retry_after_s when UW sent no Retry-After', () => {
    metrics.uwRateLimitExhausted('/market/{id}/etf-tide', null);

    expect(mockScope.setExtra).not.toHaveBeenCalled();
  });

  it('counts nothing itself: the 429s were counted as they came', () => {
    metrics.uwRateLimitExhausted('/market/{id}/etf-tide', null);

    expect(mockMetrics.count).not.toHaveBeenCalled();
  });
});

describe('metrics.gexbotRateLimit', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockCaptureMessage.mockClear();
  });

  it('counts one gexbot.rate_limited with the endpoint as its only attribute, and files nothing', () => {
    metrics.gexbotRateLimit('/{ticker}/orderflow/orderflow');

    expect(mockMetrics.count).toHaveBeenCalledTimes(1);
    expect(mockMetrics.count).toHaveBeenCalledWith('gexbot.rate_limited', 1, {
      attributes: { endpoint: '/{ticker}/orderflow/orderflow' },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});

// =============================================================
// metrics.cronDbTimeout
// =============================================================

describe('metrics.cronDbTimeout', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it('counts one cron.db_timeout with the job as its only attribute', () => {
    metrics.cronDbTimeout('detect-lottery-fires');

    expect(mockMetrics.count).toHaveBeenCalledTimes(1);
    expect(mockMetrics.count).toHaveBeenCalledWith('cron.db_timeout', 1, {
      attributes: { job: 'detect-lottery-fires' },
    });
  });

  // A Sentry metric monitor reads one named series. The job rides as an
  // attribute, so every cron lands in that one series and no name embeds it.
  it('uses the same metric name for every job and keeps the job name as given', () => {
    metrics.cronDbTimeout('evaluate-round-trip');
    metrics.cronDbTimeout('capture-flow-regime');

    expect(mockMetrics.count.mock.calls).toEqual([
      ['cron.db_timeout', 1, { attributes: { job: 'evaluate-round-trip' } }],
      ['cron.db_timeout', 1, { attributes: { job: 'capture-flow-regime' } }],
    ]);
  });
});

// =============================================================
// metrics.cronDeadlineBudget / metrics.cronDeadlineMissing
// =============================================================
//
// The cron wrappers record how long each production run had before the
// runtime's deadline. One name per metric for every cron, the job as an
// attribute (spec 2026-12-12-cron-monitor-trim, Phase 1b step 1).

describe('metrics.cronDeadlineBudget', () => {
  beforeEach(() => {
    mockMetrics.distribution.mockClear();
    mockMetrics.count.mockClear();
  });

  it('records one cron.deadline_budget_ms distribution with the job as its only attribute', () => {
    metrics.cronDeadlineBudget('evaluate-round-trip', 59_850);

    expect(mockMetrics.distribution).toHaveBeenCalledTimes(1);
    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'cron.deadline_budget_ms',
      59_850,
      { attributes: { job: 'evaluate-round-trip' } },
    );
    expect(mockMetrics.count).not.toHaveBeenCalled();
  });
});

describe('metrics.cronDeadlineMissing', () => {
  beforeEach(() => {
    mockMetrics.distribution.mockClear();
    mockMetrics.count.mockClear();
  });

  it('counts one cron.deadline_missing with the job as its only attribute', () => {
    metrics.cronDeadlineMissing('backup-tables');

    expect(mockMetrics.count).toHaveBeenCalledTimes(1);
    expect(mockMetrics.count).toHaveBeenCalledWith('cron.deadline_missing', 1, {
      attributes: { job: 'backup-tables' },
    });
    expect(mockMetrics.distribution).not.toHaveBeenCalled();
  });
});

// =============================================================
// metrics.cronStateFailed
// =============================================================
//
// A cron state write (start history, "still running" marker, failure streak)
// that gave up after its retries. One name for every cron, with the job and the
// operation as attributes (spec 2026-12-12-cron-monitor-trim, Phase 1c step 3).

describe('metrics.cronStateFailed', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockMetrics.distribution.mockClear();
  });

  it('counts one cron.state_failed with the job and the op as its only attributes', () => {
    metrics.cronStateFailed('fetch-spx-candles-1m', 'start');

    expect(mockMetrics.count).toHaveBeenCalledTimes(1);
    expect(mockMetrics.count).toHaveBeenCalledWith('cron.state_failed', 1, {
      attributes: { job: 'fetch-spx-candles-1m', op: 'start' },
    });
    expect(mockMetrics.distribution).not.toHaveBeenCalled();
  });

  it('uses the same metric name for every job and op, keeping each as given', () => {
    metrics.cronStateFailed('backup-tables', 'end-failed');
    metrics.cronStateFailed('cron-watchdog', 'count');

    expect(mockMetrics.count.mock.calls).toEqual([
      [
        'cron.state_failed',
        1,
        { attributes: { job: 'backup-tables', op: 'end-failed' } },
      ],
      [
        'cron.state_failed',
        1,
        { attributes: { job: 'cron-watchdog', op: 'count' } },
      ],
    ]);
  });
});

// =============================================================
// metrics.tokenRefresh
// =============================================================

describe('metrics.tokenRefresh', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it('tracks successful token refresh', () => {
    metrics.tokenRefresh(true);

    expect(mockMetrics.count).toHaveBeenCalledWith('schwab.token_refresh', 1, {
      attributes: { success: 'true' },
    });
  });

  it('tracks failed token refresh', () => {
    metrics.tokenRefresh(false);

    expect(mockMetrics.count).toHaveBeenCalledWith('schwab.token_refresh', 1, {
      attributes: { success: 'false' },
    });
  });
});

// =============================================================
// metrics.analyzeCall
// =============================================================

describe('metrics.analyzeCall', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
    mockMetrics.distribution.mockClear();
  });

  it('emits duration, request count, and image count', () => {
    metrics.analyzeCall({
      model: 'claude-sonnet-4-20250514',
      mode: 'entry',
      durationMs: 12345,
      imageCount: 3,
    });

    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'analyze.duration_ms',
      12345,
      { attributes: { model: 'claude-sonnet-4-20250514', mode: 'entry' } },
    );
    expect(mockMetrics.count).toHaveBeenCalledWith('analyze.request', 1, {
      attributes: { model: 'claude-sonnet-4-20250514', mode: 'entry' },
    });
    expect(mockMetrics.distribution).toHaveBeenCalledWith(
      'analyze.image_count',
      3,
      { attributes: { model: 'claude-sonnet-4-20250514', mode: 'entry' } },
    );
  });
});

// =============================================================
// metrics.dbSave
// =============================================================

describe('metrics.dbSave', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it('tracks successful DB save', () => {
    metrics.dbSave('market_snapshots', true);

    expect(mockMetrics.count).toHaveBeenCalledWith('db.save', 1, {
      attributes: { table: 'market_snapshots', success: 'true' },
    });
  });

  it('tracks failed DB save', () => {
    metrics.dbSave('analyses', false);

    expect(mockMetrics.count).toHaveBeenCalledWith('db.save', 1, {
      attributes: { table: 'analyses', success: 'false' },
    });
  });
});

// =============================================================
// metrics.cacheResult
// =============================================================

describe('metrics.cacheResult', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it('tracks cache hit', () => {
    metrics.cacheResult('/api/quotes', true);

    expect(mockMetrics.count).toHaveBeenCalledWith('cache.result', 1, {
      attributes: { route: '/api/quotes', hit: 'true' },
    });
  });

  it('tracks cache miss', () => {
    metrics.cacheResult('/api/analyze', false);

    expect(mockMetrics.count).toHaveBeenCalledWith('cache.result', 1, {
      attributes: { route: '/api/analyze', hit: 'false' },
    });
  });
});

// =============================================================
// metrics.increment
// =============================================================

describe('metrics.increment', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it('increments a named counter', () => {
    metrics.increment('custom.counter');

    expect(mockMetrics.count).toHaveBeenCalledWith('custom.counter', 1);
  });
});

// =============================================================
// metrics.secretMismatch
// =============================================================

describe('metrics.secretMismatch', () => {
  beforeEach(() => {
    mockMetrics.count.mockClear();
  });

  it.each(['cron', 'notify', 'analyze-plots'])(
    'counts a failed secret check on the %s surface',
    (surface) => {
      metrics.secretMismatch(surface);

      expect(mockMetrics.count).toHaveBeenCalledTimes(1);
      expect(mockMetrics.count).toHaveBeenCalledWith(
        'auth.secret_mismatch',
        1,
        {
          attributes: { surface },
        },
      );
    },
  );
});

// =============================================================
// beforeSend — UW 5xx fingerprint collapse + secret scrubbing
// =============================================================

describe('Sentry.init beforeSend', () => {
  const beforeSend = initOptions?.beforeSend;

  it('was configured on init', () => {
    expect(beforeSend).toBeDefined();
  });

  it('collapses UW 503 errors into a stable fingerprint', () => {
    const event = {
      exception: {
        values: [
          {
            value:
              'UW API 503: upstream connect error or disconnect/reset ' +
              'before headers. reset reason: connection termination',
          },
        ],
      },
    };
    const result = beforeSend!(event) as { fingerprint?: string[] };
    expect(result.fingerprint).toEqual(['uw-api-5xx', '503']);
  });

  it('uses status code as the fingerprint discriminator', () => {
    const event502 = {
      exception: { values: [{ value: 'UW API 502: bad gateway' }] },
    };
    const event503 = {
      exception: { values: [{ value: 'UW API 503: upstream reset' }] },
    };
    const event504 = {
      exception: { values: [{ value: 'UW API 504: gateway timeout' }] },
    };
    const r502 = beforeSend!(event502) as { fingerprint?: string[] };
    const r503 = beforeSend!(event503) as { fingerprint?: string[] };
    const r504 = beforeSend!(event504) as { fingerprint?: string[] };
    expect(r502.fingerprint).toEqual(['uw-api-5xx', '502']);
    expect(r503.fingerprint).toEqual(['uw-api-5xx', '503']);
    expect(r504.fingerprint).toEqual(['uw-api-5xx', '504']);
  });

  it.each([
    ['401', 'UW API 401: invalid api key'],
    ['404', 'UW API 404: no such ticker'],
  ])(
    'does not collapse a UW %s (semantic body differences)',
    (_status, message) => {
      const event = { exception: { values: [{ value: message }] } };
      const result = beforeSend!(event) as { fingerprint?: string[] };
      expect(result.fingerprint).toBeUndefined();
    },
  );

  it.each([
    [
      'concurrency',
      'the older concurrent body',
      'UW API 429: {"message":"Too many concurrent"}',
    ],
    [
      'concurrency',
      'the in-flight body on issues 7Y and G6',
      'UW API 429: {"error":"Too many requests in flight. Your account can have 3 API requests running at a time across all of its API tokens, and at least 3 were already running when this one arrived. This is a tempora',
    ],
    [
      'per-minute',
      'the per-minute body',
      'UW API 429: rate limit of 120 in 60 seconds',
    ],
    ['other', 'an empty body', 'UW API 429: '],
    ['other', 'a bare "Too Many Requests"', 'UW API 429: Too Many Requests'],
  ])(
    'pins a thrown UW 429 to ["uw-api-429", "%s"] (%s)',
    (kind, _label, message) => {
      // uwFetch's message carries the upstream body, which differs per limit
      // and per call; the default fingerprint opened one issue per cron
      // (SENTRY-EMERALD-DESERT-7Y had 117,559 events, and 7Y's siblings). One
      // fingerprint per sub-type keeps a new per-minute or daily 429 from
      // joining the ongoing concurrency issue and sending no new-issue alert.
      const event = { exception: { values: [{ value: message }] } };
      const result = beforeSend!(event) as { fingerprint?: string[] };
      expect(result.fingerprint).toEqual(['uw-api-429', kind]);
    },
  );

  it('leaves the exhausted-retries message event on its own fingerprint', () => {
    // metrics.uwRateLimitExhausted sets this fingerprint on a message event
    // (no exception), so the 429 rule above must not rewrite it.
    const event = {
      message: 'UW 429: retries exhausted',
      fingerprint: ['uw-rate-limit-exhausted'],
    };
    const result = beforeSend!(event) as { fingerprint?: string[] };
    expect(result.fingerprint).toEqual(['uw-rate-limit-exhausted']);
  });

  it('does not touch a 429 that is not a thrown UW API error', () => {
    // GEXBot's crons fingerprint their own 429s; only `UW API 429:` leads.
    const event = {
      exception: {
        values: [{ value: 'GEXBot 429 /SPX/orderflow/orderflow: {}' }],
      },
      fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-fast', 'http-429'],
    };
    const result = beforeSend!(event) as { fingerprint?: string[] };
    expect(result.fingerprint).toEqual([
      'gexbot-fetch-failure',
      'fetch-gexbot-fast',
      'http-429',
    ]);
  });

  it('does not collapse non-UW errors', () => {
    const event = {
      exception: { values: [{ value: 'Schwab API 503: Service Unavailable' }] },
    };
    const result = beforeSend!(event) as { fingerprint?: string[] };
    expect(result.fingerprint).toBeUndefined();
  });

  it('scrubs Authorization header from request context', () => {
    const event = {
      request: {
        headers: {
          authorization: 'Bearer SECRET_TOKEN_VALUE',
          'content-type': 'application/json',
        },
      },
    };
    const result = beforeSend!(event) as {
      request: { headers: Record<string, string> };
    };
    expect(result.request.headers.authorization).toBe('[Filtered]');
    expect(result.request.headers['content-type']).toBe('application/json');
  });

  it('handles events with no exception value gracefully', () => {
    const event = {};
    const result = beforeSend!(event) as { fingerprint?: string[] };
    expect(result.fingerprint).toBeUndefined();
  });

  it('does not throw when request.cookies is absent', () => {
    const event = { request: { headers: {} } };
    expect(() => beforeSend!(event)).not.toThrow();
  });

  it('scrubs credential headers and secret-named extra/tags, keeping the event', () => {
    const event = {
      request: {
        headers: {
          cookie: 'FAKE-COOKIE-HEADER',
          'x-api-key': 'FAKE-API-KEY',
          'x-cron-secret': 'FAKE-CRON-SECRET',
          accept: 'application/json',
        },
      },
      extra: { api_key: 'FAKE-EXTRA-KEY', note: 'visible' },
      tags: { endpoint: '/api/thing', auth_token: 'FAKE-TAG-TOKEN' },
    };
    const result = beforeSend!(event) as typeof event;
    expect(result.request.headers.cookie).toBe('[Filtered]');
    expect(result.request.headers['x-api-key']).toBe('[Filtered]');
    expect(result.request.headers['x-cron-secret']).toBe('[Filtered]');
    expect(result.request.headers.accept).toBe('application/json');
    expect(result.extra.api_key).toBe('[Filtered]');
    expect(result.extra.note).toBe('visible');
    expect(result.tags.auth_token).toBe('[Filtered]');
    expect(result.tags.endpoint).toBe('/api/thing');
  });
});

// =============================================================
// beforeSendTransaction / beforeSendSpan — same scrub as errors
// =============================================================

describe('Sentry.init beforeSendTransaction and beforeSendSpan', () => {
  const beforeSendTransaction = initOptions?.beforeSendTransaction;
  const beforeSendSpan = initOptions?.beforeSendSpan;

  // Obviously fake values. Keys follow the shapes the SDK emits: header
  // names with `-` or `_`, plus one attribute per cookie name. The
  // `Proxy-Authorization` / `X_Internal_Notify_Secret` keys are mixed case to
  // pin the `i` flag.
  const CREDENTIAL_ATTRIBUTES: Obj = {
    'http.request.header.cookie': 'FAKE-COOKIE-HEADER',
    'http.request.header.cookie.some_cookie': 'FAKE-COOKIE-VALUE-ONE',
    'http.request.header.cookie.other_cookie': 'FAKE-COOKIE-VALUE-TWO',
    'http.request.header.authorization': 'Bearer FAKE-BEARER-VALUE',
    'http.request.header.proxy-authorization': 'FAKE-PROXY-HYPHEN',
    'http.request.header.proxy_authorization': 'FAKE-PROXY-UNDERSCORE',
    'http.request.header.Proxy-Authorization': 'FAKE-PROXY-MIXED-CASE',
    // Any `*-authorization` header, not only the two standard ones.
    'http.request.header.x-forwarded-authorization': 'FAKE-FORWARDED-HYPHEN',
    'http.request.header.x_original_authorization': 'FAKE-ORIGINAL-UNDERSCORE',
    'http.request.header.X_Original_Authorization': 'FAKE-ORIGINAL-MIXED-CASE',
    'http.request.header.authorization_scheme': 'FAKE-SCHEME-UNDERSCORE',
    'http.request.header.x-api-key': 'FAKE-API-KEY-HYPHEN',
    'http.request.header.x_api_key': 'FAKE-API-KEY-UNDERSCORE',
    'http.request.header.x-apikey': 'FAKE-APIKEY-JOINED',
    'http.request.header.x-cron-secret': 'FAKE-CRON-HYPHEN',
    'http.request.header.x_cron_secret': 'FAKE-CRON-UNDERSCORE',
    'http.request.header.x-internal-notify-secret': 'FAKE-NOTIFY-HYPHEN',
    'http.request.header.x_internal_notify_secret': 'FAKE-NOTIFY-UNDERSCORE',
    'http.request.header.X_Internal_Notify_Secret': 'FAKE-NOTIFY-MIXED-CASE',
    'http.request.header.x-csrf-token': 'FAKE-TOKEN-HYPHEN',
    'http.request.header.x_csrf_token': 'FAKE-TOKEN-UNDERSCORE',
    'http.request.header.x-vercel-protection-bypass': 'FAKE-BYPASS-HYPHEN',
    'http.request.header.x_vercel_protection_bypass': 'FAKE-BYPASS-UNDERSCORE',
    'http.request.header.X_Vercel_Protection_Bypass': 'FAKE-BYPASS-MIXED-CASE',
    'http.request.header.x-session-id': 'FAKE-SESSION-HYPHEN',
    'http.request.header.x_password': 'FAKE-PASSWORD-UNDERSCORE',
    'http.request.header.x_jwt_assertion': 'FAKE-JWT-UNDERSCORE',
    'http.request.header.x-hub-signature-256': 'FAKE-SIGNATURE-HYPHEN',
    // `auth` and `key` as a whole word, at the start, middle or end.
    'http.request.header.x-takeit-auth': 'FAKE-AUTH-HYPHEN',
    'http.request.header.x_takeit_auth': 'FAKE-AUTH-UNDERSCORE',
    'http.request.header.X_TakeIt_Auth': 'FAKE-AUTH-MIXED-CASE',
    'http.request.header.x_auth_key': 'FAKE-AUTH-KEY-UNDERSCORE',
    'http.request.header.x-key': 'FAKE-KEY-HYPHEN',
    'http.request.header.x_key': 'FAKE-KEY-UNDERSCORE',
    // The credential word matches anywhere in the header name, so a longer
    // name that merely contains one is filtered too (over-matching is the
    // safe side).
    'http.request.header.x-api-key-version': 'FAKE-API-KEY-VERSION',
    'http.response.header.access-control-allow-credentials': 'true',
    'http.response.header.set-cookie': 'FAKE-SET-COOKIE-HYPHEN',
    'http.response.header.set_cookie': [
      'FAKE-SET-COOKIE-A',
      'FAKE-SET-COOKIE-B',
    ],
    'http.response.header.set_cookie.some_cookie': 'FAKE-SET-COOKIE-VALUE',
    'http.response.header.authorization': 'FAKE-RESPONSE-AUTHORIZATION',
    'http.response.header.x-refresh-token': 'FAKE-RESPONSE-TOKEN',
    // The request body the SDK copies onto the root span.
    'http.request.body.data': '{"key":"FAKE-BODY-VALUE"}',
  };
  // Look-alikes the pattern must leave alone: a name that only starts like a
  // credential header, and credential words outside the header namespace.
  const HARMLESS_ATTRIBUTES: Obj = {
    'sentry.op': 'http.server',
    'http.request.method': 'GET',
    'http.response.status_code': 200,
    'http.request.header.accept': '*/*',
    'http.request.header.content_type': 'application/json',
    'http.request.header.user_agent': 'fake-agent/1.0',
    'http.response.header.cache_control': 'no-store',
    'http.request.header.cookie_policy': 'strict',
    'http.request.header.cookie-policy': 'strict',
    'http.response.header.www_authenticate': 'Bearer realm="api"',
    'http.response.header.proxy_authenticate': 'Basic realm="proxy"',
    'http.response.header.authentication_info': 'nextnonce="fake"',
    'http.request.header.x_author': 'fake-author',
    'http.request.header.x_monkey': 'fake-monkey',
    'http.request.header.x_keyword': 'fake-keyword',
    'http.request.token_count': 3,
    'app.secret_santa_group': 'blue',
    'http.request.body.size': 26,
    'url.full': 'https://example.test/api/thing',
  };

  function buildTransaction(): Obj {
    return {
      type: 'transaction',
      transaction: 'GET /api/thing',
      request: {
        url: 'https://example.test/api/thing',
        headers: {
          cookie: 'some-cookie=FAKE-COOKIE-VALUE-ONE',
          authorization: 'Bearer FAKE-BEARER-VALUE',
          'x-api-key': 'FAKE-API-KEY',
          'x-cron-secret': 'FAKE-CRON-SECRET',
          accept: '*/*',
          'content-type': 'application/json',
        },
        cookies: {
          'sc-owner': 'FAKE-OWNER-COOKIE',
          'sc-guest': 'FAKE-GUEST-COOKIE',
          theme: 'dark',
        },
      },
      contexts: {
        trace: {
          op: 'http.server',
          data: { ...CREDENTIAL_ATTRIBUTES, ...HARMLESS_ATTRIBUTES },
        },
      },
      spans: [
        {
          description: 'child work',
          data: { ...CREDENTIAL_ATTRIBUTES, ...HARMLESS_ATTRIBUTES },
        },
        { description: 'no attributes' },
      ],
    };
  }

  type Built = {
    request: { headers: Obj; cookies: Obj };
    contexts: { trace: { data: Obj } };
    spans: { data?: Obj; description: string }[];
  };

  it('configures both hooks on init', () => {
    expect(beforeSendTransaction).toBeTypeOf('function');
    expect(beforeSendSpan).toBeTypeOf('function');
  });

  describe('beforeSendTransaction', () => {
    it('scrubs credential headers and parsed cookies from the request', () => {
      const result = beforeSendTransaction!(
        buildTransaction(),
      ) as never as Built;
      expect(result.request.headers.cookie).toBe('[Filtered]');
      expect(result.request.headers.authorization).toBe('[Filtered]');
      expect(result.request.headers['x-api-key']).toBe('[Filtered]');
      expect(result.request.headers['x-cron-secret']).toBe('[Filtered]');
      expect(result.request.cookies['sc-owner']).toBe('[Filtered]');
      expect(result.request.cookies['sc-guest']).toBe('[Filtered]');
    });

    it('leaves non-credential request headers untouched', () => {
      const result = beforeSendTransaction!(
        buildTransaction(),
      ) as never as Built;
      expect(result.request.headers.accept).toBe('*/*');
      expect(result.request.headers['content-type']).toBe('application/json');
    });

    it.each(Object.keys(CREDENTIAL_ATTRIBUTES))(
      'filters %s on the root span and on child spans',
      (key) => {
        const result = beforeSendTransaction!(
          buildTransaction(),
        ) as never as Built;
        expect(result.contexts.trace.data[key]).toBe('[Filtered]');
        expect(result.spans[0]?.data?.[key]).toBe('[Filtered]');
      },
    );

    it('leaves unrelated span attributes untouched', () => {
      const result = beforeSendTransaction!(
        buildTransaction(),
      ) as never as Built;
      for (const [key, value] of Object.entries(HARMLESS_ATTRIBUTES)) {
        expect(result.contexts.trace.data[key]).toEqual(value);
        expect(result.spans[0]?.data?.[key]).toEqual(value);
      }
    });

    it('returns the same event instead of dropping it', () => {
      const event = buildTransaction();
      const result = beforeSendTransaction!(event);
      expect(result).toBe(event);
      expect(result).toMatchObject({
        type: 'transaction',
        transaction: 'GET /api/thing',
      });
      expect((result as never as Built).spans).toHaveLength(2);
    });

    it('scrubs secret-named extra and tags like an error event', () => {
      const event = {
        ...buildTransaction(),
        extra: { api_key: 'FAKE-EXTRA-KEY', note: 'visible' },
        tags: { endpoint: '/api/thing', auth_token: 'FAKE-TAG-TOKEN' },
      };
      const result = beforeSendTransaction!(event) as never as {
        extra: Obj;
        tags: Obj;
      };
      expect(result.extra.api_key).toBe('[Filtered]');
      expect(result.extra.note).toBe('visible');
      expect(result.tags.auth_token).toBe('[Filtered]');
      expect(result.tags.endpoint).toBe('/api/thing');
    });

    it('does not add an error fingerprint', () => {
      const result = beforeSendTransaction!(buildTransaction());
      expect(result).not.toHaveProperty('fingerprint');
    });

    it.each([
      ['an empty event', {}],
      ['no request or contexts', { type: 'transaction', spans: [] }],
      ['empty contexts', { contexts: {} }],
      ['a trace context without data', { contexts: { trace: {} } }],
      ['spans without data', { spans: [{}, { data: undefined }] }],
      ['a null span entry', { spans: [null] }],
      ['spans as an object', { spans: {} }],
      ['spans as null', { spans: null }],
      ['spans as a string', { spans: 'not-a-list' }],
      ['string cookies', { request: { cookies: 'a=b' } }],
      ['array cookies', { request: { cookies: ['a=b'] } }],
      ['null headers', { request: { headers: null } }],
    ])('does not throw on %s', (_label, event) => {
      expect(() => beforeSendTransaction!(event as Obj)).not.toThrow();
    });
  });

  describe('beforeSendSpan', () => {
    it.each(Object.keys(CREDENTIAL_ATTRIBUTES))('filters %s', (key) => {
      const span = {
        span_id: 'abc',
        data: { ...CREDENTIAL_ATTRIBUTES, ...HARMLESS_ATTRIBUTES },
      };
      const result = beforeSendSpan!(span) as never as { data: Obj };
      expect(result.data[key]).toBe('[Filtered]');
    });

    it('leaves unrelated attributes untouched and returns the span', () => {
      const span = {
        span_id: 'abc',
        data: { ...CREDENTIAL_ATTRIBUTES, ...HARMLESS_ATTRIBUTES },
      };
      const result = beforeSendSpan!(span) as never as { data: Obj };
      expect(result).toBe(span);
      for (const [key, value] of Object.entries(HARMLESS_ATTRIBUTES)) {
        expect(result.data[key]).toEqual(value);
      }
    });

    it('does not throw on a span with no data', () => {
      expect(() => beforeSendSpan!({ span_id: 'abc' })).not.toThrow();
      expect(() =>
        beforeSendSpan!({ span_id: 'abc', data: null }),
      ).not.toThrow();
    });
  });

  // The EDGAR client sends `SEC_USER_AGENT` (a name and an email, as SEC
  // requires) as its User-Agent. The SDK copies an outgoing request's
  // User-Agent onto the client span as `user_agent.original`, with no
  // `sendDefaultPii` gate, so the span scrub has to drop it.
  describe('the outgoing User-Agent', () => {
    // Fake on purpose: the real value is never typed into a test.
    const FAKE_AGENT = 'Fake Person fake.person@example.invalid';

    // Both outgoing client paths write the key: undici (global `fetch`) with
    // the new url and method attribute names, `node:http` with the old ones.
    const CLIENT_SPANS: [string, Obj][] = [
      [
        'a fetch span',
        {
          'sentry.op': 'http.client',
          'http.request.method': 'GET',
          'url.full': 'https://data.sec.gov/submissions/CIK0000000001.json',
          'server.address': 'data.sec.gov',
          'http.response.status_code': 200,
          'user_agent.original': FAKE_AGENT,
        },
      ],
      [
        'a node:http span',
        {
          'sentry.op': 'http.client',
          'http.method': 'GET',
          'http.url': 'https://data.sec.gov/submissions/CIK0000000001.json',
          'http.target': '/submissions/CIK0000000001.json',
          'http.status_code': 200,
          'user_agent.original': FAKE_AGENT,
        },
      ],
    ];

    /** `data` without the User-Agent: what must come out. */
    const withoutAgent = (data: Obj): Obj =>
      Object.fromEntries(
        Object.entries(data).filter(([key]) => key !== 'user_agent.original'),
      );

    // `toHaveProperty('user_agent.original')` reads a dotted path, so it
    // would pass on any object. Compare the key list instead.
    const hasAgentKey = (data: Obj): boolean =>
      Object.keys(data).includes('user_agent.original');

    it.each(CLIENT_SPANS)(
      'is dropped from %s in beforeSendSpan, and the rest of the span is kept',
      (_label, data) => {
        const result = beforeSendSpan!({
          span_id: 'abc',
          data: { ...data },
        }) as never as { data: Obj };

        expect(hasAgentKey(result.data)).toBe(false);
        expect(result.data).toEqual(withoutAgent(data));
        expect(JSON.stringify(result)).not.toContain(FAKE_AGENT);
      },
    );

    it.each(CLIENT_SPANS)(
      'is dropped from %s inside a transaction, and from its trace context',
      (_label, data) => {
        const event = {
          type: 'transaction',
          transaction: 'GET /api/stocks',
          contexts: {
            trace: { op: 'http.client', data: { ...data } },
          },
          spans: [
            { description: 'GET data.sec.gov', data: { ...data } },
            { description: 'no attributes' },
          ],
        };

        const result = beforeSendTransaction!(event) as never as Built;

        expect(hasAgentKey(result.contexts.trace.data)).toBe(false);
        expect(result.contexts.trace.data).toEqual(withoutAgent(data));
        expect(hasAgentKey(result.spans[0]?.data ?? {})).toBe(false);
        expect(result.spans[0]?.data).toEqual(withoutAgent(data));
        expect(JSON.stringify(result)).not.toContain(FAKE_AGENT);
      },
    );

    it('is dropped from a span that also holds credential attributes', () => {
      const result = beforeSendSpan!({
        data: {
          'user_agent.original': FAKE_AGENT,
          'http.request.header.authorization': 'FAKE-BEARER-VALUE',
          'url.full': 'https://example.test/api/thing',
        },
      }) as never as { data: Obj };

      expect(result.data).toEqual({
        'http.request.header.authorization': '[Filtered]',
        'url.full': 'https://example.test/api/thing',
      });
    });
  });
});

// =============================================================
// request.headers / cookies / data / url on every event type
// =============================================================

describe.each([
  ['beforeSend', initOptions?.beforeSend],
  ['beforeSendTransaction', initOptions?.beforeSendTransaction],
])('%s request scrub', (_hookName, hook) => {
  /** Run an event that carries only `request`; return the scrubbed request. */
  const scrub = (request: Obj): Obj =>
    (hook!({ request }) as Obj).request as Obj;

  // Only `cookie` and `set-cookie` match by exact name. Any other name is
  // filtered when it contains a credential word anywhere (authorization, api
  // key, secret, token, bypass, session, password, jwt, bearer, credential,
  // signature) or `auth` / `key` as a whole word.
  it.each([
    'authorization',
    'Proxy-Authorization',
    'cookie',
    'Set-Cookie',
    // Any `*-authorization` header carries an Authorization value.
    'x-forwarded-authorization',
    'X-Original-Authorization',
    'x_original_authorization',
    'authorization-scheme',
    'authorization_scheme',
    'x-api-key',
    'X-API-KEY',
    'x_api_key',
    'x-apikey',
    'x-goog-api-key',
    'x-cron-secret',
    'x-internal-notify-secret',
    'x-csrf-token',
    // Words that match anywhere in the name.
    'x-vercel-protection-bypass',
    'X-Vercel-Protection-Bypass',
    'x-session-id',
    'x-password',
    'x-passwd',
    'x-jwt-assertion',
    'x-forwarded-bearer',
    'x-user-credentials',
    'x-hub-signature-256',
    // `auth` and `key` as a whole word, at the start, middle or end.
    'auth',
    'x-takeit-auth',
    'X-TakeIt-Auth',
    'x_takeit_auth',
    'x-auth-key',
    'x-auth',
    'key',
    'x-key',
    'x-cache-key',
    // A longer name that contains a credential word is filtered too, even
    // when its value is harmless: over-matching is the safe side.
    'x-api-key-version',
    'x-token-scope',
    'access-control-allow-credentials',
  ])('filters the %s request header', (name) => {
    const headers = scrub({
      headers: { [name]: 'FAKE-HEADER-VALUE', accept: '*/*' },
    }).headers as Obj;
    expect(headers[name]).toBe('[Filtered]');
    expect(headers.accept).toBe('*/*');
  });

  it.each([
    'accept',
    'content-type',
    'user-agent',
    'x-forwarded-for',
    'x-request-id',
    'sec-fetch-site',
    // Start like a credential header but are not one: `cookie` is matched by
    // exact name only, `auth` / `key` only as whole words, and the
    // authentication challenge headers carry no secret.
    'cookie-policy',
    'www-authenticate',
    'proxy-authenticate',
    'authentication-info',
    'x-author',
    'x-monkey',
    'x-keyword',
    'x-keys',
  ])('keeps the %s request header', (name) => {
    const headers = scrub({ headers: { [name]: 'harmless-value' } })
      .headers as Obj;
    expect(headers[name]).toBe('harmless-value');
  });

  it('filters the value of every cookie, whatever its name', () => {
    const cookies = scrub({
      cookies: {
        'sc-owner': 'FAKE-OWNER-COOKIE',
        'sc-guest': 'FAKE-GUEST-COOKIE',
        theme: 'dark',
        'a-cookie-added-next-year': 'FAKE-NEW-COOKIE',
      },
    }).cookies;
    expect(cookies).toEqual({
      'sc-owner': '[Filtered]',
      'sc-guest': '[Filtered]',
      theme: '[Filtered]',
      'a-cookie-added-next-year': '[Filtered]',
    });
  });

  it.each([
    ['a string', '{"key":"FAKE-BODY-VALUE"}'],
    ['an object', { key: 'FAKE-BODY-VALUE' }],
    ['a list', ['FAKE-BODY-VALUE']],
  ])('filters a request body given as %s', (_label, data) => {
    expect(scrub({ data }).data).toBe('[Filtered]');
  });

  it('does not add a body to a request that has none', () => {
    expect(scrub({ headers: {} }).data).toBeUndefined();
  });

  it('redacts secret query values in request.url, keeping the rest', () => {
    expect(
      scrub({
        url: 'https://example.test/api/thing?token=FAKE-URL-TOKEN&date=2026-01-01',
      }).url,
    ).toBe('https://example.test/api/thing?token=[Filtered]&date=2026-01-01');
  });

  it('leaves a request.url without a query alone', () => {
    expect(scrub({ url: 'https://example.test/api/thing' }).url).toBe(
      'https://example.test/api/thing',
    );
  });

  it('redacts the OAuth callback parameters in request.url', () => {
    expect(
      scrub({
        url: 'https://example.test/api/auth/callback?code=FAKE-CODE&session=FAKE-SESSION&state=FAKE-STATE&date=2026-01-01',
      }).url,
    ).toBe(
      'https://example.test/api/auth/callback?code=[Filtered]&session=[Filtered]&state=[Filtered]&date=2026-01-01',
    );
  });

  it('redacts the account identifier path segment in request.url', () => {
    expect(
      scrub({
        url: 'https://example.test/trader/v1/accounts/FAKE-ACCOUNT-HASH/orders?status=OPEN',
      }).url,
    ).toBe(
      'https://example.test/trader/v1/accounts/[Filtered]/orders?status=OPEN',
    );
  });

  // The referer is a URL the client sent, so it gets the same query and path
  // redaction as the request URL. Header names compare case-insensitively.
  it.each(['referer', 'Referer'])(
    'redacts the query and account path in the %s request header',
    (name) => {
      const headers = scrub({
        headers: {
          [name]:
            'https://example.test/accounts/FAKE-ACCOUNT-HASH?token=FAKE-REFERER-TOKEN&view=compact',
        },
      }).headers as Obj;
      expect(headers[name]).toBe(
        'https://example.test/accounts/[Filtered]?token=[Filtered]&view=compact',
      );
    },
  );

  it('keeps a referer without a secret as it is, and survives a non-string one', () => {
    const plain = 'https://example.test/page?view=compact';
    expect(scrub({ headers: { referer: plain } }).headers).toEqual({
      referer: plain,
    });
    expect(() =>
      scrub({ headers: { referer: ['a', 'b'], other: 1 } }),
    ).not.toThrow();
  });

  it.each([
    [
      'a string',
      'token=FAKE-QS-TOKEN&date=2026-01-01',
      'token=[Filtered]&date=2026-01-01',
    ],
    [
      'an object',
      { token: 'FAKE-QS-TOKEN', date: '2026-01-01' },
      { token: '[Filtered]', date: '2026-01-01' },
    ],
    [
      'a list of pairs',
      [
        ['token', 'FAKE-QS-TOKEN'],
        ['date', '2026-01-01'],
      ],
      [
        ['token', '[Filtered]'],
        ['date', '2026-01-01'],
      ],
    ],
  ])(
    'redacts secret query values in request.query_string given as %s',
    (_label, query_string, expected) => {
      expect(scrub({ query_string }).query_string).toEqual(expected);
    },
  );

  it('does not throw on a malformed query_string', () => {
    expect(() => scrub({ query_string: 42 })).not.toThrow();
    expect(() =>
      scrub({ query_string: [null, 'x', ['only-a-name']] }),
    ).not.toThrow();
    // A pair whose name is not a string, including one with no prototype
    // (String() on it throws).
    expect(() =>
      scrub({ query_string: [[Object.create(null), 'x']] }),
    ).not.toThrow();
    expect(() => scrub({ query_string: [[1, 'x']] })).not.toThrow();
  });
});

// =============================================================
// Query-string secrets in URL-shaped span attributes and breadcrumbs
// =============================================================

describe('query-string secret redaction', () => {
  const beforeSendTransaction = initOptions?.beforeSendTransaction;
  const beforeSendSpan = initOptions?.beforeSendSpan;
  const beforeBreadcrumb = initOptions?.beforeBreadcrumb;

  const FAKE = 'FAKE-QUERY-SECRET';
  const FULL_URL = `https://upstream.example.test/v1/data?api_key=${FAKE}&from=2026-01-01&token=${FAKE}#top`;
  const FULL_URL_REDACTED =
    'https://upstream.example.test/v1/data?api_key=[Filtered]&from=2026-01-01&token=[Filtered]#top';

  // [attribute, value the SDK would record, value after the scrub]. `url.query`
  // is a bare query; `http.query` keeps its leading `?`.
  const FIELDS: [string, string, string][] = [
    ['url.full', FULL_URL, FULL_URL_REDACTED],
    ['http.url', FULL_URL, FULL_URL_REDACTED],
    [
      'http.target',
      `/v1/data?token=${FAKE}&limit=5`,
      '/v1/data?token=[Filtered]&limit=5',
    ],
    [
      'url.query',
      `api_key=${FAKE}&from=2026-01-01`,
      'api_key=[Filtered]&from=2026-01-01',
    ],
    [
      'http.query',
      `?api_key=${FAKE}&from=2026-01-01`,
      '?api_key=[Filtered]&from=2026-01-01',
    ],
  ];

  describe('on spans', () => {
    it.each(FIELDS)(
      'redacts %s in beforeSendSpan',
      (field, input, expected) => {
        const result = beforeSendSpan!({ data: { [field]: input } }) as {
          data: Obj;
        };
        expect(result.data[field]).toBe(expected);
      },
    );

    it.each(FIELDS)(
      'redacts %s on the root span and child spans of a transaction',
      (field, input, expected) => {
        const result = beforeSendTransaction!({
          contexts: { trace: { data: { [field]: input } } },
          spans: [{ data: { [field]: input } }],
        }) as {
          contexts: { trace: { data: Obj } };
          spans: { data: Obj }[];
        };
        expect(result.contexts.trace.data[field]).toBe(expected);
        expect(result.spans[0]?.data[field]).toBe(expected);
      },
    );

    it('redacts every occurrence of a repeated parameter', () => {
      const result = beforeSendSpan!({
        data: { 'url.query': `token=${FAKE}-A&from=1&token=${FAKE}-B` },
      }) as { data: Obj };
      expect(result.data['url.query']).toBe(
        'token=[Filtered]&from=1&token=[Filtered]',
      );
    });

    it('leaves a value that is already filtered as it is', () => {
      const result = beforeSendSpan!({
        data: { 'url.query': 'token=[Filtered]&from=1' },
      }) as { data: Obj };
      expect(result.data['url.query']).toBe('token=[Filtered]&from=1');
    });

    it.each([
      ['url.full', 'https://example.test/api/thing'],
      ['url.full', 'https://example.test/api/thing?date=2026-01-01&limit=5'],
      ['url.full', 'https://example.test/path/token=abc'],
      ['http.target', '/api/thing'],
      ['url.query', 'date=2026-01-01'],
      ['url.query', 'token'],
      ['http.query', ''],
      ['url.full', 42],
      ['url.query', null],
    ])('leaves %s = %j alone', (field, value) => {
      const result = beforeSendSpan!({ data: { [field]: value } }) as {
        data: Obj;
      };
      expect(result.data[field]).toBe(value);
    });

    // `key` alone is a credential name only as a whole word (`key`,
    // `access_key`, `accessKey`), so look-alikes such as `monkey` stay.
    it.each([
      'token',
      'Token',
      'api_key',
      'api-key',
      'apikey',
      'apiKey',
      'API_KEY',
      'secret',
      'client_secret',
      'password',
      'key',
      'access_key',
      'accessKey',
      'x-key',
      'api%5Fkey',
      // Credential words that match anywhere in the name, like the header
      // words: a bypass token and a pre-signed URL's signature and credential.
      'x-vercel-protection-bypass',
      'bypass',
      'X-Amz-Signature',
      'signature',
      'X-Amz-Credential',
      'credential',
      'jwt',
      'bearer',
      // The OAuth callback parameters, by exact name in any case.
      'code',
      'state',
      'session',
      'Code',
      'STATE',
      // A malformed escape cannot be decoded; the raw name is tested instead.
      'bad%ZZ_token',
    ])('redacts the value of the %s parameter', (name) => {
      const result = beforeSendSpan!({
        data: { 'url.query': `${name}=${FAKE}&from=2026-01-01` },
      }) as { data: Obj };
      expect(result.data['url.query']).toBe(
        `${name}=[Filtered]&from=2026-01-01`,
      );
    });

    it.each([
      'from',
      'limit',
      'date',
      'ticker',
      'monkey',
      'keyword',
      'keys',
      // `code`, `state` and `session` match only as the whole name.
      'statement',
      'postcode',
      'codec',
      'sessions',
      // The rest of a pre-signed URL stays readable.
      'X-Amz-Algorithm',
      'X-Amz-Date',
      'X-Amz-Expires',
      'X-Amz-SignedHeaders',
      'to%ZZken',
    ])('keeps the value of the %s parameter', (name) => {
      const result = beforeSendSpan!({
        data: { 'url.query': `${name}=harmless&limit=5` },
      }) as { data: Obj };
      expect(result.data['url.query']).toBe(`${name}=harmless&limit=5`);
    });
  });

  describe('beforeBreadcrumb', () => {
    it('is configured on init', () => {
      expect(beforeBreadcrumb).toBeTypeOf('function');
    });

    it('redacts the query in data.url and data["http.query"], keeping the rest', () => {
      const breadcrumb = {
        category: 'http',
        type: 'http',
        level: 'info',
        data: {
          url: FULL_URL,
          'http.method': 'GET',
          'http.query': `?api_key=${FAKE}&from=2026-01-01&token=${FAKE}`,
          status_code: 200,
        },
      };
      const result = beforeBreadcrumb!(breadcrumb);
      // Returned, not dropped.
      expect(result).toBe(breadcrumb);
      expect(result).toMatchObject({
        category: 'http',
        data: {
          url: FULL_URL_REDACTED,
          'http.method': 'GET',
          'http.query': '?api_key=[Filtered]&from=2026-01-01&token=[Filtered]',
          status_code: 200,
        },
      });
    });

    it.each([
      ['no data', { category: 'console', message: 'hello' }],
      ['null data', { category: 'http', data: null }],
      ['non-string url and query', { data: { url: 5, 'http.query': {} } }],
      ['array data', { data: ['a=b'] }],
    ])('returns a breadcrumb with %s untouched', (_label, breadcrumb) => {
      const before = structuredClone(breadcrumb);
      expect(beforeBreadcrumb!(breadcrumb)).toEqual(before);
    });
  });

  // The path segment after `/accounts/` is an account identifier. The SDK
  // records the path in url.full / http.url / http.target / url.path, in the
  // sanitized `url`, in the span description (`GET <url>`) and, for a
  // breadcrumb, in data.url.
  describe('account identifier path segment', () => {
    const HASH = 'FAKE-ACCOUNT-HASH';
    const ACCOUNT_URL = `https://upstream.example.test/trader/v1/accounts/${HASH}/orders?status=OPEN#top`;
    const ACCOUNT_URL_REDACTED =
      'https://upstream.example.test/trader/v1/accounts/[Filtered]/orders?status=OPEN#top';
    const ACCOUNT_PATH = `/trader/v1/accounts/${HASH}/orders`;
    const ACCOUNT_PATH_REDACTED = '/trader/v1/accounts/[Filtered]/orders';

    const ACCOUNT_FIELDS: [string, string, string][] = [
      ['url.full', ACCOUNT_URL, ACCOUNT_URL_REDACTED],
      ['http.url', ACCOUNT_URL, ACCOUNT_URL_REDACTED],
      ['url', ACCOUNT_URL, ACCOUNT_URL_REDACTED],
      [
        'http.target',
        `${ACCOUNT_PATH}?status=OPEN`,
        `${ACCOUNT_PATH_REDACTED}?status=OPEN`,
      ],
      ['url.path', ACCOUNT_PATH, ACCOUNT_PATH_REDACTED],
    ];

    it.each(ACCOUNT_FIELDS)(
      'redacts the segment in %s on a span',
      (field, input, expected) => {
        const result = beforeSendSpan!({ data: { [field]: input } }) as {
          data: Obj;
        };
        expect(result.data[field]).toBe(expected);
      },
    );

    it.each(ACCOUNT_FIELDS)(
      'redacts the segment in %s on the root span and child spans of a transaction',
      (field, input, expected) => {
        const result = beforeSendTransaction!({
          contexts: { trace: { data: { [field]: input } } },
          spans: [{ data: { [field]: input } }],
        }) as {
          contexts: { trace: { data: Obj } };
          spans: { data: Obj }[];
        };
        expect(result.contexts.trace.data[field]).toBe(expected);
        expect(result.spans[0]?.data[field]).toBe(expected);
      },
    );

    it('redacts the segment in the span description, keeping the rest', () => {
      const span = beforeSendSpan!({
        description: `GET https://upstream.example.test${ACCOUNT_PATH}`,
        data: {},
      });
      expect(span.description).toBe(
        'GET https://upstream.example.test/trader/v1/accounts/[Filtered]/orders',
      );
      const result = beforeSendTransaction!({
        contexts: {
          trace: { description: `GET /trader/v1/accounts/${HASH}`, data: {} },
        },
        spans: [{ description: `GET /trader/v1/accounts/${HASH}/orders` }],
      }) as {
        contexts: { trace: { description: string } };
        spans: { description: string }[];
      };
      expect(result.contexts.trace.description).toBe(
        'GET /trader/v1/accounts/[Filtered]',
      );
      expect(result.spans[0]?.description).toBe(
        'GET /trader/v1/accounts/[Filtered]/orders',
      );
    });

    it('redacts the segment in a breadcrumb data.url', () => {
      const breadcrumb = {
        category: 'http',
        data: { url: ACCOUNT_URL, 'http.method': 'GET' },
      };
      expect(beforeBreadcrumb!(breadcrumb)).toMatchObject({
        data: { url: ACCOUNT_URL_REDACTED, 'http.method': 'GET' },
      });
    });

    it('redacts every segment that follows /accounts/, the literal list segment included', () => {
      const span = beforeSendSpan!({
        data: {
          'url.path': '/trader/v1/accounts/accountNumbers',
          'url.full': `https://x.test/accounts/${HASH}/a/accounts/${HASH}-2/b`,
        },
      }) as { data: Obj };
      expect(span.data['url.path']).toBe('/trader/v1/accounts/[Filtered]');
      expect(span.data['url.full']).toBe(
        'https://x.test/accounts/[Filtered]/a/accounts/[Filtered]/b',
      );
    });

    it.each([
      'https://x.test/trader/v1/accounts',
      'https://x.test/trader/v1/accounts/',
      'https://x.test/trader/v1/my-accounts/abc',
      'https://x.test/trader/v1/accountsettings/abc',
      'https://x.test/trader/v1/orders/accounts',
    ])('leaves %s alone', (url) => {
      const span = beforeSendSpan!({ data: { 'url.full': url } }) as {
        data: Obj;
      };
      expect(span.data['url.full']).toBe(url);
    });

    it('does not throw on a span description that is not a string', () => {
      expect(() => beforeSendSpan!({ description: 5, data: {} })).not.toThrow();
      expect(() => beforeSendSpan!({ description: null })).not.toThrow();
    });
  });

  describe('referer span attribute', () => {
    const REFERER =
      'https://example.test/accounts/FAKE-ACCOUNT-HASH?token=FAKE-REFERER-TOKEN&view=compact';

    it('redacts the query and account path in http.request.header.referer', () => {
      const result = beforeSendSpan!({
        data: { 'http.request.header.referer': REFERER },
      }) as { data: Obj };
      expect(result.data['http.request.header.referer']).toBe(
        'https://example.test/accounts/[Filtered]?token=[Filtered]&view=compact',
      );
    });

    it('does the same on the root span and child spans of a transaction', () => {
      const result = beforeSendTransaction!({
        contexts: {
          trace: { data: { 'http.request.header.referer': REFERER } },
        },
        spans: [{ data: { 'http.request.header.referer': REFERER } }],
      }) as {
        contexts: { trace: { data: Obj } };
        spans: { data: Obj }[];
      };
      const expected =
        'https://example.test/accounts/[Filtered]?token=[Filtered]&view=compact';
      expect(result.contexts.trace.data['http.request.header.referer']).toBe(
        expected,
      );
      expect(result.spans[0]?.data['http.request.header.referer']).toBe(
        expected,
      );
    });
  });
});

// =============================================================
// Upstash request bodies and Schwab tokens, anywhere in an event
// Every token is made up.
// =============================================================

describe('Sentry.init token redaction', () => {
  const beforeSend = initOptions?.beforeSend;
  const beforeSendTransaction = initOptions?.beforeSendTransaction;

  const ACCESS = 'made-up-access-0001';
  const REFRESH = 'made-up-refresh-0002';
  const PARSE_WITHHELD = 'Upstash response was not valid JSON (body withheld)';
  // The escaped form a record takes inside a request body.
  const ESCAPED = `\\"accessToken\\":\\"${ACCESS}\\",\\"refreshToken\\":\\"${REFRESH}\\"`;
  const CLEAN =
    '\\"accessToken\\":\\"[Filtered]\\",\\"refreshToken\\":\\"[Filtered]\\"';

  const expectNoToken = (event: unknown): void => {
    expect(JSON.stringify(event)).not.toContain(ACCESS);
    expect(JSON.stringify(event)).not.toContain(REFRESH);
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps both tokens of a real UpstashError out of the event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'ERR fake' }), { status: 400 }),
      ),
    );
    const redis = new Redis({
      url: 'https://upstash.invalid',
      token: 'made-up',
      retry: { retries: 0 },
      enableTelemetry: false,
    });
    const err = await redis
      .set('schwab:tokens', { accessToken: ACCESS, refreshToken: REFRESH })
      .then(
        () => Promise.reject(new Error('the call succeeded')),
        (thrown: unknown) => thrown as Error,
      );
    expect(err.message).toContain(ACCESS);

    const result = beforeSend!({
      exception: { values: [{ type: err.name, value: err.message }] },
    });

    expectNoToken(result);
    expect(result).toEqual({
      exception: { values: [{ type: 'UpstashError', value: 'ERR fake' }] },
    });
  });

  it('filters an escaped token in an exception value with no marker', () => {
    const result = beforeSend!({
      exception: { values: [{ type: 'Error', value: `batch ${ESCAPED}` }] },
    });

    expect(result).toEqual({
      exception: { values: [{ type: 'Error', value: `batch ${CLEAN}` }] },
    });
  });

  it('withholds an UpstashJSONParseError value and every SyntaxError value', () => {
    const result = beforeSend!({
      exception: {
        values: [
          // A JSON.parse message quotes the text it failed on.
          { type: 'SyntaxError', value: `Unexpected token, "${ACCESS}"` },
          {
            type: 'UpstashJSONParseError',
            value: `Unable to parse response body: ${REFRESH}`,
          },
          { type: 'Error', value: 'Token store read failed' },
        ],
      },
    });

    expect(result).toEqual({
      exception: {
        values: [
          { type: 'SyntaxError', value: PARSE_WITHHELD },
          { type: 'UpstashJSONParseError', value: PARSE_WITHHELD },
          { type: 'Error', value: 'Token store read failed' },
        ],
      },
    });
  });

  it('keeps a SyntaxError value when no Upstash parse failed', () => {
    const event = () => ({
      exception: {
        values: [{ type: 'SyntaxError', value: 'Unexpected end of input' }],
      },
    });

    expect(beforeSend!(event())).toEqual(event());
  });

  it.each([
    ['beforeSend', beforeSend],
    ['beforeSendTransaction', beforeSendTransaction],
  ])(
    '%s filters every string in the event: extra, contexts, breadcrumbs',
    (_name, hook) => {
      const event = (tokens: string) => ({
        message: `batch ${tokens}`,
        // An Error in `extra` reaches the hook as `{ message, stack }`.
        extra: {
          message: `batch ${tokens}`,
          nested: { err: { stack: `Error: ${tokens}\n    at x (x.js:1:1)` } },
          list: [`batch ${tokens}`, 7, null],
        },
        contexts: { state: { last: tokens } },
        breadcrumbs: [{ message: tokens, data: { body: tokens } }],
        tags: { detail: tokens },
      });

      const result = hook!(event(ESCAPED));

      expectNoToken(result);
      expect(result).toEqual(event(CLEAN));
    },
  );

  it('cuts the request body from a string in extra', () => {
    const result = beforeSend!({
      extra: { message: `ERR fake, command was: [["set","k","${ESCAPED}"]]` },
    });

    expect(result).toEqual({ extra: { message: 'ERR fake' } });
  });

  it('returns an event with no token unchanged', () => {
    const event = () => ({
      message: 'cron failed',
      exception: {
        values: [
          {
            type: 'Error',
            value: 'connection lost',
            stacktrace: {
              frames: [{ filename: 'a.ts', lineno: 3, in_app: true }],
            },
          },
        ],
      },
      extra: { rows: 4, note: 'ok', empty: null },
      breadcrumbs: [{ message: 'fetch', data: { status_code: 500 } }],
    });

    expect(beforeSend!(event())).toEqual(event());
  });

  it("leaves the SDK's own processing metadata alone", () => {
    // It holds live Scope objects and is dropped before the event is sent.
    const sdkProcessingMetadata = { capturedSpanScope: { last: ESCAPED } };

    beforeSendTransaction!({ sdkProcessingMetadata });

    expect(sdkProcessingMetadata.capturedSpanScope.last).toBe(ESCAPED);
  });

  it('filters whole what is nested past the depth it walks', () => {
    let deep: Obj = { value: ESCAPED };
    for (let level = 0; level < 20; level++) deep = { deep };

    expectNoToken(beforeSend!({ extra: deep }));
  });

  it('ends on an event that refers back to itself', () => {
    const extra: Obj = { detail: ESCAPED };
    extra.self = extra;

    const result = beforeSend!({ extra }) as { extra: Obj };

    expect(result.extra.detail).toBe(CLEAN);
  });
});
