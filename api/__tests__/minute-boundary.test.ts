// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOUNDARY_JITTER_MS,
  BOUNDARY_MARGIN_MS,
  BOUNDARY_WAIT_CAP_MS,
  boundaryWaitMs,
  DeadlineError,
  waitForMinuteBoundary,
  withDeadline,
} from '../_lib/minute-boundary.js';

/** A wall-clock instant `sec` seconds into a minute (any whole minute). */
function atSecond(sec: number): number {
  return Date.UTC(2026, 11, 7, 15, 0, 0, 0) + Math.round(sec * 1000);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('constants', () => {
  it('pins the wait cap, the margin and the jitter', () => {
    expect(BOUNDARY_WAIT_CAP_MS).toBe(20_000);
    expect(BOUNDARY_MARGIN_MS).toBe(2_000);
    expect(BOUNDARY_JITTER_MS).toBe(3_000);
  });
});

describe('boundaryWaitMs', () => {
  it('waits for the next minute plus the margin when the minute is 48.3 s old', () => {
    // 60 000 - 48 300 = 11 700, + 2 000 margin, + 0 jitter.
    expect(boundaryWaitMs(atSecond(48.3), 0)).toBe(13_700);
  });

  it('adds rand x the jitter window on top', () => {
    expect(boundaryWaitMs(atSecond(48.3), 0.5)).toBe(15_200);
  });

  it('still waits when the minute is exactly 20 s from its end', () => {
    // 60 000 - 40 000 = 20 000 is inside the cap (<=).
    expect(boundaryWaitMs(atSecond(40), 0)).toBe(22_000);
  });

  it('does not wait when the minute is 20.1 s from its end', () => {
    expect(boundaryWaitMs(atSecond(39.9), 0)).toBe(0);
  });

  it('waits out the rest of the margin when a minute is only 1 s old', () => {
    // Wake 2 000 ms into this minute: 2 000 - 1 000.
    expect(boundaryWaitMs(atSecond(1), 0)).toBe(1_000);
  });

  it('adds the jitter to the early-minute wait too', () => {
    expect(boundaryWaitMs(atSecond(1), 0.5)).toBe(2_500);
  });

  it('does not wait once the margin has passed (2.0 s in)', () => {
    expect(boundaryWaitMs(atSecond(2), 0)).toBe(0);
  });

  it('does not wait at 2.0 s in even when the jitter draw is large', () => {
    // The margin has passed at 2.0 s, so the jitter no longer applies.
    expect(boundaryWaitMs(atSecond(2), 0.5)).toBe(0);
  });

  it('does not wait mid-minute (5 s in)', () => {
    expect(boundaryWaitMs(atSecond(5), 0)).toBe(0);
  });

  it('does not wait mid-minute whatever the jitter draw is', () => {
    expect(boundaryWaitMs(atSecond(5), 0.999)).toBe(0);
  });

  it('treats the minute start (0.0 s in) as an early-minute wait', () => {
    expect(boundaryWaitMs(atSecond(0), 0)).toBe(2_000);
  });
});

describe('waitForMinuteBoundary', () => {
  it('sleeps until the margin after the next minute and returns the wait', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atSecond(48.3));
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const settled = vi.fn();
    const pending = waitForMinuteBoundary().then(settled);

    await vi.advanceTimersByTimeAsync(13_699);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toHaveBeenCalledExactlyOnceWith(13_700);
  });

  it('uses Math.random for the jitter', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atSecond(48.3));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    const pending = waitForMinuteBoundary();
    await vi.advanceTimersByTimeAsync(15_200);

    await expect(pending).resolves.toBe(15_200);
  });

  it('returns 0 without arming a timer mid-minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atSecond(5));

    await expect(waitForMinuteBoundary()).resolves.toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('withDeadline', () => {
  it('resolves with the work value and leaves no timer behind', async () => {
    vi.useFakeTimers();

    await expect(
      withDeadline(Promise.resolve('bars'), 1_000, 'chart'),
    ).resolves.toBe('bars');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the work's own error and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const boom = new Error('upstream 500');

    await expect(
      withDeadline(Promise.reject(boom), 1_000, 'chart'),
    ).rejects.toBe(boom);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with a DeadlineError that names the label when the work is too slow', async () => {
    vi.useFakeTimers();
    const slow = new Promise<string>((resolve) => {
      setTimeout(() => resolve('late'), 5_000);
    });

    const outcome = withDeadline(slow, 1_000, 'schwab-chart').catch(
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(1_000);

    const err = await outcome;
    expect(err).toBeInstanceOf(DeadlineError);
    expect(err).toBeInstanceOf(Error);
    expect((err as DeadlineError).label).toBe('schwab-chart');
    expect((err as DeadlineError).message).toContain('schwab-chart');
    expect((err as DeadlineError).message).toContain('1000');
  });

  it('does not reject before the deadline', async () => {
    vi.useFakeTimers();
    const slow = new Promise<string>((resolve) => {
      setTimeout(() => resolve('on time'), 900);
    });
    const settled = vi.fn();
    const pending = withDeadline(slow, 1_000, 'chart').then(settled);

    await vi.advanceTimersByTimeAsync(900);
    await pending;

    expect(settled).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a late result and a late rejection after the deadline', async () => {
    // Real timers: Node raises `unhandledRejection` after the microtask
    // queue drains, so the abandoned call has to settle for real.
    const seen = vi.fn();
    process.on('unhandledRejection', seen);
    try {
      const abandoned = new Promise<string>((_, reject) => {
        setTimeout(() => reject(new Error('late upstream failure')), 40);
      });

      await expect(withDeadline(abandoned, 10, 'chart')).rejects.toBeInstanceOf(
        DeadlineError,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(seen).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', seen);
    }
  });
});
