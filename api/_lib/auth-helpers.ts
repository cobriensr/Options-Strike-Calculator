/**
 * Owner-cookie auth, bot protection, request guards, and edge-cache /
 * error-response helpers shared across every data endpoint.
 *
 * OWNER GATING: All data endpoints require a session cookie set during
 * the Schwab OAuth flow. Public visitors get a 401 and the frontend
 * silently falls back to manual input.
 *
 * Split from `api-helpers.ts` (Phase 2 of api-refactor-2026-05-02).
 * Re-exported from `api-helpers.ts` for backward compatibility.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { ZodSafeParseResult, ZodSafeParseError } from 'zod';
import { checkBotId } from 'botid/server';

import { rateLimitIp } from './client-ip.js';
import { isRedisConfigured } from './env.js';
import { limiterRedis } from './redis.js';
import logger from './logger.js';
import { metrics, Sentry } from './sentry.js';
import { secretEquals } from './secret-compare.js';
import { warnWeakSecretsOnce } from './secret-strength.js';

// The shared secret-comparison helpers (R2). They live in a dependency-free
// module so the cron path can import them without this file's botid/redis
// imports; re-exported here (and so from api-helpers) for everyone else.
export { secretEquals, bearerMatches } from './secret-compare.js';

// ============================================================
// BOT PROTECTION
// ============================================================

/**
 * Wrapper around checkBotId.
 * Skips the check entirely in local dev — botid requires client-side tokens
 * that aren't present outside Vercel's infrastructure, producing terminal spam.
 * VERCEL=1 is set automatically by Vercel; it's unset in local dev.
 *
 * Also short-circuits for authenticated owner sessions. The `sc-owner` cookie
 * is a random secret set by the Schwab OAuth callback, compared in constant
 * time (`secretEquals`) against `OWNER_SECRET`. If a caller presents a valid
 * owner cookie, they have already cleared a strictly stronger authentication
 * gate than any anti-bot heuristic — running Vercel BotID on top is redundant
 * and produces false positives on privacy-respecting browsers (Firefox with
 * Enhanced Tracking Protection, DNT + Sec-GPC, etc.) that Kasada scores as
 * high-risk. Public / anonymous traffic still goes through the full BotID
 * challenge flow.
 */
export async function checkBot(
  req: VercelRequest,
): Promise<{ isBot: boolean }> {
  if (!process.env.VERCEL) return { isBot: false };
  if (isOwner(req)) return { isBot: false };
  return checkBotId({ advancedOptions: { headers: req.headers } });
}

// ============================================================
// OWNER VERIFICATION
// ============================================================

/**
 * Cookie name for the owner session.
 * Set by /api/auth/callback and renewed by /api/auth/whoami; checked on every
 * data request.
 */
export const OWNER_COOKIE = 'sc-owner';

/**
 * Max age for the owner sign-in cookies: 400 days, the longest lifetime Chrome
 * keeps (it clamps a larger Max-Age to this). It is independent of the Schwab
 * refresh token: the server checks the cookie value against OWNER_SECRET, so
 * the lifetime only sets how long a browser holds the sign-in. Rotating
 * OWNER_SECRET signs every browser out at once. `whoami` re-issues the cookies
 * on use, so a browser that keeps being used never reaches the end.
 */
export const OWNER_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;

/**
 * Whether this deployment is a local one, where session cookies drop `Secure`
 * so a plain-http dev server can set them. The one rule for the owner and
 * guest cookie handlers; pass the result as `isLocal`.
 *
 * True only when the host of `APP_URL` is `localhost` or `127.0.0.1`
 * (parsed, not a substring match), and never in production
 * (`VERCEL_ENV === 'production'`). An unset or unparseable `APP_URL` is not
 * local, so a misconfigured deployment keeps `Secure`.
 */
