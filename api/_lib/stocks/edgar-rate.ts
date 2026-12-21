/**
 * Shared outbound rate limiter for SEC EDGAR (the stocks view).
 *
 * SEC's fair-access rule allows at most 10 requests a second per client, and
 * every Vercel instance that calls EDGAR shares that one budget. Every EDGAR
 * request in the stocks view calls `acquireEdgarSlot()` first.
 *
 * Why buckets and not a count per second. SEC doesn't say how it measures a
 * second. A counter that resets on the second lets 8 calls through at the end
 * of one second and 8 more at the start of the next, 16 inside a second that
 * straddles the two. So time is cut into buckets of `1000 / rate` ms and each
 * bucket holds ONE call. Any window of one second then touches at most
 * `rate + 1` buckets, so it holds at most 9 slots (8 a second) however it is
 * placed, and at most 5 per instance in the fallback (4 a second).
 *
 * The bound counts claims, not arrivals. A slot is claimed when its INCR is
 * counted, and the call passes when the reply gets back. A slow Redis reply
 * delays its pass, so uneven reply latency can bunch passes: a millisecond or
 * so of jitter can put 10 in one closed second, which is SEC's limit. Running
 * at 8 a second, not 10, leaves room for a few of those. In the fallback the
 * claim and the pass are one synchronous step, so its bound holds as written.
 *
 * How it works:
 *
 *   - One Redis counter per 125 ms bucket, `stocks:edgar:rate:{bucket}` with
 *     `bucket = floor(epochMs / 125)`, bumped with INCR and given a 2 s EXPIRE
 *     in the same pipelined round trip. The key comes from the clock, so every
 *     instance counts into the same bucket with no coordination, and a stray
 *     key expires on its own.
 *   - The reply is the caller's place in that bucket. A reply of 1 means the
 *     bucket's slot is this caller's: it goes. A reply of n above 1 means n - 1
 *     callers are ahead of it, one per later bucket, so it sleeps until the
 *     start of bucket `bucket + (n - 1)`, then asks again from the top, with a
 *     fresh clock and a fresh bucket. A queue of callers thereby costs about
 *     two Redis round trips a call, not one per waiter per bucket. The wait
 *     isn't capped here; a caller that needs a deadline sets its own. Waiters
 *     don't hold the later slots they were promised: whoever asks for a bucket
 *     first gets it, so under a steady overload a call can lose a slot it was
 *     sent to and ask again.
 *   - Redis down (a throw, or a reply whose INCR answer isn't a number) or not
 *     configured: the call is counted instead in this instance's own
 *     `{ bucket, count }` pair, in buckets of 250 ms, with the same reading of
 *     the count. The bucket is read from a fresh clock after the Redis
 *     attempt: a hung Redis fails up to 1.5 s late, and a bucket read before
 *     it would be stale, so calls that began in different buckets but failed
 *     together would each get a slot of their own. The pair is replaced when
 *     the bucket changes, so it is the only module-level state here and it
 *     can't grow (R1). Instances then no longer share a budget, so each gets
 *     half the shared rate.
 *   - A Redis failure is logged at warn, counted in the
 *     `stocks.edgar_rate.redis_error` metric and, for a throw, captured in
 *     Sentry as a warning under one fingerprint (the precedent is `incrWithTtl`
 *     in `uw-rate-limit.ts`). A missing Redis URL is not a failure (local dev
 *     and tests have none), so it reports nothing.
 *
 * `limiterRedis` is the fail-fast client (no retries, 1.5 s per request), so an
 * Upstash outage costs one attempt at most 1.5 s before the fallback answers.
 */

import { isRedisConfigured } from '../env.js';
import logger from '../logger.js';
import { limiterRedis } from '../redis.js';
import { metrics, Sentry } from '../sentry.js';

/** Across every instance. SEC's ceiling is 10 a second; the plan sets 8 (Constants, "EDGAR rate"). */
export const EDGAR_RATE_PER_SECOND = 8;
/** Per instance, when Redis can't count the shared budget (plan Constants, "EDGAR rate"). */
export const EDGAR_FALLBACK_PER_INSTANCE = 4;

