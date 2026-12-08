/**
 * Minute-boundary wait and per-call deadline for the Schwab index-candle
 * crons (`fetch-index-candles` live, the nightly settle).
 *
 * Vercel starts the live cron about 48 s into each minute, when that minute's
 * Schwab bar is still forming. The cron waits for the next minute to start
 * (plus a margin, so Schwab has the closed bar) before it reads, and bounds
 * every upstream call with {@link withDeadline} so a hung call cannot spend
 * the function's whole duration.
 */

/** Longest wait for the next minute: starts within the last 20 s of a minute. */
export const BOUNDARY_WAIT_CAP_MS = 20_000;

/** How far past the minute start Schwab gets before the cron reads the bar. */
export const BOUNDARY_MARGIN_MS = 2_000;

/** Random spread added to the margin so the minute's crons don't land at once. */
export const BOUNDARY_JITTER_MS = 3_000;

const MINUTE_MS = 60_000;

/**
 * Milliseconds to sleep so a read lands `BOUNDARY_MARGIN_MS` plus up to
 * `BOUNDARY_JITTER_MS` after a minute start.
 *
 *   - Last 20 s of a minute (the live cron's usual 48 s start): wait for the
 *     next minute, then the margin and jitter.
 *   - First 2 s of a minute (a cron that started on time): wait out the rest
 *     of the margin and jitter in this minute.
 *   - Anywhere else (a manual or late run): no wait. The bar at the minute
 *     boundary has been closed for a while.
 *
 * `rand` is a draw in [0, 1), `Math.random()` in production.
 */
export function boundaryWaitMs(nowMs: number, rand: number): number {
  const sinceMinuteStartMs = nowMs % MINUTE_MS;
  const jitterMs = rand * BOUNDARY_JITTER_MS;
  const untilNextMinuteMs = MINUTE_MS - sinceMinuteStartMs;

  if (untilNextMinuteMs <= BOUNDARY_WAIT_CAP_MS) {
    return untilNextMinuteMs + BOUNDARY_MARGIN_MS + jitterMs;
  }
  if (sinceMinuteStartMs < BOUNDARY_MARGIN_MS) {
    return BOUNDARY_MARGIN_MS + jitterMs - sinceMinuteStartMs;
  }
  return 0;
}

/** Sleep until the minute boundary and return the milliseconds slept. */
export async function waitForMinuteBoundary(): Promise<number> {
  const waitMs = boundaryWaitMs(Date.now(), Math.random());
  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  return waitMs;
}

/** A call that ran past its {@link withDeadline} budget. */
export class DeadlineError extends Error {
  readonly label: string;

  constructor(label: string, ms: number) {
    super(`${label} did not finish within ${ms} ms`);
    this.name = 'DeadlineError';
    this.label = label;
  }
}

/**
 * Settle with `work`, or reject with a {@link DeadlineError} once `ms` has
 * passed, whichever comes first. The timer is cleared on every path, so none
 * outlives the call.
 *
 * It cannot cancel `work`: a call that loses the race runs on until its own
 * timeout (the callers' fetches carry one). Its late result or rejection is
 * absorbed here, so it raises no unhandled rejection.
 */
export function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError(label, ms)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
