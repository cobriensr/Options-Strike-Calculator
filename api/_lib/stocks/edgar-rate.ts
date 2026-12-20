/**
 * Shared outbound rate limiter for SEC EDGAR (the stocks view).
 *
 * SEC's fair-access rule allows at most 10 requests a second per client, and
 * every Vercel instance that calls EDGAR shares that one budget. Every EDGAR
 * request in the stocks view calls `acquireEdgarSlot()` first.
 *
 * How it works:
 *
 *   - One Redis counter per wall-clock second, `stocks:edgar:rate:{epochSecond}`,
 *     bumped with INCR and given a 2 s EXPIRE in the same pipelined round trip.
 *     The key comes from the clock, so every instance counts into the same
 *     bucket with no coordination, and a stray key expires on its own.
 *   - A count of `EDGAR_RATE_PER_SECOND` or less means the call may go. A
 *     higher count means the second is spent: the call sleeps until the next
 *     second starts and asks again, under that second's key. Waiting is not
 *     capped here. A caller that needs a deadline sets its own.
 *   - A call that waits has already added 1 to the full second's counter, so
 *     a queue of callers costs one Redis round trip per caller per second.
 *   - Redis down (a throw, or a reply whose INCR answer isn't a number) or not
 *     configured: the call is counted instead in this instance's own
 *     `{ second, count }` pair, against `EDGAR_FALLBACK_PER_INSTANCE`. The
 *     pair is replaced when the second changes, so it is the only module-level
 *     state here and it can't grow (R1). Instances then no longer share a
 *     budget, so the limit per instance is half the shared one.
 *   - A Redis failure is logged at warn. A missing Redis URL is not a failure
 *     (local dev and tests have none), so it logs nothing.
 *
 * `limiterRedis` is the fail-fast client (no retries, 1.5 s per request), so an
 * Upstash outage costs one attempt at most 1.5 s before the fallback answers.
 */

import { isRedisConfigured } from '../env.js';
import logger from '../logger.js';
import { limiterRedis } from '../redis.js';

/** Across every instance. SEC's ceiling is 10 a second; the plan sets 8 (Constants, "EDGAR rate"). */
export const EDGAR_RATE_PER_SECOND = 8;
/** Per instance, when Redis can't count the shared budget (plan Constants, "EDGAR rate"). */
export const EDGAR_FALLBACK_PER_INSTANCE = 4;

/** A counter matters only during its own second. The 2 s lets it outlive that second, then Redis drops it. */
const KEY_TTL_SECONDS = 2;

/** This instance's count for the one second it last saw. Replaced, never added to. */
const fallbackWindow = { second: 0, count: 0 };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The shared count for `second` after adding this call, or `null` when Redis
 * can't give one (it threw, or answered with something that isn't a count).
 */
async function incrSharedCount(second: number): Promise<number | null> {
  const key = `stocks:edgar:rate:${second}`;
  try {
    const results: unknown[] = await limiterRedis
      .pipeline()
      .incr(key)
      .expire(key, KEY_TTL_SECONDS)
      .exec();
    const count = results[0];
    if (typeof count === 'number') return count;
    // Upstash can hand back a null or non-numeric reply (for an aborted
    // signal, say) instead of throwing, so this is a failure like a throw.
    logger.warn(
      { count, key },
      'edgar-rate: malformed INCR reply; using the per-instance limit',
    );
    return null;
  } catch (err) {
    logger.warn(
      { err, key },
      'edgar-rate: Redis call failed; using the per-instance limit',
    );
    return null;
  }
}

/** Count one call in this instance's pair. Synchronous, so two calls can't interleave. */
function takeFallbackSlot(second: number): boolean {
  if (fallbackWindow.second !== second) {
    fallbackWindow.second = second;
    fallbackWindow.count = 0;
  }
  if (fallbackWindow.count >= EDGAR_FALLBACK_PER_INSTANCE) return false;
  fallbackWindow.count += 1;
  return true;
}

async function takeSlot(second: number): Promise<boolean> {
  if (isRedisConfigured()) {
    const count = await incrSharedCount(second);
    if (count !== null) return count <= EDGAR_RATE_PER_SECOND;
  }
  return takeFallbackSlot(second);
}

/**
 * Resolves when one EDGAR request may go out: at most `EDGAR_RATE_PER_SECOND`
 * a second across every instance, or `EDGAR_FALLBACK_PER_INSTANCE` a second on
 * this one when Redis is down or not configured. Never rejects.
 */
export async function acquireEdgarSlot(): Promise<void> {
  for (;;) {
    const second = Math.floor(Date.now() / 1000);
    if (await takeSlot(second)) return;
    // Wait for the second after the one that was full, counted from that
    // second's end rather than from now: the full round trip may itself have
    // run past it, and then the next second is already open.
    await sleep(Math.max(0, (second + 1) * 1000 - Date.now()));
  }
}
