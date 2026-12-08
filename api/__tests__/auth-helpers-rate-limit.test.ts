// @vitest-environment node

/**
 * Request rate limiter (`rejectIfRateLimited` in auth-helpers.ts).
 *
 * The Redis fake models key TTLs against the faked clock, so the window tests
 * assert behaviour (does a steady client ever get a 429?) rather than the
 * exact commands: the sliding-TTL bug this file guards against only shows up
 * when an EXPIRE actually pushes a key's lifetime out.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const {
  mockPipeline,
  mockGet,
  mockIncr,
  mockExpire,
  mockExec,
  mockDefaultPipeline,
  mockRateLimited,
  mockIncrement,
  mockCaptureException,
  mockCaptureMessage,
  mockLoggerWarn,
} = vi.hoisted(() => ({
  mockPipeline: vi.fn(),
  mockGet: vi.fn(),
  mockIncr: vi.fn(),
  mockExpire: vi.fn(),
  mockExec: vi.fn(),
  mockDefaultPipeline: vi.fn(),
  mockRateLimited: vi.fn(),
  mockIncrement: vi.fn(),
  mockCaptureException: vi.fn(),
  mockCaptureMessage: vi.fn(),
  mockLoggerWarn: vi.fn(),
}));

// The limiter must use the fail-fast `limiterRedis` client; the shared
// retrying `redis` client is mocked separately so a regression back to it
// is caught.
vi.mock('../_lib/redis.js', () => ({
  redis: { pipeline: mockDefaultPipeline },
  limiterRedis: { pipeline: mockPipeline, get: mockGet },
}));

vi.mock('botid/server', () => ({
  checkBotId: vi.fn().mockResolvedValue({ isBot: false }),
}));

// auth-helpers re-exports guest-auth, which imports the api-helpers barrel;
// stub the barrel's other network-facing dependencies like api-helpers.test.ts.
vi.mock('../_lib/schwab.js', () => ({ getAccessToken: vi.fn() }));
vi.mock('../_lib/uw-concurrency.js', () => ({
  acquireConcurrencySlot: vi.fn(),
  releaseConcurrencySlot: vi.fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  metrics: {
    rateLimited: mockRateLimited,
    increment: mockIncrement,
  },
  Sentry: {
    setTag: vi.fn(),
    captureException: mockCaptureException,
    captureMessage: mockCaptureMessage,
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { warn: mockLoggerWarn, error: vi.fn(), info: vi.fn() },
}));

import { checkBotId } from 'botid/server';
import {
  GUEST_KEY_FAILS_PER_HOUR,
  checkBot,
  guardOwnerEndpoint,
  guestKeyBudgetSpent,
  hourWindow,
  recordGuestKeyFailure,
  rejectIfRateLimited,
} from '../_lib/auth-helpers.js';

const REDIS_ERROR_METRIC = 'api_helpers.rate_limit_redis_error';
const LIMITER_FINGERPRINT = ['request-limiter-redis-unavailable'];
const LIMITER_CONTEXT = {
  level: 'warning',
  fingerprint: LIMITER_FINGERPRINT,
  tags: { limiter: 'request' },
};

/** 2026-11-06T15:30:20Z, 20 s into epoch minute 29899650. */
const T0 = Date.UTC(2026, 10, 6, 15, 30, 20);
const T0_MINUTE = 29899650;
/** The epoch hour that contains T0, which keys the guest-key failure count. */
const T0_HOUR = Math.floor(T0 / 3_600_000);
const BUDGET_KEY = `authfail:guest-key:${T0_HOUR}`;
const RECORD_FINGERPRINT = ['guest-key-failure-record'];

/** Epoch-ms of the first millisecond of the minute after `ms`. */
function nextMinuteStart(ms: number): number {
  return (Math.floor(ms / 60_000) + 1) * 60_000;
}

/** In-memory Upstash stand-in whose key TTLs follow the (faked) clock. */
const store = new Map<string, { value: number; expiresAt: number | null }>();

