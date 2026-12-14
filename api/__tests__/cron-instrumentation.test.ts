// @vitest-environment node

/**
 * Unit tests for api/_lib/cron-instrumentation.ts (Phase 1a).
 *
 * Covers:
 *   - Guard rejection (cronGuard returns null) → handler is never called.
 *   - Success path: reportCronRun called with status passthrough + duration.
 *   - Exception path: Sentry.captureException + reportCronRun status='error'.
 *   - Status passthrough for 'success' / 'partial' / 'skipped' / 'error'.
 *   - Sentry tag scoping (cron.job set once).
 *   - reportCronRun failure does NOT crash the response.
 *   - Check-in ORDERING vs the response (2026-10-02): every check-in either
 *     settles before the response is written or is handed to waitUntil.
 *     The earlier tests only asserted that fetch was called, which is how
 *     the post-response skip check-in shipped.
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
} from 'vitest';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { mockRequest, mockResponse } from './helpers';
import {
  isCronAuthenticated,
  type WithCronInstrumentationOptions,
} from '../_lib/cron-instrumentation.js';
import type * as CronHelpers from '../_lib/cron-helpers.js';

const { waitUntilCalls } = vi.hoisted(() => ({
  waitUntilCalls: [] as Promise<unknown>[],
}));

// Fixed DSN used in tests so the parsed ingest host / project id / public
// key are predictable. Matches the production DSN shape.
const TEST_DSN =
  'https://abcdef0123456789@o111111.ingest.us.sentry.io/4511060900642816';

const fetchMock = vi.fn<typeof fetch>(async () =>
  Promise.resolve(new Response('', { status: 202 })),
);
vi.stubGlobal('fetch', fetchMock);

vi.mock('@vercel/functions', () => ({
  // The wrapper registers Sentry.flush() with Vercel via waitUntil so
  // the flush can drain after the response is sent. Tests assert the
  // promise was handed to waitUntil — the captured list lets the order
  // of operations be inspected per-test.
  waitUntil: vi.fn((p: Promise<unknown>) => {
    waitUntilCalls.push(p);
  }),
  // The run's termination time; undefined outside the Vercel runtime, which
  // is what every test here is.
  getDeadline: vi.fn(() => undefined),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: vi.fn(),
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn().mockResolvedValue(undefined),
}));

// The real cronGuard reports a failed secret check through this module; what it
// reports is covered in auth-failure.test.ts.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    // The wrappers' cron_health events.
    captureMessage: vi.fn(),
    // Default pass-through so existing tests that don't supply a
    // SCHEDULE_MAP entry behave identically — handler runs unmodified.
    withMonitor: vi.fn(async (...args: unknown[]): Promise<unknown> => {
      const cb = args[1] as () => Promise<unknown>;
      return cb();
    }),
    captureCheckIn: vi.fn(() => 'mock-checkin-id'),
    flush: vi.fn().mockResolvedValue(true),
  },
  metrics: {
    increment: vi.fn(),
    cronDbTimeout: vi.fn(),
    // The deadline budget, recorded on every production run.
    cronDeadlineBudget: vi.fn(),
    cronDeadlineMissing: vi.fn(),
  },
}));

vi.mock('../_lib/cron-schedules.js', () => ({
  SCHEDULE_MAP: {
    'monitored-job': {
      schedule: '*/5 * * * *',
      checkinMargin: 2,
      maxRuntime: 5,
    },
    'checkin-job': {
      schedule: '*/15 * * * *',
      checkinMargin: 2,
      maxRuntime: 5,
    },
    // Mirrors a high-frequency entry in production: every-minute schedule
    // with the elevated `failureIssueThreshold` that the direct-HTTP +
    // threshold fix relies on.
    'high-freq-job': {
      schedule: '* 13-21 * * 1-5',
      checkinMargin: 2,
      maxRuntime: 5,
      failureIssueThreshold: 3,
    },
    // Malformed config: assertValidTimezone throws while the check-in
    // payload is built — the one throw sentryCheckInDirect does not
    // swallow.
    'bad-tz-job': {
      schedule: '*/5 * * * *',
      checkinMargin: 2,
      maxRuntime: 5,
      timezone: 'America/New_Yrok',
    },
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// The per-run state in Upstash (Phase 1c). Every suite here stubs production,
// where the real module would reach Upstash. Outside production it answers like
// these defaults: no streak (`null`), the unknown one.
vi.mock('../_lib/cron-state.js', () => ({
  startCronRun: vi.fn(async (): Promise<void> => undefined),
  endCronRun: vi.fn(async (): Promise<number | null> => null),
  countCronFailure: vi.fn(async (): Promise<number | null> => null),
}));

// A frequent job's threshold, so a test can put a streak below, at and past it.
vi.mock('../_lib/cron-jobs.js', () => ({
  cronAlertThreshold: vi.fn((): number => 3),
}));

import {
  withCronInstrumentation,
  withCronCheckin,
  deriveCronStatus,
  _resetDsnCacheForTest,
} from '../_lib/cron-instrumentation.js';
import { cronGuard } from '../_lib/api-helpers.js';
import { reportSecretMismatch } from '../_lib/auth-failure.js';
import { reportCronRun } from '../_lib/axiom.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { withDbRetry } from '../_lib/db.js';
import logger from '../_lib/logger.js';
import {
  countCronFailure,
  endCronRun,
  startCronRun,
} from '../_lib/cron-state.js';
import { cronAlertThreshold } from '../_lib/cron-jobs.js';
import { getDeadline, waitUntil } from '@vercel/functions';

const guardOk = { apiKey: 'KEY', today: '2026-05-02' };

// The REAL cronGuard, for tests that must exercise the deferred-skip
// contract between cron-helpers and the wrapper rather than a mock's
// restatement of it. api-helpers stays mocked for every other test.
let realCronGuard: typeof CronHelpers.cronGuard;
beforeAll(async () => {
  ({ cronGuard: realCronGuard } = await vi.importActual<typeof CronHelpers>(
    '../_lib/cron-helpers.js',
  ));
});

const TEST_CRON_SECRET = 'test-cron-secret';
const authedCronReq = () =>
  mockRequest({
    method: 'GET',
    headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
  });

/** Route the wrapper through the real cronGuard (auth must then be real). */
function useRealCronGuard(): void {
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  vi.mocked(cronGuard).mockImplementation(realCronGuard);
}

/** Status field of a Sentry check-in POST body. */
function checkInStatus(init: RequestInit | undefined): string {
  return (JSON.parse(String(init?.body)) as { status: string }).status;
}

/**
 * Ordering log. Each Sentry fetch records when it starts and when it
 * settles (keyed by check-in status) and the response records when it is
 * written, so a test can assert the check-in landed BEFORE the response —
 * the property the post-response skip check-in violated.
 */
function trackOrdering(res: ReturnType<typeof mockResponse>): string[] {
  const events: string[] = [];
  fetchMock.mockImplementation(async (_url, init) => {
    const status = checkInStatus(init);
    events.push(`fetch:start:${status}`);
    await Promise.resolve();
    events.push(`fetch:done:${status}`);
    return new Response('', { status: 202 });
  });
  const writeJson = res.json.bind(res);
  vi.spyOn(res, 'json').mockImplementation((body: unknown) => {
    events.push('res.json');
    return writeJson(body);
  });
  return events;
}

/**
 * A fetch that never answers but honours its AbortSignal the way the real
 * fetch does — the shape of a hung Sentry ingest. Only the 5 s abort in
 * sentryCheckInDirect (or the skip budget) can end it.
 */
function hangUntilAborted(
  _url: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('aborted', 'AbortError'));
    });
  });
}

/**
 * Whether `p` has settled, checked after draining pending microtasks. Used
 * only to prove a promise is still PENDING (the instance is being kept
 * alive); a positive result is always asserted by awaiting `p` itself.
 */
async function hasSettled(p: Promise<unknown>): Promise<boolean> {
  let settled = false;
  const markSettled = (): void => {
    settled = true;
  };
  p.then(markSettled, markSettled);
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  return settled;
}

/**
 * Inspect every fetch() call made during a test. Each entry is the
 * parsed URL + JSON body of one POST to Sentry's Crons ingest endpoint.
 * The new wrappers POST in_progress on entry and ok/error on exit, so
 * a normal successful run produces two entries per monitored job.
 */
function getCheckInCalls(): Array<{
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}> {
  return fetchMock.mock.calls.map(([url, init]) => {
    const initObj = init as
      | { body?: string; headers?: Record<string, string> }
      | undefined;
    const rawBody = initObj?.body;
    return {
      url: String(url),
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
      headers: initObj?.headers ?? {},
    };
  });
}

/**
 * Assert that the run filed exactly one `cron_health` event, and check it by
 * name: the message, the level, the per-job fingerprint, the four tags and
 * the `extra`. A failed run files one event whatever went wrong, so a second
 * call is a bug too. `alert` is the `cron.alert` tag (Phase 1c): `open` unless
 * the test gave the run a streak below or past its threshold.
 */
function expectOneCronHealth(
  job: string,
  kind: string,
  level: 'error' | 'warning',
  message: string,
  extra: Record<string, unknown>,
  alert: 'open' | 'none' = 'open',
): void {
  expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  expect(Sentry.captureMessage).toHaveBeenCalledWith(message, {
    level,
    fingerprint: ['cron-health', job],
    tags: {
      component: 'cron_health',
      'cron.job': job,
      'cron.failure': kind,
      'cron.alert': alert,
    },
    extra,
  });
}

/** The warning the guarded reporting helper logs when a Sentry call throws. */
function expectReportingFailureLogged(job: string): void {
  expect(logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ job, err: expect.any(Error) as unknown }),
    'cron health reporting failed',
  );
}

