/**
 * withCronInstrumentation — HOF that wraps the boilerplate every cron
 * handler ends with: cronGuard preamble + Sentry tag + captureException
 * + reportCronRun + duration tracking + standardized response shape.
 *
 * The shape was extracted from a parallel-agent assessment of the 30+
 * cron handlers in `api/cron/`. ~38/49 cron handlers end with verbatim
 * variations of:
 *
 *   try { ...handler logic; await reportCronRun(name, { status, ... }); }
 *   catch (err) {
 *     Sentry.setTag('cron.job', name);
 *     Sentry.captureException(err);
 *     logger.error({ err }, '<name> error');
 *     return res.status(500).json({ error: 'Internal error' });
 *   }
 *
 * Adoption is staged across multiple Phase 3a sub-batches so each batch
 * stays under the 5-file budget. This module is greenfield — adoption
 * sites are NOT touched here.
 *
 * Phase 1a of docs/superpowers/specs/api-refactor-2026-05-02.md
 */

import { randomUUID } from 'node:crypto';

import { getDeadline, waitUntil } from '@vercel/functions';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import logger from './logger.js';
import { Sentry, metrics } from './sentry.js';
import { cronGuard } from './api-helpers.js';
import { reportCronRun } from './axiom.js';
import { TransientDbError } from './transient-db-error.js';
import { SCHEDULE_MAP, type CronMonitorConfig } from './cron-schedules.js';
// Direct import (not via api-helpers/auth-helpers): see secret-compare.ts.
import { bearerMatches } from './secret-compare.js';

// ============================================================
// DIRECT SENTRY CHECK-IN HTTP CLIENT
// ============================================================
//
// `Sentry.captureCheckIn()` (and `Sentry.withMonitor()` which calls it
// twice under the hood) is fire-and-forget at the SDK level. The
// completion check-in is queued, the function returns, the queue
// drain happens via the SDK's transport — and on Vercel Fluid Compute
// the runtime can kill the in-flight HTTP request before it reaches
// Sentry's wire. We tried `await Sentry.flush()` (commit 449fa949) and
// `waitUntil(Sentry.flush())` (commit e6db3d3d); both helped, neither
// reliably. Recovery check-ins only landed ~70% of the time, leaving
// monitors firing "A timeout check-in detected" issues every minute.
//
// This bypass talks to Sentry's check-in ingest endpoint directly via
// `await fetch()`. The await blocks until the HTTP response actually
// arrives — no SDK queue, no flush. That is deterministic ONLY when the
// await finishes before the response is written: a check-in awaited after
// the response races the instance freeze exactly like the SDK did (the
// 2026-10-02 skip-path bug). See keepAlive() for the ordering rule.
//
// Endpoint reference: https://docs.sentry.io/api/crons/

interface SentryDsnParts {
  /** The DSN's public key — used in the ingest URL path. */
  publicKey: string;
  /** Ingest host, e.g. `o12345.ingest.us.sentry.io`. */
  ingestHost: string;
  /** Numeric project id from the DSN path. */
  projectId: string;
}

let cachedDsn: SentryDsnParts | null | undefined;

/**
 * Parse `SENTRY_DSN` into the ingest parts needed for Sentry's Crons
 * HTTP API. Returns `null` when DSN is missing or malformed — caller
 * must treat this as "no monitor signal" and skip the check-in.
 *
 * DSN shape: `https://<publicKey>@<host>/<projectId>`. The host is the
 * org ingest subdomain on modern projects (e.g.
 * `o12345.ingest.us.sentry.io`) and a plain `sentry.io` on legacy ones.
 * Both work — `URL` parsing handles either.
 */
function getDsnParts(): SentryDsnParts | null {
  if (cachedDsn !== undefined) return cachedDsn;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) {
    cachedDsn = null;
    return null;
  }
  try {
    const url = new URL(dsn);
    // Assumption: project id is a single path segment immediately after
    // the host (hosted Sentry shape). Self-hosted deployments at a
    // subpath like `https://key@host/relay/123` would mis-parse this —
    // we'd send the URL with `relay/123` as the project id and Sentry
    // would 404. Not a concern for the hosted DSN this project uses.
    const projectId = url.pathname.replace(/^\/+/, '');
    if (!url.username || !url.host || !projectId) {
      cachedDsn = null;
      return null;
    }
    cachedDsn = {
      publicKey: url.username,
      ingestHost: url.host,
      projectId,
    };
  } catch {
    cachedDsn = null;
  }
  return cachedDsn;
}

/**
 * Test-only reset of the parsed-DSN cache. Tests that vary
 * `process.env.SENTRY_DSN` between cases must call this in `beforeEach`
 * so the next `getDsnParts()` call re-reads the env. Production code
 * never calls this — the singleton cache is correct there because the
 * DSN is fixed for a function's lifetime.
 */
export function _resetDsnCacheForTest(): void {
  cachedDsn = undefined;
}

/** Sentry Crons API monitor_config payload (snake_case, per the spec). */
interface SentryMonitorConfigPayload {
  schedule: { type: 'crontab'; value: string };
  checkin_margin: number;
  max_runtime: number;
  failure_issue_threshold: number;
  recovery_threshold: number;
  /**
   * IANA timezone the `schedule` crontab is evaluated in. Defaults to
   * UTC (Vercel's cron timezone) so the schedule string matches
   * vercel.json verbatim. Entries that carry an explicit `timezone`
   * (e.g. `America/New_York`) supply an ET-LOCAL crontab instead — used
   * for market-hours crons whose handler gate (`isMarketHours()`) is
   * ET-anchored and therefore DST-shifts vs. the fixed-UTC vercel.json
   * window. See SCHEDULE_MAP for the why.
   */
  timezone: string;
}

/**
 * Validate that a `timezone` string is a real IANA zone before it ships
 * to Sentry. A typo like `America/New_Yrok` would otherwise serialize
 * silently into the monitor_config upsert; Sentry would either reject the
 * whole config or fall back to UTC, silently re-opening the DST-tail
 * `missed` flood the ET anchoring exists to prevent.
 *
 * `Intl.DateTimeFormat` throws a `RangeError` on an invalid `timeZone`
 * option — that's the canonical runtime IANA-zone check in Node (no extra
 * dependency, uses the same ICU database Sentry's crontab evaluator
 * relies on). We surface it as a loud throw so a bad zone fails the build
 * (the cross-check test calls this) rather than degrading in production.
 */
export function assertValidTimezone(tz: string): void {
  try {
    // The constructor validates `timeZone`; the formatted output is
    // discarded. Throws RangeError for an unknown zone.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(
      `Invalid IANA timezone in CronMonitorConfig: ${JSON.stringify(tz)}`,
    );
  }
}

