/**
 * Authenticated Schwab API call helpers.
 *
 * Wraps token retrieval, retry-on-5xx, timeout, and metrics for the two
 * Schwab base URLs (Market Data + Trader). Used by the data endpoints
 * (quotes, intraday, yesterday) and the positions endpoint.
 *
 * Split from `api-helpers.ts` (Phase 2 of api-refactor-2026-05-02).
 * Re-exported from `api-helpers.ts` for backward compatibility.
 */

import { getAccessToken } from './schwab.js';
import { TIMEOUTS } from './constants.js';
import logger from './logger.js';
import { redactUpstreamBody } from './redact-upstream-body.js';
import { metrics } from './sentry.js';

const SCHWAB_BASE = 'https://api.schwabapi.com/marketdata/v1';
const SCHWAB_TRADER_BASE = 'https://api.schwabapi.com/trader/v1';

/**
 * Machine-readable failure kind on a failed `ApiResult`, so callers branch
 * on `result.code` instead of parsing `error` text.
 *   SCHWAB_TOKEN_EXPIRED — logged out: no tokens, or the refresh token
 *                          expired / was rejected. Only a manual re-auth
 *                          fixes it (HTTP 401).
 *   SCHWAB_TOKEN_ERROR   — the token path failed for any other reason:
 *                          token store unreachable, refresh endpoint
 *                          5xx / timeout / other 4xx, missing credentials
 *                          (HTTP 500).
 *   SCHWAB_API_REJECTED  — the data API returned 401 for a token we hold.
 *   SCHWAB_API_NETWORK   — no response after retries (timeout / reset).
 *   SCHWAB_API_BAD_BODY  — a 2xx whose body could not be read as JSON
 *                          (HTTP 502).
 *   SCHWAB_API_<status>  — any other non-2xx from the data API.
 */
export type SchwabErrorCode =
  | 'SCHWAB_TOKEN_EXPIRED'
  | 'SCHWAB_TOKEN_ERROR'
  | 'SCHWAB_API_REJECTED'
  | 'SCHWAB_API_NETWORK'
  | 'SCHWAB_API_BAD_BODY'
  | `SCHWAB_API_${number}`;

/**
 * Discriminated union for internal API call results.
 * Use `result.ok` to narrow the type instead of `'error' in result`, and
 * `result.code` to branch on the failure kind. `error` embeds the upstream
 * response body already masked and capped (see redactUpstreamBody), so it is
 * safe to log, throw or send to Sentry and Axiom as it stands.
 */
export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status: number; code: SchwabErrorCode };

/**
 * Label for a Schwab path in metrics and retry logs: the query is dropped and
 * the account hash in `/accounts/<hash>` becomes `:hash`, so an account
 * identifier never lands in a metric attribute or a log line. The literal
 * `/accounts/accountNumbers` list call keeps its name.
 */
function endpointLabel(path: string): string {
  const queryAt = path.indexOf('?');
  const withoutQuery = queryAt === -1 ? path : path.slice(0, queryAt);
  return withoutQuery.replace(
    /^\/accounts\/(?!accountNumbers(?:\/|$))[^/]+/,
    '/accounts/:hash',
  );
}

/**
 * The failure kind of a caught value, for a log line: the class name of an
 * Error, else the `typeof`. Never the message: a SyntaxError from a body
 * parse quotes the start of the body, which is third-party text.
 */
function errName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * Make an authenticated GET request to a Schwab API endpoint.
 * Handles token retrieval and error responses.
 */