describe('withCronInstrumentation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations; useRealCronGuard() must not leak.
    vi.mocked(cronGuard).mockReset();
    waitUntilCalls.length = 0;
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('', { status: 202 }));
    process.env.SENTRY_DSN = TEST_DSN;
    // Check-ins are sent only in production (see the gate in
    // sentryCheckInDirect); every test here that asserts one relies on it.
    vi.stubEnv('VERCEL_ENV', 'production');
    _resetDsnCacheForTest();
  });

  afterEach(() => {
    delete process.env.CRON_SECRET;
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('returns early when cronGuard rejects (no handler call, no axiom event)', async () => {
    vi.mocked(cronGuard).mockReturnValue(null);
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('test-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(handler).not.toHaveBeenCalled();
    expect(reportCronRun).not.toHaveBeenCalled();
  });

  it('forwards options to cronGuard (requireApiKey: false)', async () => {
    vi.mocked(cronGuard).mockReturnValue(null);
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('test-job', handler, {
      requireApiKey: false,
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    // deferSkipResponse is always forwarded: the wrapper owns the skip
    // response so it can check in first.
    expect(cronGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { requireApiKey: false, deferSkipResponse: true },
    );
  });

  it('intentional skip: the in_progress + ok pair settles BEFORE the skip response is written', async () => {
    // Real cronGuard, closed window. The 2026-10-02 bug: cronGuard had
    // already sent the 200 when the wrapper started the check-ins, so on
    // Vercel the instance froze with both POSTs in flight (evaluate-round-
    // trip's 16:10–16:50 ET ticks were `missed` every day).
    useRealCronGuard();
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('monitored-job', handler, {
      timeCheck: () => false,
    });
    const res = mockResponse();
    const events = trackOrdering(res);

    await wrapped(authedCronReq(), res);

    expect(events).toEqual([
      'fetch:start:in_progress',
      'fetch:done:in_progress',
      'fetch:start:ok',
      'fetch:done:ok',
      'res.json',
    ]);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({
      skipped: true,
      reason: 'Outside time window',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('intentional skip sends the in_progress + ok PAIR via direct HTTP (satisfies the tick)', async () => {
    // The skip path emits the SAME two-step lifecycle a live run does —
    // in_progress (with monitor_config upsert) immediately followed by a
    // terminal ok carrying that check-in's id + duration 0 — instead of a
    // lone heartbeat ok. This unambiguously marks the served-but-skipped
    // tick OK in Sentry (the 2026-06-08 Layer-1 fix).
    useRealCronGuard();
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('monitored-job', handler, {
      timeCheck: () => false,
    });

    await wrapped(authedCronReq(), mockResponse());

    expect(handler).not.toHaveBeenCalled();
    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      'https://o111111.ingest.us.sentry.io/api/4511060900642816/cron/monitored-job/abcdef0123456789/',
    );
    // Step 1: in_progress carries the monitor_config upsert.
    expect(calls[0]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'in_progress',
      monitor_config: {
        schedule: { type: 'crontab', value: '*/5 * * * *' },
        timezone: 'UTC',
      },
    });
    // Step 2: terminal ok pairs by check_in_id, duration 0 (no work).
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'ok',
      check_in_id: calls[0]!.body.check_in_id,
      duration: 0,
    });
  });

  it('intentional skip on job without SCHEDULE_MAP entry does NOT send check-in', async () => {
    useRealCronGuard();
    const handler = vi.fn();
    // 'unregistered-job' is not in the SCHEDULE_MAP mock above.
    const wrapped = withCronInstrumentation('unregistered-job', handler, {
      timeCheck: () => false,
    });
    const res = mockResponse();

    await wrapped(authedCronReq(), res);

    expect(handler).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    // The hand-offs are the run's start-state write and its end task, whose
    // flush carries the run's deadline metric; no check-in delivery.
    expect(waitUntil).toHaveBeenCalledTimes(2);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
    // The skip response is still written.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
  });

  it('auth failure (401) does NOT send check-in (real failures still alert)', async () => {
    // Real cronGuard, wrong Bearer: it responds 401 itself and returns null.
    useRealCronGuard();
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('monitored-job', handler, {
      timeCheck: () => false,
    });
    const res = mockResponse();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer not-the-secret' },
    });

    await wrapped(req, res);

    expect(handler).not.toHaveBeenCalled();
    expect(res._status).toBe(401);
    // No check-in — this is a real failure, the missed-checkin signal
    // should still alert.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    // Reported once, by the guard: the wrapper's own pre-check
    // (`isCronAuthenticated`) only decides about check-ins and must not add a
    // second report.
    expect(reportSecretMismatch).toHaveBeenCalledTimes(1);
    expect(reportSecretMismatch).toHaveBeenCalledWith('cron', req);
  });

  it('an authenticated run does not report a secret mismatch', async () => {
    useRealCronGuard();
    const wrapped = withCronInstrumentation(
      'monitored-job',
      vi.fn(async () => ({ status: 'success' as const })),
      { timeCheck: () => true, requireApiKey: false },
    );

    await wrapped(authedCronReq(), mockResponse());

    expect(reportSecretMismatch).not.toHaveBeenCalled();
  });

  it('intentional skip: a rejecting check-in fetch still writes the skip response', async () => {
    useRealCronGuard();
    fetchMock.mockRejectedValue(new Error('Sentry unreachable'));
    const wrapped = withCronInstrumentation('monitored-job', vi.fn(), {
      timeCheck: () => false,
    });
    const res = mockResponse();

    // Resolves — the swallowed network error never reaches the cron.
    await wrapped(authedCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    // Both halves of the pair were still attempted.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('intentional skip: a malformed monitor config is logged by name and the skip response still goes out', async () => {
    // assertValidTimezone throws while the in_progress payload is built —
    // outside sentryCheckInDirect's try. The skip response is written
    // after the check-in now, so that throw must not cost the cron it.
    useRealCronGuard();
    const wrapped = withCronInstrumentation('bad-tz-job', vi.fn(), {
      timeCheck: () => false,
    });
    const res = mockResponse();

    await wrapped(authedCronReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ monitorSlug: 'bad-tz-job' }),
      'sentry skip check-in failed',
    );
  });

  it('intentional skip: a hung Sentry holds the skip response for at most the 3 s budget, then waitUntil carries the rest', async () => {
    vi.useFakeTimers();
    useRealCronGuard();
    fetchMock.mockImplementation(hangUntilAborted);
    const wrapped = withCronInstrumentation('monitored-job', vi.fn(), {
      timeCheck: () => false,
    });
    const res = mockResponse();

    const run = wrapped(authedCronReq(), res);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(res._json).toBeNull(); // still inside the budget

    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ monitorSlug: 'monitored-job', budgetMs: 3000 }),
      'sentry skip check-in exceeded budget; responding, delivery continues under waitUntil',
    );

    // The in-flight pair was registered with waitUntil up front, so the
    // instance stays alive until the 5 s fetch aborts end it. The other
    // hand-offs are the run's start-state write, first, and its end task,
    // last, whose flush ends every authenticated run.
    expect(waitUntilCalls).toHaveLength(3);
    const delivery = waitUntilCalls[1]!;
    expect(await hasSettled(delivery)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(delivery).resolves.toBeUndefined();
    // Budget timer and both 5 s abort timers all cleared — nothing leaks.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('happy path: success result reports + responds 200 with durationMs', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({
      status: 'success' as const,
      rows: 7,
      message: 'all good',
      metadata: { source: 'unit-test' },
    });
    const wrapped = withCronInstrumentation('demo-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    // Sentry tag scoped to job name.
    expect(Sentry.setTag).toHaveBeenCalledWith('cron.job', 'demo-job');

    // Handler received the right context shape.
    expect(handler).toHaveBeenCalledTimes(1);
    const ctx = vi.mocked(handler).mock.calls[0]![0];
    expect(ctx.today).toBe('2026-05-02');
    expect(ctx.apiKey).toBe('KEY');
    expect(typeof ctx.startTimeMs).toBe('number');
    expect(ctx.logger).toBe(logger);

    // Axiom event matches CronResult passthrough + duration.
    expect(reportCronRun).toHaveBeenCalledTimes(1);
    const [name, payload] = vi.mocked(reportCronRun).mock.calls[0]!;
    expect(name).toBe('demo-job');
    expect(payload).toMatchObject({
      status: 'success',
      rows: 7,
      message: 'all good',
      source: 'unit-test',
    });
    expect(payload.durationMs).toBeGreaterThanOrEqual(0);

    // Response shape mirrors the Axiom payload.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'demo-job',
      status: 'success',
      rows: 7,
      message: 'all good',
      source: 'unit-test',
    });
  });

  it.each(['success', 'partial', 'skipped', 'error'] as const)(
    'passes status="%s" through to axiom + response',
    async (status) => {
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const handler = vi.fn().mockResolvedValue({ status });
      const wrapped = withCronInstrumentation('s-job', handler);

      const res = mockResponse();
      await wrapped(mockRequest(), res);

      expect(reportCronRun).toHaveBeenCalledWith(
        's-job',
        expect.objectContaining({ status }),
      );
      expect((res._json as { status: string }).status).toBe(status);
    },
  );

  it('exception path: captures, reports error status, sends 500', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const boom = new Error('handler exploded');
    const handler = vi.fn().mockRejectedValue(boom);
    const wrapped = withCronInstrumentation('boom-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
    expect(logger.error).toHaveBeenCalled();
    expect(reportCronRun).toHaveBeenCalledWith(
      'boom-job',
      expect.objectContaining({
        status: 'error',
        // Both `message` (new wrapper field) and `error` (legacy field
        // pre-Phase-3a) are emitted so existing Axiom dashboards keyed on
        // either key keep working post-adoption.
        message: 'handler exploded',
        error: 'handler exploded',
      }),
    );
    expect(res._status).toBe(500);
    expect(res._json).toEqual({ job: 'boom-job', error: 'Internal error' });
  });

  it('exception path: a non-Error rejection is reported as its string', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue('plain string');
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(Sentry.captureException).toHaveBeenCalledWith('plain string');
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitored-job',
      expect.objectContaining({
        status: 'error',
        message: 'plain string',
        error: 'plain string',
      }),
    );
    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      job: 'monitored-job',
      error: 'Internal error',
    });
  });

  it('exception path tolerates a failing reportCronRun (response still sent)', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    vi.mocked(reportCronRun).mockRejectedValueOnce(
      new Error('axiom unreachable'),
    );
    const handler = vi.fn().mockRejectedValue(new Error('handler broke'));
    const wrapped = withCronInstrumentation('fragile-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(500);
  });

  // ── Transient Neon error: a warning plus a metric, not an exception ──
  // Same policy as `sendDbErrorResponse` on endpoints (classifier:
  // `err instanceof TransientDbError`, which only `withDbRetry` throws, and
  // only once its retries ran out). The run still failed, so the check-in,
  // the Axiom report and the HTTP status stay `error` / 500.

  /**
   * What a handler throws when Neon blips past its own retries: the real
   * `withDbRetry` (zero retries, so no backoff timer) wrapping a raw error.
   */
  function exhaustedDbRetry(rawMessage: string): Promise<never> {
    return withDbRetry(() => Promise.reject(new Error(rawMessage)), 0);
  }

  it('transient DB error: warns and counts cron.db_timeout for the job, never calls captureException, still fails the run', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn(() => exhaustedDbRetry('db attempt timeout'));
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ name: 'TransientDbError' }) as unknown,
        durationMs: expect.any(Number) as unknown,
      }),
      'monitored-job transient db timeout',
    );
    expect(logger.error).not.toHaveBeenCalled();
    // One metric for every cron, the job as an attribute: the helper takes
    // the job name exactly as the wrapper has it, hyphens and all. (Its own
    // test in sentry.test.ts pins the metric name and the `job` attribute.)
    expect(metrics.cronDbTimeout).toHaveBeenCalledTimes(1);
    expect(metrics.cronDbTimeout).toHaveBeenCalledWith('monitored-job');
    // No per-job counter name: that is a different series for every cron.
    expect(metrics.increment).not.toHaveBeenCalled();

    // The run failed, so the Sentry cron monitor goes red.
    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'error',
      check_in_id: calls[0]!.body.check_in_id,
    });
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitored-job',
      expect.objectContaining({
        status: 'error',
        message: 'db attempt timeout',
        error: 'db attempt timeout',
      }),
    );
    // Response unchanged from the genuine-error path.
    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      job: 'monitored-job',
      error: 'Internal error',
    });
    // The SDK queue still drains: the counted metric rides it.
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('transient DB error: errorStatus and errorPayload overrides still shape the response', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn(() => exhaustedDbRetry('fetch failed'));
    const wrapped = withCronInstrumentation('monitored-job', handler, {
      errorStatus: () => 502,
      errorPayload: () => ({ job: 'monitored-job', error: 'upstream offline' }),
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(res._status).toBe(502);
    expect(res._json).toEqual({
      job: 'monitored-job',
      error: 'upstream offline',
    });
  });

  it.each([
    ['db attempt timeout', 'monitored-job'],
    ['fetch failed', 'high-freq-job'],
    ['server conn crashed', 'not-in-map'],
  ])(
    'classifier: a raw "%s" that withDbRetry exhausted is transient (%s)',
    async (rawMessage, jobName) => {
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const handler = vi.fn(() => exhaustedDbRetry(rawMessage));
      const wrapped = withCronInstrumentation(jobName, handler);

      const res = mockResponse();
      await wrapped(mockRequest(), res);

      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(metrics.cronDbTimeout).toHaveBeenCalledTimes(1);
      expect(metrics.cronDbTimeout).toHaveBeenCalledWith(jobName);
      expect(metrics.increment).not.toHaveBeenCalled();
      expect(res._status).toBe(500);
    },
  );

  it.each([
    [
      'the same message, but never wrapped by withDbRetry',
      () => Promise.reject(new Error('db attempt timeout')),
    ],
    [
      'a raw upstream fetch failure (UW, Schwab) that is not a DB error',
      () => Promise.reject(new TypeError('fetch failed')),
    ],
    [
      'an error that only borrows the TransientDbError name',
      () =>
        Promise.reject(
          Object.assign(new Error('db attempt timeout'), {
            name: 'TransientDbError',
          }),
        ),
    ],
    [
      'a genuine DB error that withDbRetry passes through raw',
      () =>
        withDbRetry(
          () => Promise.reject(new Error('column "foo" does not exist')),
          0,
        ),
    ],
  ])(
    'classifier: %s keeps today’s single captureException',
    async (_label, thrown) => {
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const handler = vi.fn(thrown);
      const wrapped = withCronInstrumentation('monitored-job', handler);

      const res = mockResponse();
      await wrapped(mockRequest(), res);

      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.any(Error) as unknown,
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) as unknown }),
        'monitored-job error',
      );
      expect(logger.warn).not.toHaveBeenCalled();
      expect(metrics.cronDbTimeout).not.toHaveBeenCalled();
      expect(metrics.increment).not.toHaveBeenCalled();
      expect(res._status).toBe(500);
    },
  );

  it('measures duration as monotonic non-negative ms', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    // Sleep 25ms with an assertion at >=5ms so Node's setTimeout
    // imprecision (callbacks can fire ~1ms early on fast/loaded CI
    // runners) can't undershoot the bound.
    const handler = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return { status: 'success' as const };
    });
    const wrapped = withCronInstrumentation('time-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
    expect(payload.durationMs).toBeGreaterThanOrEqual(5);
    expect(typeof (res._json as { durationMs: number }).durationMs).toBe(
      'number',
    );
  });

  // ── Wave 2/3 enabler extensions ─────────────────────────────

  it('errorPayload: handler-customized 500 body replaces the default', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue(new Error('upstream offline'));
    const wrapped = withCronInstrumentation('payload-job', handler, {
      errorPayload: (err) => ({
        error: 'All sources failed',
        detail: err instanceof Error ? err.message : String(err),
      }),
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      error: 'All sources failed',
      detail: 'upstream offline',
    });
    // Axiom side keeps the legacy `error` field even when the response
    // body is overridden — observability is never sacrificed for a body
    // shape change.
    expect(reportCronRun).toHaveBeenCalledWith(
      'payload-job',
      expect.objectContaining({
        status: 'error',
        message: 'upstream offline',
        error: 'upstream offline',
      }),
    );
  });

  it('errorPayload: empty-object return falls back to the legacy default', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue(new Error('bad input'));
    const wrapped = withCronInstrumentation('fallback-job', handler, {
      errorPayload: () => ({}),
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      job: 'fallback-job',
      error: 'Internal error',
    });
  });

  it('errorStatus: returns 502 instead of the default 500', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue(new Error('upstream offline'));
    const wrapped = withCronInstrumentation('upstream-job', handler, {
      errorStatus: () => 502,
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(502);
    expect(res._json).toEqual({
      job: 'upstream-job',
      error: 'Internal error',
    });
  });

  it('errorPayload + errorStatus: both overrides apply together', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue(new Error('UW down'));
    const wrapped = withCronInstrumentation('combo-job', handler, {
      errorStatus: () => 502,
      errorPayload: (err) => ({
        job: 'combo-job',
        error: 'UW API error',
        reason: err instanceof Error ? err.message : String(err),
      }),
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(502);
    expect(res._json).toEqual({
      job: 'combo-job',
      error: 'UW API error',
      reason: 'UW down',
    });
  });

  it('dynamicTimeCheck: { run: true } runs the handler normally', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('dyn-ok-job', handler, {
      dynamicTimeCheck: () => ({ run: true, reason: 'force=true' }),
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
    expect((res._json as { status: string }).status).toBe('success');
  });

  it('dynamicTimeCheck: { run: false } skips with 200 + structured body', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('dyn-skip-job', handler, {
      dynamicTimeCheck: () => ({ run: false, reason: 'force not set' }),
    });

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(handler).not.toHaveBeenCalled();
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'dyn-skip-job',
      status: 'skipped',
      message: 'force not set',
      skipped: true,
      reason: 'force not set',
    });
    expect(reportCronRun).toHaveBeenCalledWith(
      'dyn-skip-job',
      expect.objectContaining({
        status: 'skipped',
        message: 'force not set',
      }),
    );
  });

  it('passReq: true exposes the raw VercelRequest on ctx.req', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('passreq-job', handler, {
      passReq: true,
    });

    const req = mockRequest({
      query: { backfill: 'true', date: '2026-04-07' },
    });
    const res = mockResponse();
    await wrapped(req, res);

    expect(handler).toHaveBeenCalledTimes(1);
    const ctx = vi.mocked(handler).mock.calls[0]![0];
    // The same request object cronGuard saw is forwarded — handlers can
    // read query params, headers, etc. without a module-scoped ref.
    expect(ctx.req).toBe(req);
    expect(ctx.req?.query).toEqual({ backfill: 'true', date: '2026-04-07' });
  });

  it('passReq: omitted leaves ctx.req undefined (default surface stays narrow)', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('no-passreq-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest({ query: { backfill: 'true' } }), res);

    expect(handler).toHaveBeenCalledTimes(1);
    const ctx = vi.mocked(handler).mock.calls[0]![0];
    expect(ctx.req).toBeUndefined();
  });

  it('dynamicTimeCheck: receives the request so handlers can read query params', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    // VercelRequest's `query` is a string-or-array map; the wrapper hands
    // back the same request object cronGuard saw. Cast to a narrower
    // shape just inside the predicate so the test reads cleanly.
    const dynamicTimeCheck = vi.fn(
      (req: import('@vercel/node').VercelRequest) => {
        const force = req.query?.force === 'true';
        return { run: force, reason: 'force=true required' };
      },
    );
    const wrapped = withCronInstrumentation('dyn-req-job', handler, {
      dynamicTimeCheck,
    });

    // Without ?force=true → skipped.
    const res1 = mockResponse();
    await wrapped(mockRequest({ query: {} }), res1);
    expect(handler).not.toHaveBeenCalled();
    expect((res1._json as { skipped: boolean }).skipped).toBe(true);
    expect(dynamicTimeCheck).toHaveBeenCalledWith(
      expect.objectContaining({ query: {} }),
    );

    // With ?force=true → runs.
    const res2 = mockResponse();
    await wrapped(mockRequest({ query: { force: 'true' } }), res2);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(res2._status).toBe(200);
    expect((res2._json as { status: string }).status).toBe('success');
  });

  // ── Sentry cron monitor wrapping (direct HTTP) ──────────────
  // The wrapper used to call `Sentry.withMonitor()` which fires two
  // fire-and-forget `captureCheckIn` calls — the completion lost ~30%
  // of the time on Vercel Fluid Compute. Now the wrapper hits Sentry's
  // Crons ingest endpoint directly via `await fetch()` so the response
  // is actually awaited before the function exits. Deterministic.

  it('sends in_progress + ok check-ins via direct HTTP when SCHEDULE_MAP has entry', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    // Same Sentry Crons ingest URL for both check-ins (only `status` and
    // body differ per call).
    expect(calls[0]!.url).toBe(
      'https://o111111.ingest.us.sentry.io/api/4511060900642816/cron/monitored-job/abcdef0123456789/',
    );
    expect(calls[0]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'in_progress',
      monitor_config: {
        schedule: { type: 'crontab', value: '*/5 * * * *' },
        checkin_margin: 2,
        max_runtime: 5,
        failure_issue_threshold: 1,
        recovery_threshold: 1,
        timezone: 'UTC',
      },
    });
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'ok',
      check_in_id: calls[0]!.body.check_in_id, // same id pairs the run
    });
    expect(typeof calls[1]!.body.duration).toBe('number');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
  });

  it('sends an ERROR check-in when the handler RETURNS status:error (no throw)', async () => {
    // FIX #2: a caller-returned status:'error' (the handler chose to land
    // its side effects but signal a genuine failure — e.g.
    // detect-silent-boom's genuine-macro-error contract) must turn the
    // success-path check-in red. Previously hardcoded 'ok', which left a
    // real failure green on the cron monitor.
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'error' as const });
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({ status: 'in_progress' });
    // The completion check-in reflects the returned error status.
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'error',
      check_in_id: calls[0]!.body.check_in_id,
    });
    // Handler did NOT throw → response is still 200 with status:'error'.
    expect(res._status).toBe(200);
    expect((res._json as { status: string }).status).toBe('error');
  });

  it.each(['partial', 'skipped'] as const)(
    'maps a returned status:%s to an OK check-in (only error goes red)',
    async (status) => {
      // Sentry Crons has no 'degraded' state — 'partial'/'skipped' are not
      // failures, so they stay 'ok'. Only a returned 'error' goes red.
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const handler = vi.fn().mockResolvedValue({ status });
      const wrapped = withCronInstrumentation('monitored-job', handler);

      const res = mockResponse();
      await wrapped(mockRequest(), res);

      const calls = getCheckInCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.body).toMatchObject({ status: 'ok' });
      expect(res._status).toBe(200);
    },
  );

  it('skips direct HTTP check-ins when no SCHEDULE_MAP entry', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('not-in-map', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(getCheckInCalls()).toHaveLength(0);
    // Handler still ran via the unwrapped path — wrapper stays safe for
    // jobs that haven't yet been added to the schedule map.
    expect(handler).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
  });

  it('sends in_progress + error check-ins when handler throws', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const boom = new Error('handler exploded');
    const handler = vi.fn().mockRejectedValue(boom);
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.status).toBe('in_progress');
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'error',
      check_in_id: calls[0]!.body.check_in_id,
    });
    // The Sentry exception path is unchanged — captureException is still
    // called for the thrown error and feeds Sentry's issues stream
    // (separate from the cron monitor signal).
    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
    expect(res._status).toBe(500);
  });

  // ── flushSentry still drains captureException via waitUntil ──
  // The cron check-in path is now direct HTTP, but captureException
  // (only fired on the catch path) still goes through the Sentry SDK
  // queue and needs the waitUntil(flush) pattern to actually reach
  // Sentry's wire on Vercel Fluid Compute.

  it('hands Sentry.flush() to waitUntil on the happy path (drains other Sentry signals)', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi
      .fn()
      .mockResolvedValue({ status: 'success' as const, rows: 1 });
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('swallows a rejected Sentry.flush() before the waitUntil hand-off', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    vi.mocked(Sentry.flush).mockRejectedValueOnce(new Error('flush failed'));
    const handler = vi
      .fn()
      .mockResolvedValue({ status: 'success' as const, rows: 1 });
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(200);
    expect(waitUntilCalls).toHaveLength(1);
    // waitUntil must never see a rejection: the failure was caught first.
    await expect(waitUntilCalls[0]).resolves.toBeUndefined();
  });

  it('hands Sentry.flush() to waitUntil on the exception path (drains captureException)', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue(new Error('boom'));
    const wrapped = withCronInstrumentation('monitored-job', handler);

    const res = mockResponse();
    await wrapped(mockRequest(), res);

    expect(res._status).toBe(500);
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('intentional skip uses direct-HTTP in_progress+ok (no captureCheckIn), then flushes the SDK queue', async () => {
    useRealCronGuard();
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('monitored-job', handler, {
      timeCheck: () => false,
    });

    await wrapped(authedCronReq(), mockResponse());

    expect(handler).not.toHaveBeenCalled();
    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.status).toBe('in_progress');
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'monitored-job',
      status: 'ok',
      duration: 0,
    });
    // The check-ins never go through the SDK. The SDK queue is still
    // flushed once, because a skip records the run's deadline metric too
    // (spec 2026-12-12-cron-monitor-trim, Phase 1b step 1).
    expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
    // Three waitUntil hand-offs: the run's start-state write, the check-in
    // delivery itself (the safety net for a delivery that outlives the skip
    // budget), already settled here, and the end task with its flush.
    expect(waitUntilCalls).toHaveLength(3);
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();
  });

  it('live run: the ok completion check-in settles BEFORE res.json', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('monitored-job', handler);
    const res = mockResponse();
    const events = trackOrdering(res);

    await wrapped(mockRequest(), res);

    expect(events).toEqual([
      'fetch:start:in_progress',
      'fetch:done:in_progress',
      'fetch:start:ok',
      'fetch:done:ok',
      'res.json',
    ]);
    expect(res._status).toBe(200);
  });

  it('live run (handler throws): the error check-in settles BEFORE the 500', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockRejectedValue(new Error('boom'));
    const wrapped = withCronInstrumentation('monitored-job', handler);
    const res = mockResponse();
    const events = trackOrdering(res);

    await wrapped(mockRequest(), res);

    expect(events).toEqual([
      'fetch:start:in_progress',
      'fetch:done:in_progress',
      'fetch:start:error',
      'fetch:done:error',
      'res.json',
    ]);
    expect(res._status).toBe(500);
  });

  it('live run: a hung completion check-in is bounded by the 5 s fetch abort', async () => {
    vi.useFakeTimers();
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 202 })) // in_progress
      .mockImplementationOnce(hangUntilAborted); // completion hangs
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('monitored-job', handler);
    const res = mockResponse();

    const run = wrapped(mockRequest(), res);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(res._json).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(res._status).toBe(200);
    expect((res._json as { status: string }).status).toBe('success');
  });

  it('live run: a rejecting completion check-in still responds 200', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 202 })) // in_progress
      .mockRejectedValueOnce(new Error('Sentry unreachable')); // completion
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('monitored-job', handler);
    const res = mockResponse();

    await wrapped(mockRequest(), res);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('live run: a res.json throw after the ok check-in sends NO second (error) check-in for the same id', async () => {
    // The ok completion already closed this check-in id. If writing the
    // response then throws (e.g. unserializable metadata), the catch arm
    // must not send a conflicting second terminal check-in.
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn().mockResolvedValue({ status: 'success' as const });
    const wrapped = withCronInstrumentation('monitored-job', handler);
    const res = mockResponse();
    const serializeError = new Error('cannot serialize BigInt');
    const writeJson = res.json.bind(res);
    vi.spyOn(res, 'json')
      .mockImplementationOnce(() => {
        throw serializeError;
      })
      .mockImplementation((body: unknown) => writeJson(body));

    await wrapped(mockRequest(), res);

    const calls = getCheckInCalls();
    expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'ok']);
    // The failure still surfaces by name: Sentry issue + 500 response.
    expect(Sentry.captureException).toHaveBeenCalledWith(serializeError);
    expect(res._status).toBe(500);
  });

  it('dynamicTimeCheck skip: sends the in_progress + ok pair BEFORE the skip response', async () => {
    // The off-regime slot of a dual-slot DST schedule skips here, not in
    // cronGuard. It used to send no check-in at all → `missed` daily.
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const handler = vi.fn();
    const wrapped = withCronInstrumentation('monitored-job', handler, {
      dynamicTimeCheck: () => ({ run: false, reason: 'Outside time window' }),
    });
    const res = mockResponse();
    const events = trackOrdering(res);

    await wrapped(mockRequest(), res);

    expect(handler).not.toHaveBeenCalled();
    expect(events).toEqual([
      'fetch:start:in_progress',
      'fetch:done:in_progress',
      'fetch:start:ok',
      'fetch:done:ok',
      'res.json',
    ]);
    expect(res._json).toMatchObject({ status: 'skipped', skipped: true });
  });

  it('does NOT flush or call waitUntil on a 401 auth failure', async () => {
    // No check-in is sent on real auth/config failures — so no flush
    // either. Keeps the missed-checkin signal accurate for genuine
    // outages and avoids waiting on a flush that has nothing to drain.
    vi.mocked(cronGuard).mockImplementation((_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    });
    const wrapped = withCronInstrumentation('monitored-job', vi.fn());

    await wrapped(mockRequest(), mockResponse());

    expect(Sentry.flush).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('config failure (500, UW_API_KEY missing) does NOT send check-in, files cron-guard-failed and flushes', async () => {
    // Real cronGuard with an OPEN window and no UW key: a genuine config
    // outage, so it must stay a `missed` tick in Sentry. It now also files
    // its own cron_health event, and the flush carries it.
    useRealCronGuard();
    const saved = process.env.UW_API_KEY;
    delete process.env.UW_API_KEY;
    try {
      const handler = vi.fn();
      const wrapped = withCronInstrumentation('monitored-job', handler, {
        timeCheck: () => true,
      });
      const res = mockResponse();

      await wrapped(authedCronReq(), res);

      expect(handler).not.toHaveBeenCalled();
      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'UW_API_KEY not configured' });
      expect(fetchMock).not.toHaveBeenCalled();
      expectOneCronHealth(
        'monitored-job',
        'cron-guard-failed',
        'error',
        'Cron monitored-job could not start: responded 500',
        { status: 500 },
      );
      expect(Sentry.flush).toHaveBeenCalledTimes(1);
      expect(Sentry.flush).toHaveBeenCalledWith(2000);
      // The run's start-state write and its end task, which carries the flush.
      expect(waitUntil).toHaveBeenCalledTimes(2);
      // No run started, so no deadline alarm and no budget metric.
      expect(getDeadline).not.toHaveBeenCalled();
      expect(metrics.cronDeadlineMissing).not.toHaveBeenCalled();
    } finally {
      if (saved !== undefined) process.env.UW_API_KEY = saved;
    }
  });
});

