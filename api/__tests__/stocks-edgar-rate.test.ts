// @vitest-environment node

/**
 * The shared SEC EDGAR limiter (`acquireEdgarSlot`).
 *
 * The limiter hands out one slot per bucket: 125 ms through Redis (8 a
 * second) and 250 ms per instance when Redis is down (4 a second). SEC's
 * limit is 10 a second and we don't know how SEC measures it, so the bound
 * these tests pin is on every sliding second, whatever its start: at most 9
 * passes through Redis, at most 5 per instance in the fallback.
 *
 * Mocked at the module boundary: `limiterRedis` (a chainable pipeline over an
 * in-memory counter), the logger and Sentry. `isRedisConfigured` is real; the
 * tests switch it through the two Redis URL env vars it reads. Every test runs
 * on faked timers, so the waits cost nothing, and loads the module afresh,
 * because the limiter keeps one module-level `{ bucket, count }` pair.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EdgarRate from '../_lib/stocks/edgar-rate.js';

const {
  mockPipeline,
  mockIncr,
  mockExpire,
  mockExec,
  mockLoggerWarn,
  mockIncrement,
  mockCaptureException,
} = vi.hoisted(() => ({
  mockPipeline: vi.fn(),
  mockIncr: vi.fn(),
  mockExpire: vi.fn(),
  mockExec: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockIncrement: vi.fn(),
  mockCaptureException: vi.fn(),
}));

vi.mock('../_lib/redis.js', () => ({
  limiterRedis: { pipeline: mockPipeline },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    warn: mockLoggerWarn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../_lib/sentry.js', () => ({
  metrics: { increment: mockIncrement },
  Sentry: { captureException: mockCaptureException },
}));

/** 2026-12-21T15:00:00.000Z: a whole second, so the start of a 125 ms and of a 250 ms bucket. */
const T0 = Date.UTC(2026, 11, 21, 15, 0, 0, 0);
const SHARED_BUCKET_MS = 125;
const FALLBACK_BUCKET_MS = 250;
/** The Redis bucket T0 falls in. */
const B0 = T0 / SHARED_BUCKET_MS;

const REDIS_ERROR_METRIC = 'stocks.edgar_rate.redis_error';

const keyFor = (bucket: number) => `stocks:edgar:rate:${bucket}`;

/** The module under test, loaded afresh for each test. */
let loaded: typeof EdgarRate;

/**
 * Starts calls and records when each passes, as ms after `T0`, in the order
 * they pass.
 */
function trackPasses(): {
  offsets: number[];
  promises: Promise<void>[];
  acquire: (count?: number) => void;
} {
  const offsets: number[] = [];
  const promises: Promise<void>[] = [];
  return {
    offsets,
    promises,
    acquire(count = 1) {
      for (let i = 0; i < count; i += 1) {
        promises.push(
          loaded.acquireEdgarSlot().then(() => {
            offsets.push(Date.now() - T0);
          }),
        );
      }
    },
  };
}

/** The most passes in any window of one second, the window opening on a pass and closed at both ends. */
function maxPassesInAnySecond(offsets: number[]): number {
  return Math.max(
    ...offsets.map(
      (start) =>
        offsets.filter((offset) => offset >= start && offset <= start + 1000)
          .length,
    ),
  );
}

/**
 * `limiterRedis.pipeline()` over an in-memory counter. `mockIncr` and
 * `mockExpire` record the queued commands; `mockExec` is the round trip and
 * receives a `run` closure, so a test can make it reject or answer oddly.
 */
function installRedisFake(): void {
  const counts = new Map<string, number>();
  mockExec.mockImplementation(async (run: () => unknown[]) => run());
  mockPipeline.mockImplementation(() => {
    const queued: Array<() => number> = [];
    const pipe = {
      incr(key: string) {
        mockIncr(key);
        queued.push(() => {
          const next = (counts.get(key) ?? 0) + 1;
          counts.set(key, next);
          return next;
        });
        return pipe;
      },
      expire(key: string, seconds: number) {
        mockExpire(key, seconds);
        queued.push(() => 1);
        return pipe;
      },
      exec: () => mockExec(() => queued.map((command) => command())),
    };
    return pipe;
  });
}

