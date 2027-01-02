/**
 * Sentry initialization and metrics helpers for Vercel serverless API routes.
 *
 * Import this module at the top of every API handler to ensure
 * Sentry is initialized before any other code runs.
 *
 * Capture through the `Sentry` export here, never through `@sentry/node`: its
 * two captures also hold the Vercel instance while the event is sent.
 */

import * as SentrySdk from '@sentry/node';
import type { Event } from '@sentry/node';
import { waitUntil } from '@vercel/functions';
import { optionalEnv } from './env.js';
import logger from './logger.js';
import { PARSE_BODY_WITHHELD, redactErrorText } from './redact-error.js';
import { uw429Kind } from './uw-429-kind.js';

const FILTERED = '[Filtered]';

// How deep the string walk goes. The SDK normalizes extra, contexts and
// breadcrumb data to 3 levels, and the deepest field it builds itself (a stack
// frame's variable) is 8 down. Anything nested further is filtered whole.
const MAX_WALK_DEPTH = 10;

// The two cookie headers, matched by exact name: `cookie-policy` is a
// different header.
const COOKIE_HEADER = /^(?:cookie|set[-_]cookie)$/i;

// Credential words that mark a header name wherever they sit in it
// (`x-forwarded-authorization`, `x-internal-notify-secret`,
// `x-vercel-protection-bypass`, `x-session-id`).
const CREDENTIAL_HEADER_WORD =
  /authorization|api[-_]?key|secret|token|bypass|session|passw(?:or)?d|jwt|bearer|credential|signature/i;

// `auth` and `key` mark a header name only as a whole word between `-`, `_`
// or `.` (`x-takeit-auth`, `x-auth-key`, `x-key`), so `www-authenticate`,
// `proxy-authenticate`, `authentication-info`, `x-author` and `x-monkey` are
// kept.
const CREDENTIAL_HEADER_WHOLE_WORD = /(?:^|[-_.])(?:auth|key)(?:$|[-_.])/i;

// The referer is a URL the client chose, so its query and path are redacted
// like any other URL instead of the whole value being filtered.
const REFERER_HEADER = /^referer$/i;

// Secret-named keys in `extra` / `tags`.
const SECRET_NAMED_KEY = /(secret|token|api[_-]?key|password|auth)/i;

// Span attributes the SDK derives from request and response headers:
// `http.request.header.<name>` and `http.response.header.<name>`, with `-` or
// `_` in the name, plus one `...cookie.<cookie-name>` attribute per cookie.
// Capture group 1 is the header name, tested with isCredentialHeader; keys
// outside the header namespace are never matched, so an attribute elsewhere
// that merely contains `token` or `secret` is untouched.
const HEADER_SPAN_ATTRIBUTE = /^http\.(?:request|response)\.header\.([^.]*)/i;

// The request body the SDK copies onto the root span.
const BODY_SPAN_ATTRIBUTE = /^http\.request\.body\.data$/i;

// The User-Agent of an outgoing request, which the SDK copies onto its client
// span (undici's `fetch` instrumentation and the `node:http` client both do,
// and `sendDefaultPii` does not gate it). The EDGAR client sends
// `SEC_USER_AGENT`, the owner's name and email, as its User-Agent, so the
// attribute is dropped from every span. An inbound span holds the visitor's
// browser under other keys (`http.user_agent`,
// `http.request.header.user_agent`); those are not touched here.
const OUTGOING_USER_AGENT_ATTRIBUTE = 'user_agent.original';

// Query parameter names that carry credentials. `token`, `secret`, `password`,
// the api-key spellings and the bypass, signature, jwt, bearer and credential
// words match anywhere in the name (`x-vercel-protection-bypass`,
// `X-Amz-Signature`); `key` alone matches only as a whole word (`key`,
// `access_key`, `x-key`), so `monkey` and `keyword` are kept.
const SECRET_QUERY_PARAM =
  /token|secret|password|api[-_]?key|bypass|signature|jwt|bearer|credential|(?:^|[-_.])key(?:$|[-_.])/i;

// The OAuth callback parameters, matched by their exact name only.
const OAUTH_QUERY_PARAM = /^(?:code|state|session)$/i;