describe('withCronCheckin', () => {
  const ORIGINAL_ENV = process.env;
  const authedReq = () =>
    mockRequest({ headers: { authorization: 'Bearer test-secret' } });

  beforeEach(() => {
    vi.clearAllMocks();
    waitUntilCalls.length = 0;
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('', { status: 202 }));
    process.env = {
      ...ORIGINAL_ENV,
      CRON_SECRET: 'test-secret',
      SENTRY_DSN: TEST_DSN,
    };
    // After the wholesale replacement above, so the stub lands on the object
    // the code under test reads. Check-ins are sent only in production.
    vi.stubEnv('VERCEL_ENV', 'production');
    _resetDsnCacheForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env = ORIGINAL_ENV;
  });

  it('runs the inner handler and POSTs in_progress + ok via direct HTTP on 2xx', async () => {
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    expect(inner).toHaveBeenCalledTimes(1);
    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      'https://o111111.ingest.us.sentry.io/api/4511060900642816/cron/checkin-job/abcdef0123456789/',
    );
    expect(calls[0]!.body).toMatchObject({
      monitor_slug: 'checkin-job',
      status: 'in_progress',
      monitor_config: {
        schedule: { type: 'crontab', value: '*/15 * * * *' },
        checkin_margin: 2,
        max_runtime: 5,
        timezone: 'UTC',
      },
    });
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'checkin-job',
      status: 'ok',
      check_in_id: calls[0]!.body.check_in_id,
    });
    expect(typeof calls[1]!.body.duration).toBe('number');
  });

  it('POSTs an error completion when handler responds 5xx without throwing', async () => {
    const inner = vi.fn(async (_req, res) => {
      res.status(500).json({ error: 'oops' });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'checkin-job',
      status: 'error',
      check_in_id: calls[0]!.body.check_in_id,
    });
  });

  it('POSTs an error completion and re-throws when inner throws', async () => {
    const boom = new Error('inner exploded');
    const inner = vi.fn(async () => {
      throw boom;
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await expect(wrapped(authedReq(), res)).rejects.toThrow('inner exploded');

    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toMatchObject({
      monitor_slug: 'checkin-job',
      status: 'error',
      check_in_id: calls[0]!.body.check_in_id,
    });
  });

  it('an unmapped job sends no check-in but still holds the instance for the SDK flush', async () => {
    // Inverted in Phase 1b: an authenticated run of a job with no
    // SCHEDULE_MAP entry used to get no observability at all. Check-ins
    // still need an entry; the flush (and the cron_health events it
    // carries) does not.
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('not-in-map-checkin', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    expect(inner).toHaveBeenCalledTimes(1);
    expect(getCheckInCalls()).toHaveLength(0);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ ok: true });
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
    // The start-state write, then one hold, released once the end task and
    // its flush settle.
    expect(waitUntilCalls).toHaveLength(2);
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();
    // A 2xx is not a failure.
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('preserves the original response status code (does not mutate)', async () => {
    const inner = vi.fn(async (_req, res) => {
      res.status(502).json({ error: 'upstream' });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    expect(res._status).toBe(502);
    expect(res._json).toEqual({ error: 'upstream' });
  });

  it('skips check-ins entirely when Authorization header is missing (unauthenticated traffic)', async () => {
    // Bot scans / misrouted requests hit /api/cron/<job> without a Bearer
    // header. cronGuard inside the handler returns 401, but the wrapper
    // must NOT register the request as a cron run — otherwise the
    // statusCode-based completion would send `status: 'error'` and
    // create a false-positive Sentry monitor incident.
    const inner = vi.fn(async (_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(mockRequest(), res); // no Authorization header

    expect(inner).toHaveBeenCalledTimes(1);
    expect(getCheckInCalls()).toHaveLength(0);
    expect(res._status).toBe(401);
  });

  it('skips check-ins when Authorization header is wrong', async () => {
    const inner = vi.fn(async (_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(
      mockRequest({ headers: { authorization: 'Bearer wrong-secret' } }),
      res,
    );

    expect(inner).toHaveBeenCalledTimes(1);
    expect(getCheckInCalls()).toHaveLength(0);
  });

  it('skips check-ins when CRON_SECRET env is unset', async () => {
    delete process.env.CRON_SECRET;
    const inner = vi.fn(async (_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(
      mockRequest({ headers: { authorization: 'Bearer anything' } }),
      res,
    );

    expect(inner).toHaveBeenCalledTimes(1);
    expect(getCheckInCalls()).toHaveLength(0);
  });

  it('swallows fetch failures so the response is not crashed', async () => {
    // The direct HTTP path catches errors internally — observability
    // paths must never crash the response. Sentry being unreachable
    // for the check-in must not propagate up.
    fetchMock.mockRejectedValue(new Error('Sentry unreachable'));
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    // No throw — wrapper resolves cleanly even though Sentry's endpoint
    // is unavailable.
    await wrapped(authedReq(), res);

    expect(inner).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
    // We did try to hit Sentry — once for in_progress, once for ok.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The waitUntil hold (after the start-state write) resolves rather than
    // rejecting, so waitUntil never sees a rejection.
    expect(waitUntilCalls).toHaveLength(2);
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();
  });

  it('registers the waitUntil hold BEFORE inner() runs, so post-response work cannot outrun it', async () => {
    // inner() owns the response. If the hold were registered only after
    // inner settles, a handler that kept awaiting after res.json would let
    // the runtime finish the invocation first. Registering up front removes
    // any dependence on when the runtime notices the response.
    let holdsWhenInnerStarts = -1;
    let releasePostResponseWork!: () => void;
    const inner = vi.fn(async (_req, res) => {
      holdsWhenInnerStarts = waitUntilCalls.length;
      res.status(200).json({ ok: true });
      await new Promise<void>((resolve) => {
        releasePostResponseWork = resolve;
      });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const run = wrapped(authedReq(), mockResponse());
    await vi.waitFor(() => {
      expect(inner).toHaveBeenCalledTimes(1);
    });
    // The start-state write, then the hold.
    expect(holdsWhenInnerStarts).toBe(2);
    // Response written, handler still working: the hold must be pending.
    expect(await hasSettled(waitUntilCalls[1]!)).toBe(false);

    releasePostResponseWork();
    await run;
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();
    expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'ok' });
  });

  it('completion check-in is covered by waitUntil until the POST lands', async () => {
    // inner() has already responded when it settles, so an awaited fetch
    // here would race the freeze (fetch-zero-dte-flow et al.). The
    // waitUntil hold must stay pending until the completion POST itself
    // has landed.
    let releaseCompletion!: () => void;
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 202 })) // in_progress
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseCompletion = () => {
              resolve(new Response('', { status: 202 }));
            };
          }),
      );
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('checkin-job', inner);
    const res = mockResponse();

    // Returns without waiting on the check-in POST.
    await wrapped(authedReq(), res);

    expect(res._status).toBe(200);
    expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'ok' });
    // The start-state write, then the hold.
    expect(waitUntilCalls).toHaveLength(2);
    const completion = waitUntilCalls[1]!;
    expect(await hasSettled(completion)).toBe(false);

    releaseCompletion();
    await expect(completion).resolves.toBeUndefined();
  });

  it('cronGuard skip inside inner: the ok completion still reaches waitUntil (market-closed ticks)', async () => {
    // The real cronGuard writes its 200 skip inside inner(); the wrapper's
    // completion runs after that response, so it must be kept alive.
    const inner = vi.fn(async (req, res) => {
      const guard = realCronGuard(req, res, { timeCheck: () => false });
      if (!guard) return;
    });
    const wrapped = withCronCheckin('checkin-job', inner);
    const res = mockResponse();
    const events = trackOrdering(res);

    await wrapped(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toEqual({
      skipped: true,
      reason: 'Outside time window',
    });
    // The start-state write, then the hold.
    expect(waitUntilCalls).toHaveLength(2);
    await waitUntilCalls[1];
    expect(events).toEqual([
      'fetch:start:in_progress',
      'fetch:done:in_progress',
      'res.json',
      'fetch:start:ok',
      'fetch:done:ok',
    ]);
  });

  it('error completion for a throwing inner is covered by waitUntil and the error re-thrown', async () => {
    const inner = vi.fn(async () => {
      throw new Error('inner exploded');
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    await expect(wrapped(authedReq(), mockResponse())).rejects.toThrow(
      'inner exploded',
    );

    // The start-state write, then the hold.
    expect(waitUntilCalls).toHaveLength(2);
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();
    expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'error' });
  });

  it('throw arm: the error check-in settles BEFORE the wrapper promise rejects', async () => {
    // A throwing inner() usually has not responded; Vercel's 500 only goes
    // out once this promise rejects. Awaiting the error POST first makes
    // its delivery deterministic instead of relying on the waitUntil hold.
    let releaseErrorPost!: () => void;
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 202 })) // in_progress
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseErrorPost = () => {
              resolve(new Response('', { status: 202 }));
            };
          }),
      );
    const wrapped = withCronCheckin(
      'checkin-job',
      vi.fn(async () => {
        throw new Error('inner exploded');
      }),
    );

    const run = wrapped(authedReq(), mockResponse());
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'error' });
    // The error POST is in flight, so the rejection must still be pending.
    expect(await hasSettled(run)).toBe(false);

    releaseErrorPost();
    await expect(run).rejects.toThrow('inner exploded');
  });

  it('a hung completion check-in is bounded by the 5 s fetch abort', async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 202 })) // in_progress
        .mockImplementationOnce(hangUntilAborted); // completion hangs
      const inner = vi.fn(async (_req, res) => {
        res.status(200).json({ ok: true });
      });
      const wrapped = withCronCheckin('checkin-job', inner);

      await wrapped(authedReq(), mockResponse());
      // [0] is the start-state write; [1] the hold.
      const completion = waitUntilCalls[1]!;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(await hasSettled(completion)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(completion).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a warning when Sentry returns non-2xx for a check-in', async () => {
    // 403 simulates a bad-DSN / project-mismatch scenario where the
    // POST is shaped right but Sentry refuses it. The wrapper must not
    // crash, but it MUST log so the next "why are timeouts firing?"
    // debug session has a clear breadcrumb.
    fetchMock.mockResolvedValue(new Response('forbidden', { status: 403 }));
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);
    // The completion is under waitUntil; let it land before asserting.
    await Promise.all(waitUntilCalls);

    expect(res._status).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        monitorSlug: 'checkin-job',
        httpStatus: 403,
      }),
      'sentry check-in rejected',
    );
  });

  it('serializes failureIssueThreshold on monitor_config upsert', async () => {
    // High-frequency monitors carry an elevated failureIssueThreshold
    // in the monitor_config block so Sentry waits for 3 consecutive
    // misses before opening an issue. This silences transient noise
    // (~5% miss rate from stale keep-alive sockets) while still
    // detecting real outages (3 consecutive misses on every-minute
    // crons = 3min of no completions).
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('high-freq-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    const calls = getCheckInCalls();
    expect(calls).toHaveLength(2);
    // The first check-in (in_progress) carries the monitor_config
    // upsert — that's where Sentry reads our failure-issue threshold.
    expect(calls[0]!.body).toMatchObject({
      status: 'in_progress',
      monitor_config: { failure_issue_threshold: 3 },
    });
    // We send default keep-alive headers (no Connection: close).
    // Verified by negative-assertion to lock the revert from
    // commit 62365e9e in place; Sentry's edge rejects fresh
    // TLS sessions under burst, producing 100% miss rate.
    for (const c of calls) {
      expect(c.headers).toMatchObject({ 'Content-Type': 'application/json' });
      expect(c.headers).not.toHaveProperty('Connection');
    }
  });

  it('does not POST when SENTRY_DSN is unset (degrades gracefully)', async () => {
    delete process.env.SENTRY_DSN;
    _resetDsnCacheForTest();
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    // Handler still ran; Sentry just doesn't get a check-in this round.
    expect(inner).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a DSN with no project id',
      'https://abcdef0123456789@o111111.ingest.us.sentry.io',
    ],
    [
      'a DSN with no public key',
      'https://o111111.ingest.us.sentry.io/4511060900642816',
    ],
    ['a string that is not a URL', 'not a dsn'],
  ])('does not POST, and the cron still runs, with %s', async (_name, dsn) => {
    process.env.SENTRY_DSN = dsn;
    _resetDsnCacheForTest();
    const inner = vi.fn(async (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const wrapped = withCronCheckin('checkin-job', inner);

    const res = mockResponse();
    await wrapped(authedReq(), res);

    expect(inner).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still releases the waitUntil hold when the completion check-in itself rejects', async () => {
    // sentryCheckInDirect swallows every fetch failure, so the one way its
    // completion call rejects is a platform throw before its try: here the
    // second AbortController construction (the first is the in_progress one).
    const RealAbortController = globalThis.AbortController;
    let constructed = 0;
    globalThis.AbortController = class extends RealAbortController {
      constructor() {
        constructed += 1;
        if (constructed === 2) throw new Error('no abort controller');
        super();
      }
    };
    try {
      const inner = vi.fn(async (_req, res) => {
        res.status(200).json({ ok: true });
      });
      const wrapped = withCronCheckin('checkin-job', inner);

      const res = mockResponse();
      await wrapped(authedReq(), res);

      expect(res._status).toBe(200);
      // Only the in_progress check-in reached fetch.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // The hold placeholder (after the start-state write) settles instead of
      // pinning the instance, and nothing rejects into waitUntil.
      await expect(waitUntilCalls[1]).resolves.toBeUndefined();
    } finally {
      globalThis.AbortController = RealAbortController;
    }
  });
});