function configureRedis(configured: boolean): void {
  vi.stubEnv('KV_REST_API_URL', configured ? 'https://test.upstash.io' : '');
  vi.stubEnv(
    'UPSTASH_REDIS_REST_URL',
    configured ? 'https://test.upstash.io' : '',
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockExec.mockReset();
  mockPipeline.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  installRedisFake();
  configureRedis(true);
  vi.resetModules();
  loaded = await import('../_lib/stocks/edgar-rate.js');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('constants', () => {
  it('allows 8 a second across instances and 4 per instance without Redis', () => {
    expect(loaded.EDGAR_RATE_PER_SECOND).toBe(8);
    expect(loaded.EDGAR_FALLBACK_PER_INSTANCE).toBe(4);
  });
});

describe('acquireEdgarSlot with Redis', () => {
  it('passes a first call at once, under its bucket’s key, with a 2 s expiry, in one round trip', async () => {
    const call = trackPasses();
    call.acquire();
    await Promise.all(call.promises);

    expect(call.offsets).toEqual([0]);
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(mockIncr).toHaveBeenCalledExactlyOnceWith(keyFor(B0));
    expect(mockExpire).toHaveBeenCalledExactlyOnceWith(keyFor(B0), 2);
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('queues a second call into the next bucket and asks again there', async () => {
    const pair = trackPasses();
    pair.acquire(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(pair.offsets).toEqual([0]);

    await vi.advanceTimersByTimeAsync(SHARED_BUCKET_MS - 1);
    expect(pair.offsets).toEqual([0]);

    await vi.advanceTimersByTimeAsync(1);
    expect(pair.offsets).toEqual([0, SHARED_BUCKET_MS]);
    // The second call's INCR came back 2 under B0, then it asked under B0 + 1.
    expect(mockIncr.mock.calls.map(([key]) => key)).toEqual([
      keyFor(B0),
      keyFor(B0),
      keyFor(B0 + 1),
    ]);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('holds a call at the start of the bucket its queue position maps to', async () => {
    // Scripted: the INCR answers 3, so the call is third in line.
    mockExec.mockResolvedValueOnce([3, 1]);
    const call = trackPasses();
    call.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.offsets).toEqual([]);

    await vi.advanceTimersByTimeAsync(2 * SHARED_BUCKET_MS - 1);
    expect(call.offsets).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(call.offsets).toEqual([2 * SHARED_BUCKET_MS]);
    expect(mockIncr.mock.calls.map(([key]) => key)).toEqual([
      keyFor(B0),
      keyFor(B0 + 2),
    ]);
  });

  it('retries from the top, under a fresh bucket, when the round trip ran past the position’s bucket', async () => {
    // The INCR goes out at T0 and answers 3 after 900 ms. Position 3 maps to
    // 250 ms on, long gone, so there is no wait left. The retry reads the
    // clock again (T0 + 901 ms, bucket B0 + 7), not the bucket of the first try.
    mockExec.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([3, 1]), 900);
        }),
    );
    const call = trackPasses();
    call.acquire();

    await vi.advanceTimersByTimeAsync(900);
    // The retry's own "no wait" sleep is a 1 ms timer, as in Node.
    await vi.advanceTimersByTimeAsync(1);

    // Read as it stands: a limiter that kept waiting would fail here, not hang.
    expect(call.offsets).toEqual([901]);
    expect(mockIncr.mock.calls.map(([key]) => key)).toEqual([
      keyFor(B0),
      keyFor(B0 + 7),
    ]);
  });

  it('spaces a burst of 16 calls one bucket apart, at under two Redis round trips each', async () => {
    const burst = trackPasses();
    burst.acquire(16);
    await vi.advanceTimersByTimeAsync(16 * SHARED_BUCKET_MS);

    expect(burst.offsets).toEqual(
      Array.from({ length: 16 }, (_, i) => i * SHARED_BUCKET_MS),
    );
    // One round trip on arrival, and one more for each of the 15 that waited.
    expect(mockPipeline).toHaveBeenCalledTimes(31);
  });

  it.each([0, 17, 62, 124])(
    'holds every sliding second of a stampede of 40 to 9 passes, starting %i ms into a bucket',
    async (phase) => {
      vi.setSystemTime(T0 + phase);
      const stampede = trackPasses();
      stampede.acquire(40);
      await vi.advanceTimersByTimeAsync(40 * SHARED_BUCKET_MS);

      expect(stampede.offsets).toHaveLength(40);
      expect(maxPassesInAnySecond(stampede.offsets)).toBeLessThanOrEqual(9);
      // Two round trips for all but the first: 40 on arrival, 39 on the retry.
      expect(mockPipeline.mock.calls.length).toBeLessThanOrEqual(2 * 40);
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    },
  );

  it('holds every sliding second to 9 passes when calls keep arriving', async () => {
    // 60 calls, one every 50 ms: 20 a second against a limit of 8.
    const stream = trackPasses();
    for (let i = 0; i < 60; i += 1) {
      stream.acquire();
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(60 * SHARED_BUCKET_MS);

    expect(stream.offsets).toHaveLength(60);
    expect(maxPassesInAnySecond(stream.offsets)).toBeLessThanOrEqual(9);
  });
});

describe('acquireEdgarSlot without Redis', () => {
  it('falls back to 4 a second when Redis throws, and says so', async () => {
    const err = new Error('upstash down');
    mockExec.mockRejectedValue(err);

    const burst = trackPasses();
    burst.acquire(3);
    await vi.advanceTimersByTimeAsync(2 * FALLBACK_BUCKET_MS);

    // One slot per 250 ms bucket.
    expect(burst.offsets).toEqual([0, 250, 500]);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ key: keyFor(B0), err }),
      expect.stringContaining('edgar-rate'),
    );
    expect(mockIncrement).toHaveBeenCalledWith(REDIS_ERROR_METRIC);
    expect(mockCaptureException).toHaveBeenCalledWith(err, {
      level: 'warning',
      fingerprint: ['edgar-limiter-redis-unavailable'],
      tags: { limiter: 'edgar-rate' },
    });
  });

  it.each([
    ['a null INCR reply', [null, 1]],
    ['a non-numeric INCR reply', ['8', 1]],
    ['an empty reply', []],
  ])('falls back to 4 a second on %s', async (_label, reply) => {
    mockExec.mockResolvedValue(reply);

    const burst = trackPasses();
    burst.acquire(2);
    await vi.advanceTimersByTimeAsync(FALLBACK_BUCKET_MS);

    expect(burst.offsets).toEqual([0, 250]);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ key: keyFor(B0), count: reply[0] }),
      expect.stringContaining('malformed'),
    );
    expect(mockIncrement).toHaveBeenCalledWith(REDIS_ERROR_METRIC);
    // A reply that isn't a count carries no exception to capture.
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('falls back when Redis is not configured, without a word', async () => {
    configureRedis(false);

    const burst = trackPasses();
    burst.acquire(3);
    await vi.advanceTimersByTimeAsync(2 * FALLBACK_BUCKET_MS);

    expect(burst.offsets).toEqual([0, 250, 500]);
    // Not an error: no Redis was asked, and nothing is logged or reported.
    expect(mockPipeline).not.toHaveBeenCalled();
    expect(mockLoggerWarn).not.toHaveBeenCalled();
    expect(mockIncrement).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it.each([0, 100, 249])(
    'holds every sliding second to 5 passes, starting %i ms into a bucket',
    async (phase) => {
      configureRedis(false);
      vi.setSystemTime(T0 + phase);

      const stampede = trackPasses();
      stampede.acquire(20);
      await vi.advanceTimersByTimeAsync(20 * FALLBACK_BUCKET_MS);

      expect(stampede.offsets).toHaveLength(20);
      expect(maxPassesInAnySecond(stampede.offsets)).toBeLessThanOrEqual(5);
    },
  );

  it('counts the fallback at the time Redis failed, not when the call began', async () => {
    // Calls begin 250 ms apart, each in its own bucket, while Redis hangs. It
    // drops them all at once at +1500 ms (a reset connection). A bucket read
    // before the Redis attempt would label them 6 different buckets and let all
    // 6 through at once; read after it, they share one bucket and queue.
    const failAt = T0 + 1500;
    mockExec.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          const fail = () => reject(new Error('connection reset'));
          if (Date.now() >= failAt) fail();
          else setTimeout(fail, failAt - Date.now());
        }),
    );

    const stream = trackPasses();
    for (let i = 0; i < 6; i += 1) {
      stream.acquire();
      await vi.advanceTimersByTimeAsync(FALLBACK_BUCKET_MS);
    }
    await vi.advanceTimersByTimeAsync(6 * FALLBACK_BUCKET_MS);

    expect(stream.offsets).toEqual([1500, 1750, 2000, 2250, 2500, 2750]);
    expect(maxPassesInAnySecond(stream.offsets)).toBeLessThanOrEqual(5);
  });

  it('goes back to Redis once it answers again', async () => {
    mockExec.mockRejectedValueOnce(new Error('upstash blip'));
    const calls = trackPasses();
    calls.acquire(2);
    await vi.advanceTimersByTimeAsync(0);

    // The first call went through the fallback. The second asked Redis, which
    // answered 1, so it passes at once: the fallback alone would hold it 250 ms.
    expect(calls.offsets).toEqual([0, 0]);
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);

    // And the next one is queued by Redis's count of 2, a 125 ms bucket on.
    calls.acquire();
    await vi.advanceTimersByTimeAsync(SHARED_BUCKET_MS);
    expect(calls.offsets).toEqual([0, 0, SHARED_BUCKET_MS]);
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
  });
});

describe('module state (R1)', () => {
  it('keeps one window of state', async () => {
    configureRedis(false);

    // Take the one slot of the bucket T0 falls in.
    const first = trackPasses();
    first.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.offsets).toEqual([0]);

    // Two seconds on, a bucket of its own: a call passes at once.
    await vi.advanceTimersByTimeAsync(2000);
    const later = trackPasses();
    later.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(later.offsets).toEqual([2000]);

    // Back in T0's bucket, which the pair has forgotten: a call passes at once.
    // A limiter that kept a count per bucket would still hold 1 for it.
    vi.setSystemTime(T0);
    const earlier = trackPasses();
    earlier.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(earlier.offsets).toEqual([0]);
  });

  it('does not let a long run of buckets build up a wait', async () => {
    configureRedis(false);
    for (let bucket = 0; bucket < 10; bucket += 1) {
      const call = trackPasses();
      call.acquire();
      await vi.advanceTimersByTimeAsync(0);
      expect(call.offsets).toEqual([bucket * FALLBACK_BUCKET_MS]);
      await vi.advanceTimersByTimeAsync(FALLBACK_BUCKET_MS);
    }
  });
});
