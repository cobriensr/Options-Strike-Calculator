// @vitest-environment node

/**
 * The shared SEC EDGAR limiter (`acquireEdgarSlot`).
 *
 * Mocked at the module boundary: `limiterRedis` (a chainable pipeline over an
 * in-memory counter) and the logger. `isRedisConfigured` is real; the tests
 * switch it through the two Redis URL env vars it reads. Every test runs on
 * faked timers, so the waits cost nothing, and loads the module afresh,
 * because the limiter keeps one module-level `{ second, count }` pair.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EdgarRate from '../_lib/stocks/edgar-rate.js';

const { mockPipeline, mockIncr, mockExpire, mockExec, mockLoggerWarn } =
  vi.hoisted(() => ({
    mockPipeline: vi.fn(),
    mockIncr: vi.fn(),
    mockExpire: vi.fn(),
    mockExec: vi.fn(),
    mockLoggerWarn: vi.fn(),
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

/** 2026-12-21T15:00:00.250Z: 250 ms into second `S0`, so 750 ms to the next. */
const T0 = Date.UTC(2026, 11, 21, 15, 0, 0, 250);
const S0 = Math.floor(T0 / 1000);
const MS_TO_NEXT_SECOND = 750;

const keyFor = (second: number) => `stocks:edgar:rate:${second}`;

/** The module under test, loaded afresh for each test. */
let loaded: typeof EdgarRate;

/** The seconds since `S0` that a promise resolved in, filled in as they resolve. */
function trackSeconds(count: number): {
  seconds: number[];
  promises: Promise<void>[];
  acquire: () => void;
} {
  const seconds: number[] = [];
  const promises: Promise<void>[] = [];
  return {
    seconds,
    promises,
    acquire() {
      for (let i = 0; i < count; i += 1) {
        promises.push(
          loaded.acquireEdgarSlot().then(() => {
            seconds.push(Math.floor(Date.now() / 1000) - S0);
          }),
        );
      }
    },
  };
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
  it('allows 8 in one second, then waits for the next', async () => {
    const first = trackSeconds(8);
    first.acquire();
    await Promise.all(first.promises);
    expect(first.seconds).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);

    let ninthDone = false;
    const ninth = loaded.acquireEdgarSlot().then(() => {
      ninthDone = true;
    });
    // The 9th call's INCR comes back 9, which is over the limit.
    await vi.advanceTimersByTimeAsync(0);
    expect(ninthDone).toBe(false);

    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND - 1);
    expect(ninthDone).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await ninth;
    expect(ninthDone).toBe(true);
    expect(Math.floor(Date.now() / 1000)).toBe(S0 + 1);
    // The wait cost no fallback: Redis answered every time.
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('counts each second under its own key, with a 2 s expiry, in one round trip', async () => {
    await loaded.acquireEdgarSlot();

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(mockIncr).toHaveBeenCalledExactlyOnceWith(keyFor(S0));
    expect(mockExpire).toHaveBeenCalledExactlyOnceWith(keyFor(S0), 2);
    expect(mockExec).toHaveBeenCalledTimes(1);
  });

  it('retries under the next second’s key, not the one that was full', async () => {
    const burst = trackSeconds(9);
    burst.acquire();
    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND);
    await Promise.all(burst.promises);

    const keys = mockIncr.mock.calls.map(([key]) => key);
    expect(keys.filter((key) => key === keyFor(S0))).toHaveLength(9);
    expect(keys.filter((key) => key === keyFor(S0 + 1))).toHaveLength(1);
  });

  it('spreads a stampede of 20 over three seconds as 8, 8 and 4', async () => {
    const stampede = trackSeconds(20);
    stampede.acquire();
    await vi.advanceTimersByTimeAsync(2 * 1000);
    await Promise.all(stampede.promises);

    const perSecond = [0, 1, 2].map(
      (second) => stampede.seconds.filter((s) => s === second).length,
    );
    expect(perSecond).toEqual([8, 8, 4]);
  });

  it('retries at once when the round trip ran past the second that was full', async () => {
    // The INCR goes out at 250 ms into second 0 and the answer, 9, comes back
    // 900 ms later, in second 1: second 1 is already open, so no wait is due.
    mockExec.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([9, 1]), 900);
        }),
    );
    const call = trackSeconds(1);
    call.acquire();

    await vi.advanceTimersByTimeAsync(900);
    // The retry's own "no wait" sleep is a 1 ms timer, as in Node.
    await vi.advanceTimersByTimeAsync(1);

    // Read the result as it stands: a limiter that waited for the next
    // boundary instead would still be asleep, and fail here, not hang.
    expect(call.seconds).toEqual([1]);
    expect(Date.now()).toBe(T0 + 901);
    expect(mockIncr.mock.calls.map(([key]) => key)).toEqual([
      keyFor(S0),
      keyFor(S0 + 1),
    ]);
  });

  it('lets a call through at exactly the limit and holds the one after it', async () => {
    // Scripted replies: the INCR answers 8 (the limit), then 9 (one over).
    mockExec.mockResolvedValueOnce([8, 1]);
    await loaded.acquireEdgarSlot();

    mockExec.mockResolvedValueOnce([9, 1]);
    let done = false;
    const held = loaded.acquireEdgarSlot().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await held;
    expect(done).toBe(true);
  });
});