// ============================================================
// Production gate — check-ins go out only when VERCEL_ENV is 'production'
// ============================================================
//
// The Sentry SDK in sentry.ts is enabled only when
// `VERCEL_ENV === 'production'`; the direct check-in POST has to match, or a
// preview deployment or a local `vercel dev` run that has `SENTRY_DSN` set
// would check in for the production monitors. The gate is `=== 'production'`,
// not "is set", so the cases below include values that are set but are not
// production.
describe('check-ins go out only when VERCEL_ENV is production', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cronGuard).mockReset();
    waitUntilCalls.length = 0;
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('', { status: 202 }));
    vi.stubEnv('SENTRY_DSN', TEST_DSN);
    vi.stubEnv('CRON_SECRET', TEST_CRON_SECRET);
    _resetDsnCacheForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * One authenticated run through each path that sends check-ins. Each
   * returns the response and asserts the cron itself still ran (or was
   * skipped on purpose), so "no fetch" can't come from a run that never
   * started.
   */
  const RUNS = {
    'withCronInstrumentation run': async () => {
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const handler = vi.fn(async () => ({ status: 'success' as const }));
      const res = mockResponse();
      await withCronInstrumentation('monitored-job', handler)(
        mockRequest(),
        res,
      );
      expect(handler).toHaveBeenCalledTimes(1);
      return res;
    },
    'withCronInstrumentation skip': async () => {
      vi.mocked(cronGuard).mockImplementation(realCronGuard);
      const handler = vi.fn();
      const res = mockResponse();
      await withCronInstrumentation('monitored-job', handler, {
        timeCheck: () => false,
      })(authedCronReq(), res);
      expect(handler).not.toHaveBeenCalled();
      expect(res._json).toMatchObject({ skipped: true });
      return res;
    },
    'withCronCheckin run': async () => {
      const inner = vi.fn(async (_req, res) => {
        res.status(200).json({ ok: true });
      });
      const res = mockResponse();
      await withCronCheckin('checkin-job', inner)(authedCronReq(), res);
      expect(inner).toHaveBeenCalledTimes(1);
      return res;
    },
  };
  const runNames = Object.keys(RUNS) as Array<keyof typeof RUNS>;

  it.each(runNames)(
    '%s sends in_progress then ok when VERCEL_ENV is production',
    async (name) => {
      vi.stubEnv('VERCEL_ENV', 'production');

      const res = await RUNS[name]();

      expect(res._status).toBe(200);
      expect(getCheckInCalls().map((c) => c.body.status)).toEqual([
        'in_progress',
        'ok',
      ]);
    },
  );

  const NOT_PRODUCTION = [
    ['unset', undefined],
    ['preview', 'preview'],
    ['development', 'development'],
  ] as const;

  it.each(
    runNames.flatMap((name) =>
      NOT_PRODUCTION.map(([label, value]) => [name, label, value] as const),
    ),
  )('%s sends nothing when VERCEL_ENV is %s', async (name, _label, value) => {
    vi.stubEnv('VERCEL_ENV', value);

    const res = await RUNS[name]();

    expect(res._status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ============================================================
// cron_health events and the deadline alarm (Phase 1b)
// ============================================================
//
// Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1b.
// Every failed run files exactly one Sentry message, fingerprinted per job
// and tagged `component: cron_health`, so one alert rule can later stand in
// for the per-job monitors. The deadline alarm covers a run killed at its
// time limit, which sends nothing else. None of it may change a cron's
// response, status or Axiom report.

const ALARM_LEAD_MS = 5_000;

/** A pause the cron's own work takes; runs on the fake clock when faked. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function resetForCronHealth(): void {
  vi.clearAllMocks();
  vi.mocked(cronGuard).mockReset();
  waitUntilCalls.length = 0;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response('', { status: 202 }));
  vi.stubEnv('SENTRY_DSN', TEST_DSN);
  vi.stubEnv('CRON_SECRET', TEST_CRON_SECRET);
  vi.stubEnv('VERCEL_ENV', 'production');
  _resetDsnCacheForTest();
}

function teardownCronHealth(): void {
  // mockReset restores each factory implementation, so a deadline or a
  // throwing capture set by one test cannot reach the next.
  vi.mocked(getDeadline).mockReset();
  vi.mocked(Sentry.captureMessage).mockReset();
  vi.mocked(Sentry.flush).mockReset().mockResolvedValue(true);
  vi.mocked(startCronRun).mockReset();
  vi.mocked(endCronRun).mockReset();
  vi.mocked(countCronFailure).mockReset();
  vi.mocked(cronAlertThreshold).mockReset();
  vi.unstubAllEnvs();
  vi.useRealTimers();
}

/** Make getDeadline report a time limit `ms` from now. */
function deadlineIn(ms: number): void {
  vi.mocked(getDeadline).mockReturnValue(new Date(Date.now() + ms));
}

describe('cron_health events: withCronInstrumentation', () => {
  beforeEach(resetForCronHealth);
  afterEach(teardownCronHealth);

  it('a returned status error files cron-status-error with the run message and metadata', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const wrapped = withCronInstrumentation('monitored-job', async () => ({
      status: 'error' as const,
      message: 'every leg failed',
      metadata: { failed: 3, total: 3 },
    }));
    const res = mockResponse();

    await wrapped(mockRequest(), res);

    expectOneCronHealth(
      'monitored-job',
      'cron-status-error',
      'error',
      'Cron monitored-job returned status error',
      { message: 'every leg failed', metadata: { failed: 3, total: 3 } },
    );
    // The response and the Axiom report are what they were before.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'monitored-job',
      status: 'error',
      message: 'every leg failed',
      failed: 3,
      total: 3,
    });
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitored-job',
      expect.objectContaining({ status: 'error', failed: 3, total: 3 }),
    );
    // One flush carries the event.
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a returned status error files for a job with no SCHEDULE_MAP entry too, with no check-in', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const wrapped = withCronInstrumentation('not-in-map', async () => ({
      status: 'error' as const,
    }));

    await wrapped(mockRequest(), mockResponse());

    expectOneCronHealth(
      'not-in-map',
      'cron-status-error',
      'error',
      'Cron not-in-map returned status error',
      { message: undefined, metadata: undefined },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['success', 'partial', 'skipped'] as const)(
    'a returned status %s files nothing',
    async (status) => {
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const wrapped = withCronInstrumentation('monitored-job', async () => ({
        status,
      }));
      const res = mockResponse();

      await wrapped(mockRequest(), res);

      expect(res._status).toBe(200);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['an Error', new Error('handler exploded'), 'Error', 'handler exploded'],
    ['a TypeError', new TypeError('fetch failed'), 'TypeError', 'fetch failed'],
    ['a non-Error value', 'plain string', 'string', 'plain string'],
  ])(
    'a thrown %s keeps today’s captureException and files cron-exception',
    async (_label, thrown, name, message) => {
      vi.mocked(cronGuard).mockReturnValue(guardOk);
      const wrapped = withCronInstrumentation('monitored-job', () =>
        Promise.reject(thrown),
      );
      const res = mockResponse();

      await wrapped(mockRequest(), res);

      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(thrown);
      expectOneCronHealth(
        'monitored-job',
        'cron-exception',
        'error',
        `Cron monitored-job threw ${name}`,
        { name, message },
      );
      expect(res._status).toBe(500);
      expect(res._json).toEqual({
        job: 'monitored-job',
        error: 'Internal error',
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'monitored-job',
        expect.objectContaining({ status: 'error', message }),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it('a TransientDbError: warning log, cron.db_timeout and a warning-level cron-db-timeout event, no captureException', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const wrapped = withCronInstrumentation('monitored-job', () =>
      withDbRetry(() => Promise.reject(new Error('db attempt timeout')), 0),
    );
    const res = mockResponse();

    await wrapped(mockRequest(), res);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ name: 'TransientDbError' }) as unknown,
      }),
      'monitored-job transient db timeout',
    );
    expect(metrics.cronDbTimeout).toHaveBeenCalledWith('monitored-job');
    expectOneCronHealth(
      'monitored-job',
      'cron-db-timeout',
      'warning',
      'Cron monitored-job hit a database timeout',
      { name: 'TransientDbError', message: 'db attempt timeout' },
    );
    expect(res._status).toBe(500);
  });

  it('a capture that throws leaves the 500 response alone and logs a warning', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
      throw new TypeError('Sentry.captureMessage is not a function');
    });
    const wrapped = withCronInstrumentation('monitored-job', () =>
      Promise.reject(new Error('handler exploded')),
    );
    const res = mockResponse();

    await wrapped(mockRequest(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      job: 'monitored-job',
      error: 'Internal error',
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expectReportingFailureLogged('monitored-job');
  });

  // An authenticated 405 is a good end of the run's state, with a flush and no
  // event: see "per-run state and the cron.alert tag" below.
  it('cronGuard 401 (wrong bearer) files nothing and flushes nothing', async () => {
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    const res = mockResponse();

    await withCronInstrumentation('monitored-job', vi.fn(), {
      timeCheck: () => true,
    })(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer not-the-secret' },
      }),
      res,
    );

    expect(res._status).toBe(401);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.flush).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(getDeadline).not.toHaveBeenCalled();
  });

  it('an out-of-window skip files nothing, but flushes', async () => {
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    const res = mockResponse();

    await withCronInstrumentation('monitored-job', vi.fn(), {
      timeCheck: () => false,
    })(authedCronReq(), res);

    expect(res._json).toEqual({ skipped: true, reason: 'Outside time window' });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
  });

  it('a dynamicTimeCheck skip files nothing, but flushes', async () => {
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    const res = mockResponse();

    await withCronInstrumentation('monitored-job', vi.fn(), {
      dynamicTimeCheck: () => ({ run: false, reason: 'off-regime slot' }),
    })(mockRequest(), res);

    expect(res._json).toMatchObject({ status: 'skipped', skipped: true });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
  });

  it('a guard rejection that leaves a status below 500 files nothing', async () => {
    // The status is the mock response's default 200: nothing was written.
    vi.mocked(cronGuard).mockReturnValue(null);

    await withCronInstrumentation('monitored-job', vi.fn())(
      mockRequest(),
      mockResponse(),
    );

    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.flush).not.toHaveBeenCalled();
  });
});

