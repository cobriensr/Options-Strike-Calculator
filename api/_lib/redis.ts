/**
 * Neutral Upstash Redis client + KV helpers.
 *
 * This is the LOWER layer: it owns the shared `redis` singleton and a
 * swallow-and-metric wrapper, with NO dependency on the auth/OAuth module
 * (`schwab.ts`). `schwab.ts` and other callers import `redis` from here.
 * Keeping the singleton out of the auth module avoids inverting the layering
 * (generic KV cache helpers should not transitively pull OAuth logic).
 *
 * When created via Vercel Marketplace, these env vars are auto-set:
 *   UPSTASH_REDIS_REST_URL
 *   UPSTASH_REDIS_REST_TOKEN
 *
 * Uses the REST-based client (no persistent connections needed).
 */

import { Redis, type RedisConfigNodejs } from '@upstash/redis';
import logger from './logger.js';
import { metrics } from './sentry.js';
import { requireEnvGroup } from './env.js';

/** Per-client transport tuning layered over the env-derived url/token. */
type RedisTuning = Pick<RedisConfigNodejs, 'retry' | 'signal'>;

/**
 * Build the Upstash Redis client. Falls back to an unconfigured client that
 * fails at runtime (rather than at import) when the env vars are absent — this
 * keeps non-Redis code paths importable in environments without KV.
 *
 * @param tuning optional retry / abort-signal overrides; omitted, the client
 *               keeps Upstash's defaults.
 */
export function createRedis(tuning: RedisTuning = {}): Redis {
  try {
    const { url, token } = requireEnvGroup('redis');
    return new Redis({ url, token, ...tuning });
  } catch {
    logger.warn('Redis not configured — operations will fail at runtime');
    return new Redis({ url: '', token: '', ...tuning });
  }
}

/**
 * Shared Upstash Redis singleton. Imported by `schwab.ts` (token storage +
 * locks), `last-good-cache.ts`, and the auth/cron helpers. The REST client
 * holds no persistent connection, so a single module-scoped instance is safe
 * across serverless invocations. Keeps Upstash's default retry/backoff.
 */
export const redis = createRedis();

/**
 * Fail-fast client for the limiters: the UW rate-limit and concurrency
 * limiters and the per-IP request limiter (`rejectIfRateLimited` in
 * `auth-helpers.ts`), which fail OPEN on any Redis error, and the guest-key
 * failure budget (`guestKeyBudgetSpent` in `auth-helpers.ts`), which fails
 * CLOSED: an unreadable count refuses the attempt with a 503. On Upstash
 * defaults (5 retries with exponential backoff, undici's 10 s connect
 * timeout) one limiter call took ~64 s to give up during the 2026-09-29
 * connect-timeout outage, and `uwFetch` makes up to three of them per UW
 * request — stalling crons for minutes and dropping minute snapshots. Here a
 * call either answers within 1.5 s (normal latency is single-digit ms) or
 * throws, so the limiter fails open after one attempt:
 *
 *   - `retry: { retries: 0 }` — exactly one fetch. (`retry: false` makes one
 *     too from @upstash/redis 1.41.1; before that Upstash mapped it to
 *     `attempts: 1` and looped `i <= attempts`, so it made TWO.)
 *   - `signal` is a FUNCTION so Upstash mints a fresh timeout per request.
 *     A shared static signal would stay aborted after the first timeout,
 *     and on an aborted static signal Upstash does not throw: it fabricates
 *     an HTTP 200 reply, a null or non-numeric/non-tuple one (`{ result: null }`
 *     for the usual Error reason, as in 1.41.1) that the limiters reject as
 *     malformed; with the function form it rethrows the abort error, which the
 *     limiters' catch handles.
 *
 * Also used by the VIX term-structure cache (`vix-term-structure.ts`),
 * which sits on the 30 s futures-snapshot poll: a best-effort cache read
 * must fall through to the source just as fast. The events caches use it for
 * the same reason: the per-release FRED date lists and the per-day cache in
 * `market-events.ts`, and the window cache in `api/events.ts`. The day and
 * window caches are read on every snapshot save or `/api/events` request and
 * written on a miss, the release lists are read on a miss of either, and a
 * failure falls through to the source. So does the Take-It win-rate day cache
 * (`takeit-winrate-cache.ts`): read before the 44-60 s Neon scan it replaces,
 * where a hung Redis would otherwise eat the prefetch's 5 s deadline. The
 * stocks view's EDGAR calls use it too: the shared EDGAR limiter
 * (`stocks/edgar-rate.ts`), which falls back to a per-instance cap on a Redis
 * error, and the EDGAR caches in `stocks/edgar-client.ts`, which fetch from SEC
 * on a read error.
 */
export const limiterRedis = createRedis({
  retry: { retries: 0 },
  signal: () => AbortSignal.timeout(1_500),
});

/**
 * Run a Redis operation, swallowing ANY throw: on error it increments the
 * `redis.error` metric and returns `fallback`. Centralizes the
 * "best-effort KV, never crash the request" pattern that callers previously
 * duplicated with their own try/catch + `metrics.increment('redis.error')`.
 *
 * @param op       the Redis operation to run.
 * @param fallback the value to return if `op` throws.
 */
export async function safeRedis<T>(
  op: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await op();
  } catch {
    metrics.increment('redis.error');
    return fallback;
  }
}

/**
 * Void-returning convenience wrapper over {@link safeRedis} for best-effort
 * write paths (e.g. `writeLastGood`) that have no meaningful return value, so
 * callers don't thread an explicit `undefined` fallback sentinel.
 */
export async function safeRedisVoid(op: () => Promise<void>): Promise<void> {
  await safeRedis(op, undefined);
}