describe('acquireEdgarSlot without Redis', () => {
  it('falls back to 4 a second when Redis throws', async () => {
    mockExec.mockRejectedValue(new Error('upstash down'));

    const burst = trackSeconds(5);
    burst.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(burst.seconds).toEqual([0, 0, 0, 0]);

    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND);
    await Promise.all(burst.promises);
    expect(burst.seconds).toEqual([0, 0, 0, 0, 1]);

    // The failure is surfaced, once per failed attempt, naming the key.
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ key: keyFor(S0), err: expect.any(Error) }),
      expect.stringContaining('edgar-rate'),
    );
  });

  it.each([
    ['a null INCR reply', [null, 1]],
    ['a non-numeric INCR reply', ['8', 1]],
    ['an empty reply', []],
  ])('falls back to 4 a second on %s', async (_label, reply) => {
    mockExec.mockResolvedValue(reply);

    const burst = trackSeconds(5);
    burst.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(burst.seconds).toEqual([0, 0, 0, 0]);

    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND);
    await Promise.all(burst.promises);
    expect(burst.seconds).toEqual([0, 0, 0, 0, 1]);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ key: keyFor(S0), count: reply[0] }),
      expect.stringContaining('malformed'),
    );
  });

  it('falls back when Redis is not configured', async () => {
    configureRedis(false);

    const burst = trackSeconds(5);
    burst.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(burst.seconds).toEqual([0, 0, 0, 0]);

    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND);
    await Promise.all(burst.promises);
    expect(burst.seconds).toEqual([0, 0, 0, 0, 1]);
    // Not an error: no Redis was asked, and nothing is logged.
    expect(mockPipeline).not.toHaveBeenCalled();
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('counts the fallback only for the second it belongs to', async () => {
    configureRedis(false);
    // 6 calls: 4 pass in second 0 and the other 2 in second 1.
    const burst = trackSeconds(6);
    burst.acquire();
    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND);
    await Promise.all(burst.promises);
    expect(burst.seconds).toEqual([0, 0, 0, 0, 1, 1]);
  });

  it('goes back to Redis once it answers again', async () => {
    mockExec.mockRejectedValueOnce(new Error('upstash blip'));
    const first = trackSeconds(1);
    first.acquire();
    await Promise.all(first.promises);
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);

    // Redis answers from here on, so the allowance is its 8 a second, not the
    // fallback's 4: all 8 pass at once, next to the 1 the fallback let through.
    const rest = trackSeconds(8);
    rest.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(rest.seconds).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
  });
});

describe('module state (R1)', () => {
  it('keeps one second of state', async () => {
    configureRedis(false);

    // Spend the whole fallback allowance of second 0.
    const spent = trackSeconds(4);
    spent.acquire();
    await Promise.all(spent.promises);

    // Two seconds on: a fresh allowance, so 4 calls pass at once and a 5th waits.
    await vi.advanceTimersByTimeAsync(2000);
    const later = trackSeconds(5);
    later.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(later.seconds).toEqual([2, 2, 2, 2]);
    await vi.advanceTimersByTimeAsync(MS_TO_NEXT_SECOND);
    await Promise.all(later.promises);
    expect(later.seconds).toEqual([2, 2, 2, 2, 3]);

    // Back in second 0, which the pair has forgotten: the allowance is fresh.
    // A limiter that kept a count per second would still hold 4 for it.
    vi.setSystemTime(T0);
    const earlier = trackSeconds(4);
    earlier.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(earlier.seconds).toEqual([0, 0, 0, 0]);
  });

  it('does not let a long run of seconds build up a wait', async () => {
    configureRedis(false);
    for (let second = 0; second < 10; second += 1) {
      const burst = trackSeconds(4);
      burst.acquire();
      await vi.advanceTimersByTimeAsync(0);
      expect(burst.seconds).toEqual([second, second, second, second]);
      await vi.advanceTimersByTimeAsync(1000);
    }
  });
});
