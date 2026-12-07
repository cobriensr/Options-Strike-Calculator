// @vitest-environment node

/**
 * Unit tests for `withDbRetry` and `isRetryableDbError` in
 * `api/_lib/db.ts`. The retry path uses `setTimeout` for linear
 * backoff (1s, 2s); fake timers keep the suite fast.
 *
 * The driver behavior we're modeling:
 *   - On a transient HTTP failure, Neon's serverless driver throws a
 *     `NeonDbError` whose `.message` reads "Error connecting to
 *     database: <inner cause>" and whose `.sourceError` carries the
 *     underlying `TypeError: fetch failed` (or similar).
 *   - On deterministic SQL failures (syntax, constraint), the same
 *     error class is thrown but the message is the Postgres-side
 *     reason, with no transient marker.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  withDbRetry,
  isRetryableDbError,
  TransientDbError,
  settleDegradable,
} from '../_lib/db.js';
import { DB_RETRY_ATTEMPTS } from '../_lib/constants.js';

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isRetryableDbError', () => {
  it('matches NeonDbError-shaped errors with "fetch failed" cause', () => {
    const err = new Error('Error connecting to database: fetch failed');
    err.name = 'NeonDbError';
    expect(isRetryableDbError(err)).toBe(true);
  });

  it('matches errors carrying transient cause on sourceError', () => {
    const inner = new TypeError('fetch failed');
    const err = Object.assign(new Error('Error connecting to database'), {
      name: 'NeonDbError',
      sourceError: inner,
    });
    expect(isRetryableDbError(err)).toBe(true);
  });

  it.each([
    'socket hang up',
    'ECONNRESET',
    'ECONNREFUSED',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN getaddrinfo failed',
    'Request timeout',
    'TLS connection error',
  ])('matches %s', (msg) => {
    expect(isRetryableDbError(new Error(msg))).toBe(true);
  });

  it('does not match deterministic Postgres errors', () => {
    expect(isRetryableDbError(new Error('column "bogus" does not exist'))).toBe(
      false,
    );
    expect(
      isRetryableDbError(
        new Error('duplicate key value violates unique constraint'),
      ),
    ).toBe(false);
  });

  it('does not match non-Error throwables', () => {
    expect(isRetryableDbError('fetch failed')).toBe(false);
    expect(isRetryableDbError(null)).toBe(false);
    expect(isRetryableDbError(undefined)).toBe(false);
  });
});

describe('withDbRetry', () => {
  function transientError(): Error {
    const err = new Error('Error connecting to database: fetch failed');
    err.name = 'NeonDbError';
    return err;
  }

  it('returns the value when fn succeeds on the first attempt', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    await expect(withDbRetry(fn)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries once on transient failure and resolves', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(transientError())
      .mockResolvedValueOnce('ok');

    const promise = withDbRetry(fn);
    // Drain the 1s backoff before the second attempt.
    await vi.advanceTimersByTimeAsync(1100);

    await expect(promise).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries twice with linear backoff before giving up', async () => {
    // Async function so the rejection is produced INSIDE the await
    // pipeline — avoids the brief "unhandled" window that appears when
    // returning Promise.reject() from a sync callback under
    // useFakeTimers + shouldAdvanceTime.
    const fn = vi.fn(async () => {
      throw transientError();
    });

    let caught: unknown = null;
    const promise = withDbRetry(fn, 2).catch((err: unknown) => {
      caught = err;
    });
    // Backoff schedule: 1s after attempt 0 fails, 2s after attempt 1.
    await vi.advanceTimersByTimeAsync(3500);
    await promise;

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/fetch failed/);
    // Initial + 2 retries.
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('defaults its retry budget to DB_RETRY_ATTEMPTS (single source of truth)', async () => {
    // No explicit `retries` arg → the default must come from the shared
    // constant, so total attempts == 1 initial + DB_RETRY_ATTEMPTS retries.
    const fn = vi.fn(async () => {
      throw transientError();
    });

    let caught: unknown = null;
    const promise = withDbRetry(fn).catch((err: unknown) => {
      caught = err;
    });
    // Drain the full linear backoff schedule (1s, 2s, … up to the budget).
    await vi.advanceTimersByTimeAsync(60_000);
    await promise;

    expect(caught).toBeInstanceOf(Error);
    expect(fn).toHaveBeenCalledTimes(DB_RETRY_ATTEMPTS + 1);
  });

  it('does not retry deterministic errors (re-throws on first attempt)', async () => {
    const fn = vi
      .fn()
      .mockRejectedValue(new Error('column "bogus" does not exist'));

    await expect(withDbRetry(fn)).rejects.toThrow(/bogus/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('wraps the exhausted transient error in TransientDbError, preserving the cause', async () => {
    const original = transientError();
    const fn = vi.fn(async () => {
      throw original;
    });

    let caught: unknown = null;
    const promise = withDbRetry(fn, 1).catch((err: unknown) => {
      caught = err;
    });
    await vi.advanceTimersByTimeAsync(1100);
    await promise;

    // A retryable error that exhausts its retries is now rethrown as a
    // typed TransientDbError so HTTP handlers can distinguish a real Neon
    // blip from a genuine bug. The original error is preserved on `.cause`
    // and its message is forwarded, so caller logging/triage is unchanged.
    expect(caught).toBeInstanceOf(TransientDbError);
    expect((caught as TransientDbError).cause).toBe(original);
    expect((caught as Error).message).toBe(original.message);
  });

  it('clears the per-attempt timeout timer once a fast fn resolves (no leaked 10s timer)', async () => {
    // FIX #4: the Promise.race timeout timer must be cleared when fn() wins
    // the race. Otherwise a resolved query leaves a live timer armed for the
    // full perAttemptTimeoutMs. Use fake timers WITHOUT shouldAdvanceTime so
    // the timer count is observable, and assert no attempt timer survives the
    // resolved call.
    vi.useRealTimers();
    vi.useFakeTimers(); // no shouldAdvanceTime → manual control
    const before = vi.getTimerCount();
    const fn = vi.fn().mockResolvedValue('ok');

    await expect(withDbRetry(fn, 2, 10_000)).resolves.toBe('ok');

    // The timeout timer was cleared in the finally block → no net pending
    // timer left behind from the resolved attempt.
    expect(vi.getTimerCount()).toBe(before);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rethrows a synchronous throw from fn as it is, with no retry and no timer armed', async () => {
    // fn() throws before it returns a promise, so it is the first element of
    // the Promise.race array and the timeout promise is never built: the
    // finally block finds no handle to clear.
    vi.useRealTimers();
    vi.useFakeTimers();
    const before = vi.getTimerCount();
    const fn = vi.fn().mockImplementation(() => {
      throw new Error('column "bogus" does not exist');
    });

    const result = withDbRetry(fn, 2, 10_000);

    await expect(result).rejects.toThrow(/bogus/);
    await expect(result).rejects.not.toBeInstanceOf(TransientDbError);
    // A genuine error is not retried, and no attempt timer or backoff sleep
    // was left behind.
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(before);
  });
});

describe('settleDegradable', () => {
  it('fulfilled → value with null failure', async () => {
    const result = await Promise.allSettled([Promise.resolve([1, 2, 3])]);
    const settled = settleDegradable(result[0]!, [] as number[]);
    expect(settled.failure).toBeNull();
    expect(settled.value).toEqual([1, 2, 3]);
    expect(settled.reason).toBeUndefined();
  });

  it('rejected transient ("fetch failed") → transient + fallback', async () => {
    const reason = new Error('Error connecting to database: fetch failed');
    const result = await Promise.allSettled([Promise.reject(reason)]);
    const settled = settleDegradable(result[0]!, [] as number[]);
    expect(settled.failure).toBe('transient');
    expect(settled.value).toEqual([]);
    expect(settled.reason).toBe(reason);
  });

  it('rejected with a TransientDbError → transient (instanceof short-circuit)', async () => {
    const reason = new TransientDbError(new Error('whatever'));
    const result = await Promise.allSettled([Promise.reject(reason)]);
    const settled = settleDegradable(result[0]!, [] as number[]);
    expect(settled.failure).toBe('transient');
    expect(settled.value).toEqual([]);
  });

  it('rejected genuine ("column does not exist") → genuine + fallback', async () => {
    const reason = new Error('column "ncp" does not exist');
    const result = await Promise.allSettled([Promise.reject(reason)]);
    const settled = settleDegradable(result[0]!, [] as number[]);
    expect(settled.failure).toBe('genuine');
    expect(settled.value).toEqual([]);
    expect(settled.reason).toBe(reason);
  });
});