/** One slot per bucket: 125 ms through Redis. */
const SHARED_BUCKET_MS = 1000 / EDGAR_RATE_PER_SECOND;
/** One slot per bucket: 250 ms per instance without Redis. */
const FALLBACK_BUCKET_MS = 1000 / EDGAR_FALLBACK_PER_INSTANCE;

/** A counter matters only during its own bucket. The 2 s lets it outlive that bucket, then Redis drops it. */
const KEY_TTL_SECONDS = 2;

const REDIS_ERROR_METRIC = 'stocks.edgar_rate.redis_error';

/** This instance's count for the one bucket it last saw. Replaced, never added across buckets. */
const fallbackWindow = { bucket: 0, count: 0 };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The caller's place in `bucket` (1 is first), or `null` when Redis can't give
 * one (it threw, or answered with something that isn't a count).
 */
async function incrSharedPosition(bucket: number): Promise<number | null> {
  const key = `stocks:edgar:rate:${bucket}`;
  try {
    const results: unknown[] = await limiterRedis
      .pipeline()
      .incr(key)
      .expire(key, KEY_TTL_SECONDS)
      .exec();
    const count = results[0];
    if (typeof count === 'number') return count;
    // Defensive: a reply that is not a count is a failure, not a count.
    logger.warn(
      { count, key },
      'edgar-rate: malformed INCR reply; using the per-instance limit',
    );
    metrics.increment(REDIS_ERROR_METRIC);
    return null;
  } catch (err) {
    logger.warn(
      { err, key },
      'edgar-rate: Redis call failed; using the per-instance limit',
    );
    metrics.increment(REDIS_ERROR_METRIC);
    // Warning, not error: the limiter degraded gracefully. One fingerprint
    // collapses an outage, which fires this on every EDGAR request, into a
    // single Sentry issue.
    Sentry.captureException(err, {
      level: 'warning',
      fingerprint: ['edgar-limiter-redis-unavailable'],
      tags: { limiter: 'edgar-rate' },
    });
    return null;
  }
}

/**
 * Milliseconds until a caller in `position` of `bucket` may go: `null` for the
 * first, who goes now, else the time to the start of the bucket `position - 1`
 * on (0 if the clock is already past it).
 */
function waitForPosition(
  position: number,
  bucket: number,
  bucketMs: number,
): number | null {
  if (position === 1) return null;
  return Math.max(0, (bucket + position - 1) * bucketMs - Date.now());
}

/** Count one call in this instance's pair. Synchronous, so two calls can't interleave. */
function takeFallbackPosition(): number | null {
  // Read here, after the Redis attempt, not before it (see the header).
  const bucket = Math.floor(Date.now() / FALLBACK_BUCKET_MS);
  if (fallbackWindow.bucket !== bucket) {
    fallbackWindow.bucket = bucket;
    fallbackWindow.count = 0;
  }
  fallbackWindow.count += 1;
  return waitForPosition(fallbackWindow.count, bucket, FALLBACK_BUCKET_MS);
}

/** `null`: the call may go. A number: the ms to sleep before asking again. */
async function claimSlot(): Promise<number | null> {
  if (isRedisConfigured()) {
    const bucket = Math.floor(Date.now() / SHARED_BUCKET_MS);
    const position = await incrSharedPosition(bucket);
    if (position !== null) {
      return waitForPosition(position, bucket, SHARED_BUCKET_MS);
    }
  }
  return takeFallbackPosition();
}

/**
 * Resolves when one EDGAR request may go out: one a 125 ms bucket across every
 * instance (8 a second), or one a 250 ms bucket on this one (4 a second) when
 * Redis is down or not configured. Never rejects.
 */
export async function acquireEdgarSlot(): Promise<void> {
  for (;;) {
    const waitMs = await claimSlot();
    if (waitMs === null) return;
    await sleep(waitMs);
  }
}