function toMonitorConfigPayload(
  c: CronMonitorConfig,
): SentryMonitorConfigPayload {
  const timezone = c.timezone ?? 'UTC';
  assertValidTimezone(timezone);
  return {
    schedule: { type: 'crontab', value: c.schedule },
    checkin_margin: c.checkinMargin,
    max_runtime: c.maxRuntime,
    failure_issue_threshold: c.failureIssueThreshold ?? 1,
    recovery_threshold: c.recoveryThreshold ?? 1,
    timezone,
  };
}

interface SentryCheckInInput {
  monitorSlug: string;
  status: 'in_progress' | 'ok' | 'error';
  /** Required for `ok`/`error`; omit for the first `in_progress`. */
  checkInId?: string;
  /** Job duration in seconds (only for `ok` / `error`). */
  duration?: number;
  /** Upsert the monitor config on the first `in_progress`. */
  monitorConfig?: CronMonitorConfig;
}

/**
 * POST a single check-in to Sentry's Crons ingest endpoint via direct
 * `fetch()`. Returns the check-in id (either the one passed in or a
 * freshly minted UUID for the initial `in_progress`).
 *
 * Sends nothing unless `VERCEL_ENV` is `production`, and returns the id
 * all the same so the caller's lifecycle is unchanged. This is the same
 * gate as the SDK's own (`enabled` in `sentry.ts`): a preview deployment
 * or a local `vercel dev` run that has `SENTRY_DSN` set must not check in
 * for the production monitors. Read at call time, not cached, so a test
 * can change it between runs.
 *
 * Always resolves — network errors, DSN parsing failures, and non-2xx
 * responses are swallowed. The caller never gets back a useful
 * "was it delivered?" signal; that's by design (observability paths
 * must never crash the response). What we DO get is "the await blocks
 * until the HTTP request actually returns" — which is the entire
 * reason this bypass exists vs. the SDK's queue-and-flush dance.
 *
 * 5s timeout on the fetch so a slow Sentry can't stretch the function
 * beyond its budget. Even on `error` the cron itself still completes
 * — Sentry will only see the in_progress and fire a `maxRuntime`
 * alert, which is the failure mode we're trying to fix in the first
 * place; but better than blocking the response indefinitely.
 */
async function sentryCheckInDirect(input: SentryCheckInInput): Promise<string> {
  const checkInId = input.checkInId ?? randomUUID();
  if (process.env.VERCEL_ENV !== 'production') return checkInId;
  const dsn = getDsnParts();
  if (!dsn) return checkInId;

  const url =
    `https://${dsn.ingestHost}/api/${dsn.projectId}/cron/` +
    `${encodeURIComponent(input.monitorSlug)}/${dsn.publicKey}/`;

  const body: Record<string, unknown> = {
    check_in_id: checkInId,
    monitor_slug: input.monitorSlug,
    status: input.status,
    environment: process.env.VERCEL_ENV ?? 'production',
  };
  if (input.duration != null) body.duration = input.duration;
  if (input.monitorConfig) {
    body.monitor_config = toMonitorConfigPayload(input.monitorConfig);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    // We deliberately use Node's default keep-alive pool here. Tried
    // `Connection: close` in commit 62365e9e to eliminate stale-conn
    // drops, but production showed the opposite: forcing a fresh TLS
    // handshake per check-in produced ~100% miss rate (verified via
    // Vercel runtime logs showing all handlers returning 200 while
    // Sentry recorded "timeout check-in detected" every minute). Most
    // likely Sentry's ingest edge throttles or RSTs unrecognized TLS
    // sessions under burst. Keep-alive reuse is the lesser evil: the
    // ~5% miss rate from stale-pool drops is silenced by the
    // failureIssueThreshold: 3 policy in SCHEDULE_MAP.
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // Sentry's Crons ingest returns 202 Accepted on success. A 4xx here
    // typically means a bad DSN, project mismatch, or rate-limit; a 5xx
    // means Sentry is down. Either way we still swallow (observability
    // must never crash the response), but we log so the next "timeouts
    // are firing again" investigation can immediately see whether the
    // check-in itself was rejected vs. some other layer breaking.
    if (!response.ok) {
      logger.warn(
        {
          monitorSlug: input.monitorSlug,
          status: input.status,
          httpStatus: response.status,
        },
        'sentry check-in rejected',
      );
    }
  } catch {
    /* swallowed: observability path must never crash the response */
  } finally {
    clearTimeout(timer);
  }
  return checkInId;
}

/**
 * Constant-time check of the `Authorization: Bearer <CRON_SECRET>` header.
 * Returns false when CRON_SECRET is unset or the header is missing/wrong.
 *
 * Used by `withCronCheckin` to short-circuit Sentry check-ins for
 * unauthenticated traffic (bot scans, misrouted requests). Makes the same
 * `bearerMatches` call as `cronGuard()`, but separately on purpose: this
 * decision must be made BEFORE the wrapper sends its `in_progress`
 * check-in, which is before cronGuard runs inside the inner handler.
 */
export function isCronAuthenticated(req: VercelRequest): boolean {
  return bearerMatches(req.headers.authorization, process.env.CRON_SECRET);
}

/**
 * Hand Sentry's outbound queue to Vercel via `waitUntil()` so the flush
 * can drain AFTER the response is sent, instead of being killed when
 * the Vercel Function exits.
 *
 * Why not `await Sentry.flush()`: tried that in commit 449fa949 and it
 * had zero effect — `monitor-flow-ratio`, `monitor-vega-spike`, and
 * friends kept firing "A timeout check-in detected" every minute after
 * deploy. The function-exit pattern (`await flush; return`) doesn't
 * keep the in-flight HTTP request alive on Fluid Compute the way it
 * does on a traditional Node server. `waitUntil()` is Vercel's
 * documented pattern for post-response work — it registers the promise
 * with the runtime so the instance stays alive specifically to drain
 * pending background promises, even after `res.end()`.
 *
 * `captureCheckIn` and `captureException` are fire-and-forget at the
 * SDK level; without this helper, the completion check-in for a cron
 * never reaches Sentry's wire and the monitor stays stuck on
 * `in_progress` until `maxRuntime` expires.
 *
 * `Sentry.withMonitor()` does NOT flush internally either (verified
 * against `@sentry/core/build/cjs/exports.js` — under the hood it's
 * two fire-and-forget `captureCheckIn` calls). So this helper is needed
 * everywhere a check-in is sent right before function exit, in both
 * wrappers below.
 *
 * 2s matches the Sentry-docs default for serverless graceful shutdown.
 * No-op when `Sentry.flush` is unavailable (per-test mocks that stub a
 * narrow surface).
 */