// The path segment after `/accounts/` is an account identifier. Descriptions
// read `GET <url>`, so this is matched anywhere in a string.
const ACCOUNT_PATH_SEGMENT = /(\/accounts\/)[^/?#\s]+/gi;

const isSecretNamedKey = (key: string): boolean => SECRET_NAMED_KEY.test(key);
const anyKey = (): boolean => true;

/** `bag` as a plain key-value record, or undefined when it is anything else. */
function asRecord(bag: unknown): Record<string, unknown> | undefined {
  if (typeof bag !== 'object' || bag === null || Array.isArray(bag)) {
    return undefined;
  }
  return bag as Record<string, unknown>;
}

/** Replace the value of every key in `bag` for which `sensitiveKey` is true. */
function filterKeys(
  bag: unknown,
  sensitiveKey: (key: string) => boolean,
): void {
  const record = asRecord(bag);
  if (!record) return;
  for (const key of Object.keys(record)) {
    if (sensitiveKey(key)) record[key] = FILTERED;
  }
}

/** True for a header name that carries a credential. */
function isCredentialHeader(name: string): boolean {
  return (
    COOKIE_HEADER.test(name) ||
    CREDENTIAL_HEADER_WORD.test(name) ||
    CREDENTIAL_HEADER_WHOLE_WORD.test(name)
  );
}

/** True for a span attribute that holds a credential header or the request body. */
function isCredentialSpanAttribute(key: string): boolean {
  const headerName = HEADER_SPAN_ATTRIBUTE.exec(key)?.[1];
  if (headerName !== undefined) return isCredentialHeader(headerName);
  return BODY_SPAN_ATTRIBUTE.test(key);
}

function decodeParamName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** True when a query parameter name (any case, or percent-encoded) is a credential. */
function isSecretQueryParam(rawName: string): boolean {
  const decoded = decodeParamName(rawName);
  if (OAUTH_QUERY_PARAM.test(decoded)) return true;
  // Split camelCase (`accessKey` -> `access_Key`) so `key` is a whole word.
  return SECRET_QUERY_PARAM.test(
    decoded.replaceAll(/([a-z])([A-Z])/g, '$1_$2'),
  );
}

/** Redact the value of every credential parameter in a query string. */
function redactQueryString(query: string): string {
  const prefix = query.startsWith('?') ? '?' : '';
  const pairs = query.slice(prefix.length).split('&');
  const redacted = pairs.map((pair) => {
    const equals = pair.indexOf('=');
    if (equals < 0) return pair;
    const name = pair.slice(0, equals);
    return isSecretQueryParam(name) ? `${name}=${FILTERED}` : pair;
  });
  return prefix + redacted.join('&');
}

/** Redact credential parameters in a URL or path, keeping the rest readable. */
function redactUrlQuery(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart < 0) return url;
  const hashStart = url.indexOf('#', queryStart);
  const queryEnd = hashStart < 0 ? url.length : hashStart;
  return (
    url.slice(0, queryStart + 1) +
    redactQueryString(url.slice(queryStart + 1, queryEnd)) +
    url.slice(queryEnd)
  );
}

/** Redact the account identifier path segment anywhere in `text`. */
function redactAccountPath(text: string): string {
  return text.replaceAll(ACCOUNT_PATH_SEGMENT, `$1${FILTERED}`);
}

/** Redact the account path segment and the credential query parameters of a URL. */
function redactUrl(url: string): string {
  return redactUrlQuery(redactAccountPath(url));
}

// URL-shaped fields, by span attribute or breadcrumb data key, and how to
// redact each. `url.query` is a bare query; `http.query` may keep its `?`.
// `url` is the sanitized URL the SDK derives, `url.path` the path alone.
const SPAN_URL_FIELDS: Record<string, (value: string) => string> = {
  'url.full': redactUrl,
  'http.url': redactUrl,
  'http.target': redactUrl,
  url: redactUrl,
  'url.path': redactUrl,
  'http.request.header.referer': redactUrl,
  'url.query': redactQueryString,
  'http.query': redactQueryString,
};
const BREADCRUMB_URL_FIELDS: Record<string, (value: string) => string> = {
  url: redactUrl,
  'http.query': redactQueryString,
};

/** Redact the string values of the named URL-shaped fields of `bag`. */
function redactUrlFields(
  bag: unknown,
  fields: Record<string, (value: string) => string>,
): void {
  const record = asRecord(bag);
  if (!record) return;
  for (const [key, redact] of Object.entries(fields)) {
    const value = record[key];
    if (typeof value === 'string') record[key] = redact(value);
  }
}