function liveEntry(key: string) {
  const entry = store.get(key);
  if (entry?.expiresAt != null && entry.expiresAt <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry;
}

function storeIncr(key: string): number {
  const entry = liveEntry(key) ?? { value: 0, expiresAt: null };
  entry.value += 1;
  store.set(key, entry);
  return entry.value;
}

function storeExpire(key: string, seconds: number): number {
  const entry = liveEntry(key);
  if (!entry) return 0;
  entry.expiresAt = Date.now() + seconds * 1000;
  return 1;
}

/**
 * `limiterRedis.pipeline()` over the store. `mockIncr` / `mockExpire` record
 * the queued commands; `mockExec` is the round trip, and receives a `run`
 * closure that executes the queued commands, so a test can make the whole
 * round trip reject or answer with something else.
 */
function installRedisFake(): void {
  store.clear();
  mockExec.mockReset();
  mockExec.mockImplementation(async (run: () => number[]) => run());
  mockPipeline.mockReset();
  mockPipeline.mockImplementation(() => {
    const queued: Array<() => number> = [];
    const pipe = {
      incr(key: string) {
        mockIncr(key);
        queued.push(() => storeIncr(key));
        return pipe;
      },
      expire(key: string, seconds: number) {
        mockExpire(key, seconds);
        queued.push(() => storeExpire(key, seconds));
        return pipe;
      },
      exec: () => mockExec(() => queued.map((command) => command())),
    };
    return pipe;
  });
}

function request(ip = '203.0.113.7') {
  return mockRequest({ headers: { 'x-real-ip': ip } });
}

async function hit(
  endpoint = 'auth-init',
  max = 5,
  req = request(),
  limiter: typeof rejectIfRateLimited = rejectIfRateLimited,
): Promise<ReturnType<typeof mockResponse> & { rejected: boolean }> {
  const res = mockResponse();
  const rejected = await limiter(req, res, endpoint, max);
  return Object.assign(res, { rejected });
}

describe('rejectIfRateLimited', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    installRedisFake();
    process.env = {
      ...originalEnv,
      KV_REST_API_URL: 'https://test.upstash.io',
      KV_REST_API_TOKEN: 'test-token',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  describe('fixed per-minute window', () => {
    it('never blocks a client polling every 30 s under a limit of 5', async () => {
      // Two requests per minute against a limit of 5 for ten minutes. With a
      // TTL that slides forward on every request the counter never resets, and
      // the 6th request (150 s in) is the first 429.
      const statuses: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const res = await hit('auth-init', 5);
        statuses.push(res.rejected ? res._status : 200);
        vi.setSystemTime(Date.now() + 30_000);
      }

      expect(statuses).toEqual(Array.from({ length: 20 }, () => 200));
      // The limiter really ran on every request; it did not fail open.
      expect(mockIncr).toHaveBeenCalledTimes(20);
      expect(mockIncrement).not.toHaveBeenCalledWith(REDIS_ERROR_METRIC);
      expect(mockRateLimited).not.toHaveBeenCalled();
    });

    it('blocks the request after the limit, then resets at the next minute', async () => {
      expect((await hit('auth-init', 2)).rejected).toBe(false);
      expect((await hit('auth-init', 2)).rejected).toBe(false);
      const blocked = await hit('auth-init', 2);
      expect(blocked.rejected).toBe(true);
      expect(blocked._status).toBe(429);
      expect(mockRateLimited).toHaveBeenCalledWith('auth-init');

      vi.setSystemTime(nextMinuteStart(T0));

      const reset = await hit('auth-init', 2);
      expect(reset.rejected).toBe(false);
      expect(reset._status).toBe(200);
    });

    it('keeps a minute bucket intact until its last millisecond', async () => {
      vi.setSystemTime(nextMinuteStart(T0) - 1);
      expect((await hit('auth-init', 1)).rejected).toBe(false);
      expect((await hit('auth-init', 1)).rejected).toBe(true);

      vi.setSystemTime(nextMinuteStart(T0));
      expect((await hit('auth-init', 1)).rejected).toBe(false);
    });

    it('allows exactly the limit and blocks the next request', async () => {
      for (let i = 0; i < 5; i += 1) {
        expect((await hit('auth-init', 5)).rejected).toBe(false);
      }
      expect((await hit('auth-init', 5)).rejected).toBe(true);
    });

    it('counts each endpoint and each IP separately', async () => {
      expect((await hit('a', 1, request('198.51.100.1'))).rejected).toBe(false);
      // Same IP, other endpoint: own counter.
      expect((await hit('b', 1, request('198.51.100.1'))).rejected).toBe(false);
      // Same endpoint, other IP: own counter.
      expect((await hit('a', 1, request('198.51.100.2'))).rejected).toBe(false);
      // The first pair is now over its limit of 1.
      expect((await hit('a', 1, request('198.51.100.1'))).rejected).toBe(true);
    });
  });

  describe('Redis commands', () => {
    it('keys the counter on endpoint, IP and epoch-minute bucket', async () => {
      await hit('auth-init', 5, request('203.0.113.7'));

      expect(mockIncr).toHaveBeenCalledTimes(1);
      expect(mockIncr).toHaveBeenCalledWith(
        `ratelimit:auth-init:203.0.113.7:${T0_MINUTE}`,
      );
    });

    it('moves to a new key when the minute changes', async () => {
      await hit('auth-init');
      vi.setSystemTime(nextMinuteStart(T0));
      await hit('auth-init');

      expect(mockIncr.mock.calls.map(([key]) => key)).toEqual([
        `ratelimit:auth-init:203.0.113.7:${T0_MINUTE}`,
        `ratelimit:auth-init:203.0.113.7:${T0_MINUTE + 1}`,
      ]);
    });

    it('sends INCR and a 120 s EXPIRE for the same key in one pipelined round trip', async () => {
      const key = `ratelimit:auth-init:203.0.113.7:${T0_MINUTE}`;

      await hit('auth-init');

      expect(mockPipeline).toHaveBeenCalledTimes(1);
      expect(mockIncr).toHaveBeenCalledTimes(1);
      expect(mockIncr).toHaveBeenCalledWith(key);
      expect(mockExpire).toHaveBeenCalledTimes(1);
      expect(mockExpire).toHaveBeenCalledWith(key, 120);
      expect(mockExec).toHaveBeenCalledTimes(1);
    });

    it('costs one round trip per request, however many it makes', async () => {
      await hit('auth-init');
      await hit('auth-init');
      await hit('auth-init');

      expect(mockPipeline).toHaveBeenCalledTimes(3);
      expect(mockExec).toHaveBeenCalledTimes(3);
      expect(mockIncr).toHaveBeenCalledTimes(3);
      expect(mockExpire).toHaveBeenCalledTimes(3);
    });

    it('uses the fail-fast limiter client, not the shared retrying one', async () => {
      await hit('auth-init');

      expect(mockPipeline).toHaveBeenCalledTimes(1);
      expect(mockDefaultPipeline).not.toHaveBeenCalled();
    });
  });

  describe('429 response', () => {
    it.each([
      ['at the start of the minute', 0, '60'],
      ['10 s in', 10_000, '50'],
      ['just past the half minute', 30_001, '30'],
      ['half a second before the next minute', 59_500, '1'],
      ['the last millisecond of the minute', 59_999, '1'],
    ])(
      'sends Retry-After as the seconds left in the minute, %s',
      async (_label, offsetMs, expected) => {
        vi.setSystemTime(Math.floor(T0 / 60_000) * 60_000 + offsetMs);

        const res = await hit('auth-init', 0);

        expect(res.rejected).toBe(true);
        expect(res._status).toBe(429);
        expect(res._headers['Retry-After']).toBe(expected);
        expect(res._json).toEqual({
          error: `Too many requests. Try again in ${expected} seconds.`,
        });
      },
    );

    it('is never cached', async () => {
      const res = await hit('auth-init', 0);

      expect(res._headers['Cache-Control']).toBe('no-store');
    });

    it('records the rate-limit metric under the endpoint name', async () => {
      await hit('periscope-chat', 0);

      expect(mockRateLimited).toHaveBeenCalledTimes(1);
      expect(mockRateLimited).toHaveBeenCalledWith('periscope-chat');
    });

    it('leaves the response untouched when the request is allowed', async () => {
      const res = await hit('auth-init', 5);

      expect(res.rejected).toBe(false);
      expect(res._status).toBe(200);
      expect(res._json).toBeNull();
      expect(res._headers).toEqual({});
      expect(mockRateLimited).not.toHaveBeenCalled();
    });
  });

  describe('client IP', () => {
    it.each([
      [
        'prefers x-real-ip over x-forwarded-for',
        { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.9' },
        '203.0.113.7',
      ],
      [
        'takes the first x-forwarded-for entry, trimmed',
        { 'x-forwarded-for': ' 198.51.100.9 , 10.0.0.1' },
        '198.51.100.9',
      ],
      [
        'falls back to x-forwarded-for when x-real-ip is empty',
        { 'x-real-ip': '', 'x-forwarded-for': '198.51.100.9' },
        '198.51.100.9',
      ],
      ['uses "unknown" when neither header is present', {}, 'unknown'],
    ])('%s', async (_label, headers, ip) => {
      await rejectIfRateLimited(
        mockRequest({ headers }),
        mockResponse(),
        'auth-init',
        5,
      );

      expect(mockIncr).toHaveBeenCalledWith(
        `ratelimit:auth-init:${ip}:${T0_MINUTE}`,
      );
    });

    it('collapses an IPv6 /64 into one counter, from either header', async () => {
      await rejectIfRateLimited(
        request('2001:db8:aaaa:bbbb:1111:2222:3333:4444'),
        mockResponse(),
        'auth-init',
        5,
      );
      await rejectIfRateLimited(
        mockRequest({
          headers: {
            'x-forwarded-for': '2001:db8:aaaa:bbbb:ffff::1, 10.0.0.1',
          },
        }),
        mockResponse(),
        'auth-init',
        5,
      );
      await rejectIfRateLimited(
        request('2001:db8:aaaa:bbbc::1'),
        mockResponse(),
        'auth-init',
        5,
      );

      expect(mockIncr.mock.calls.map(([key]) => key)).toEqual([
        `ratelimit:auth-init:2001:db8:aaaa:bbbb::/64:${T0_MINUTE}`,
        `ratelimit:auth-init:2001:db8:aaaa:bbbb::/64:${T0_MINUTE}`,
        `ratelimit:auth-init:2001:db8:aaaa:bbbc::/64:${T0_MINUTE}`,
      ]);
    });

    it('counts addresses of one IPv6 /64 against the same limit', async () => {
      expect(
        (await hit('auth-init', 1, request('2001:db8:aaaa:bbbb::1'))).rejected,
      ).toBe(false);
      expect(
        (await hit('auth-init', 1, request('2001:db8:aaaa:bbbb::2'))).rejected,
      ).toBe(true);
    });

    it('keys an IPv4-mapped IPv6 address as its IPv4 form', async () => {
      await hit('auth-init', 5, request('::ffff:203.0.113.7'));

      expect(mockIncr).toHaveBeenCalledWith(
        `ratelimit:auth-init:203.0.113.7:${T0_MINUTE}`,
      );
    });

    it('keys a value that is not an address as "unknown"', async () => {
      await hit('auth-init', 5, request('not-an-ip'));

      expect(mockIncr).toHaveBeenCalledWith(
        `ratelimit:auth-init:unknown:${T0_MINUTE}`,
      );
    });
  });

  describe('guest-key failure budget', () => {
    beforeEach(() => {
      mockGet.mockReset();
    });

    it('allows 20 failed attempts an hour', () => {
      expect(GUEST_KEY_FAILS_PER_HOUR).toBe(20);
    });

    describe('guestKeyBudgetSpent', () => {
      it.each([
        ['at the budget', 20, true],
        ['over the budget', 35, true],
        ['one under the budget', 19, false],
        ['with no failures yet', null, false],
      ])('reads %s', async (_label, count, spent) => {
        mockGet.mockResolvedValueOnce(count);

        await expect(guestKeyBudgetSpent()).resolves.toBe(spent);
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(mockGet).toHaveBeenCalledWith(BUDGET_KEY);
      });

      it('moves to a new key when the hour changes', async () => {
        mockGet.mockResolvedValue(null);
        await guestKeyBudgetSpent();
        vi.setSystemTime(T0 + 3_600_000);
        await guestKeyBudgetSpent();

        expect(mockGet.mock.calls.map(([key]) => key)).toEqual([
          `authfail:guest-key:${T0_HOUR}`,
          `authfail:guest-key:${T0_HOUR + 1}`,
        ]);
      });

      it('rejects when Redis fails, so the caller can fail closed', async () => {
        const err = new Error('connect timeout');
        mockGet.mockRejectedValueOnce(err);

        await expect(guestKeyBudgetSpent()).rejects.toBe(err);
      });

      it.each([
        ['an "Aborted" pseudo-reply', 'Aborted'],
        ['a negative count', -1],
        ['an object', { count: 20 }],
        ['a fractional count', 1.5],
      ])(
        'rejects on %s rather than reading it as "not spent"',
        async (_label, reply) => {
          mockGet.mockResolvedValueOnce(reply);

          await expect(guestKeyBudgetSpent()).rejects.toThrow(/malformed/i);
        },
      );

      it('is false, without a Redis call, when Upstash is not configured', async () => {
        delete process.env.KV_REST_API_URL;
        delete process.env.UPSTASH_REDIS_REST_URL;

        await expect(guestKeyBudgetSpent()).resolves.toBe(false);
        expect(mockGet).not.toHaveBeenCalled();
      });
    });

    describe('recordGuestKeyFailure', () => {
      // Its Sentry throttle is module state shared with the request limiter, so
      // each test takes a fresh copy of auth-helpers to start with it empty.
      let record: typeof recordGuestKeyFailure;
      let limiter: typeof rejectIfRateLimited;
      beforeEach(async () => {
        vi.resetModules();
        ({ recordGuestKeyFailure: record, rejectIfRateLimited: limiter } =
          await import('../_lib/auth-helpers.js'));
      });

      it('counts the failure under the hour key with a 7200 s TTL in one round trip', async () => {
        await record();

        expect(mockPipeline).toHaveBeenCalledTimes(1);
        expect(mockIncr).toHaveBeenCalledTimes(1);
        expect(mockIncr).toHaveBeenCalledWith(BUDGET_KEY);
        expect(mockExpire).toHaveBeenCalledTimes(1);
        expect(mockExpire).toHaveBeenCalledWith(BUDGET_KEY, 7200);
        expect(mockExec).toHaveBeenCalledTimes(1);
        expect(mockDefaultPipeline).not.toHaveBeenCalled();
      });

      it('raises the count that guestKeyBudgetSpent reads', async () => {
        for (let i = 0; i < GUEST_KEY_FAILS_PER_HOUR; i += 1) {
          await record();
        }

        mockGet.mockImplementation(
          async (key: string) => store.get(key)?.value ?? null,
        );
        await expect(guestKeyBudgetSpent()).resolves.toBe(true);
      });

      it('resolves and reports to Sentry when Redis fails', async () => {
        const err = new Error('connect timeout');
        mockExec.mockRejectedValueOnce(err);

        await expect(record()).resolves.toBeUndefined();

        expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          { err },
          expect.stringContaining('guest-key'),
        );
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
        expect(mockCaptureException).toHaveBeenCalledWith(
          err,
          expect.objectContaining({
            level: 'warning',
            fingerprint: RECORD_FINGERPRINT,
          }),
        );
        expect(mockCaptureMessage).not.toHaveBeenCalled();
      });

      it.each([
        ['an "Aborted" pseudo-result', ['Aborted', 1], 'Aborted'],
        ['a null count', [null, 1], null],
        ['an empty reply', [], undefined],
      ])(
        'treats %s as a failed count and reports it under the same fingerprint',
        async (_label, reply, count) => {
          mockExec.mockResolvedValueOnce(reply);

          await expect(record()).resolves.toBeUndefined();

          expect(mockLoggerWarn).toHaveBeenCalledWith(
            { count },
            expect.stringContaining('malformed INCR reply'),
          );
          expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
          expect(mockCaptureMessage).toHaveBeenCalledWith(
            expect.stringContaining('malformed INCR reply'),
            expect.objectContaining({
              level: 'warning',
              fingerprint: RECORD_FINGERPRINT,
            }),
          );
          expect(mockCaptureException).not.toHaveBeenCalled();
        },
      );

      describe('Sentry throttle during an outage', () => {
        const WINDOW_MS = 60_000;

        beforeEach(() => {
          mockExec.mockRejectedValue(new Error('upstash is down'));
        });

        it('sends one capture for two failures inside 60 s, and still resolves, logs and never throws', async () => {
          await expect(record()).resolves.toBeUndefined();
          vi.setSystemTime(T0 + WINDOW_MS - 1);
          await expect(record()).resolves.toBeUndefined();

          expect(mockCaptureException).toHaveBeenCalledTimes(1);
          expect(mockLoggerWarn).toHaveBeenCalledTimes(2);
        });

        it('sends a second capture for a failure 60 s after the first', async () => {
          await record();
          vi.setSystemTime(T0 + WINDOW_MS);
          await record();

          expect(mockCaptureException).toHaveBeenCalledTimes(2);
          const fingerprints = mockCaptureException.mock.calls.map(
            ([, context]) => (context as { fingerprint: string[] }).fingerprint,
          );
          expect(fingerprints).toEqual([
            RECORD_FINGERPRINT,
            RECORD_FINGERPRINT,
          ]);
        });

        it('shares one window between a failed call and a malformed reply', async () => {
          await record();
          mockExec.mockResolvedValueOnce(['Aborted', 1]);
          await record();

          expect(mockLoggerWarn).toHaveBeenCalledTimes(2);
          expect(mockCaptureException).toHaveBeenCalledTimes(1);
          expect(mockCaptureMessage).not.toHaveBeenCalled();
        });

        it('shares the request limiter window: one capture for a limiter failure and a count failure inside 60 s', async () => {
          await hit('auth-init', 5, request(), limiter);
          await record();

          expect(mockCaptureException).toHaveBeenCalledTimes(1);
          expect(mockLoggerWarn).toHaveBeenCalledTimes(2);
        });

        it('shares the request limiter window the other way round too', async () => {
          await record();
          vi.setSystemTime(T0 + WINDOW_MS - 1);
          await hit('auth-init', 5, request(), limiter);
          expect(mockCaptureException).toHaveBeenCalledTimes(1);

          vi.setSystemTime(T0 + WINDOW_MS);
          await record();
          expect(mockCaptureException).toHaveBeenCalledTimes(2);
        });

        it('opens the window before the send, so a Sentry that throws costs one failure only', async () => {
          mockCaptureException.mockImplementationOnce(() => {
            throw new Error('sentry down');
          });

          await record().catch(() => undefined);
          vi.setSystemTime(T0 + 1_000);
          await expect(record()).resolves.toBeUndefined();

          expect(mockCaptureException).toHaveBeenCalledTimes(1);
        });
      });

      it('reports nothing when the reply is a count', async () => {
        await record();

        expect(mockCaptureMessage).not.toHaveBeenCalled();
        expect(mockCaptureException).not.toHaveBeenCalled();
        expect(mockLoggerWarn).not.toHaveBeenCalled();
      });

      it('does nothing, and reports nothing, when Upstash is not configured', async () => {
        delete process.env.KV_REST_API_URL;
        delete process.env.UPSTASH_REDIS_REST_URL;

        await expect(record()).resolves.toBeUndefined();

        expect(mockPipeline).not.toHaveBeenCalled();
        expect(mockCaptureException).not.toHaveBeenCalled();
        expect(mockCaptureMessage).not.toHaveBeenCalled();
      });
    });
  });

  describe('hourWindow', () => {
    const HOUR = 3_600_000;
    const H = 500_000;

    it.each([
      ['the first millisecond of the hour', H * HOUR, 3600],
      ['5 s into the hour', H * HOUR + 5_000, 3595],
      ['just past a half hour', H * HOUR + 1_800_001, 1800],
      ['the last millisecond of the hour', (H + 1) * HOUR - 1, 1],
    ])('gives the epoch hour and the seconds left at %s', (_l, nowMs, left) => {
      expect(hourWindow(nowMs)).toEqual({ epochHour: H, secondsLeft: left });
    });

    it('moves to the next hour at its first millisecond', () => {
      expect(hourWindow((H + 1) * HOUR).epochHour).toBe(H + 1);
    });

    it('keys the failure count on the same hour it reports', async () => {
      await recordGuestKeyFailure();

      expect(mockIncr).toHaveBeenCalledWith(
        `authfail:guest-key:${hourWindow(Date.now()).epochHour}`,
      );
    });
  });

  describe('Upstash not configured', () => {
    it('is a no-op without a KV REST URL', async () => {
      delete process.env.KV_REST_API_URL;
      delete process.env.UPSTASH_REDIS_REST_URL;

      const res = await hit('auth-init', 0);

      expect(res.rejected).toBe(false);
      expect(mockPipeline).not.toHaveBeenCalled();
      expect(mockDefaultPipeline).not.toHaveBeenCalled();
      expect(mockIncrement).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('limits when only the UPSTASH_REDIS_REST_URL alias is set', async () => {
      delete process.env.KV_REST_API_URL;
      process.env.UPSTASH_REDIS_REST_URL = 'https://alias.upstash.io';

      const res = await hit('auth-init', 0);

      expect(res.rejected).toBe(true);
      expect(mockPipeline).toHaveBeenCalledTimes(1);
    });
  });

  describe('failing open', () => {
    // The limiter's Sentry throttle is module state, so each test takes a
    // fresh copy of auth-helpers to start with it empty.
    let limiter: typeof rejectIfRateLimited;
    beforeEach(async () => {
      vi.resetModules();
      ({ rejectIfRateLimited: limiter } =
        await import('../_lib/auth-helpers.js'));
    });

    const hitFresh = (max: number, req = request()) =>
      hit('auth-init', max, req, limiter);

    it('lets the request through when the pipeline rejects, and surfaces the failure', async () => {
      const err = new Error('connect timeout');
      mockExec.mockRejectedValueOnce(err);

      const res = await hitFresh(0);

      expect(res.rejected).toBe(false);
      expect(res._status).toBe(200);
      expect(res._headers).toEqual({});
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { err },
        expect.stringContaining('failing open'),
      );
      expect(mockIncrement).toHaveBeenCalledWith(REDIS_ERROR_METRIC);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(err, LIMITER_CONTEXT);
      expect(mockRateLimited).not.toHaveBeenCalled();
    });

    it('lets the request through when the per-request timeout aborts the pipeline', async () => {
      const err = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
      mockExec.mockRejectedValueOnce(err);

      const res = await hitFresh(0);

      expect(res.rejected).toBe(false);
      expect(mockIncrement).toHaveBeenCalledWith(REDIS_ERROR_METRIC);
      expect(mockCaptureException).toHaveBeenCalledWith(err, LIMITER_CONTEXT);
    });

    it.each([
      ['an "Aborted" pseudo-result', ['Aborted', 1], 'Aborted'],
      ['a null count', [null, 1], null],
      ['an empty reply', [], undefined],
    ])(
      'treats %s as a failed call, not a count',
      async (_label, reply, count) => {
        mockExec.mockResolvedValueOnce(reply);

        const res = await hitFresh(0);

        expect(res.rejected).toBe(false);
        expect(res._status).toBe(200);
        expect(mockRateLimited).not.toHaveBeenCalled();
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          { count },
          expect.stringContaining('malformed INCR reply'),
        );
        expect(mockIncrement).toHaveBeenCalledWith(REDIS_ERROR_METRIC);
        expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
        expect(mockCaptureMessage).toHaveBeenCalledWith(
          expect.stringContaining('malformed INCR reply'),
          LIMITER_CONTEXT,
        );
      },
    );

    describe('Sentry throttle during an outage', () => {
      const WINDOW_MS = 60_000;

      beforeEach(() => {
        mockExec.mockRejectedValue(new Error('upstash is down'));
      });

      it('sends one capture for two failures inside 60 s, and fails open, logs and counts both', async () => {
        const first = await hitFresh(5, request('203.0.113.1'));
        vi.setSystemTime(T0 + WINDOW_MS - 1);
        const second = await hitFresh(5, request('203.0.113.2'));

        expect(first.rejected).toBe(false);
        expect(second.rejected).toBe(false);
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
        expect(mockLoggerWarn).toHaveBeenCalledTimes(2);
        expect(mockIncrement).toHaveBeenCalledTimes(2);
        expect(mockIncrement).toHaveBeenNthCalledWith(1, REDIS_ERROR_METRIC);
        expect(mockIncrement).toHaveBeenNthCalledWith(2, REDIS_ERROR_METRIC);
      });

      it('sends a second capture for a failure 60 s after the first', async () => {
        await hitFresh(5);
        vi.setSystemTime(T0 + WINDOW_MS);
        await hitFresh(5);

        expect(mockCaptureException).toHaveBeenCalledTimes(2);
        const fingerprints = mockCaptureException.mock.calls.map(
          ([, context]) => (context as { fingerprint: string[] }).fingerprint,
        );
        expect(fingerprints).toEqual([
          LIMITER_FINGERPRINT,
          LIMITER_FINGERPRINT,
        ]);
      });

      it('measures the 60 s from the last capture, not from the last failure', async () => {
        await hitFresh(5);
        vi.setSystemTime(T0 + 40_000);
        await hitFresh(5);
        vi.setSystemTime(T0 + 80_000);
        await hitFresh(5);

        // Sent at T0 and T0 + 80 s; the failure at T0 + 40 s was inside the
        // first window and must not have pushed it.
        expect(mockCaptureException).toHaveBeenCalledTimes(2);
      });

      it('shares one window between a failed call and a malformed reply', async () => {
        await hitFresh(5);
        mockExec.mockResolvedValueOnce(['Aborted', 1]);
        const res = await hitFresh(5);

        expect(res.rejected).toBe(false);
        expect(mockLoggerWarn).toHaveBeenCalledTimes(2);
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
        expect(mockCaptureMessage).not.toHaveBeenCalled();
      });

      it('opens the window before the send, so a Sentry that throws costs one failure only', async () => {
        mockCaptureException.mockImplementationOnce(() => {
          throw new Error('sentry down');
        });

        await hitFresh(5).catch(() => undefined);
        vi.setSystemTime(T0 + 1_000);
        const second = await hitFresh(5);

        expect(second.rejected).toBe(false);
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('checkBot owner short-circuit', () => {
  const originalEnv = process.env;
  const OWNER_SECRET = 'owner-secret-1234';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, VERCEL: '1', OWNER_SECRET };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('passes a request that carries the owner cookie without calling BotID', async () => {
    const req = mockRequest({
      headers: { cookie: `sc-owner=${OWNER_SECRET}` },
    });

    await expect(checkBot(req)).resolves.toEqual({ isBot: false });

    expect(checkBotId).not.toHaveBeenCalled();
  });

  it('sends a request with a wrong owner cookie on to BotID and returns its verdict', async () => {
    vi.mocked(checkBotId).mockResolvedValueOnce({
      isBot: true,
      isHuman: false,
      isVerifiedBot: false,
      bypassed: false,
    } as Awaited<ReturnType<typeof checkBotId>>);
    const req = mockRequest({
      headers: { cookie: 'sc-owner=not-the-secret', 'x-real-ip': '1.2.3.4' },
    });

    const result = await checkBot(req);

    expect(result).toMatchObject({ isBot: true });
    expect(checkBotId).toHaveBeenCalledWith({
      advancedOptions: { headers: req.headers },
    });
  });
});

// `done` is optional: a handler with no metrics.request to report to omits it,
// and the guard must still answer.
describe('guardOwnerEndpoint without a done callback', () => {
  const originalEnv = process.env;
  const OWNER_SECRET = 'owner-secret-1234';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, OWNER_SECRET };
    delete process.env.VERCEL;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('answers 403 for a bot', async () => {
    process.env.VERCEL = '1';
    vi.mocked(checkBotId).mockResolvedValueOnce({
      isBot: true,
      isHuman: false,
      isVerifiedBot: false,
      bypassed: false,
    } as Awaited<ReturnType<typeof checkBotId>>);
    const res = mockResponse();

    const rejected = await guardOwnerEndpoint(mockRequest(), res);

    expect(rejected).toBe(true);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'Access denied' });
    expect(res._headers['Cache-Control']).toBe('no-store');
  });

  it('answers 401 for a request without the owner cookie', async () => {
    const res = mockResponse();

    const rejected = await guardOwnerEndpoint(mockRequest(), res);

    expect(rejected).toBe(true);
    expect(res._status).toBe(401);
  });

  it('returns false for the owner cookie', async () => {
    const res = mockResponse();

    const rejected = await guardOwnerEndpoint(
      mockRequest({ headers: { cookie: `sc-owner=${OWNER_SECRET}` } }),
      res,
    );

    expect(rejected).toBe(false);
    expect(res._status).toBe(200);
  });
});