describe('cron_health events: withCronCheckin', () => {
  beforeEach(resetForCronHealth);
  afterEach(teardownCronHealth);

  const respondWith =
    (status: number) =>
    async (_req: VercelRequest, res: VercelResponse): Promise<void> => {
      res.status(status).json({ status });
    };

  it('a throw: today’s error check-in, a new captureException and a cron-exception event, then the rethrow', async () => {
    const boom = new Error('inner exploded');
    const wrapped = withCronCheckin('checkin-job', async () => {
      throw boom;
    });

    await expect(wrapped(authedCronReq(), mockResponse())).rejects.toBe(boom);
    // The rethrow does not wait for the end task, which files the event under
    // the hold: the start-state write, then the hold.
    expect(waitUntilCalls).toHaveLength(2);
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: boom }),
      'checkin-job error',
    );
    expectOneCronHealth(
      'checkin-job',
      'cron-exception',
      'error',
      'Cron checkin-job threw Error',
      { name: 'Error', message: 'inner exploded' },
    );
    expect(getCheckInCalls().map((c) => c.body.status)).toEqual([
      'in_progress',
      'error',
    ]);
    // The hold carries the flush.
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
  });

  it('a TransientDbError: warning log, cron.db_timeout and a warning-level cron-db-timeout event, no captureException, then the rethrow', async () => {
    const wrapped = withCronCheckin('checkin-job', () =>
      withDbRetry(() => Promise.reject(new Error('fetch failed')), 0),
    );

    await expect(wrapped(authedCronReq(), mockResponse())).rejects.toThrow(
      'fetch failed',
    );
    // The end task files the event under the hold.
    await Promise.all(waitUntilCalls);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ name: 'TransientDbError' }) as unknown,
      }),
      'checkin-job transient db timeout',
    );
    expect(metrics.cronDbTimeout).toHaveBeenCalledWith('checkin-job');
    expectOneCronHealth(
      'checkin-job',
      'cron-db-timeout',
      'warning',
      'Cron checkin-job hit a database timeout',
      { name: 'TransientDbError', message: 'fetch failed' },
    );
    expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'error' });
  });

  it.each([502, 500, 400])(
    'a %s response files cron-status-error and keeps the response as written',
    async (status) => {
      const wrapped = withCronCheckin('checkin-job', respondWith(status));
      const res = mockResponse();

      await wrapped(authedCronReq(), res);

      expect(res._status).toBe(status);
      expect(res._json).toEqual({ status });
      expectOneCronHealth(
        'checkin-job',
        'cron-status-error',
        'error',
        `Cron checkin-job responded ${status}`,
        { status },
      );
      expect(Sentry.captureException).not.toHaveBeenCalled();
      await Promise.all(waitUntilCalls);
      expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'error' });
    },
  );

  it.each([200, 204, 304])('a %s response files nothing', async (status) => {
    const wrapped = withCronCheckin('checkin-job', respondWith(status));

    await wrapped(authedCronReq(), mockResponse());

    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(['checkin-job', 'not-in-map-checkin'])(
    'an unauthenticated request to %s gets nothing at all, even when it answers 500',
    async (job) => {
      deadlineIn(60_000);
      const inner = vi.fn(respondWith(500));
      const res = mockResponse();

      await withCronCheckin(job, inner)(mockRequest(), res);

      expect(inner).toHaveBeenCalledTimes(1);
      expect(res._status).toBe(500);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.flush).not.toHaveBeenCalled();
      expect(waitUntil).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getDeadline).not.toHaveBeenCalled();
      expect(metrics.cronDeadlineBudget).not.toHaveBeenCalled();
    },
  );

  it('an unmapped job answering 500 is captured, with no check-in', async () => {
    const wrapped = withCronCheckin('not-in-map-checkin', respondWith(500));
    const res = mockResponse();

    await wrapped(authedCronReq(), res);

    expect(res._status).toBe(500);
    expectOneCronHealth(
      'not-in-map-checkin',
      'cron-status-error',
      'error',
      'Cron not-in-map-checkin responded 500',
      { status: 500 },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an unmapped job that throws is captured and rethrown, with no check-in', async () => {
    const boom = new Error('inner exploded');
    const wrapped = withCronCheckin('not-in-map-checkin', async () => {
      throw boom;
    });

    await expect(wrapped(authedCronReq(), mockResponse())).rejects.toBe(boom);
    // The end task files the event under the hold ([1], after the start).
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();

    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
    expectOneCronHealth(
      'not-in-map-checkin',
      'cron-exception',
      'error',
      'Cron not-in-map-checkin threw Error',
      { name: 'Error', message: 'inner exploded' },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the hold is released only once both the completion check-in and the flush have settled', async () => {
    let releaseFlush!: () => void;
    vi.mocked(Sentry.flush).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseFlush = () => {
            resolve(true);
          };
        }),
    );
    const wrapped = withCronCheckin('checkin-job', respondWith(200));

    // The promise waits for the end task, which ends with the flush, so it
    // is not awaited until the flush is released.
    const run = wrapped(authedCronReq(), mockResponse());
    await vi.waitFor(() => {
      expect(Sentry.flush).toHaveBeenCalledWith(2000);
    });
    // The start-state write, then the hold.
    expect(waitUntilCalls).toHaveLength(2);
    const hold = waitUntilCalls[1]!;
    // The completion POST has landed (the fetch mock answers at once), but
    // the flush is still draining: the instance must stay alive for it.
    expect(await hasSettled(hold)).toBe(false);
    expect(getCheckInCalls()[1]!.body).toMatchObject({ status: 'ok' });

    releaseFlush();
    await run;
    await expect(hold).resolves.toBeUndefined();
  });

  it('a flush that throws synchronously still releases the hold and logs a warning', async () => {
    vi.mocked(Sentry.flush).mockImplementationOnce(() => {
      throw new Error('flush exploded');
    });
    const wrapped = withCronCheckin('checkin-job', respondWith(200));
    const res = mockResponse();

    await wrapped(authedCronReq(), res);

    expect(res._status).toBe(200);
    // [0] is the start-state write; [1] the hold.
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();
    expectReportingFailureLogged('checkin-job');
  });

  it('a captureException that throws does not replace the rethrown error', async () => {
    vi.mocked(Sentry.captureException).mockImplementationOnce(() => {
      throw new TypeError('Sentry.captureException is not a function');
    });
    const boom = new Error('inner exploded');
    const wrapped = withCronCheckin('checkin-job', async () => {
      throw boom;
    });

    await expect(wrapped(authedCronReq(), mockResponse())).rejects.toBe(boom);
    // [0] is the start-state write; [1] the hold, which settles.
    await expect(waitUntilCalls[1]).resolves.toBeUndefined();

    // The failure was recorded before the throwing capture, so the end task
    // still files its cron_health event.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expectReportingFailureLogged('checkin-job');
  });
});