/** Redact the URL in every `referer` request header. */
function redactReferer(headers: unknown): void {
  const record = asRecord(headers);
  if (!record) return;
  for (const [name, value] of Object.entries(record)) {
    if (REFERER_HEADER.test(name) && typeof value === 'string') {
      record[name] = redactUrl(value);
    }
  }
}

/**
 * Scrub credential attributes on one span (or a transaction's trace context),
 * and drop the outgoing User-Agent. The description of an http span reads
 * `GET <url>`.
 */
function scrubSpanData(
  span: { data?: unknown; description?: unknown } | null | undefined,
): void {
  if (!span) return;
  filterKeys(span.data, isCredentialSpanAttribute);
  redactUrlFields(span.data, SPAN_URL_FIELDS);
  const data = asRecord(span.data);
  if (data) delete data[OUTGOING_USER_AGENT_ATTRIBUTE];
  if (typeof span.description === 'string') {
    span.description = redactAccountPath(span.description);
  }
}

/** Redact credential parameters in `request.query_string`, in any shape. */
function scrubQueryString(request: NonNullable<Event['request']>): void {
  const queryString = request.query_string;
  if (typeof queryString === 'string') {
    request.query_string = redactQueryString(queryString);
  } else if (Array.isArray(queryString)) {
    request.query_string = queryString.map((pair): [string, string] =>
      Array.isArray(pair) &&
      typeof pair[0] === 'string' &&
      isSecretQueryParam(pair[0])
        ? [pair[0], FILTERED]
        : pair,
    );
  } else {
    filterKeys(queryString, isSecretQueryParam);
  }
}

/**
 * Pass every string under `node` through `redactErrorText`, in place. An
 * Upstash request body or a Schwab token can sit in any of them: exception
 * values, the message, extra, contexts, breadcrumbs, tags.
 */
function redactStrings(node: object, depth: number): void {
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    // The SDK's own bookkeeping holds live Scope objects and is never sent.
    if (depth === 0 && key === 'sdkProcessingMetadata') continue;
    if (typeof value === 'string') {
      const redacted = redactErrorText(value);
      if (redacted !== value) record[key] = redacted;
    } else if (typeof value === 'object' && value !== null) {
      if (depth < MAX_WALK_DEPTH) redactStrings(value, depth + 1);
      else record[key] = FILTERED;
    }
  }
}

/**
 * A failed Upstash parse quotes what it failed on: its own message holds the
 * reply's first 200 characters, and the `SyntaxError` behind it can quote it
 * too. Neither has a shape to redact by, so both values are replaced whole.
 */
function withholdParseBodies(event: Event): void {
  const values = event.exception?.values;
  if (!values?.some(({ type }) => type === 'UpstashJSONParseError')) return;
  for (const exception of values) {
    const { type } = exception;
    if (type === 'UpstashJSONParseError' || type === 'SyntaxError') {
      exception.value = PARSE_BODY_WITHHELD;
    }
  }
}

/**
 * Scrub credentials from the request, extra and tags of any event type, and
 * Upstash request bodies and Schwab tokens from every string in it.
 */
function scrubEvent(event: Event): void {
  const { request } = event;
  if (request) {
    filterKeys(request.headers, isCredentialHeader);
    redactReferer(request.headers);
    // The parsed `request.cookies` object is separate from the raw Cookie
    // header. Every value in it is filtered, whatever the cookie is called.
    filterKeys(request.cookies, anyKey);
    if (request.data != null) request.data = FILTERED;
    if (typeof request.url === 'string') {
      request.url = redactUrl(request.url);
    }
    scrubQueryString(request);
  }
  filterKeys(event.extra, isSecretNamedKey);
  filterKeys(event.tags, isSecretNamedKey);
  withholdParseBodies(event);
  redactStrings(event, 0);
}

