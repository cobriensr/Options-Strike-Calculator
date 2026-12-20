/**
 * Financial Modeling Prep stable-API client for the stocks view.
 *
 * One `FmpSession` per lookup, with its own limiter of
 * `FMP_LOOKUP_CONCURRENCY` requests at a time. Every later server task that
 * reads FMP data goes through `session.get`.
 *
 * What the client does and does not do:
 *
 *   - It checks only that a body is an array of objects. It does not run the
 *     record schemas (`fmp-schemas.ts`): what to do with a bad record differs
 *     by caller.
 *   - It deletes `FMP_ANALYST_FIELDS` from every record. The catalog keeps
 *     analyst data out at ingest, so it can never reach a number or Claude.
 *   - It refuses the banned endpoints (estimates, price targets, grades,
 *     ratings, DCF, ESG, TipRanks, market-risk-premium) before fetching.
 *   - It retries once, after 500 ms, on a 429, a 5xx or a network error. It
 *     does not use `withRetry` (`uw-fetch.ts`), whose backoff can hold one
 *     call for about a minute, and a lookup is interactive. A timeout is not
 *     retried: it has already cost 10 s.
 *   - Every failure is an `FmpError`, so a caller that catches that one class
 *     can't miss one. The one exception is a missing `FMP_API_KEY`, which
 *     throws what `requireEnv` throws, since it is a setup fault, not an FMP
 *     failure.
 *
 * The API key travels in the request URL (`apikey=`), so no error or log line
 * here carries the URL, a cause, or a response body.
 */

import { requireEnv } from '../env.js';
import logger from '../logger.js';
import {
  FmpError,
  FmpHttpError,
  FmpPayloadError,
  FmpUnreachableError,
} from './fmp-types.js';
import type { FmpEndpoint } from './fmp-types.js';

export {
  FmpError,
  FmpHttpError,
  FmpPayloadError,
  FmpUnreachableError,
} from './fmp-types.js';
export type { FmpEndpoint } from './fmp-types.js';

export const FMP_BASE = 'https://financialmodelingprep.com/stable/';
export const FMP_LOOKUP_CONCURRENCY = 10;
export const FMP_TIMEOUT_MS = 10_000;

/** Fields deleted from every record: analyst estimates and a vendor's own fair-value opinion. */
export const FMP_ANALYST_FIELDS = [
  'epsEstimated',
  'revenueEstimated',
  'forwardPriceToEarningsGrowthRatio',
  'priceToFairValue',
] as const;

/** The pause before the one retry. */
const RETRY_DELAY_MS = 500;

/**
 * Paths the catalog keeps out at ingest (decision 5): `/analyst-estimates`,
 * the price-target endpoints, `/grades*`, `/ratings-*`, the DCF endpoints,
 * `/esg-ratings`, TipRanks, `/market-risk-premium`, and the earnings-surprise,
 * rating, DCF, price-target and upgrade bulk files. Matched against the URL's
 * path, never its query: a symbol such as ESGU is fine.
 */
const BANNED_PATH =
  /analyst-estimates|price-target|grades|rating|discounted-cash-flow|dcf|esg|tipranks|market-risk-premium|surprise|upgrade|downgrade/i;

export interface FmpSession {
  get(
    endpoint: FmpEndpoint,
    params: Record<string, string | number | boolean>,
  ): Promise<unknown[]>;
}

/**
 * A counting semaphore for one session. A finished task hands its slot to the
 * oldest waiter, so the number running never exceeds `max`, and a task that
 * throws still frees its slot.
 */
function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running < max) {
      running += 1;
    } else {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/** The body as a list of records with the analyst fields gone, or `FmpPayloadError`. */
function toRecords(endpoint: FmpEndpoint, text: string): unknown[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new FmpPayloadError(endpoint, ['body is not JSON']);
  }
  if (!Array.isArray(body)) {
    const got = body === null ? 'null' : typeof body;
    throw new FmpPayloadError(endpoint, [`expected an array, got ${got}`]);
  }
  for (const [index, record] of body.entries()) {
    if (
      typeof record !== 'object' ||
      record === null ||
      Array.isArray(record)
    ) {
      throw new FmpPayloadError(endpoint, [`record ${index} is not an object`]);
    }
    for (const field of FMP_ANALYST_FIELDS) {
      Reflect.deleteProperty(record, field);
    }
  }
  return body as unknown[];
}

/**
 * One request. The timeout covers the headers and the body, and its timer is
 * a plain `setTimeout`, always cleared, so nothing outlives the call.
 */
async function requestOnce(
  endpoint: FmpEndpoint,
  url: URL,
): Promise<unknown[]> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, FMP_TIMEOUT_MS);
  const unreachable = (): FmpUnreachableError =>
    new FmpUnreachableError(timedOut ? 'timeout' : 'network', endpoint);

  try {
    let res: Response;
    try {
      res = await fetch(url, { signal: controller.signal });
    } catch {
      throw unreachable();
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new FmpHttpError(res.status, endpoint);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw unreachable();
    }
    return toRecords(endpoint, text);
  } finally {
    clearTimeout(timer);
  }
}

function isRetryable(error: unknown): boolean {
  if (error instanceof FmpHttpError) {
    return error.status === 429 || error.status >= 500;
  }
  return error instanceof FmpUnreachableError && error.reason === 'network';
}

async function requestWithOneRetry(
  endpoint: FmpEndpoint,
  url: URL,
): Promise<unknown[]> {
  try {
    return await requestOnce(endpoint, url);
  } catch (error) {
    if (!isRetryable(error)) throw error;
    // The message is `FMP <status|reason> <endpoint>`: no URL, no key.
    logger.warn(
      { endpoint, failure: (error as FmpError).message },
      'FMP request failed; retrying once',
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, RETRY_DELAY_MS);
    });
    return requestOnce(endpoint, url);
  }
}

/** A session for one lookup. It holds its own limiter, so lookups don't share slots. */
export function createFmpSession(): FmpSession {
  const limit = createLimiter(FMP_LOOKUP_CONCURRENCY);
  return {
    async get(endpoint, params) {
      const url = new URL(endpoint, FMP_BASE);
      if (BANNED_PATH.test(url.pathname)) {
        throw new FmpError(`FMP endpoint banned: ${endpoint}`, endpoint);
      }
      const key = requireEnv('FMP_API_KEY');
      for (const [name, value] of Object.entries(params)) {
        url.searchParams.set(name, String(value));
      }
      url.searchParams.set('apikey', key);
      return limit(() => requestWithOneRetry(endpoint, url));
    },
  };
}