describe('deadline alarm', () => {
  beforeEach(resetForCronHealth);
  afterEach(teardownCronHealth);

  interface AlarmWrapper {
    /** Start one authenticated run of `job`; it succeeds once `work` resolves. */
    start: (
      job: string,
      work: () => Promise<void>,
    ) => { res: ReturnType<typeof mockResponse>; run: Promise<void> };
    /** The success body that run answers with. */
    body: (job: string) => Record<string, unknown>;
  }

  /** One authenticated run under each wrapper; `work` is the cron's body. */
  const WRAPPERS: Record<
    'withCronInstrumentation' | 'withCronCheckin',
    AlarmWrapper
  > = {
    withCronInstrumentation: {
      start(job, work) {
        vi.mocked(cronGuard).mockReturnValue(guardOk);
        const res = mockResponse();
        const run = withCronInstrumentation(job, async () => {
          await work();
          return { status: 'success' as const };
        })(mockRequest(), res);
        return { res, run };
      },
      body: (job) => ({ job, status: 'success' }),
    },
    withCronCheckin: {
      start(job, work) {
        const res = mockResponse();
        const run = withCronCheckin(job, async (_req, r) => {
          await work();
          r.status(200).json({ ok: true });
        })(authedCronReq(), res);
        return { res, run };
      },
      body: () => ({ ok: true }),
    },
  };
  const wrapperNames = Object.keys(WRAPPERS) as Array<keyof typeof WRAPPERS>;
  const UNMAPPED = {
    withCronInstrumentation: 'not-in-map',
    withCronCheckin: 'not-in-map-checkin',
  };
  const MAPPED = {
    withCronInstrumentation: 'monitored-job',
    withCronCheckin: 'checkin-job',
  };

  it.each(
    wrapperNames.flatMap((name) => [
      [name, MAPPED[name], 'mapped'] as const,
      [name, UNMAPPED[name], 'unmapped'] as const,
    ]),
  )(
    '%s: an alarm that fires files cron-deadline for %s (%s) and hands a flush to waitUntil',
    async (name, job, mapping) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      const { res, run } = WRAPPERS[name].start(job, () => sleep(58_000));

      await vi.advanceTimersByTimeAsync(60_000 - ALARM_LEAD_MS - 1);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.flush).not.toHaveBeenCalled();
      const handOffsBefore = waitUntilCalls.length;

      await vi.advanceTimersByTimeAsync(1);
      // The alarm's work is handed off at once, because the instance may be
      // killed soon: the count, the event, then the flush. It never rejects.
      expect(waitUntilCalls).toHaveLength(handOffsBefore + 1);
      await expect(waitUntilCalls.at(-1)).resolves.toBeUndefined();
      expectOneCronHealth(
        job,
        'cron-deadline',
        'error',
        `Cron ${job} was still running 5 s before its time limit`,
        {},
      );
      expect(Sentry.flush).toHaveBeenCalledTimes(1);
      expect(Sentry.flush).toHaveBeenCalledWith(2000);

      await vi.advanceTimersByTimeAsync(3_000);
      await run;
      // The run then finished normally: response unchanged, no second event.
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject(WRAPPERS[name].body(job));
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      if (mapping === 'unmapped') {
        expect(fetchMock).not.toHaveBeenCalled();
      } else {
        expect(getCheckInCalls().map((c) => c.body.status)).toEqual([
          'in_progress',
          'ok',
        ]);
      }
    },
  );

  it.each(wrapperNames)(
    '%s: an alarm is cleared when the run settles and never fires afterwards',
    async (name) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      const { res, run } = WRAPPERS[name].start(MAPPED[name], () =>
        sleep(1_000),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      await run;
      await Promise.all(waitUntilCalls);
      expect(res._status).toBe(200);
      // No timer is left behind: the alarm was cleared, not merely late.
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    },
  );

  // Every exit, not just success, must clear the alarm: an instance that
  // Fluid Compute keeps alive for other requests would otherwise file a false
  // cron-deadline for a run that ended long before.
  const EXITS: Array<{
    exit: string;
    events: number;
    run: () => Promise<unknown>;
  }> = [
    {
      exit: 'withCronInstrumentation out-of-window skip',
      events: 0,
      run: () => {
        vi.mocked(cronGuard).mockImplementation(realCronGuard);
        return withCronInstrumentation('monitored-job', vi.fn(), {
          timeCheck: () => false,
        })(authedCronReq(), mockResponse());
      },
    },
    {
      exit: 'withCronInstrumentation dynamicTimeCheck skip',
      events: 0,
      run: () => {
        vi.mocked(cronGuard).mockReturnValue(guardOk);
        return withCronInstrumentation('monitored-job', vi.fn(), {
          dynamicTimeCheck: () => ({ run: false, reason: 'off-regime slot' }),
        })(mockRequest(), mockResponse());
      },
    },
    {
      exit: 'withCronInstrumentation thrown error',
      events: 1,
      run: () => {
        vi.mocked(cronGuard).mockReturnValue(guardOk);
        return withCronInstrumentation('monitored-job', async () => {
          throw new Error('handler exploded');
        })(mockRequest(), mockResponse());
      },
    },
    {
      exit: 'withCronInstrumentation returned status error',
      events: 1,
      run: () => {
        vi.mocked(cronGuard).mockReturnValue(guardOk);
        return withCronInstrumentation('monitored-job', async () => ({
          status: 'error' as const,
        }))(mockRequest(), mockResponse());
      },
    },
    {
      exit: 'withCronCheckin throw',
      events: 1,
      run: () =>
        withCronCheckin('checkin-job', async () => {
          throw new Error('inner exploded');
        })(authedCronReq(), mockResponse()).catch(() => undefined),
    },
  ];

  it.each(EXITS.map((e) => [e.exit, e] as const))(
    'the %s clears the alarm, which never fires afterwards',
    async (_exit, { run, events }) => {
      vi.useFakeTimers();
      deadlineIn(60_000);

      await run();
      await Promise.all(waitUntilCalls);
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(events);
      // No timer is left behind: the alarm was cleared, not merely late.
      expect(vi.getTimerCount()).toBe(0);

      const handOffs = waitUntilCalls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(events);
      expect(waitUntilCalls).toHaveLength(handOffs);
    },
  );

  it.each(
    wrapperNames.flatMap((name) =>
      (
        ['getDeadline', 'cronDeadlineBudget', 'cronDeadlineMissing'] as const
      ).map((failing) => [name, failing] as const),
    ),
  )(
    '%s: a %s that throws leaves the run, the response and the hold alone and logs a warning',
    async (name, failing) => {
      const thrown = new TypeError(`${failing} failed`);
      const fail = (): never => {
        throw thrown;
      };
      if (failing === 'getDeadline') {
        vi.mocked(getDeadline).mockImplementation(fail);
      } else {
        // The budget is recorded only when a deadline exists.
        if (failing === 'cronDeadlineBudget') deadlineIn(60_000);
        vi.mocked(metrics[failing]).mockImplementationOnce(fail);
      }
      const job = MAPPED[name];
      const work = vi.fn(async () => undefined);
      const { res, run } = WRAPPERS[name].start(job, work);

      await run;

      expect(work).toHaveBeenCalledTimes(1);
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject(WRAPPERS[name].body(job));
      expect(logger.warn).toHaveBeenCalledWith(
        { err: thrown, job },
        'cron health reporting failed',
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      // withCronCheckin's hold is its second hand-off, after the start-state
      // write; it must still end.
      if (name === 'withCronCheckin') {
        await expect(waitUntilCalls[1]).resolves.toBeUndefined();
      }
    },
  );

  it.each(wrapperNames)(
    '%s: an alarm whose capture throws leaves the response and status alone and logs a warning',
    async (name) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
        throw new TypeError('Sentry.captureMessage is not a function');
      });
      const job = MAPPED[name];
      const { res, run } = WRAPPERS[name].start(job, () => sleep(58_000));

      await vi.advanceTimersByTimeAsync(58_000);
      await run;

      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expectReportingFailureLogged(job);
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject(WRAPPERS[name].body(job));
    },
  );

  it.each(wrapperNames)(
    '%s: no alarm when getDeadline returns undefined, and cron.deadline_missing is counted',
    async (name) => {
      vi.useFakeTimers();
      const job = MAPPED[name];
      const { res, run } = WRAPPERS[name].start(job, () => sleep(10_000));

      await vi.advanceTimersByTimeAsync(1);
      // Only the cron's own pause is pending: no alarm timer was armed.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await run;

      expect(res._status).toBe(200);
      expect(getDeadline).toHaveBeenCalledTimes(1);
      expect(metrics.cronDeadlineMissing).toHaveBeenCalledTimes(1);
      expect(metrics.cronDeadlineMissing).toHaveBeenCalledWith(job);
      expect(metrics.cronDeadlineBudget).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    },
  );

  it.each(
    wrapperNames.flatMap((name) =>
      [ALARM_LEAD_MS, ALARM_LEAD_MS - 1_000, 0].map(
        (budgetMs) => [name, budgetMs] as const,
      ),
    ),
  )(
    '%s: no alarm when the deadline is %i ms away (ALARM_LEAD_MS or less), with the budget still recorded',
    async (name, budgetMs) => {
      vi.useFakeTimers();
      deadlineIn(budgetMs);
      const job = MAPPED[name];
      const { res, run } = WRAPPERS[name].start(job, () => sleep(10_000));

      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await run;

      expect(res._status).toBe(200);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(metrics.cronDeadlineBudget).toHaveBeenCalledWith(job, budgetMs);
      expect(metrics.cronDeadlineMissing).not.toHaveBeenCalled();
    },
  );

  it.each(wrapperNames)(
    '%s: a deadline 1 ms past ALARM_LEAD_MS arms the alarm',
    async (name) => {
      vi.useFakeTimers();
      deadlineIn(ALARM_LEAD_MS + 1);
      const job = MAPPED[name];
      const { run } = WRAPPERS[name].start(job, () => sleep(10_000));

      await vi.advanceTimersByTimeAsync(1);
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await run;
    },
  );

  it.each(wrapperNames)(
    '%s: cron.deadline_budget_ms is recorded with the job attribute when a deadline exists',
    async (name) => {
      vi.useFakeTimers();
      deadlineIn(300_000);
      const job = MAPPED[name];
      const { run } = WRAPPERS[name].start(job, () => sleep(1_000));

      await vi.advanceTimersByTimeAsync(1_000);
      await run;

      expect(metrics.cronDeadlineBudget).toHaveBeenCalledTimes(1);
      expect(metrics.cronDeadlineBudget).toHaveBeenCalledWith(job, 300_000);
      expect(metrics.cronDeadlineMissing).not.toHaveBeenCalled();
    },
  );

  it('withCronCheckin: an arm that lands inside the lead window fires at once, with no negative-timeout warning', async () => {
    // Only Date is faked, so the alarm's setTimeout is Node's own: a
    // negative delay would raise TimeoutNegativeWarning.
    vi.useFakeTimers({ toFake: ['Date'] });
    const emitWarning = vi.spyOn(process, 'emitWarning');
    try {
      deadlineIn(8_000);
      // The in_progress POST takes 4 s, so the arm lands 1 s inside the
      // 5 s lead window while the 8 s budget is still above it.
      fetchMock.mockImplementation(async (_url, init) => {
        if (checkInStatus(init) === 'in_progress') {
          vi.setSystemTime(Date.now() + 4_000);
        }
        return new Response('', { status: 202 });
      });
      let finishWork!: () => void;
      const res = mockResponse();
      const run = withCronCheckin('checkin-job', async (_req, r) => {
        await new Promise<void>((resolve) => {
          finishWork = resolve;
        });
        r.status(200).json({ ok: true });
      })(authedCronReq(), res);

      // A few real milliseconds: enough for a 0 ms timer, not for 1 s.
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(metrics.cronDeadlineBudget).toHaveBeenCalledWith(
        'checkin-job',
        8_000,
      );
      expectOneCronHealth(
        'checkin-job',
        'cron-deadline',
        'error',
        'Cron checkin-job was still running 5 s before its time limit',
        {},
      );

      finishWork();
      await run;
      expect(res._status).toBe(200);
      expect(res._json).toEqual({ ok: true });
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      const warnings = emitWarning.mock.calls.map((args) =>
        args.map(String).join(' '),
      );
      expect(
        warnings.filter((w) => w.includes('TimeoutNegativeWarning')),
      ).toEqual([]);
    } finally {
      emitWarning.mockRestore();
    }
  });

  it.each(wrapperNames)(
    '%s: a slow in_progress check-in counts against the budget, which runs from the run start',
    async (name) => {
      vi.useFakeTimers();
      const IN_PROGRESS_MS = 3_000;
      deadlineIn(60_000);
      fetchMock.mockImplementation(async (_url, init) => {
        if (checkInStatus(init) === 'in_progress') await sleep(IN_PROGRESS_MS);
        return new Response('', { status: 202 });
      });
      const job = MAPPED[name];
      const { res, run } = WRAPPERS[name].start(job, () => sleep(58_000));

      await vi.advanceTimersByTimeAsync(IN_PROGRESS_MS);
      // Deadline minus run start, not minus the end of the POST.
      expect(metrics.cronDeadlineBudget).toHaveBeenCalledTimes(1);
      expect(metrics.cronDeadlineBudget).toHaveBeenCalledWith(job, 60_000);

      // The alarm still fires ALARM_LEAD_MS before the deadline itself.
      await vi.advanceTimersByTimeAsync(
        60_000 - ALARM_LEAD_MS - IN_PROGRESS_MS - 1,
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expectOneCronHealth(
        job,
        'cron-deadline',
        'error',
        `Cron ${job} was still running 5 s before its time limit`,
        {},
      );

      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject(WRAPPERS[name].body(job));
    },
  );

  it.each(
    wrapperNames.flatMap((name) =>
      (['preview', 'development', undefined] as const).map(
        (env) => [name, env] as const,
      ),
    ),
  )(
    '%s: outside production (VERCEL_ENV %s) there is no alarm and no budget metric',
    async (name, env) => {
      vi.useFakeTimers();
      vi.stubEnv('VERCEL_ENV', env);
      deadlineIn(60_000);
      const job = MAPPED[name];
      const { res, run } = WRAPPERS[name].start(job, () => sleep(58_000));

      await vi.advanceTimersByTimeAsync(58_000);
      await run;

      expect(res._status).toBe(200);
      expect(getDeadline).not.toHaveBeenCalled();
      expect(metrics.cronDeadlineBudget).not.toHaveBeenCalled();
      expect(metrics.cronDeadlineMissing).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    },
  );

  it('withCronInstrumentation: once the alarm has fired, the run’s exception files no second event', async () => {
    vi.useFakeTimers();
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    deadlineIn(60_000);
    const boom = new Error('killed late');
    const res = mockResponse();
    const run = withCronInstrumentation('monitored-job', async () => {
      await sleep(58_000);
      throw boom;
    })(mockRequest(), res);

    await vi.advanceTimersByTimeAsync(58_000);
    await run;

    expectOneCronHealth(
      'monitored-job',
      'cron-deadline',
      'error',
      'Cron monitored-job was still running 5 s before its time limit',
      {},
    );
    // Today's handling of the throw is untouched.
    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
    expect(res._status).toBe(500);
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitored-job',
      expect.objectContaining({ status: 'error', message: 'killed late' }),
    );
  });

  it('withCronInstrumentation: once the alarm has fired, a returned status error files no second event', async () => {
    vi.useFakeTimers();
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    deadlineIn(60_000);
    const run = withCronInstrumentation('monitored-job', async () => {
      await sleep(58_000);
      return { status: 'error' as const };
    })(mockRequest(), mockResponse());

    await vi.advanceTimersByTimeAsync(58_000);
    await run;

    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureMessage).mock.calls[0]![1]).toMatchObject({
      tags: { 'cron.failure': 'cron-deadline' },
    });
  });

  it('withCronCheckin: once the alarm has fired, neither a 5xx nor a throw files a second event', async () => {
    vi.useFakeTimers();
    deadlineIn(60_000);
    const res = mockResponse();
    const run = withCronCheckin('checkin-job', async (_req, r) => {
      await sleep(58_000);
      r.status(500).json({ error: 'late' });
    })(authedCronReq(), res);

    await vi.advanceTimersByTimeAsync(58_000);
    await run;

    expect(res._status).toBe(500);
    expectOneCronHealth(
      'checkin-job',
      'cron-deadline',
      'error',
      'Cron checkin-job was still running 5 s before its time limit',
      {},
    );

    vi.mocked(Sentry.captureMessage).mockClear();
    deadlineIn(60_000);
    const boom = new Error('killed late');
    const throwing = withCronCheckin('checkin-job', async () => {
      await sleep(58_000);
      throw boom;
    })(authedCronReq(), mockResponse());
    const settled = expect(throwing).rejects.toBe(boom);

    await vi.advanceTimersByTimeAsync(58_000);
    await settled;

    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
  });

  it('withCronInstrumentation: an alarm whose capture threw still counts as fired, so the run’s exception files nothing', async () => {
    vi.useFakeTimers();
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    deadlineIn(60_000);
    vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
      throw new TypeError('Sentry.captureMessage is not a function');
    });
    const boom = new Error('killed late');
    const res = mockResponse();
    const run = withCronInstrumentation('monitored-job', async () => {
      await sleep(58_000);
      throw boom;
    })(mockRequest(), res);

    await vi.advanceTimersByTimeAsync(58_000);
    await run;

    // The alarm's one attempt, and no second capture from the end path.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureMessage).mock.calls[0]![1]).toMatchObject({
      tags: { 'cron.failure': 'cron-deadline' },
    });
    expectReportingFailureLogged('monitored-job');
    expect(Sentry.captureException).toHaveBeenCalledWith(boom);
    expect(res._status).toBe(500);
  });
});

// ============================================================
// Per-run state and the cron.alert tag (Phase 1c)
// ============================================================
//
// Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c item
// 4 and the "Each wrapper" bullets of its Tests list. An authenticated request
// writes its start state before anything else, and runs exactly one end task
// once it settles: `endCronRun` with the run's outcome, then, for a failed run,
// its cron_health event tagged `cron.alert` from the streak that end returned,
// then one flush. A deadline alarm counts the run itself, and the run's own end
// then neither counts it again nor files. cron-state.js and cron-jobs.js are
// mocked at the module boundary, so every streak here is a mock's, against the
// mocked threshold of 3.

/** A promise the test settles by hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Let every pending microtask and callback run. Real timers only. */
const drain = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** How `p` stands once everything pending has run. Real timers only. */
async function stateOf(
  p: Promise<unknown>,
): Promise<'pending' | 'resolved' | 'rejected'> {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  p.then(
    () => {
      state = 'resolved';
    },
    () => {
      state = 'rejected';
    },
  );
  await drain();
  return state;
}

/** Wait for the run, then for everything it handed to waitUntil. */
async function settleRun(run: Promise<void>): Promise<void> {
  await run;
  await Promise.all(waitUntilCalls);
}

/** How a test run ends: it answers well, it fails without a throw, or it throws. */
type RunEnd = 'good' | 'failed' | 'threw';

interface StateWrapper {
  job: string;
  /**
   * Start one authenticated run of `job` that waits for `work`, then ends as
   * `end` says. `run` never rejects: a withCronCheckin rethrow is caught.
   */
  start: (
    end: RunEnd,
    work?: () => Promise<void>,
  ) => { res: ReturnType<typeof mockResponse>; run: Promise<void> };
  /** The body a good or a failed run answers with. */
  body: (end: 'good' | 'failed') => Record<string, unknown>;
  /** The event a failed run and a thrown one file. */
  events: Record<
    'failed' | 'threw',
    { kind: string; message: string; extra: Record<string, unknown> }
  >;
  /** When the run's first step after its start was made (call order). */
  firstStepOrder: () => number | undefined;
}

const STATE_WRAPPERS: Record<
  'withCronInstrumentation' | 'withCronCheckin',
  StateWrapper
> = {
  withCronInstrumentation: {
    job: 'monitored-job',
    start(end, work = async () => undefined) {
      vi.mocked(cronGuard).mockImplementation(realCronGuard);
      const res = mockResponse();
      const run = withCronInstrumentation(
        'monitored-job',
        async () => {
          await work();
          if (end === 'threw') throw new Error('handler exploded');
          return {
            status:
              end === 'failed' ? ('error' as const) : ('success' as const),
          };
        },
        { timeCheck: () => true, requireApiKey: false },
      )(authedCronReq(), res);
      return { res, run };
    },
    body: (end) => ({
      job: 'monitored-job',
      status: end === 'failed' ? 'error' : 'success',
    }),
    events: {
      failed: {
        kind: 'cron-status-error',
        message: 'Cron monitored-job returned status error',
        extra: { message: undefined, metadata: undefined },
      },
      threw: {
        kind: 'cron-exception',
        message: 'Cron monitored-job threw Error',
        extra: { name: 'Error', message: 'handler exploded' },
      },
    },
    // cronGuard: the start comes before it.
    firstStepOrder: () => vi.mocked(cronGuard).mock.invocationCallOrder[0],
  },
  withCronCheckin: {
    job: 'checkin-job',
    start(end, work = async () => undefined) {
      const res = mockResponse();
      const run = withCronCheckin('checkin-job', async (_req, r) => {
        await work();
        if (end === 'threw') throw new Error('inner exploded');
        r.status(end === 'failed' ? 500 : 200).json({ end });
      })(authedCronReq(), res).catch(() => undefined);
      return { res, run };
    },
    body: (end) => ({ end }),
    events: {
      failed: {
        kind: 'cron-status-error',
        message: 'Cron checkin-job responded 500',
        extra: { status: 500 },
      },
      threw: {
        kind: 'cron-exception',
        message: 'Cron checkin-job threw Error',
        extra: { name: 'Error', message: 'inner exploded' },
      },
    },
    // The in_progress check-in POST: the start comes before it.
    firstStepOrder: () => fetchMock.mock.invocationCallOrder[0],
  },
};
const stateWrapperNames = Object.keys(STATE_WRAPPERS) as Array<
  keyof typeof STATE_WRAPPERS
>;

/** The `cron.alert` tag of the n-th `captureMessage` call, or null if none. */
function alertTagOf(n: number): string | null {
  const call = vi.mocked(Sentry.captureMessage).mock.calls[n];
  if (call == null) return null;
  const context = call[1] as unknown as { tags: Record<string, string> };
  return context.tags['cron.alert'] ?? null;
}