SentrySdk.init({
  dsn: optionalEnv('SENTRY_DSN'),
  environment: process.env.VERCEL_ENV ?? 'development',
  serverName: 'api',
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.25 : 1,
  enabled: process.env.VERCEL_ENV === 'production',
  // A request body can carry a credential, so the http integration does not
  // capture incoming bodies at all. scrubEvent still filters `request.data`
  // and the span body attribute in case another path attaches one.
  integrations: [
    SentrySdk.httpIntegration({ maxIncomingRequestBodySize: 'none' }),
  ],
  // The SDK runs beforeSendSpan on the root span and on every child span,
  // then beforeSendTransaction on the whole transaction. Scrub in all three
  // so every event type goes through the same filter.
  beforeSendSpan(span) {
    scrubSpanData(span);
    return span;
  },
  beforeSendTransaction(event) {
    scrubEvent(event);
    scrubSpanData(event.contexts?.trace);
    if (Array.isArray(event.spans)) {
      for (const span of event.spans) scrubSpanData(span);
    }
    return event;
  },
  // Breadcrumbs for outgoing calls record the URL and its query string.
  beforeBreadcrumb(breadcrumb) {
    redactUrlFields(breadcrumb.data, BREADCRUMB_URL_FIELDS);
    return breadcrumb;
  },
  beforeSend(event) {
    scrubEvent(event);

    // Collapse upstream UW 5xx errors into one Sentry issue per status
    // code. uwFetch() throws `Error("UW API <status>: <body>")` and the
    // upstream body text varies per failure ("upstream connect error",
    // "no healthy upstream", etc.), so the default fingerprint
    // (stacktrace + message) splits a single Cloudfront/Envoy event
    // into N distinct issues — DESERT-7V + DESERT-50 are the same UW
    // 503 episode in two groups. Pinning the fingerprint to
    // ['uw-api-5xx', '<status>'] keeps the issue count proportional to
    // the failure mode rather than to caller diversity.
    //
    // A thrown 429 collapses the same way, to one issue per limit sub-type,
    // ['uw-api-429', 'concurrency' | 'per-minute' | 'other'] (uw429Kind): it
    // is the same upstream condition whichever cron hit it, and each cron's
    // own stack opened its own issue (SENTRY-EMERALD-DESERT-7Y, 117,559
    // events, and G6). The sub-type keeps a new per-minute or daily 429 out of
    // the ongoing concurrency issue, where it would raise no new-issue alert.
    // The `UW 429: retries exhausted` warning is a message event with no
    // exception and its own fingerprint, so it is untouched. Other 4xx (auth,
    // not found) keep default fingerprinting: their bodies carry semantic
    // differences worth distinguishing.
    const uwMessage = event.exception?.values?.[0]?.value;
    if (typeof uwMessage === 'string') {
      const match = uwMessage.match(/^UW API (5\d\d):/);
      if (match?.[1]) {
        event.fingerprint = ['uw-api-5xx', match[1]];
      } else if (/^UW API 429:/.test(uwMessage)) {
        event.fingerprint = ['uw-api-429', uw429Kind(uwMessage)];
      }
    }
    return event;
  },
});

// ============================================================
// DELIVERY HOLD ON CAPTURES
// ============================================================

// How long the first capture of a burst waits for the rest before the flush.
// The capture has already started the send, so the wait does not delay it.
const FLUSH_DELAY_MS = 50;

// The same budget as `flushQuietly` gets in `cron-instrumentation.ts`.
const FLUSH_TIMEOUT_MS = 2000;

// The flush that has not started yet. It is one promise at most, emptied as
// its flush starts, so a later capture gets a flush of its own.
let pendingFlush: Promise<void> | null = null;

/** Log a warning from the hold. A logger that throws must reach no caller. */
function warnHold(fields: Record<string, unknown>, message: string): void {
  try {
    logger.warn(fields, message);
  } catch {
    // Swallowed: there is nowhere left to report it.
  }
}

/** Flush, and log one that failed or ran out of time. Never rejects. */
async function flushAndReport(): Promise<void> {
  try {
    // Only `false` is a timeout.
    if ((await SentrySdk.flush(FLUSH_TIMEOUT_MS)) === false) {
      warnHold(
        { timeoutMs: FLUSH_TIMEOUT_MS },
        'sentry: flush after capture timed out',
      );
    }
  } catch (err) {
    warnHold({ err }, 'sentry: flush after capture failed');
  }
}

/** The pending flush, started `FLUSH_DELAY_MS` after its first caller. */
function sharedFlush(): Promise<void> {
  pendingFlush ??= new Promise<void>((resolve) => {
    setTimeout(() => {
      pendingFlush = null;
      resolve(flushAndReport());
    }, FLUSH_DELAY_MS);
  });
  return pendingFlush;
}