function flushSentry(): void {
  if (typeof Sentry.flush !== 'function') return;
  keepAlive(() => Sentry.flush(2000));
}

/**
 * Register observability work with Vercel's `waitUntil()` so the instance
 * stays alive until the promise settles, even after the response is sent.
 *
 * THE RULE THIS FILE FOLLOWS: once a Vercel Function has responded, the
 * instance can be frozen. A fetch that is merely in flight at that point
 * either never leaves or leaves when the instance is next thawed — hours
 * later, credited by Sentry to the wrong tick. So every check-in is either
 * (a) awaited BEFORE the response is written — the deterministic option,
 * used wherever this file writes the response — or (b) covered by a
 * `waitUntil` registration made BEFORE the response can be written.
 * Callers:
 *   - `withCronCheckin` registers a placeholder before `inner()` runs and
 *     settles it once the completion check-in and the SDK flush have both
 *     landed (inner owns the response, so (a) is impossible there);
 *   - `sendIntentionalSkipCheckin` registers its delivery as the tail
 *     guard for a pair that outlives the skip budget;
 *   - `flushSentry` drains the SDK queue (captures and metrics) after the
 *     response, as before;
 *   - the deadline alarm (`startRunHealth`) hands its flush over while the
 *     run is still going: before `withCronInstrumentation` writes its
 *     response, and inside `withCronCheckin`'s placeholder hold.
 *
 * Takes a thunk so a synchronous throw from the work's creation lands in
 * this try, never in a caller's response path. Rejections are swallowed
 * before the hand-off so `waitUntil` never sees one — observability paths
 * must never crash the response.
 */
function keepAlive(start: () => Promise<unknown>): void {
  try {
    waitUntil(
      start().catch(() => {
        /* swallowed: observability path must never crash the response */
      }),
    );
  } catch {
    /* swallowed: a synchronous throw from start(), or waitUntil itself
       (TypeError on a non-thenable); neither may crash a cron */
  }
}

/**
 * How long the intentional-skip path may hold its response while the
 * in_progress → ok pair is delivered. Operational knob: two keep-alive
 * POSTs normally finish well under 1 s and 3 s leaves room for a cold
 * TLS handshake, while a Sentry brownout can no longer hold every skip
 * tick for the full 2 × 5 s fetch-abort window. Anything still in flight
 * at the deadline continues under `waitUntil` (see
 * `sendIntentionalSkipCheckin`).
 */
const SKIP_CHECKIN_BUDGET_MS = 3_000;

/** The in_progress → ok pair that marks a skipped tick OK (see below). */
async function deliverSkipCheckinPair(
  jobName: string,
  config: CronMonitorConfig,
): Promise<void> {
  // Step 1: open the tick with an in_progress + monitor_config upsert.
  const checkInId = await sentryCheckInDirect({
    monitorSlug: jobName,
    status: 'in_progress',
    monitorConfig: config,
  });
  // Step 2: immediately close it OK. Zero duration — the skip did no
  // work, but the tick is now satisfied exactly like a real run.
  await sentryCheckInDirect({
    monitorSlug: jobName,
    status: 'ok',
    checkInId,
    duration: 0,
  });
}

/**
 * Satisfy a scheduled tick for an intentionally-skipped cron (outside
 * market hours, weekend, holiday) so Sentry's missed-checkin signal
 * stays accurate. Without this, every fixed-UTC tick in the post-close
 * tail of a market-hours schedule (e.g. `* 13-21 * * 1-5`) alerts as a
 * "missed" check-in even though the skip is by design.
 *
 * IMPLEMENTATION NOTE — why an `in_progress` → `ok` PAIR, not a lone `ok`:
 *
 * Prior to 2026-06-08 this sent a single bare `ok` (no preceding
 * `in_progress`, no `check_in_id`). The Sentry "heartbeat" docs say a
 * lone `ok` is a valid way to mark a tick, BUT the production check-in
 * history for the four market-hours monitors (detect-periscope-{put,
 * call}-lottery, evaluate-round-trip, refresh-tracker-contracts) showed
 * the EDT closed-market tail (20:10–21:55 UTC) expiring to `missed`
 * EVERY DAY even though the skip-path `ok` was being POSTed. The live
 * session's own check-ins are `in_progress`→`ok(duration)` PAIRS; mixing
 * a lone unpaired heartbeat `ok` into a monitor that is otherwise driven
 * by paired check-ins did not reliably credit the tick.
 *
 * The fix that closes the gap WITHOUT relying on heartbeat semantics is
 * to make the skip path emit the SAME shape every live tick emits: an
 * `in_progress` immediately followed by a terminal `ok` carrying that
 * check-in's id and a zero duration. This is the canonical two-step
 * Sentry crons lifecycle (verified against Sentry crons docs), so Sentry
 * unambiguously marks the tick OK — there is no "did a bare heartbeat
 * count?" ambiguity. The skip is a 0-second "run" from Sentry's view.
 *
 * ORDERING (2026-10-02): the caller MUST await this BEFORE writing the
 * skip response. Until then the wrapper awaited it AFTER `cronGuard` had
 * already sent the 200, so the instance could be frozen with both POSTs
 * in flight: evaluate-round-trip's 16:10–16:50 ET skip ticks went
 * `missed` every day, and one skip `ok` created 22:13Z landed the next
 * morning. Both POSTs still go through the direct HTTP bypass
 * (`sentryCheckInDirect`); awaiting them before the response is what
 * makes that deterministic.
 *
 * Bounded by SKIP_CHECKIN_BUDGET_MS so a slow Sentry cannot hold the skip
 * response for the full 2 × 5 s fetch-abort window. The delivery is also
 * handed to `keepAlive()` up front, so a pair still in flight when the
 * budget expires is kept alive under `waitUntil` instead of being frozen.
 * Never rejects: a throw (e.g. `assertValidTimezone` on a malformed
 * monitor config) must not cost the cron its skip response. No-op when
 * the job has no SCHEDULE_MAP entry (new cron not yet registered).
 *
 * This is an O(1) wrapper-level fix: EVERY market-hours monitor (all
 * ~27, not just the four diagnosed) that hits the cronGuard market-closed
 * skip path now satisfies its closed-tail ticks. The per-monitor ET
 * `timezone` anchoring is kept as defense-in-depth (see DST_TAIL_NOTE in
 * cron-schedules.ts) because the empirical EDT-tail `missed` flood was
 * observed against the lone-`ok` shape and the ET-narrowed monitor
 * windows are independently validated to expect ticks only during the
 * live session.
 */