async function schwabApiFetch<T>(
  base: string,
  path: string,
): Promise<ApiResult<T>> {
  const authResult = await getAccessToken();

  if ('error' in authResult) {
    metrics.tokenRefresh(false);
    const status = authResult.error.type === 'expired_refresh' ? 401 : 500;
    const code: SchwabErrorCode =
      authResult.error.type === 'expired_refresh'
        ? 'SCHWAB_TOKEN_EXPIRED'
        : 'SCHWAB_TOKEN_ERROR';
    return {
      ok: false,
      error: `[${code}] ${authResult.error.message}`,
      status,
      code,
    };
  }

  const endpoint = endpointLabel(path);
  const done = metrics.schwabCall(endpoint);

  const url = `${base}${path}`;
  const MAX_RETRIES = 2;
  let res: Response | undefined;
  let lastNetworkError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${authResult.token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(TIMEOUTS.SCHWAB_API),
      });
      lastNetworkError = undefined;
      if (res.ok || res.status < 500) break;
    } catch (err) {
      // Network-layer failure: AbortSignal.timeout firing a TimeoutError
      // (DOMException), ECONNRESET, ENOTFOUND, etc. Treat these the same
      // way we treat a 5xx — log + retry. Without this catch the throw
      // bubbles up to the cron handler, which captures it to Sentry,
      // producing one "TimeoutError" issue per timeout (issue 76 was
      // ~15 events/3hr on fetch-strike-iv calling Schwab's /chains).
      lastNetworkError = err;
      res = undefined;
    }

    if (attempt < MAX_RETRIES) {
      const errMsg =
        lastNetworkError instanceof Error
          ? lastNetworkError.message
          : undefined;
      logger.warn(
        {
          status: res?.status,
          attempt,
          endpoint,
          ...(errMsg != null ? { err: errMsg } : {}),
        },
        'Schwab transient error, retrying',
      );
      // A 5xx that is about to be retried has its body unread: release it now,
      // or undici holds the connection until GC. Only a retried response is
      // cancelled; the final attempt's body is read for the error text below.
      // A failed cancel must not stop the retry.
      if (res) {
        try {
          await res.body?.cancel();
        } catch (err) {
          logger.debug(
            { endpoint, errName: errName(err) },
            'Schwab 5xx body cancel failed',
          );
        }
      }
      // Linear backoff with ±25% jitter so parallel callers that hit a
      // shared upstream blip don't synchronize their retries into a
      // second thundering herd. Total wait at attempt=0: 0.75-1.25s; at
      // attempt=1: 1.5-2.5s.
      const baseMs = 1000 * (attempt + 1);
      const jitterMs = baseMs * (0.75 + Math.random() * 0.5);
      await new Promise((r) => setTimeout(r, jitterMs));
    }
  }

  // All retries exhausted with a network failure (no Response at all).
  if (!res) {
    done(false);
    const errMessage =
      lastNetworkError instanceof Error
        ? lastNetworkError.message
        : String(lastNetworkError ?? 'unknown error');
    return {
      ok: false,
      error: `[SCHWAB_API_NETWORK] Schwab API network error: ${errMessage}`,
      status: 504,
      code: 'SCHWAB_API_NETWORK',
    };
  }

  if (!res.ok) {
    done(false);
    // A timeout or reset can cut the body off here too: that must still come
    // back as `ok: false` with this status's code, not throw out of the call.
    let body: string;
    try {
      body = await res.text();
    } catch (err) {
      body = '(body unreadable)';
      // The placeholder drops the cause (a timeout and a reset look alike
      // afterwards), so keep it here: the class name only, no body text.
      logger.warn(
        { endpoint, status: res.status, errName: errName(err) },
        'Schwab error body unreadable',
      );
    }
    const code: SchwabErrorCode =
      res.status === 401 ? 'SCHWAB_API_REJECTED' : `SCHWAB_API_${res.status}`;
    // The body is third-party text and every caller puts `error` somewhere
    // unscrubbed: pino has no redact config, Sentry's beforeSend scrubs by
    // key name only, and Axiom metadata and cron responses carry it as-is.
    // So mask token-like runs and cap it once, here. Callers must not
    // redact `error` again: a second pass would report the capped length
    // instead of the original body length.
    return {
      ok: false,
      error: `[${code}] Schwab API error (${res.status}): ${redactUpstreamBody(body)}`,
      status: res.status === 401 ? 401 : res.status === 429 ? 429 : 502,
      code,
    };
  }

  // Read the body before marking the call a success: a 2xx whose body is not
  // JSON (an empty body, an HTML gateway page, a read cut off mid-stream)
  // would otherwise throw out of here and break the `ApiResult` contract.
  let data: T;
  try {
    // Node's fetch types `.json()` as Promise<unknown>; the caller's generic T
    // is the declared response contract (AUD-M34 — was implicit `any` under DOM lib).
    data = (await res.json()) as T;
  } catch (err) {
    done(false);
    // The class name only, never `err` itself (see `errName`).
    logger.warn(
      { endpoint, status: res.status, errName: errName(err) },
      'Schwab returned an unreadable 2xx body',
    );
    return {
      ok: false,
      error: `[SCHWAB_API_BAD_BODY] Schwab API returned an unreadable body (${res.status})`,
      status: 502,
      code: 'SCHWAB_API_BAD_BODY',
    };
  }
  done(true);
  return { ok: true, data };
}

/** Authenticated GET to the Schwab Market Data API. */
export function schwabFetch<T>(path: string): Promise<ApiResult<T>> {
  return schwabApiFetch(SCHWAB_BASE, path);
}

/** Authenticated GET to the Schwab Trader API (accounts, orders, positions). */
export function schwabTraderFetch<T>(path: string): Promise<ApiResult<T>> {
  return schwabApiFetch(SCHWAB_TRADER_BASE, path);
}