/**
 * Keep the Vercel instance alive while a just-captured event is sent.
 *
 * A capture only queues the event. Once a handler has replied, the instance
 * can be frozen with the send still in flight, and the event is lost. So each
 * capture hands a flush to `waitUntil` in its own synchronous step: handlers
 * reply right after capturing, and a hold registered in a later turn can come
 * too late (the ordering rule is on `keepAlive` in `cron-instrumentation.ts`).
 * Outside a Vercel request `waitUntil` does nothing.
 *
 * Captures close together share one flush. Each flush also sends the buffered
 * metrics as a request of its own, and the SDK's transport drops what comes
 * past 64 requests in flight, so a flush per capture can lose a burst.
 *
 * The hold is bounded, so it can end before the event is sent. The SDK applies
 * `FLUSH_TIMEOUT_MS` to its processing wait and again to the transport drain:
 * about 4 s, plus `FLUSH_DELAY_MS`.
 *
 * Nothing here changes what the caller sees. A hold that fails or runs out of
 * time is logged. A failed send is not: the SDK swallows it, and `flush` still
 * resolves true.
 */
function holdForDelivery(): void {
  try {
    waitUntil(sharedFlush());
  } catch (err) {
    warnHold({ err }, 'sentry: could not hold the instance after capture');
  }
}

/**
 * `capture`, with the hold above on every call. It is wrapped, not replaced:
 * a proxy keeps the SDK function's name and properties, and passes the
 * arguments and the event id through untouched.
 */
function withDeliveryHold<Capture extends (...args: never[]) => string>(
  capture: Capture,
): Capture {
  return new Proxy(capture, {
    apply(target, thisArg, args) {
      const eventId: unknown = Reflect.apply(target, thisArg, args);
      holdForDelivery();
      return eventId;
    },
  });
}

/** `@sentry/node`, with the two captures holding the instance. */
export const Sentry = {
  ...SentrySdk,
  captureException: withDeliveryHold(SentrySdk.captureException),
  captureMessage: withDeliveryHold(SentrySdk.captureMessage),
};

// ============================================================
// METRICS HELPERS
// ============================================================

/**
 * Track an API request: increments a counter and records duration.
 * Call at the start of a handler, then call the returned `end()` when done.
 *
 * Usage:
 *   const done = metrics.request('/api/quotes');
 *   // ... handler logic ...
 *   done({ status: 200 });
 */
function request(route: string) {
  const start = Date.now();
  Sentry.metrics.count('api.request', 1, { attributes: { route } });

  return (opts?: { status?: number; error?: string }) => {
    const durationMs = Date.now() - start;
    const attributes: Record<string, string> = { route };
    if (opts?.status) attributes.status = String(opts.status);
    if (opts?.error) attributes.error = opts.error;

    Sentry.metrics.distribution('api.duration_ms', durationMs, { attributes });

    if (opts?.status && opts.status >= 400) {
      Sentry.metrics.count('api.error', 1, { attributes });
    }
  };
}

/** Track a Schwab API call (latency + errors). */
function schwabCall(endpoint: string) {
  const start = Date.now();
  return (ok: boolean) => {
    const durationMs = Date.now() - start;
    const attributes = { endpoint, ok: String(ok) };
    Sentry.metrics.distribution('schwab.duration_ms', durationMs, {
      attributes,
    });
    if (!ok) {
      Sentry.metrics.count('schwab.error', 1, { attributes });
    }
  };
}

/** Track a rate limit rejection. */
function rateLimited(route: string) {
  Sentry.metrics.count('api.rate_limited', 1, { attributes: { route } });
}

/**
 * Count a cron run that failed on a Neon blip which outlasted `withDbRetry`
 * (a `TransientDbError`; see `withCronInstrumentation`).
 *
 * One metric name for every cron, the job as an attribute. A Sentry metric
 * monitor evaluates one total series, so a name per job (`<job>.db_timeout`)
 * cannot be alerted on as a whole. The monitor's query is
 * `sum(value,cron.db_timeout,counter,-)`: renaming this metric or moving the
 * job out of the attribute changes what that alert reads. The job name is
 * kept as the wrapper has it (hyphens included), so Explore's group-by `job`
 * matches the cron's own name and its Sentry monitor slug.
 * Spec: docs/superpowers/specs/sentry-noise-fixes-2026-11-13.md, Phase 2.
 */