export function isLocalDeployment(): boolean {
  if (process.env.VERCEL_ENV === 'production') return false;
  const appUrl = process.env.APP_URL;
  if (!appUrl) return false;
  try {
    const { hostname } = new URL(appUrl);
    return hostname === 'localhost' || hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

/**
 * Set-Cookie strings for the owner sign-in: the HttpOnly `sc-owner` session
 * cookie, and the script-readable `sc-hint` cookie the frontend uses to
 * detect an owner session (the real cookie is invisible to JS).
 *
 * The only place these cookies are built: the OAuth callback (a new sign-in)
 * and `whoami` (renewal) both call it, so their attributes cannot drift.
 * Attributes: Path=/ (every endpoint), SameSite=Strict (not sent on
 * cross-site requests), Secure except on localhost (`isLocal`).
 *
 * Callers must only call this for a request that is allowed to hold the
 * session: a verified OAuth login, or one that already passes `isOwner`.
 * Throws when OWNER_SECRET is unset or empty rather than issue a cookie
 * with no secret in it.
 */
export function buildOwnerSessionCookies(isLocal: boolean): string[] {
  const secret = process.env.OWNER_SECRET;
  if (!secret) {
    throw new Error('OWNER_SECRET is not set');
  }

  const ownerParts = [
    `${OWNER_COOKIE}=${secret}`,
    'Path=/',
    `Max-Age=${OWNER_COOKIE_MAX_AGE}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (!isLocal) ownerParts.push('Secure');

  const hintParts = [
    'sc-hint=1',
    'Path=/',
    `Max-Age=${OWNER_COOKIE_MAX_AGE}`,
    'SameSite=Strict',
  ];
  if (!isLocal) hintParts.push('Secure');

  return [ownerParts.join('; '), hintParts.join('; ')];
}

/**
 * Parse cookies from the request header.
 * Vercel's VercelRequest doesn't always parse cookies automatically.
 *
 * Exported so guest-auth.ts can reuse it without duplicating the parser.
 */
export function parseCookies(req: VercelRequest): Record<string, string> {
  const header = req.headers.cookie || '';
  const cookies: Record<string, string> = {};
  for (const pair of header.split(';')) {
    const [key, ...rest] = pair.trim().split('=');
    if (key) cookies[key] = rest.join('=');
  }
  return cookies;
}

let ownerSecretWarned = false;

/**
 * Verify that the request is from the site owner.
 * Returns true if the owner cookie matches OWNER_SECRET.
 * Returns false for public visitors — the endpoint should return 401.
 *
 * Also runs the once-per-instance short-secret check (warn-only), because
 * this runs on nearly every request. On Vercel, after the first call that is
 * one boolean read; elsewhere each call also reads `process.env.VERCEL`.
 */
export function isOwner(req: VercelRequest): boolean {
  warnWeakSecretsOnce();
  const secret = process.env.OWNER_SECRET;
  if (!secret) {
    if (!ownerSecretWarned && process.env.VERCEL) {
      ownerSecretWarned = true;
      logger.warn('OWNER_SECRET is not set — all requests will get 401');
    }
    return false;
  }

  const cookies = parseCookies(req);
  return secretEquals(cookies[OWNER_COOKIE], secret);
}

/**
 * Guard a data endpoint. Call at the top of every handler.
 * Returns true if the request should be rejected (response already sent).
 */
export function rejectIfNotOwner(
  req: VercelRequest,
  res: VercelResponse,
): boolean {
  if (!isOwner(req)) {
    const cookies = parseCookies(req);
    const hasCookie = OWNER_COOKIE in cookies && cookies[OWNER_COOKIE] !== '';
    const reason = !process.env.OWNER_SECRET
      ? 'no_secret'
      : hasCookie
        ? 'cookie_mismatch'
        : 'no_cookie';
    logger.warn(
      {
        path: req.url,
        reason,
        referer: req.headers.referer ?? null,
        ua: req.headers['user-agent']?.slice(0, 80) ?? null,
      },
      `401 owner check failed: ${reason}`,
    );
    // Don't cache 401s at the edge — each request should check the cookie.
    // The reason stays in the log above; every failure gets the same body.
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({ error: 'Not authenticated' });
    return true;
  }
  return false;
}

/**
 * Standard error response format.
 * All API endpoints should use this for error responses.
 */
export function sendError(
  res: VercelResponse,
  status: number,
  message: string,
  code?: string,
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({
    error: message,
    ...(code && { code }),
  });
}

// ============================================================
// COMBINED GUARDS
// ============================================================

/**
 * Guard an owner-only endpoint against bots and non-owners.
 * Combines checkBot + rejectIfNotOwner into a single call.
 *
 * Returns `true` if the request was rejected (response already sent),
 * `false` if it passed both checks. `done` records the rejection's status for
 * a handler that reports request metrics; a handler with none leaves it out.
 * A handler that has a `done` from `metrics.request` must pass it, or its
 * 401/403 counts are lost: the type checker no longer enforces it.
 *
 * Usage:
 * ```ts
 * const rejected = await guardOwnerEndpoint(req, res, done);
 * if (rejected) return;
 * ```
 */
export async function guardOwnerEndpoint(
  req: VercelRequest,
  res: VercelResponse,
  done?: (opts: { status: number }) => void,
): Promise<boolean> {
  const botCheck = await checkBot(req);
  if (botCheck.isBot) {
    done?.({ status: 403 });
    res.setHeader('Cache-Control', 'no-store');
    res.status(403).json({ error: 'Access denied' });
    return true;
  }
  const ownerCheck = rejectIfNotOwner(req, res);
  if (ownerCheck) {
    done?.({ status: 401 });
    return true;
  }
  return false;
}

// ============================================================
// VALIDATION HELPERS
// ============================================================

/**
 * Send a 400 response if a Zod safeParse failed.
 * Returns `true` if the parse failed (response already sent),
 * `false` if it succeeded.
 *
 * Usage:
 * ```ts
 * const parsed = schema.safeParse(req.body);
 * if (respondIfInvalid(parsed, res, done)) return;
 * // parsed.data is now available
 * ```
 */
export function respondIfInvalid<T>(
  parsed: ZodSafeParseResult<T>,
  res: VercelResponse,
  done?: (opts: { status: number }) => void,
): parsed is ZodSafeParseError<T> {
  if (!parsed.success) {
    const firstError = parsed.error.issues[0];
    done?.({ status: 400 });
    res.status(400).json({
      error: firstError?.message ?? 'Invalid request body',
    });
    return true;
  }
  return false;
}

// ============================================================
// RATE LIMITING
// ============================================================

const MINUTE_MS = 60_000;

/**
 * Lifetime of a minute-bucket counter, sent with every INCR in the same
 * pipelined request. The epoch minute is part of the key name, so renewing
 * the TTL on each request cannot stretch a window: the next minute reads a
 * different key. The bucket is only written during its own minute, so 120 s
 * covers it with a full minute spare for clock skew between instances, and
 * the key then expires on its own. The pipeline is not a transaction: if the
 * server fails between INCR and EXPIRE, that one minute-keyed counter keeps
 * no TTL, and no later request reads it.
 */
const RATE_LIMIT_KEY_TTL_SEC = 120;

/**
 * Sentry context shared by every limiter failure. The pinned fingerprint
 * collapses an Upstash outage, which fires on every guarded request, into
 * one warning-level issue instead of one per transaction.
 */
function limiterFailureContext() {
  return {
    level: 'warning' as const,
    fingerprint: ['request-limiter-redis-unavailable'],
    tags: { limiter: 'request' },
  };
}

/**
 * Shortest gap between two Sentry events from the Redis limiters here: the
 * request limiter and the guest-key failure count.
 */
const LIMITER_SENTRY_INTERVAL_MS = 60_000;

// When this instance last sent such a failure to Sentry. One number, shared by
// both limiters, so it holds no more than one entry however many requests fail.
let lastLimiterSentryAt = Number.NEGATIVE_INFINITY;

/**
 * Whether a limiter failure may go to Sentry now: at most one per instance per
 * 60 s, for the request limiter (`isRateLimited`) and the guest-key failure
 * count (`recordGuestKeyFailure`) together. The fingerprints already fold an
 * outage into one issue each, but every guarded request still sent an event,
 * so the event count followed guest traffic. The log line, the counter and the
 * fail-open or fail-closed result are not throttled.
 *
 * The send time is recorded before the event goes out, so a Sentry that throws
 * costs that one failure and no later one inside the window.
 */
function limiterSentryDue(): boolean {
  const now = Date.now();
  if (now - lastLimiterSentryAt < LIMITER_SENTRY_INTERVAL_MS) return false;
  lastLimiterSentryAt = now;
  return true;
}

/**
 * Check if a request should be rate-limited.
 * Uses Upstash Redis to count requests per key in fixed epoch-minute buckets
 * (`ratelimit:<key>:<epoch minute>`), so the count resets at every minute
 * boundary no matter how steadily the client calls. INCR and EXPIRE go out
 * together in one pipelined request, so a request costs a single round trip.
 * Requests that arrive while blocked still INCR; that only affects the
 * current bucket.
 *
 * Used on the auth endpoints, the data readers and the health check to cap
 * how often one client can call them.
 * Fails open (returns false) if Redis is unavailable or answers with
 * something other than a count: don't block legitimate requests if the rate
 * limiter itself is down. Uses the fail-fast `limiterRedis` client (no
 * retries, 1.5 s timeout) and that single round trip, so an outage costs
 * each guarded request at most ~1.5 s instead of the default client's retry
 * backoff.
 *
 * @param key - Unique identifier (e.g. IP address, endpoint name)
 * @param maxPerMinute - Maximum requests allowed per epoch-minute bucket
 * @param minute - The epoch-minute bucket the request falls in
 * @returns true if the request should be blocked
 */
async function isRateLimited(
  key: string,
  maxPerMinute: number,
  minute: number,
): Promise<boolean> {
  // No Upstash linkage (local dev, most test environments): skip the limiter
  // instead of failing open with a Sentry event on every request.
  if (!isRedisConfigured()) return false;

  const redisKey = `ratelimit:${key}:${minute}`;
  try {
    const results = await limiterRedis
      .pipeline()
      .incr(redisKey)
      .expire(redisKey, RATE_LIMIT_KEY_TTL_SEC)
      .exec();
    const count: unknown = results[0];
    if (typeof count !== 'number') {
      // E.g. the "Aborted" pseudo-result Upstash fabricates for an
      // already-aborted static signal: a limiter failure, not a count.
      logger.warn(
        { count },
        'Rate limiter got a malformed INCR reply; failing open',
      );
      metrics.increment('api_helpers.rate_limit_redis_error');
      if (limiterSentryDue()) {
        Sentry.captureMessage(
          'Rate limiter got a malformed INCR reply',
          limiterFailureContext(),
        );
      }
      return false; // fail open
    }
    return count > maxPerMinute;
  } catch (err) {
    logger.warn({ err }, 'Rate limiter Redis call failed; failing open');
    metrics.increment('api_helpers.rate_limit_redis_error');
    if (limiterSentryDue()) {
      Sentry.captureException(err, limiterFailureContext());
    }
    return false; // fail open
  }
}

/**
 * Extract a rate-limit key from the request.
 * Uses X-Real-Ip (set by Vercel), then X-Forwarded-For, then 'unknown'. The
 * address goes through `rateLimitIp`, so an IPv6 client counts once per /64
 * and a value that is not an address counts under 'unknown'.
 */
function getRateLimitKey(req: VercelRequest, endpoint: string): string {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp) {
    return `${endpoint}:${rateLimitIp(realIp)}`;
  }

  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined;
  return `${endpoint}:${rateLimitIp(ip)}`;
}

/**
 * Guard an endpoint with rate limiting.
 * Returns true if the request was rejected (response already sent).
 *
 * The 429 carries `Retry-After` set to the seconds left in the current
 * minute bucket (1 to 60: the remainder is at most 59 999 ms, so the ceil
 * never reaches 0), when the count resets.
 */
export async function rejectIfRateLimited(
  req: VercelRequest,
  res: VercelResponse,
  endpoint: string,
  maxPerMinute: number = 5,
): Promise<boolean> {
  const key = getRateLimitKey(req, endpoint);
  // One clock reading for both the bucket and Retry-After, so they agree.
  const nowMs = Date.now();
  const limited = await isRateLimited(
    key,
    maxPerMinute,
    Math.floor(nowMs / MINUTE_MS),
  );
  if (limited) {
    metrics.rateLimited(endpoint);
    const retryAfterSec = Math.ceil((MINUTE_MS - (nowMs % MINUTE_MS)) / 1000);
    res.setHeader('Retry-After', String(retryAfterSec));
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).json({
      error: `Too many requests. Try again in ${retryAfterSec} seconds.`,
    });
    return true;
  }
  return false;
}

// ============================================================
// GUEST-KEY FAILURE BUDGET
// ============================================================

const HOUR_MS = 3_600_000;

/**
 * The epoch hour a moment falls in, and the whole seconds left until the next
 * hour starts (1 to 3600). The one place this arithmetic is written: the
 * failure count is keyed on `epochHour`, and guest-key login derives its
 * `Retry-After` and its once-an-hour Sentry message from the same two values.
 */
export function hourWindow(nowMs: number): {
  epochHour: number;
  secondsLeft: number;
} {
  return {
    epochHour: Math.floor(nowMs / HOUR_MS),
    secondsLeft: Math.ceil((HOUR_MS - (nowMs % HOUR_MS)) / 1000),
  };
}

/**
 * Wrong guest keys guest-key login accepts in one epoch hour, counted across
 * every client, before it refuses all attempts until the next hour. The
 * per-minute limiter bounds one client; this bounds the total. An operational
 * knob: a real guest types a wrong key a few times a month, so 20 an hour is
 * far above normal use and low enough to stop a long run of wrong keys.
 */
export const GUEST_KEY_FAILS_PER_HOUR = 20;

/**
 * Lifetime of an hour's failure counter. The epoch hour is part of the key
 * name, so the counter is only read and written during its own hour and the
 * next hour starts at a different key. 7200 s is that hour plus a full hour
 * spare for clock skew between instances; the key then expires on its own.
 * Like the minute counters, INCR and EXPIRE are one pipelined request, not a
 * transaction: if the server fails between them, that one hour-keyed counter
 * keeps no TTL, and no later request reads it.
 */
const GUEST_KEY_FAIL_TTL_SEC = 7200;

function guestKeyFailureKey(): string {
  return `authfail:guest-key:${hourWindow(Date.now()).epochHour}`;
}

/**
 * Sentry context shared by every failure to count a wrong guest key. The
 * pinned fingerprint collapses an Upstash outage, which fires on every wrong
 * key, into one warning-level issue.
 */
function guestKeyRecordFailureContext() {
  return {
    level: 'warning' as const,
    fingerprint: ['guest-key-failure-record'],
    tags: { limiter: 'guest-key-budget' },
  };
}

/**
 * Whether this hour's wrong-key count has reached `GUEST_KEY_FAILS_PER_HOUR`.
 *
 * Throws when Redis fails or answers with something other than a count, so
 * the caller can refuse the attempt rather than let it through unchecked.
 * Returns false when Upstash isn't configured (local dev and most tests), as
 * the request limiter does. The check and `recordGuestKeyFailure` are not one
 * atomic step, so attempts already in flight when the budget runs out can
 * overshoot it by the number in flight; the per-client limiter caps that.
 */
export async function guestKeyBudgetSpent(): Promise<boolean> {
  if (!isRedisConfigured()) return false;

  const count: unknown = await limiterRedis.get(guestKeyFailureKey());
  if (count === null) return false;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new Error('Guest-key failure count is malformed');
  }
  return count >= GUEST_KEY_FAILS_PER_HOUR;
}

/**
 * Count one wrong guest key against this hour's budget.
 *
 * Never throws: the caller is already answering 401, and a failed count only
 * means that attempt goes unrecorded. A Redis error, or an INCR reply that is
 * not a count, is logged and sent to Sentry under one pinned fingerprint, so
 * an Upstash outage is one issue, and at most once a minute per instance: it
 * shares `limiterSentryDue`'s window with the request limiter, so an outage
 * that fails both sends one event a minute between them. The reply is checked
 * as `isRateLimited` and `guestKeyBudgetSpent` check theirs.
 */
export async function recordGuestKeyFailure(): Promise<void> {
  if (!isRedisConfigured()) return;

  const key = guestKeyFailureKey();
  try {
    const results = await limiterRedis
      .pipeline()
      .incr(key)
      .expire(key, GUEST_KEY_FAIL_TTL_SEC)
      .exec();
    const count: unknown = results[0];
    if (typeof count !== 'number') {
      logger.warn(
        { count },
        'Guest-key failure count got a malformed INCR reply',
      );
      if (limiterSentryDue()) {
        Sentry.captureMessage(
          'Guest-key failure count got a malformed INCR reply',
          guestKeyRecordFailureContext(),
        );
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Could not record a failed guest-key attempt');
    if (limiterSentryDue()) {
      Sentry.captureException(err, guestKeyRecordFailureContext());
    }
  }
}

// ============================================================
// CACHE HEADERS
// ============================================================

/**
 * Set cache headers on the response.
 *
 * IMPORTANT: These headers cache at Vercel's edge, keyed by URL + Cookie.
 * Because the owner cookie is required, cached responses are only served
 * to the same authenticated session — not to public visitors.
 *
 * We add Vary: Cookie to ensure the edge doesn't serve an owner's cached
 * response to a public visitor (who would get a 401 instead).
 *
 * `browserSec` (optional, default 0) sets `max-age` for the browser cache —
 * without it, browsers store responses but must revalidate on every reuse
 * via If-None-Match. Opt-in per endpoint based on staleness tolerance.
 */
export function setCacheHeaders(
  res: VercelResponse,
  edgeSec: number,
  swr: number = 60,
  browserSec: number = 0,
): void {
  const directives: string[] = [];
  if (browserSec > 0) directives.push(`max-age=${browserSec}`);
  directives.push(`s-maxage=${edgeSec}`);
  directives.push(`stale-while-revalidate=${swr}`);
  res.setHeader('Cache-Control', directives.join(', '));
  res.setHeader('Vary', 'Cookie');
}

// ============================================================
// GUEST AUTH RE-EXPORTS
// ============================================================

// Endpoints that accept either owner sessions OR valid guest keys import
// these helpers via api-helpers (next to their existing rejectIfNotOwner
// imports) so the rename is a one-symbol swap. Logic lives in guest-auth.ts.

export {
  rejectIfNotOwnerOrGuest,
  guardOwnerOrGuestEndpoint,
  isOwnerOrGuest,
  isGuest,
} from './guest-auth.js';