async function sendIntentionalSkipCheckin(jobName: string): Promise<void> {
  const config = SCHEDULE_MAP[jobName];
  if (!config) return;

  // sentryCheckInDirect swallows network failures itself; the only throw
  // left is a malformed monitor config (assertValidTimezone). Surface it,
  // then resolve so neither the race nor waitUntil sees a rejection.
  const delivery = deliverSkipCheckinPair(jobName, config).catch(
    (err: unknown) => {
      logger.error(
        { err, monitorSlug: jobName },
        'sentry skip check-in failed',
      );
    },
  );
  keepAlive(() => delivery);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const budgetExpired = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), SKIP_CHECKIN_BUDGET_MS);
  });
  try {
    const timedOut = await Promise.race([
      delivery.then(() => false),
      budgetExpired,
    ]);
    if (timedOut) {
      logger.warn(
        { monitorSlug: jobName, budgetMs: SKIP_CHECKIN_BUDGET_MS },
        'sentry skip check-in exceeded budget; responding, delivery continues under waitUntil',
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================
// CRON HEALTH EVENTS AND THE DEADLINE ALARM
// ============================================================
//
// Both wrappers report their own failed runs as `cron_health` Sentry
// events, so that the per-job cron monitors can later be cut to a few.
// Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1b.
//
// A failed run files exactly one event: a message fingerprinted per job, so
// each job has one issue whatever went wrong, as it has one monitor. The
// captures the wrappers made before stay as they were, so exception grouping
// and issue history don't change; the cron_health event is the alert signal.

/**
 * How long before the runtime's deadline the alarm fires. Operational knob:
 * it must exceed the alarm's own work (the capture, then ALARM_FLUSH_MS plus
 * the flush's network time), and only a run that finishes in its last
 * ALARM_LEAD_MS raises a false alarm.
 */
const ALARM_LEAD_MS = 5_000;

/** The alarm's flush budget, the same 2 s as `flushSentry`. */
const ALARM_FLUSH_MS = 2_000;

/** The `cron.failure` tag: how the run failed. */
type CronFailureKind =
  | 'cron-exception'
  | 'cron-db-timeout'
  | 'cron-status-error'
  | 'cron-guard-failed'
  | 'cron-deadline';

/**
 * Run one piece of the wrappers' failure reporting so that nothing it throws
 * can reach the cron: its response, status and Axiom report stay what they
 * would have been. Every Sentry call this reporting adds goes through here,
 * for two reasons. The alarm runs in a timer callback, where a throw is an
 * uncaught exception that takes down every request on the instance (Fluid
 * Compute). And many test files mock sentry.js without the newer calls.
 *
 * Returns the call's value, or undefined when it threw.
 */
function guardedReport<T>(jobName: string, call: () => T): T | undefined {
  try {
    return call();
  } catch (err) {
    try {
      logger.warn({ err, job: jobName }, 'cron health reporting failed');
    } catch {
      /* swallowed: a logger that throws must not crash the cron either */
    }
    return undefined;
  }
}

/**
 * File one `cron_health` event. Only a database timeout is a warning; every
 * other kind is an error.
 */
function fileCronHealth(
  jobName: string,
  kind: CronFailureKind,
  message: string,
  extra: Record<string, unknown>,
): void {
  guardedReport(jobName, () => {
    Sentry.captureMessage(message, {
      level: kind === 'cron-db-timeout' ? 'warning' : 'error',
      fingerprint: ['cron-health', jobName],
      tags: {
        component: 'cron_health',
        'cron.job': jobName,
        'cron.failure': kind,
      },
      extra,
    });
  });
}

/** One authenticated run's failure reporting (see `startRunHealth`). */
interface RunHealth {
  /**
   * File the run's cron_health event. Only the first event a run files goes
   * out: a later one (the run's own failure after the alarm fired, or the
   * alarm after the run reported its failure) is dropped, so a failed run
   * files at most one. The first report counts even when its capture threw:
   * once the alarm has fired, the run's end path files nothing.
   */
  report: (
    kind: CronFailureKind,
    message: string,
    extra: Record<string, unknown>,
  ) => void;
  /** Stop the deadline alarm. Call it once the run settles, on every exit. */
  clearAlarm: () => void;
}

/**
 * Start the failure reporting for one authenticated run, and arm its
 * deadline alarm (`armDeadlineAlarm`). `startMs` is when the run started,
 * before any check-in POST. `report` is not gated on production: outside it
 * the SDK drops the event by itself.
 */
function startRunHealth(jobName: string, startMs: number): RunHealth {
  let reported = false;
  const report: RunHealth['report'] = (kind, message, extra) => {
    if (reported) return;
    reported = true;
    fileCronHealth(jobName, kind, message, extra);
  };
  const timer = armDeadlineAlarm(jobName, startMs, report);
  return {
    report,
    clearAlarm: () => {
      clearTimeout(timer);
    },
  };
}

/**
 * Record the run's deadline budget and arm its alarm. Returns the alarm's
 * timer, or undefined when none was armed.
 *
 * `getDeadline()` is when Vercel will kill this invocation, from the
 * function's `maxDuration`. It is read per request, so it is safe under
 * Fluid Compute, and it already counts cold-start time. A run killed there
 * sends nothing: no exception, no response, no completion check-in. So one
 * timer fires ALARM_LEAD_MS before it, files `cron-deadline` and hands a
 * flush to `keepAlive` while the instance is still alive. It means "about
 * to be killed" or "finished in its last ALARM_LEAD_MS"; both are worth
 * knowing. The timer is `unref`'d, so it never holds the process open.
 *
 * The budget is the deadline minus the run's start (`startMs`), so time an
 * `in_progress` POST spent before the arm counts against it, and the timer
 * fires ALARM_LEAD_MS before the deadline itself, however late it was armed.
 * A late arm (a slow POST pushed it past that point while the budget was
 * still above ALARM_LEAD_MS) fires at once on purpose, because the run
 * really is inside the lead window; the delay is clamped at 0, since Node
 * warns on a negative one. A budget of ALARM_LEAD_MS or less arms nothing,
 * since the timer would fire at once as a false alarm; no deadline at all
 * (local runs, tests) arms nothing either. Both still record the budget
 * (`cron.deadline_budget_ms`, or `cron.deadline_missing`), so the Phase 1
 * gate sees what production provides.
 *
 * Production only, the same gate as the check-ins and the SDK. In local runs
 * and tests `getDeadline()` is undefined; previews are excluded to match the
 * check-in gate.
 */
function armDeadlineAlarm(
  jobName: string,
  startMs: number,
  report: RunHealth['report'],
): ReturnType<typeof setTimeout> | undefined {
  if (process.env.VERCEL_ENV !== 'production') return undefined;

  const deadline = guardedReport(jobName, getDeadline);
  if (deadline == null) {
    guardedReport(jobName, () => {
      metrics.cronDeadlineMissing(jobName);
    });
    return undefined;
  }
  const deadlineMs = deadline.getTime();
  const budgetMs = deadlineMs - startMs;
  guardedReport(jobName, () => {
    metrics.cronDeadlineBudget(jobName, budgetMs);
  });
  if (budgetMs <= ALARM_LEAD_MS) return undefined;

  const timer = setTimeout(
    () => {
      guardedReport(jobName, () => {
        report(
          'cron-deadline',
          `Cron ${jobName} was still running ${ALARM_LEAD_MS / 1000} s before its time limit`,
          {},
        );
        keepAlive(() => Sentry.flush(ALARM_FLUSH_MS));
      });
    },
    Math.max(0, deadlineMs - ALARM_LEAD_MS - Date.now()),
  );
  timer.unref();
  return timer;
}

/**
 * Report a run whose handler threw, the same way under both wrappers.
 *
 * A `TransientDbError` (a Neon blip that outlasted `withDbRetry`'s retries;
 * `withDbRetry` is its only thrower, db.ts) is a warning plus a db_timeout
 * counter, with no exception capture: the same transient-vs-genuine policy
 * as `sendDbErrorResponse` on endpoints (transient-db-response.ts; stated in
 * request-scope.ts). A raw error the handler never wrapped in `withDbRetry`
 * is not classified here, exactly as on endpoints, and stays captured.
 *
 * The counter differs from the endpoints' `<label>.db_timeout`: it is ONE
 * metric, `cron.db_timeout`, with the job as an attribute, because the
 * Sentry metric alert on it ("Cron DB timeouts: 3+ in 1 hour") reads a
 * single total series and cannot sum a name per job. The endpoint counters
 * stay as they are and are not part of that alert.
 *
 * Either kind also files the run's cron_health event, a warning for the
 * timeout. That reverses sentry-noise-fixes-2026-11-13.md for crons only:
 * after the monitor trim nothing else would email about a failed run. The
 * event goes first, so a capture that throws can't cost the run its event.
 */
function reportThrownError(
  jobName: string,
  err: unknown,
  durationMs: number,
  health: RunHealth,
): void {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof TransientDbError) {
    health.report('cron-db-timeout', `Cron ${jobName} hit a database timeout`, {
      name,
      message,
    });
    logger.warn({ err, durationMs }, `${jobName} transient db timeout`);
    metrics.cronDbTimeout(jobName);
  } else {
    health.report('cron-exception', `Cron ${jobName} threw ${name}`, {
      name,
      message,
    });
    Sentry.captureException(err);
    logger.error({ err, durationMs }, `${jobName} error`);
  }
}

/**
 * Context handed to the cron logic. `today` and `apiKey` come from
 * `cronGuard()`; `startTimeMs` is captured at wrapper entry; `logger` is
 * the shared pino logger so call sites can rely on a single import.
 *
 * `req` is the raw VercelRequest. It is intentionally only populated
 * when the handler opts in via `passReq: true` so the default surface
 * stays narrow — most crons should derive everything from `today` /
 * `apiKey` and never read query params. Handlers that DO need it (e.g.
 * `?backfill=true`, `?date=YYYY-MM-DD`) opt in explicitly. The field is
 * typed always-optional rather than via a generic
 * `CronContext<P extends boolean>` because (1) the codebase's
 * `exactOptionalPropertyTypes` policy treats `foo?: T` as
 * "absent-or-undefined" coalesced and (2) a generic would propagate
 * through every handler signature, exported type, and test — high TS
 * churn for marginal type-safety gain. The pattern mirrors how
 * `apiKey` handles `requireApiKey: false` (always typed string,
 * empty when absent).
 */
export interface CronContext {
  /** ET-localized YYYY-MM-DD date string. */
  today: string;
  /** UW_API_KEY value (empty string when `requireApiKey: false`). */
  apiKey: string;
  /** Wall-clock start timestamp in ms (from `Date.now()` at wrap entry). */
  startTimeMs: number;
  /** Shared pino logger (re-exported so handlers don't need a separate import). */
  logger: typeof logger;
  /**
   * Raw VercelRequest. Populated only when `passReq: true` is set on
   * the wrapper options. Handlers that did not opt in will see
   * `undefined` here.
   */
  req?: VercelRequest;
}

/**
 * Result returned by the wrapped handler. Status maps directly to the
 * Axiom domain event so dashboards stay consistent across the fleet.
 *
 *   - 'success' — the cron did its job. Includes 'ok' callers historically
 *     used; we standardize on 'success' going forward.
 *   - 'partial' — some sub-units succeeded, others failed. Caller should
 *     populate `metadata.failureCount` etc. for downstream filtering.
 *   - 'skipped' — the cron deliberately did nothing (no work to do, no
 *     new data, etc.). Not an error condition.
 *   - 'error'   — caller-detected error path. Distinct from a thrown
 *     exception (which the wrapper itself reports as `status: 'error'`
 *     with the captured exception attached).
 */
export type CronStatus = 'success' | 'partial' | 'error' | 'skipped';

/**
 * Three-way status demotion shared by crons that fan out into N
 * independent legs and need to collapse "how many failed" into a single
 * `CronStatus`. Single source of truth for the rule that was previously
 * hand-copied across handlers (fetch-greek-flow-etf,
 * fetch-gex-strike-expiry-etfs, …):
 *
 *   - `total === 0`     → 'success' — there was no real work to do, so an
 *      empty run is not a failure (a quiet window, all-skipped legs, etc.).
 *   - `failed >= total` → 'error'   — every leg that was attempted failed.
 *      `>=` rather than `===` guards against a caller mis-counting and
 *      passing `failed > total`; we still treat "everything (or more)
 *      failed" as a hard error rather than silently downgrading.
 *   - `failed > 0`      → 'partial' — some legs landed, some failed.
 *   - otherwise         → 'success' — every attempted leg succeeded.
 *
 * `total` must be the count of legs that actually had work (no-op /
 * empty-input legs should be excluded from BOTH `failed` and `total` by
 * the caller) so a run with nothing to do reports 'success', not 'error'.
 */
export function deriveCronStatus(failed: number, total: number): CronStatus {
  if (total === 0) return 'success';
  if (failed >= total) return 'error';
  if (failed > 0) return 'partial';
  return 'success';
}

export interface CronResult {
  /** Outcome bucket sent to Axiom and the response body. */
  status: CronStatus;
  /** Optional row count for upsert-style crons. */
  rows?: number;
  /** Optional human-readable reason (e.g. "no new trades"). */
  message?: string;
  /** Optional structured metadata; merged into the Axiom payload. */
  metadata?: Record<string, unknown>;
}

/**
 * Options forwarded to the underlying `cronGuard()` call.
 *
 * Intentionally narrow — handlers that need finer-grained control (like
 * `fetch-market-internals` setting `requireApiKey: false`) can pass it
 * through here without re-implementing the guard.
 */
export interface WithCronInstrumentationOptions {
  /** Skip the isMarketHours() check. Default: gate enabled. */
  marketHours?: boolean;
  /** Custom time-window predicate. Overrides marketHours when provided. */
  timeCheck?: () => boolean;
  /** Require `UW_API_KEY`. Default: true. */
  requireApiKey?: boolean;

  /**
   * Custom error response payload. When present, called on the error path
   * to produce the JSON body sent to the client (status 500 default,
   * unless errorStatus is also provided). The default behavior emits
   * `{ job, error: 'Internal error' }` — pass this when the cron's
   * existing test contract pins a specific error key (e.g. fetch-flow's
   * `{ error: 'All sources failed' }`).
   *
   * Caller can include or exclude `job` themselves. If the callable
   * returns `{}` (empty object), the legacy default body is sent. The
   * `error` message is always included in the Axiom metadata regardless
   * of what this returns, so observability is preserved.
   */
  errorPayload?: (err: unknown, ctx: CronContext) => Record<string, unknown>;

  /**
   * Custom error response status code. Default 500. Pass this when the
   * cron returns 502 for upstream-API failure (e.g. fetch-darkpool when
   * UW is down, fetch-outcomes when the source feed is unreachable).
   */
  errorStatus?: (err: unknown) => number;

  /**
   * Expose the raw VercelRequest on `CronContext.req`. Default: false.
   *
   * Opt-in escape hatch for the small number of handlers that need to
   * read query params or headers from inside their business logic
   * (e.g. `?backfill=true`, `?date=YYYY-MM-DD`). CronContext
   * intentionally hides `req` so handlers don't accidentally couple to
   * the Vercel request shape — passing `passReq: true` is the
   * documented way to break that invariant when the alternative would
   * be a module-scoped `currentReq` ref + dispatcher (which works
   * today only because JS is single-threaded; any future `await`
   * before the read silently breaks it).
   *
   * Prefer `dynamicTimeCheck` for time-gate decisions — `passReq` is
   * for crons whose date-list selection also depends on the request.
   */
  passReq?: boolean;

  /**
   * Dynamic time-gate that reads the request. Default behavior: the
   * static `timeCheck` option from cronGuard is used. When
   * `dynamicTimeCheck` is provided, the wrapper passes `req` to the
   * predicate so handlers can read query params (e.g. `?force=true` to
   * bypass a market-hours gate, `?backfill=true` to enable a historical
   * mode).
   *
   * Returns true → run the handler.
   * Returns false → skip with status 200 + `{ skipped: true, reason }`.
   *
   * Note: this composes WITH cronGuard's static timeCheck. cronGuard
   * runs first; if it allows the run, then `dynamicTimeCheck` is
   * evaluated. If `dynamicTimeCheck` returns `{ run: false }`, the
   * wrapper sends the skipped response and reports `status: 'skipped'`
   * to Axiom with the supplied `reason`.
   */
  dynamicTimeCheck?: (req: VercelRequest) => { run: boolean; reason: string };
}

/**
 * Wrap a cron handler so the calling site only writes its job-specific
 * logic, returning a `CronResult`. The wrapper handles:
 *
 *   1. `cronGuard(req, res)` — auth + time window + API key. Returns the
 *      standard non-running response automatically when the guard fails.
 *   2. Sentry tag scoping (`cron.job` set once for any captured exceptions).
 *   3. Try/catch around the handler:
 *        - success path: `reportCronRun(name, { status, rows?, message?, durationMs, ...metadata })`
 *          and a 200 JSON response with the same fields.
 *        - exception path: `Sentry.captureException(err)`, an error log
 *          with the duration, `reportCronRun` with `status: 'error'`,
 *          and a 500 JSON response. A `TransientDbError` (a Neon blip
 *          that outlasted `withDbRetry`) logs a warning and counts
 *          `cron.db_timeout` (attribute `job`) instead of capturing; the
 *          check-in, the report and the response are the same.
 *   4. Duration tracking (closes the loop on observability for every job).
 *   5. One `cron_health` event per failed run, monitored job or not: a
 *      thrown error, a returned `status: 'error'`, a `cronGuard` rejection
 *      at 500 or above, or a run still going ALARM_LEAD_MS before its
 *      deadline (`startRunHealth`). None changes the response, the status
 *      or the Axiom report. Every authenticated exit ends with one flush.
 */
export function withCronInstrumentation(
  jobName: string,
  handler: (ctx: CronContext) => Promise<CronResult>,
  opts: WithCronInstrumentationOptions = {},
): (req: VercelRequest, res: VercelResponse) => Promise<void> {
  return async function instrumentedCron(
    req: VercelRequest,
    res: VercelResponse,
  ): Promise<void> {
    // Forward only cronGuard's recognized options — narrows the public
    // option surface and keeps wrapper-only options (errorPayload,
    // errorStatus, dynamicTimeCheck) out of the guard call. Build the
    // forwarded object incrementally so undefined keys don't show up in
    // call assertions.
    //
    // `deferSkipResponse: true` makes cronGuard hand the skip back
    // unwritten, so the skip check-in lands BEFORE the response (see
    // keepAlive for why the order matters on Vercel).
    const guardOpts: {
      marketHours?: boolean;
      timeCheck?: () => boolean;
      requireApiKey?: boolean;
      deferSkipResponse: true;
    } = { deferSkipResponse: true };
    if (opts.marketHours !== undefined)
      guardOpts.marketHours = opts.marketHours;
    if (opts.timeCheck !== undefined) guardOpts.timeCheck = opts.timeCheck;
    if (opts.requireApiKey !== undefined)
      guardOpts.requireApiKey = opts.requireApiKey;
    const guard = cronGuard(req, res, guardOpts);
    // Real auth/config failures (4xx/5xx): cronGuard already responded.
    // NO check-in, so the missed-checkin signal still alerts on genuine
    // outages. A config failure (>= 500; today an unset UW_API_KEY) files
    // its cron_health event, since no run started that could. A 405, a 401
    // and an out-of-window skip all answer below 500 and stay silent, so
    // unauthenticated traffic files nothing.
    if (!guard) {
      if (res.statusCode >= 500) {
        fileCronHealth(
          jobName,
          'cron-guard-failed',
          `Cron ${jobName} could not start: responded ${res.statusCode}`,
          { status: res.statusCode },
        );
        flushSentry();
      }
      return;
    }

    // From here the run is authenticated. Every exit, skips included,
    // clears the deadline alarm and ends with one flush, which carries the
    // run's budget metric and any capture: buffered metrics are otherwise
    // lost when the instance freezes.
    const startTimeMs = Date.now();
    const health = startRunHealth(jobName, startTimeMs);
    try {
      if ('respond' in guard) {
        // Intentional skip (e.g. outside market hours) → satisfy the tick
        // in Sentry first, then write the skip response.
        await sendIntentionalSkipCheckin(jobName);
        guard.respond();
        return;
      }

      Sentry.setTag('cron.job', jobName);

      const ctx: CronContext = {
        today: guard.today,
        apiKey: guard.apiKey,
        startTimeMs,
        logger,
        ...(opts.passReq ? { req } : {}),
      };

      // Composed with cronGuard's static gate. cronGuard runs first; only
      // if it allows the run do we evaluate the request-aware predicate.
      if (opts.dynamicTimeCheck) {
        const dyn = opts.dynamicTimeCheck(req);
        if (!dyn.run) {
          // Same intentional skip as cronGuard's, so the same tick-satisfying
          // check-in, delivered before the response. Without it the
          // off-regime slot of a dual-slot DST schedule (build-features,
          // fetch-economic-calendar, fetch-outcomes) never checked in at all.
          await sendIntentionalSkipCheckin(jobName);
          const durationMs = Date.now() - startTimeMs;
          try {
            await reportCronRun(jobName, {
              status: 'skipped',
              message: dyn.reason,
              durationMs,
            });
          } catch {
            /* swallowed: observability path must never crash the response */
          }
          res.status(200).json({
            job: jobName,
            status: 'skipped',
            message: dyn.reason,
            skipped: true,
            reason: dyn.reason,
            durationMs,
          });
          return;
        }
      }

      // Sentry Cron Monitor via the direct HTTP bypass. We used to wrap
      // the handler in `Sentry.withMonitor()` which calls `captureCheckIn`
      // twice fire-and-forget — that path lost ~30% of completion
      // check-ins on Vercel Fluid Compute because the SDK queue didn't
      // drain before the function exited (commits 449fa949 + e6db3d3d
      // tried `await flush` then `waitUntil(flush)`, both partial). Now
      // we POST to Sentry's Crons ingest endpoint directly and `await`
      // the response — deterministic, no queue, no flush race.
      //
      // Side effect of dropping `Sentry.withMonitor()`: we no longer get
      // the `withIsolationScope` wrap around the handler. Each cron runs
      // in a fresh Vercel Function invocation, so the scope is already
      // isolated at the runtime level — losing the SDK-level wrap is a
      // no-op for breadcrumbs/tags in this codebase.
      //
      // Jobs without a SCHEDULE_MAP entry run with no check-ins: the
      // handler still runs, reportCronRun still emits Axiom events and a
      // failed run still files its cron_health event, but Sentry has no
      // missed-checkin signal for the job. That fail-open is deliberate: a
      // missing entry must never break a cron. The gap is caught at test
      // time instead: cron-schedules.test.ts checks each SCHEDULE_MAP entry
      // against vercel.json, and fails when a vercel.json cron has neither
      // an entry nor a written exemption (UNMONITORED_CRONS). See
      // docs/superpowers/specs/sentry-monitoring-2026-05-07.md and
      // docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md.
      const monitorConfig = SCHEDULE_MAP[jobName];

      const checkInId = monitorConfig
        ? await sentryCheckInDirect({
            monitorSlug: jobName,
            status: 'in_progress',
            monitorConfig,
          })
        : null;
      // A check-in id takes exactly one terminal status. Once the ok/error
      // completion has gone out, a later throw (reportCronRun, res.json) must
      // not send a second terminal check-in for the same id.
      let terminalCheckInSent = false;

      try {
        const result = await handler(ctx);
        const durationMs = Date.now() - startTimeMs;

        // A returned 'error' is a failure for every job, monitored or not.
        // 'partial' and 'skipped' are not failures and file nothing.
        if (result.status === 'error') {
          health.report(
            'cron-status-error',
            `Cron ${jobName} returned status error`,
            { message: result.message, metadata: result.metadata },
          );
        }

        if (monitorConfig && checkInId) {
          // A caller-returned `status:'error'` is a genuine failure the
          // handler chose not to throw on (e.g. detect-silent-boom's
          // genuine-macro-error contract: land the alerts, but page). Map it
          // to an 'error' check-in so the Sentry cron monitor goes red.
          // 'partial'/'success'/'skipped' stay 'ok' — Sentry Crons has no
          // 'degraded' state, and those are not failures. Awaited BEFORE
          // res.json on purpose — see keepAlive for the ordering rule.
          await sentryCheckInDirect({
            monitorSlug: jobName,
            status: result.status === 'error' ? 'error' : 'ok',
            checkInId,
            duration: durationMs / 1000,
          });
          terminalCheckInSent = true;
        }

        await reportCronRun(jobName, {
          status: result.status,
          ...(result.rows != null ? { rows: result.rows } : {}),
          ...(result.message != null ? { message: result.message } : {}),
          ...(result.metadata ?? {}),
          durationMs,
        });

        res.status(200).json({
          job: jobName,
          status: result.status,
          ...(result.rows != null ? { rows: result.rows } : {}),
          ...(result.message != null ? { message: result.message } : {}),
          ...(result.metadata ?? {}),
          durationMs,
        });
      } catch (err) {
        const durationMs = Date.now() - startTimeMs;

        if (monitorConfig && checkInId && !terminalCheckInSent) {
          await sentryCheckInDirect({
            monitorSlug: jobName,
            status: 'error',
            checkInId,
            duration: durationMs / 1000,
          });
        }

        // A TransientDbError skips only the exception capture (see
        // reportThrownError): the check-in above, the Axiom report and the
        // response below still say the run failed, because it did.
        reportThrownError(jobName, err, durationMs, health);

        // reportCronRun never throws — it swallows errors internally — but
        // we still wrap defensively so a downstream rewrite can't break the
        // 500 response path.
        //
        // `message` is the top-level Axiom column. `error` is not a column, so
        // it routes into `meta`, duplicating `message` for consumers that
        // parse `meta` for it.
        const errorMessage = err instanceof Error ? err.message : String(err);
        try {
          await reportCronRun(jobName, {
            status: 'error',
            message: errorMessage,
            error: errorMessage,
            durationMs,
          });
        } catch {
          /* swallowed: observability path must never crash the response */
        }

        const status = opts.errorStatus ? opts.errorStatus(err) : 500;
        const customBody = opts.errorPayload
          ? opts.errorPayload(err, ctx)
          : null;
        // Empty-object return is treated as "no override" so callers can
        // gate the override on err.kind without falling out of the API.
        const body =
          customBody && Object.keys(customBody).length > 0
            ? customBody
            : { job: jobName, error: 'Internal error' };
        res.status(status).json(body);
      }
    } finally {
      health.clearAlarm();
      flushSentry();
    }
  };
}

/**
 * Lighter-weight cron monitor wrap for handlers that can't adopt the
 * full `withCronInstrumentation` (paginated handlers, NDJSON streamers,
 * non-standard return shapes — see Phase 3 of the spec).
 *
 * Behaviour:
 *   1. If the request does not carry the CRON_SECRET bearer
 *      (`isCronAuthenticated`), run the handler unchanged with no
 *      observability at all, whether or not the job has a SCHEDULE_MAP
 *      entry. Everything below is for authenticated runs.
 *   2. For a job with a SCHEDULE_MAP entry, send the `in_progress`
 *      check-in BEFORE the handler so missed-checkin detection fires when
 *      the function never executes. A job with no entry gets no check-ins,
 *      and everything else below.
 *   3. After the handler completes, look at `res.statusCode` to decide
 *      `ok` vs `error`. This is the deliberate trade-off: handlers that
 *      catch their own errors and respond 500 still get an `error`
 *      check-in even though no exception bubbled to the wrapper. A
 *      response at 400 or above also files a `cron-status-error` event.
 *      The handler has usually already responded by then, so the
 *      completion check-in and the SDK flush are covered by a `waitUntil`
 *      placeholder registered before the handler runs (see `keepAlive`).
 *   4. If the handler throws (rare — most handlers catch internally),
 *      report it as `withCronInstrumentation` does (`reportThrownError`),
 *      AWAIT the `error` check-in, then re-throw. The throw will surface
 *      to Vercel runtime as an unhandled rejection unless the handler does
 *      its own outer try/catch, which is consistent with the existing
 *      handler contract.
 *   5. The deadline alarm (`startRunHealth`) covers the run, and a failed
 *      run files one `cron_health` event.
 *
 * This wrapper does NOT touch reportCronRun, the response shape, the
 * cronGuard call, or any other handler-internal concerns. It is purely
 * additive observability: its reporting can't throw into the handler's
 * path (`guardedReport`).
 *
 * Specs: docs/superpowers/specs/sentry-monitoring-2026-05-07.md and
 * docs/superpowers/specs/2026-12-12-cron-monitor-trim.md (Phase 1b).
 */
export function withCronCheckin(
  jobName: string,
  // Permissive return type: handlers commonly `return res.status(N).json(...)`
  // which yields VercelResponse; we don't read the value, so accept any.
  inner: (req: VercelRequest, res: VercelResponse) => Promise<unknown>,
): (req: VercelRequest, res: VercelResponse) => Promise<void> {
  return async function checkedCron(
    req: VercelRequest,
    res: VercelResponse,
  ): Promise<void> {
    // Unauthenticated requests get nothing at all, so this check comes
    // before the SCHEDULE_MAP lookup. Bot scans and misrouted traffic that
    // hit `/api/cron/<job>` without a valid Bearer get a clean 401 from
    // cronGuard inside `inner()`, but without this gate the wrapper would
    // still register `in_progress` then `error` (because res.statusCode
    // >= 400) and file a cron_health event, from non-cron traffic. Real
    // Vercel cron invocations always carry the matching Bearer header so
    // they pass straight through.
    if (!isCronAuthenticated(req)) {
      await inner(req, res);
      return;
    }

    // Check-ins need a SCHEDULE_MAP entry (a new cron not yet in it runs
    // without them); the cron_health events, the alarm and the flush
    // don't.
    const config = SCHEDULE_MAP[jobName];
    const startMs = Date.now();
    const checkInId = config
      ? await sentryCheckInDirect({
          monitorSlug: jobName,
          status: 'in_progress',
          monitorConfig: config,
        })
      : null;

    // inner() owns the response and has normally already written it
    // (cronGuard's skip 200 included) by the time it settles, so awaiting
    // the completion check-in or the SDK flush afterwards races the
    // instance freeze. And neither can go out before inner() responds
    // without deferring res.end inside arbitrary handlers, which deadlocks
    // one that awaits its own end() callback. So hold the instance open
    // with a waitUntil placeholder registered BEFORE inner() runs, settled
    // only once the completion POST (mapped jobs) and the flush have both
    // landed. Registering up front means nothing depends on when the
    // runtime notices the response, or on inner() responding last. The
    // hold ends at most 5 s (the POST's abort) after inner() settles; an
    // inner() that never settles holds the instance until the function's
    // maxDuration, exactly as it would without us.
    let releaseInstance!: () => void;
    keepAlive(
      () =>
        new Promise<void>((resolve) => {
          releaseInstance = resolve;
        }),
    );
    const health = startRunHealth(jobName, startMs);

    // Sends the completion check-in and starts the flush that carries the
    // run's captures and metrics, then releases the hold once both have
    // settled. Returns the check-in alone, and it never rejects
    // (sentryCheckInDirect swallows, and a rejection is dropped anyway), so
    // the placeholder can never pin the instance.
    const finish = (status: 'ok' | 'error'): Promise<void> => {
      const completion = checkInId
        ? sentryCheckInDirect({
            monitorSlug: jobName,
            status,
            checkInId,
            duration: (Date.now() - startMs) / 1000,
          }).then(
            () => undefined,
            () => undefined,
          )
        : Promise.resolve();
      const flushed =
        typeof Sentry.flush === 'function'
          ? guardedReport(jobName, () => Sentry.flush(2000))
          : undefined;
      Promise.allSettled([completion, flushed]).then(() => {
        releaseInstance();
      });
      return completion;
    };

    try {
      await inner(req, res);
    } catch (err) {
      // Reported as withCronInstrumentation reports a throw. Guarded as a
      // whole: a throwing capture must not replace `err`, or skip the
      // check-in and the release below.
      guardedReport(jobName, () => {
        reportThrownError(jobName, err, Date.now() - startMs, health);
      });
      // A throwing inner() has usually NOT responded: Vercel answers 500
      // only after this promise rejects. Awaiting here lands the error
      // check-in before that response, deterministically; the hold above
      // still covers an inner() that responded and then threw.
      await finish('error');
      throw err;
    } finally {
      health.clearAlarm();
    }

    const status = res.statusCode;
    if (status >= 400) {
      health.report(
        'cron-status-error',
        `Cron ${jobName} responded ${status}`,
        {
          status,
        },
      );
    }
    // inner() has responded; the hold keeps the instance alive for this.
    finish(status >= 400 ? 'error' : 'ok');
  };
}