function cronDbTimeout(job: string) {
  Sentry.metrics.count('cron.db_timeout', 1, { attributes: { job } });
}

/**
 * Record how long a production cron run had before the runtime's deadline
 * (`getDeadline()` minus the run's start), from both cron wrappers. One name
 * for every cron, the job as an attribute, like `cronDbTimeout`. The Phase 1
 * gate reads it to check that the deadline alarm can arm for every job.
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1b.
 */
function cronDeadlineBudget(job: string, budgetMs: number) {
  Sentry.metrics.distribution('cron.deadline_budget_ms', budgetMs, {
    attributes: { job },
  });
}

/**
 * Count a production cron run for which `getDeadline()` returned nothing, so
 * the deadline alarm could not arm. Zero is the expected value; see
 * `cronDeadlineBudget`.
 */
function cronDeadlineMissing(job: string) {
  Sentry.metrics.count('cron.deadline_missing', 1, { attributes: { job } });
}

/**
 * Count a cron state write that gave up after its retries (`cron-state.ts`: the
 * start history and "still running" marker, the failure streak). One name for
 * every cron, with the job and the operation (`start`, `end-ok`, `end-failed`,
 * `end-counted`, `count`, `part`) as attributes, like `cronDbTimeout`. Zero is
 * the expected value: a lost write can leave the watchdog with a false "did not
 * run" or "never finished", so the Phase 1 gate reads this first. `part` is the
 * per-part streak (`endCronPart`), which the cron watchdog does not read, so a
 * lost `part` write can't mislead the watchdog, unlike the others.
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c.
 */
function cronStateFailed(job: string, op: string) {
  Sentry.metrics.count('cron.state_failed', 1, { attributes: { job, op } });
}

/**
 * Count one upstream Unusual Whales rate-limit (429) response. A count and
 * nothing else: a 429 that a retry then clears is routine, and a warning per
 * 429 opened one Sentry issue per endpoint (the path was in the message).
 *
 * `endpoint` is a path template from `uwEndpointTemplate` (tickers, dates and
 * option symbols collapsed), so the attribute stays bounded. Called from
 * uwFetch on every 429. Query `sum(value,uw.rate_limited,counter,-)`, grouped
 * by `endpoint`. Spec: docs/superpowers/specs/sentry-noise-fixes-2026-11-13.md,
 * Phase 4.
 */
function uwRateLimit(endpoint: string) {
  Sentry.metrics.count('uw.rate_limited', 1, { attributes: { endpoint } });
}

/**
 * Report that `withRetry` gave up on a UW 429: the one case worth a Sentry
 * event, because the call failed. One stable message and fingerprint for every
 * endpoint, so all of them group into one issue; the endpoint template rides
 * in the `uw.endpoint` tag, `retry-after` in `retry_after_s`. A warning, so the
 * email rule skips it. The caller still gets the thrown error and reports
 * its own failure (a cron goes red).
 *
 * No once-per-run dedupe: the cron wrapper has no per-run scope (it does not
 * open one) and module state would outlive the request (R1). A run that
 * exhausts N calls files N events into the one issue.
 */
function uwRateLimitExhausted(endpoint: string, retryAfter: string | null) {
  Sentry.withScope((scope) => {
    scope.setLevel('warning');
    scope.setFingerprint(['uw-rate-limit-exhausted']);
    scope.setTag('uw.endpoint', endpoint);
    if (retryAfter) scope.setExtra('retry_after_s', retryAfter);
    Sentry.captureMessage('UW 429: retries exhausted');
  });
}

/**
 * Count one GEXBot rate-limit (429) response, retried or not. `endpoint` is
 * the route with the ticker replaced (`/{ticker}/orderflow/orderflow`), so the
 * attribute is bounded by the route list, not the ticker list. The exhausted
 * case is reported by the two GEXBot crons, which already file one capped,
 * fingerprinted event per failed fetch. Query
 * `sum(value,gexbot.rate_limited,counter,-)`, grouped by `endpoint`.
 */
function gexbotRateLimit(endpoint: string) {
  Sentry.metrics.count('gexbot.rate_limited', 1, { attributes: { endpoint } });
}