describe('per-run state and the cron.alert tag', () => {
  beforeEach(resetForCronHealth);
  afterEach(teardownCronHealth);

  // ── Start ──

  it.each(stateWrapperNames)(
    '%s: an authenticated run writes its start state before anything else, under waitUntil',
    async (name) => {
      const { job, start, firstStepOrder } = STATE_WRAPPERS[name];
      const started = deferred<undefined>();
      vi.mocked(startCronRun).mockReturnValueOnce(started.promise);

      const { run } = start('good');

      expect(startCronRun).toHaveBeenCalledTimes(1);
      expect(startCronRun).toHaveBeenCalledWith(job, expect.any(Number));
      const firstStep = firstStepOrder();
      expect(firstStep).toBeDefined();
      expect(vi.mocked(startCronRun).mock.invocationCallOrder[0]).toBeLessThan(
        firstStep!,
      );
      // The first hand-off is the start itself, held until the write lands.
      expect(waitUntilCalls).toHaveLength(1);
      const handOff = waitUntilCalls[0]!;
      expect(await hasSettled(handOff)).toBe(false);

      started.resolve(undefined);
      await settleRun(run);
      await expect(handOff).resolves.toBeUndefined();
    },
  );

  const GOOD_GUARD_ENDS: Array<
    [string, () => VercelRequest, WithCronInstrumentationOptions, number]
  > = [
    [
      'an out-of-window skip',
      () => authedCronReq(),
      { timeCheck: () => false, requireApiKey: false },
      200,
    ],
    [
      'a dynamicTimeCheck skip',
      () => authedCronReq(),
      {
        timeCheck: () => true,
        requireApiKey: false,
        dynamicTimeCheck: () => ({ run: false, reason: 'off-regime slot' }),
      },
      200,
    ],
    [
      'a 405 (an authenticated POST)',
      () =>
        mockRequest({
          method: 'POST',
          headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
        }),
      { timeCheck: () => true, requireApiKey: false },
      405,
    ],
  ];

  it.each(GOOD_GUARD_ENDS)(
    'withCronInstrumentation: %s writes its start state and ends ok, with no event and one flush',
    async (_label, makeReq, opts, status) => {
      vi.mocked(cronGuard).mockImplementation(realCronGuard);
      const handler = vi.fn();
      const res = mockResponse();

      await withCronInstrumentation(
        'monitored-job',
        handler,
        opts,
      )(makeReq(), res);

      expect(handler).not.toHaveBeenCalled();
      expect(res._status).toBe(status);
      expect(startCronRun).toHaveBeenCalledTimes(1);
      expect(startCronRun).toHaveBeenCalledWith(
        'monitored-job',
        expect.any(Number),
      );
      // A skip resets the streak, as its ok check-in resets a monitor.
      expect(endCronRun).toHaveBeenCalledTimes(1);
      expect(endCronRun).toHaveBeenCalledWith('monitored-job', 'ok');
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.flush).toHaveBeenCalledTimes(1);
      expect(Sentry.flush).toHaveBeenCalledWith(2000);
    },
  );

  it('withCronInstrumentation: a cronGuard 500 writes its start state, ends failed and files cron-guard-failed tagged by the streak', async () => {
    vi.stubEnv('UW_API_KEY', '');
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    vi.mocked(endCronRun).mockResolvedValueOnce(2);
    const handler = vi.fn();
    const res = mockResponse();

    await withCronInstrumentation('monitored-job', handler, {
      timeCheck: () => true,
    })(authedCronReq(), res);

    // Asserted straight after the await: the promise waits for the event.
    expect(handler).not.toHaveBeenCalled();
    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'UW_API_KEY not configured' });
    expect(startCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('monitored-job', 'failed');
    expectOneCronHealth(
      'monitored-job',
      'cron-guard-failed',
      'error',
      'Cron monitored-job could not start: responded 500',
      { status: 500 },
      'none',
    );
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    // No run started: no check-in and no alarm.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getDeadline).not.toHaveBeenCalled();
  });

  it('withCronInstrumentation: an unauthenticated request writes no state and files nothing', async () => {
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    const res = mockResponse();

    await withCronInstrumentation('monitored-job', vi.fn(), {
      timeCheck: () => true,
    })(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer not-the-secret' },
      }),
      res,
    );
    await drain();

    expect(res._status).toBe(401);
    expect(startCronRun).not.toHaveBeenCalled();
    expect(endCronRun).not.toHaveBeenCalled();
    expect(countCronFailure).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('withCronCheckin: an unauthenticated request writes no state and files nothing', async () => {
    const res = mockResponse();

    await withCronCheckin('checkin-job', async (req, r) => {
      realCronGuard(req, r);
    })(mockRequest({ method: 'GET' }), res);
    await drain();

    expect(res._status).toBe(401);
    expect(startCronRun).not.toHaveBeenCalled();
    expect(endCronRun).not.toHaveBeenCalled();
    expect(countCronFailure).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('withCronInstrumentation: a run that a replaced cronGuard let past a failed bearer check writes no state, and files with an unknown streak', async () => {
    // Only a test double can do this: in production cronGuard makes the same
    // bearer check. The run keeps its Phase 1b reporting.
    vi.mocked(cronGuard).mockReturnValue(guardOk);
    vi.mocked(endCronRun).mockResolvedValue(2);

    await withCronInstrumentation('monitored-job', async () => ({
      status: 'error' as const,
    }))(mockRequest(), mockResponse());

    expect(startCronRun).not.toHaveBeenCalled();
    expect(endCronRun).not.toHaveBeenCalled();
    expectOneCronHealth(
      'monitored-job',
      'cron-status-error',
      'error',
      'Cron monitored-job returned status error',
      { message: undefined, metadata: undefined },
      'open',
    );
  });

  // ── End ──

  it.each(
    stateWrapperNames.flatMap((name) =>
      (['good', 'failed', 'threw'] as const).map((end) => [name, end] as const),
    ),
  )('%s: a %s run runs one end task', async (name, end) => {
    const w = STATE_WRAPPERS[name];

    const { res, run } = w.start(end);
    await settleRun(run);

    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith(
      w.job,
      end === 'good' ? 'ok' : 'failed',
    );
    expect(countCronFailure).not.toHaveBeenCalled();
    if (end === 'good') {
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    } else {
      const e = w.events[end];
      // The mocked end returns no streak, the unknown one: the loud side.
      expectOneCronHealth(w.job, e.kind, 'error', e.message, e.extra, 'open');
    }
    if (end !== 'threw') expect(res._json).toMatchObject(w.body(end));
    // The end task's one flush carries the event.
    expect(Sentry.flush).toHaveBeenCalledTimes(1);
    expect(Sentry.flush).toHaveBeenCalledWith(2000);
  });

  it.each(
    stateWrapperNames.flatMap((name) =>
      (
        [
          [1, 'none'],
          [2, 'none'],
          [3, 'open'],
          [4, 'none'],
          [null, 'open'],
        ] as const
      ).map(([streak, alert]) => [name, streak, alert] as const),
    ),
  )(
    '%s: a failed run whose streak is %s files cron.alert %s (threshold 3)',
    async (name, streak, alert) => {
      const w = STATE_WRAPPERS[name];
      vi.mocked(endCronRun).mockResolvedValueOnce(streak);

      await settleRun(w.start('failed').run);

      expect(cronAlertThreshold).toHaveBeenCalledWith(w.job);
      const e = w.events.failed;
      expectOneCronHealth(w.job, e.kind, 'error', e.message, e.extra, alert);
    },
  );

  it.each(stateWrapperNames)(
    '%s: the spec Example: three failures in a row open one incident, and a good run resets the streak',
    async (name) => {
      const w = STATE_WRAPPERS[name];
      // A streak kept the way cron-state keeps it.
      let streak = 0;
      vi.mocked(endCronRun).mockImplementation(async (_job, outcome) => {
        if (outcome === 'failed') {
          streak += 1;
          return streak;
        }
        if (outcome === 'ok') streak = 0;
        return null;
      });
      // 10:00 to 10:04 fail, and the third opens the incident; 10:41 is good;
      // a lone failure at 11:00 between good runs; 14:00 starts again from 1;
      // then a good run and three failures open a second incident, which only
      // a reset streak can do (without the resets the streak would be 8 to 10
      // there, and file none).
      const runs: Array<[RunEnd, 'open' | 'none' | null]> = [
        ['failed', 'none'],
        ['failed', 'none'],
        ['failed', 'open'],
        ['failed', 'none'],
        ['failed', 'none'],
        ['good', null],
        ['failed', 'none'],
        ['good', null],
        ['failed', 'none'],
        ['good', null],
        ['failed', 'none'],
        ['failed', 'none'],
        ['failed', 'open'],
      ];

      const alerts: Array<string | null> = [];
      for (const [end] of runs) {
        vi.mocked(Sentry.captureMessage).mockClear();
        waitUntilCalls.length = 0;
        await settleRun(w.start(end).run);
        alerts.push(alertTagOf(0));
      }

      expect(alerts).toEqual(runs.map(([, alert]) => alert));
      expect(vi.mocked(endCronRun).mock.calls.map(([, o]) => o)).toEqual(
        runs.map(([end]) => (end === 'good' ? 'ok' : 'failed')),
      );
    },
  );

  // ── Order: the end's DEL never reaches Upstash ahead of a write before it ──

  it.each(stateWrapperNames)(
    '%s: the end task waits for the start write',
    async (name) => {
      const w = STATE_WRAPPERS[name];
      const started = deferred<undefined>();
      vi.mocked(startCronRun).mockReturnValueOnce(started.promise);

      const { res, run } = w.start('failed');
      await vi.waitFor(() => {
        expect(res._json).toMatchObject(w.body('failed'));
      });
      await drain();
      // Answered, but the start has not landed: no end yet, so no event.
      expect(endCronRun).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();

      started.resolve(undefined);
      await settleRun(run);
      expect(endCronRun).toHaveBeenCalledTimes(1);
      expect(endCronRun).toHaveBeenCalledWith(w.job, 'failed');
      const e = w.events.failed;
      expectOneCronHealth(w.job, e.kind, 'error', e.message, e.extra);
    },
  );

  it.each(stateWrapperNames)(
    '%s: after the alarm fires, the end task waits for its count, so a good end’s reset lands after the INCR',
    async (name) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      const w = STATE_WRAPPERS[name];
      const counted = deferred<number | null>();
      vi.mocked(countCronFailure).mockReturnValueOnce(counted.promise);

      const { res, run } = w.start('good', () => sleep(56_000));
      await vi.advanceTimersByTimeAsync(56_000);

      // The alarm fired at 55 s and the run has answered since; the count is
      // still out, so the end has not begun.
      expect(countCronFailure).toHaveBeenCalledTimes(1);
      expect(countCronFailure).toHaveBeenCalledWith(w.job, expect.any(Number));
      expect(res._json).toMatchObject(w.body('good'));
      expect(endCronRun).not.toHaveBeenCalled();

      counted.resolve(1);
      await settleRun(run);
      expect(endCronRun).toHaveBeenCalledTimes(1);
      expect(endCronRun).toHaveBeenCalledWith(w.job, 'ok');
    },
  );

  // ── One start time per run (Phase 1d, item 3.5) ──

  const T0 = Date.parse('2026-12-14T15:00:00Z');

  it.each(stateWrapperNames)(
    '%s: startCronRun gets the time the run started, read once',
    async (name) => {
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      const w = STATE_WRAPPERS[name];

      const { run } = w.start('good');
      // The start write goes out before the wrapper's first await.
      expect(startCronRun).toHaveBeenCalledTimes(1);
      expect(startCronRun).toHaveBeenCalledWith(w.job, T0);

      await vi.advanceTimersByTimeAsync(0);
      await settleRun(run);
      expect(startCronRun).toHaveBeenCalledTimes(1);
    },
  );

  it.each(stateWrapperNames)(
    '%s: when the alarm fires, countCronFailure gets the same start time startCronRun got, not the time it fires',
    async (name) => {
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      deadlineIn(60_000);
      const w = STATE_WRAPPERS[name];

      const { run } = w.start('good', () => sleep(58_000));
      await vi.advanceTimersByTimeAsync(58_000);
      await settleRun(run);

      expect(startCronRun).toHaveBeenCalledTimes(1);
      expect(countCronFailure).toHaveBeenCalledTimes(1);
      const started = vi.mocked(startCronRun).mock.calls[0]?.[1];
      // The alarm fired at 55 s, so a fresh clock reading would not be T0.
      expect(started).toBe(T0);
      expect(vi.mocked(countCronFailure).mock.calls[0]).toStrictEqual([
        w.job,
        started,
      ]);
    },
  );

  // ── The deadline alarm counts too ──

  it.each(
    stateWrapperNames.flatMap((name) =>
      (
        [
          ['good', 'ok'],
          ['failed', 'counted'],
          ['threw', 'counted'],
        ] as const
      ).map(([end, outcome]) => [name, end, outcome] as const),
    ),
  )(
    '%s: an alarm counts the run once; a %s end then ends %s and files nothing more',
    async (name, end, outcome) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      const w = STATE_WRAPPERS[name];
      vi.mocked(countCronFailure).mockResolvedValueOnce(3);

      const { run } = w.start(end, () => sleep(58_000));
      await vi.advanceTimersByTimeAsync(58_000);
      await settleRun(run);

      expect(countCronFailure).toHaveBeenCalledTimes(1);
      expectOneCronHealth(
        w.job,
        'cron-deadline',
        'error',
        `Cron ${w.job} was still running 5 s before its time limit`,
        {},
        'open',
      );
      expect(endCronRun).toHaveBeenCalledTimes(1);
      expect(endCronRun).toHaveBeenCalledWith(w.job, outcome);
    },
  );

  it.each(
    stateWrapperNames.flatMap((name) =>
      (
        [
          [2, 'none'],
          [4, 'none'],
          [null, 'open'],
        ] as const
      ).map(([streak, alert]) => [name, streak, alert] as const),
    ),
  )(
    '%s: the alarm tags its event from its own count (streak %s files %s)',
    async (name, streak, alert) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      const w = STATE_WRAPPERS[name];
      vi.mocked(countCronFailure).mockResolvedValueOnce(streak);

      const { run } = w.start('good', () => sleep(58_000));
      await vi.advanceTimersByTimeAsync(58_000);
      await settleRun(run);

      expect(cronAlertThreshold).toHaveBeenCalledWith(w.job);
      expectOneCronHealth(
        w.job,
        'cron-deadline',
        'error',
        `Cron ${w.job} was still running 5 s before its time limit`,
        {},
        alert,
      );
    },
  );

  it('withCronInstrumentation: an alarm that fires after the run recorded its failure files that failure, counted once, and the end is counted', async () => {
    // withCronCheckin records a failure and ends in one synchronous step, so
    // its alarm can never fire between the two.
    vi.useFakeTimers();
    deadlineIn(60_000);
    vi.mocked(countCronFailure).mockResolvedValueOnce(3);
    // The run returns its error at 54 s, then its Axiom report takes 2 s, so
    // the alarm fires at 55 s, after the failure is recorded and before the end.
    vi.mocked(reportCronRun).mockImplementationOnce(() => sleep(2_000));
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    const res = mockResponse();

    const run = withCronInstrumentation(
      'not-in-map',
      async () => {
        await sleep(54_000);
        return {
          status: 'error' as const,
          message: 'every leg failed',
          metadata: { failed: 3, total: 3 },
        };
      },
      { timeCheck: () => true, requireApiKey: false },
    )(authedCronReq(), res);
    await vi.advanceTimersByTimeAsync(56_000);
    await settleRun(run);

    expect(countCronFailure).toHaveBeenCalledTimes(1);
    expectOneCronHealth(
      'not-in-map',
      'cron-status-error',
      'error',
      'Cron not-in-map returned status error',
      { message: 'every leg failed', metadata: { failed: 3, total: 3 } },
      'open',
    );
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('not-in-map', 'counted');
    expect(res._json).toMatchObject({
      job: 'not-in-map',
      status: 'error',
      failed: 3,
      total: 3,
    });
  });

  // ── How the end task is held open ──

  it('withCronInstrumentation: its promise settles only once the end task has filed the event', async () => {
    const w = STATE_WRAPPERS.withCronInstrumentation;
    const ended = deferred<number | null>();
    vi.mocked(endCronRun).mockReturnValueOnce(ended.promise);

    const { res, run } = w.start('failed');
    await vi.waitFor(() => {
      expect(res._json).toMatchObject(w.body('failed'));
    });
    await drain();
    // Answered, but the end is waiting for its streak.
    expect(await hasSettled(run)).toBe(false);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();

    ended.resolve(2);
    // No waitUntil drain: the promise itself waits for the event.
    await run;
    const e = w.events.failed;
    expectOneCronHealth(w.job, e.kind, 'error', e.message, e.extra, 'none');
  });

  // ── A throw that escapes the wrapper's own steps ──

  const ESCAPES: Array<{
    escape: string;
    job: string;
    opts: WithCronInstrumentationOptions;
    message: string;
  }> = [
    {
      escape: 'a dynamicTimeCheck that throws',
      job: 'monitored-job',
      opts: {
        dynamicTimeCheck: () => {
          throw new Error('bad query');
        },
      },
      message: 'bad query',
    },
    {
      // assertValidTimezone, outside sentryCheckInDirect's own try.
      escape: 'an in_progress check-in whose payload cannot be built',
      job: 'bad-tz-job',
      opts: {},
      message: 'America/New_Yrok',
    },
  ];

  it.each(ESCAPES.map((e) => [e.escape, e] as const))(
    'withCronInstrumentation: %s is reported, rethrown at once and ends the run failed',
    async (_escape, { job, opts, message }) => {
      const started = deferred<undefined>();
      vi.mocked(startCronRun).mockReturnValueOnce(started.promise);
      vi.mocked(endCronRun).mockResolvedValueOnce(6);
      vi.mocked(cronGuard).mockImplementation(realCronGuard);
      const handler = vi.fn();

      const run = withCronInstrumentation(job, handler, {
        timeCheck: () => true,
        requireApiKey: false,
        ...opts,
      })(authedCronReq(), mockResponse());

      // Vercel answers 500 once this rejects, so it rejects at once, while
      // the end task still waits for the start.
      expect(await stateOf(run)).toBe('rejected');
      const err = (await run.catch((e: unknown) => e)) as Error;
      expect(err.message).toContain(message);
      expect(handler).not.toHaveBeenCalled();
      expect(endCronRun).not.toHaveBeenCalled();
      // Reported before the rethrow: the stack is wanted.
      expect(Sentry.captureException).toHaveBeenCalledWith(err);

      started.resolve(undefined);
      await Promise.all(waitUntilCalls);
      // The end runs once, under waitUntil, and counts the throw, so an open
      // incident is not reset by it (streak 6 here, past the threshold).
      expect(endCronRun).toHaveBeenCalledTimes(1);
      expect(endCronRun).toHaveBeenCalledWith(job, 'failed');
      expectOneCronHealth(
        job,
        'cron-exception',
        'error',
        `Cron ${job} threw ${err.name}`,
        { name: err.name, message: err.message },
        'none',
      );
    },
  );

  it('withCronInstrumentation: a cronGuard that throws on an authenticated run is reported, rethrown at once and ends the run failed', async () => {
    const started = deferred<undefined>();
    vi.mocked(startCronRun).mockReturnValueOnce(started.promise);
    const boom = new Error('guard exploded');
    vi.mocked(cronGuard).mockImplementation(() => {
      throw boom;
    });

    const run = withCronInstrumentation('monitored-job', vi.fn())(
      authedCronReq(),
      mockResponse(),
    );

    expect(await stateOf(run)).toBe('rejected');
    await expect(run).rejects.toBe(boom);
    expect(startCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledWith(boom);

    started.resolve(undefined);
    await Promise.all(waitUntilCalls);
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('monitored-job', 'failed');
    expectOneCronHealth(
      'monitored-job',
      'cron-exception',
      'error',
      'Cron monitored-job threw Error',
      { name: 'Error', message: 'guard exploded' },
    );
  });

  it('withCronInstrumentation: a cronGuard that throws on an unauthenticated request writes no state and files nothing', async () => {
    const boom = new Error('guard exploded');
    vi.mocked(cronGuard).mockImplementation(() => {
      throw boom;
    });

    await expect(
      withCronInstrumentation('monitored-job', vi.fn())(
        mockRequest({ method: 'GET' }),
        mockResponse(),
      ),
    ).rejects.toBe(boom);
    await drain();

    expect(startCronRun).not.toHaveBeenCalled();
    expect(endCronRun).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('withCronInstrumentation: an errorPayload that throws after a handler throw files the handler’s event once and rethrows its own error', async () => {
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    const handlerErr = new Error('handler exploded');
    const payloadErr = new TypeError('payload broke');

    const run = withCronInstrumentation(
      'monitored-job',
      async () => {
        throw handlerErr;
      },
      {
        timeCheck: () => true,
        requireApiKey: false,
        errorPayload: () => {
          throw payloadErr;
        },
      },
    )(authedCronReq(), mockResponse());

    await expect(run).rejects.toBe(payloadErr);
    await Promise.all(waitUntilCalls);

    // Both are captured; the first record, the handler's, is the event.
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenNthCalledWith(1, handlerErr);
    expect(Sentry.captureException).toHaveBeenNthCalledWith(2, payloadErr);
    expectOneCronHealth(
      'monitored-job',
      'cron-exception',
      'error',
      'Cron monitored-job threw Error',
      { name: 'Error', message: 'handler exploded' },
    );
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('monitored-job', 'failed');
  });

  it('withCronCheckin: an in_progress check-in whose payload cannot be built is reported, rethrown before the handler runs and ends the run failed', async () => {
    const inner = vi.fn();

    const err = (await withCronCheckin('bad-tz-job', inner)(
      authedCronReq(),
      mockResponse(),
    ).catch((e: unknown) => e)) as Error;
    await Promise.all(waitUntilCalls);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('America/New_Yrok');
    expect(inner).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('bad-tz-job', 'failed');
    expectOneCronHealth(
      'bad-tz-job',
      'cron-exception',
      'error',
      `Cron bad-tz-job threw ${err.name}`,
      { name: err.name, message: err.message },
    );
    // The start, then the end task; no hold was registered.
    expect(waitUntilCalls).toHaveLength(2);
  });

  it('withCronInstrumentation: a handler throw is recorded before its error check-in, so an alarm that fires during that check-in files it', async () => {
    vi.useFakeTimers();
    deadlineIn(60_000);
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    vi.mocked(countCronFailure).mockResolvedValueOnce(3);
    // The error check-in hangs until its 5 s abort: from 52 s to 57 s, across
    // the alarm at 55 s.
    fetchMock.mockImplementation((url, init) =>
      checkInStatus(init) === 'error'
        ? hangUntilAborted(url, init)
        : Promise.resolve(new Response('', { status: 202 })),
    );
    const res = mockResponse();

    const run = withCronInstrumentation(
      'monitored-job',
      async () => {
        await sleep(52_000);
        throw new Error('handler exploded');
      },
      { timeCheck: () => true, requireApiKey: false },
    )(authedCronReq(), res);
    await vi.advanceTimersByTimeAsync(58_000);
    await settleRun(run);

    expect(countCronFailure).toHaveBeenCalledTimes(1);
    expectOneCronHealth(
      'monitored-job',
      'cron-exception',
      'error',
      'Cron monitored-job threw Error',
      { name: 'Error', message: 'handler exploded' },
      'open',
    );
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('monitored-job', 'counted');
    expect(res._status).toBe(500);
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitored-job',
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('withCronInstrumentation: a captureException that throws for a handler throw still sends the error check-in, the Axiom report and the 500, and files the event', async () => {
    vi.mocked(cronGuard).mockImplementation(realCronGuard);
    vi.mocked(Sentry.captureException).mockImplementationOnce(() => {
      throw new TypeError('Sentry.captureException is not a function');
    });
    const res = mockResponse();

    await withCronInstrumentation(
      'monitored-job',
      async () => {
        throw new Error('handler exploded');
      },
      { timeCheck: () => true, requireApiKey: false },
    )(authedCronReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      job: 'monitored-job',
      error: 'Internal error',
    });
    expect(getCheckInCalls().map((c) => c.body.status)).toEqual([
      'in_progress',
      'error',
    ]);
    expect(reportCronRun).toHaveBeenCalledWith(
      'monitored-job',
      expect.objectContaining({ status: 'error' }),
    );
    expectOneCronHealth(
      'monitored-job',
      'cron-exception',
      'error',
      'Cron monitored-job threw Error',
      { name: 'Error', message: 'handler exploded' },
    );
    expectReportingFailureLogged('monitored-job');
  });

  it('withCronCheckin: the hold is released only once the end task has settled, and the promise waits for it too', async () => {
    const w = STATE_WRAPPERS.withCronCheckin;
    const ended = deferred<number | null>();
    vi.mocked(endCronRun).mockReturnValueOnce(ended.promise);

    const { res, run } = w.start('good');
    await vi.waitFor(() => {
      expect(getCheckInCalls()).toHaveLength(2);
    });
    await drain();
    expect(res._json).toEqual(w.body('good'));
    // [0] is the start, [1] the hold.
    expect(waitUntilCalls).toHaveLength(2);
    const hold = waitUntilCalls[1]!;
    // The completion check-in has landed, the end has not.
    expect(await hasSettled(hold)).toBe(false);
    expect(await hasSettled(run)).toBe(false);

    ended.resolve(null);
    await run;
    await expect(hold).resolves.toBeUndefined();
    expect(endCronRun).toHaveBeenCalledWith(w.job, 'ok');
  });

  it('withCronCheckin: a throw is rethrown without waiting for endCronRun, and the end task still ends the run failed', async () => {
    const ended = deferred<number | null>();
    vi.mocked(endCronRun).mockReturnValueOnce(ended.promise);
    const boom = new Error('inner exploded');

    const run = withCronCheckin('checkin-job', async () => {
      throw boom;
    })(authedCronReq(), mockResponse());

    expect(await stateOf(run)).toBe('rejected');
    await expect(run).rejects.toBe(boom);
    expect(endCronRun).toHaveBeenCalledTimes(1);
    expect(endCronRun).toHaveBeenCalledWith('checkin-job', 'failed');
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    const hold = waitUntilCalls[1]!;
    expect(await hasSettled(hold)).toBe(false);

    ended.resolve(1);
    await expect(hold).resolves.toBeUndefined();
    expectOneCronHealth(
      'checkin-job',
      'cron-exception',
      'error',
      'Cron checkin-job threw Error',
      { name: 'Error', message: 'inner exploded' },
      'none',
    );
  });

  // ── A state or threshold call that fails changes nothing the cron answers ──

  const STATE_FAULTS = {
    'a startCronRun that throws': () => {
      vi.mocked(startCronRun).mockImplementationOnce(() => {
        throw new TypeError('startCronRun exploded');
      });
    },
    'an endCronRun that rejects': () => {
      vi.mocked(endCronRun).mockRejectedValueOnce(
        new Error('endCronRun rejected'),
      );
    },
    'a cronAlertThreshold that throws': () => {
      // Below the threshold of 3, this streak would be `none`.
      vi.mocked(endCronRun).mockResolvedValueOnce(2);
      vi.mocked(cronAlertThreshold).mockImplementationOnce(() => {
        throw new TypeError('no job table');
      });
    },
  };

  it.each(
    stateWrapperNames.flatMap((name) =>
      (Object.keys(STATE_FAULTS) as Array<keyof typeof STATE_FAULTS>).map(
        (fault) => [name, fault] as const,
      ),
    ),
  )(
    '%s: %s leaves the response, the status and the Axiom report alone, and the event still goes out open',
    async (name, fault) => {
      STATE_FAULTS[fault]();
      const w = STATE_WRAPPERS[name];

      const { res, run } = w.start('failed');
      await settleRun(run);

      expect(res._json).toMatchObject(w.body('failed'));
      if (name === 'withCronInstrumentation') {
        expect(res._status).toBe(200);
        expect(reportCronRun).toHaveBeenCalledTimes(1);
        expect(reportCronRun).toHaveBeenCalledWith(
          w.job,
          expect.objectContaining({ status: 'error' }),
        );
      } else {
        expect(res._status).toBe(500);
      }
      const e = w.events.failed;
      expectOneCronHealth(w.job, e.kind, 'error', e.message, e.extra, 'open');
      expectReportingFailureLogged(w.job);
      expect(endCronRun).toHaveBeenCalledWith(w.job, 'failed');
    },
  );

  const COUNT_FAULTS = {
    'a countCronFailure that rejects': () => {
      vi.mocked(countCronFailure).mockRejectedValueOnce(
        new Error('countCronFailure rejected'),
      );
    },
    'a countCronFailure that throws': () => {
      vi.mocked(countCronFailure).mockImplementationOnce(() => {
        throw new TypeError('countCronFailure exploded');
      });
    },
  };

  it.each(
    stateWrapperNames.flatMap((name) =>
      (Object.keys(COUNT_FAULTS) as Array<keyof typeof COUNT_FAULTS>).map(
        (fault) => [name, fault] as const,
      ),
    ),
  )(
    '%s: %s still files the alarm’s cron-deadline open, logs a warning and lets the end run',
    async (name, fault) => {
      vi.useFakeTimers();
      deadlineIn(60_000);
      COUNT_FAULTS[fault]();
      const w = STATE_WRAPPERS[name];

      const { res, run } = w.start('good', () => sleep(58_000));
      await vi.advanceTimersByTimeAsync(58_000);
      await settleRun(run);

      expect(countCronFailure).toHaveBeenCalledTimes(1);
      expectOneCronHealth(
        w.job,
        'cron-deadline',
        'error',
        `Cron ${w.job} was still running 5 s before its time limit`,
        {},
        'open',
      );
      expectReportingFailureLogged(w.job);
      expect(endCronRun).toHaveBeenCalledTimes(1);
      expect(endCronRun).toHaveBeenCalledWith(w.job, 'ok');
      expect(res._json).toMatchObject(w.body('good'));
    },
  );
});

// ============================================================
// isCronAuthenticated — constant-time header check
// ============================================================
//
// Direct unit tests for the auth primitive used by withCronCheckin.
// The wrapper's path was exercised indirectly via 'auth failure (401)'
// above, but those used the cronGuard mock; the actual header parsing
// and timingSafeEqual call was never under test.
describe('isCronAuthenticated', () => {
  beforeEach(() => {
    process.env.CRON_SECRET = 'test-cron-secret-32-chars-padding';
  });
  afterEach(() => {
    delete process.env.CRON_SECRET;
  });

  it('returns true with matching Bearer header', () => {
    const req = mockRequest({
      headers: { authorization: 'Bearer test-cron-secret-32-chars-padding' },
    });
    expect(isCronAuthenticated(req)).toBe(true);
  });

  it('returns false with wrong secret of the same length', () => {
    const req = mockRequest({
      headers: { authorization: 'Bearer WRONG-cron-secret-32-chars-padding' },
    });
    expect(isCronAuthenticated(req)).toBe(false);
  });

  it('returns false when secret length differs (timingSafeEqual prereq)', () => {
    const req = mockRequest({
      headers: { authorization: 'Bearer short' },
    });
    expect(isCronAuthenticated(req)).toBe(false);
  });

  it('returns false when Authorization header is missing', () => {
    const req = mockRequest({ headers: {} });
    expect(isCronAuthenticated(req)).toBe(false);
  });

  it('returns false when CRON_SECRET env is unset', () => {
    delete process.env.CRON_SECRET;
    const req = mockRequest({
      headers: { authorization: 'Bearer anything' },
    });
    expect(isCronAuthenticated(req)).toBe(false);
  });

  it('returns false when CRON_SECRET is empty string', () => {
    process.env.CRON_SECRET = '';
    const req = mockRequest({
      headers: { authorization: 'Bearer ' },
    });
    expect(isCronAuthenticated(req)).toBe(false);
  });
});

describe('deriveCronStatus', () => {
  it('returns success when there is no work to do (0 / 0)', () => {
    expect(deriveCronStatus(0, 0)).toBe('success');
  });

  it('returns error when every attempted leg failed (2 / 2)', () => {
    expect(deriveCronStatus(2, 2)).toBe('error');
  });

  it('returns partial when some legs failed (1 / 3)', () => {
    expect(deriveCronStatus(1, 3)).toBe('partial');
  });

  it('returns success when no legs failed (0 / 3)', () => {
    expect(deriveCronStatus(0, 3)).toBe('success');
  });

  it('returns error when failed exceeds total (guard against over-count)', () => {
    expect(deriveCronStatus(4, 2)).toBe('error');
  });

  it('returns error for a single attempted leg that failed (1 / 1)', () => {
    expect(deriveCronStatus(1, 1)).toBe('error');
  });

  it('treats failed > 0 with total 0 as success (no work overrides)', () => {
    // total === 0 short-circuits first: an empty run is never a failure
    // even if a caller passes a stray non-zero failure count.
    expect(deriveCronStatus(3, 0)).toBe('success');
  });
});
