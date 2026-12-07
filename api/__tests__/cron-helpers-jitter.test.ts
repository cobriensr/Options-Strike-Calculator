// @vitest-environment node

/**
 * `cronJitter`: the random 0..maxMs sleep that spreads the top-of-minute cron
 * burst. The 8 other suites that touch it replace it with a resolved promise,
 * so none reaches the real function; this file does, with fake timers and a
 * pinned `Math.random`, one topic per file like cron-helpers-market-open.
 *
 * Vitest sets `process.env.VITEST`, which makes the real function a no-op, so
 * the sleeping cases stub it to the empty string.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cronJitter } from '../_lib/cron-helpers.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Starts a jitter and reports, via the returned getter, whether it settled. */
function track(promise: Promise<void>): () => boolean {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => undefined,
  );
  return () => done;
}

describe('cronJitter under Vitest', () => {
  it('is already resolved, with no timer and no random draw', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random');

    const settled = track(cronJitter(1000));
    await Promise.resolve();

    expect(settled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(random).not.toHaveBeenCalled();
  });
});

describe('cronJitter outside Vitest', () => {
  it('sleeps floor(random * maxMs), settling at that millisecond and not before', async () => {
    vi.stubEnv('VITEST', '');
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    const settled = track(cronJitter(1000));

    // floor(0.5 * 1000) = 500
    await vi.advanceTimersByTimeAsync(499);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
  });

  it('defaults the upper bound to 8000 ms', async () => {
    vi.stubEnv('VITEST', '');
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.999);

    const settled = track(cronJitter());

    // floor(0.999 * 8000) = 7992
    await vi.advanceTimersByTimeAsync(7991);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
  });

  it('settles with no delay when the draw is 0', async () => {
    vi.stubEnv('VITEST', '');
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const settled = track(cronJitter(8000));

    await vi.advanceTimersByTimeAsync(0);
    expect(settled()).toBe(true);
  });
});