/**
 * Gauge UW's self-reported request budget, read from `x-uw-*` response
 * headers. UW publishes no usage endpoint — these headers on any 200 are
 * the only source of truth for the real limits, and they are what tells us
 * whether our own `UW_PER_MINUTE_CAP` guard is still sized sanely. Emitted
 * on a low sample (and always when the minute budget runs low) so a UW-side
 * limit change shows up as a step in the gauge instead of a silent surprise.
 */
function uwBudget(opts: {
  minuteRemaining: number | null;
  dailyLimit: number | null;
  dailyUsed: number | null;
}) {
  const { minuteRemaining, dailyLimit, dailyUsed } = opts;
  if (minuteRemaining !== null) {
    Sentry.metrics.gauge('uw.budget.minute_remaining', minuteRemaining);
  }
  if (dailyLimit !== null) {
    Sentry.metrics.gauge('uw.budget.daily_limit', dailyLimit);
  }
  if (dailyUsed !== null) {
    Sentry.metrics.gauge('uw.budget.daily_used', dailyUsed);
  }
  if (dailyLimit !== null && dailyUsed !== null && dailyLimit > 0) {
    Sentry.metrics.gauge(
      'uw.budget.daily_pct_used',
      (dailyUsed / dailyLimit) * 100,
    );
  }
}

/**
 * Distribution of UW requests observed in the current 60s window. The
 * limiter already pays for this INCR on every call; emitting it turns that
 * round-trip into the one signal we otherwise lack — actual per-minute UW
 * call volume — instead of discarding the count unless it trips the guard.
 */
function uwMinuteCount(count: number) {
  Sentry.metrics.distribution('uw.rate_limit.minute_count', count);
}

/** Track a Schwab token refresh failure. */
function tokenRefresh(success: boolean) {
  Sentry.metrics.count('schwab.token_refresh', 1, {
    attributes: { success: String(success) },
  });
}

/** Track an analyze request (expensive — Claude API call). */
function analyzeCall(opts: {
  model: string;
  mode: string;
  durationMs: number;
  imageCount: number;
}) {
  const attributes = { model: opts.model, mode: opts.mode };
  Sentry.metrics.distribution('analyze.duration_ms', opts.durationMs, {
    attributes,
  });
  Sentry.metrics.count('analyze.request', 1, { attributes });
  Sentry.metrics.distribution('analyze.image_count', opts.imageCount, {
    attributes,
  });
}

/** Track a DB save (snapshot, analysis, positions). */
function dbSave(table: string, success: boolean) {
  Sentry.metrics.count('db.save', 1, {
    attributes: { table, success: String(success) },
  });
}

/** Track a Redis cache hit/miss. */
function cacheResult(route: string, hit: boolean) {
  Sentry.metrics.count('cache.result', 1, {
    attributes: { route, hit: String(hit) },
  });
}

/**
 * Track an Anthropic prompt-cache hit/miss. Distinct from `cacheResult`
 * which is for Redis. Surfaces the 5-min TTL effectiveness across
 * analyze / periscope-chat / trace-live so dashboards can see when
 * request spacing is too wide for prompt caching to pay off.
 */
function anthropicCache(model: string, hit: boolean) {
  Sentry.metrics.count('anthropic.cache_result', 1, {
    attributes: { model, hit: String(hit) },
  });
}

/**
 * Count a failed machine-secret check. `surface` names the route family
 * (`cron`, `notify`, `analyze-plots`), so a rate alert can show repeated
 * failures on one of them.
 */
function secretMismatch(surface: string) {
  Sentry.metrics.count('auth.secret_mismatch', 1, { attributes: { surface } });
}

/** Increment a named counter by 1. */
function increment(name: string) {
  Sentry.metrics.count(name, 1);
}

export const metrics = {
  request,
  schwabCall,
  rateLimited,
  cronDbTimeout,
  cronDeadlineBudget,
  cronDeadlineMissing,
  cronStateFailed,
  uwRateLimit,
  uwRateLimitExhausted,
  gexbotRateLimit,
  uwBudget,
  uwMinuteCount,
  tokenRefresh,
  analyzeCall,
  dbSave,
  cacheResult,
  anthropicCache,
  secretMismatch,
  increment,
};
