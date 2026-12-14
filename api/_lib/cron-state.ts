/**
 * Per-run state for the cron wrappers, kept in Upstash: a heartbeat, a "still
 * running" marker and a failure streak per job. The cron watchdog reads the
 * first two (1d); the wrappers read the streak back through the number
 * `endCronRun` and `countCronFailure` return, and use it to decide which
 * failure opens an incident.
 *
 * Keys, all `HEARTBEAT_TTL_S` long-lived, so a retired job's keys age out and
 * a live job's never expire between two normal runs:
 *   - `cron:hb:<job>`       the last time Vercel invoked the job;
 *   - `cron:running:<job>`  when the earliest run since a run of this job
 *                           last ended began (the marker, below);
 *   - `cron:streak:<job>`   failed runs in a row.
 * Values are epoch milliseconds as decimal strings (the two timestamps) and a
 * count. Upstash parses a numeric string back to a number on `GET`.
 *
 * The marker. Each run's start sets it with `NX`, and each run's end deletes
 * it, whichever run set it. So it holds the start of the earliest run since
 * a run of this job last ended, which is not always an unfinished run: a run
 * still going when an overlapping run ends is no longer marked. Its life
 * (R6):
 *   - renew: never. A start that finds a marker leaves its value and TTL;
 *   - fail: a run that dies leaves the marker in place. The watchdog (1d)
 *     reports it once it is 15 minutes old, unless another run of the job
 *     ends first and deletes it;
 *   - expire: after `HEARTBEAT_TTL_S`, so a retired job's marker ages out.
 * The `DEL` is unfenced on purpose: the spec accepts a dead run that a later
 * run's end clears as not caught (Phase 1d item 3.5, "Not caught"), and its
 * open question 5 takes up, for 1d, which run a marker belongs to when runs
 * overlap and the deadline alarm has already reported one.
 *
 * Everything runs on `limiterRedis`, the fail-fast client (one fetch, 1.5 s),
 * and only when `VERCEL_ENV` is `production`, like the check-ins: on Upstash's
 * defaults a stalled Upstash would hold every cron instance open for about a
 * minute. No function here rejects or throws: a state write that gives up logs
 * a warning, counts `cron.state_failed` and flushes, inside the promise it
 * returns, so a caller that hands that promise to `waitUntil` doesn't lose the
 * count with the instance. The one exception is `countCronFailure`, which
 * leaves the flush to its caller, the deadline alarm, so that the alarm's
 * work fits its lead. Outside production nothing is sent and the
 * functions answer as if the write had failed quietly: `undefined`, or `null`
 * for a streak, which the caller treats as unknown (the loud side).
 *
 * Retries: a write that is safe to repeat (`SET`, `DEL`) gets `STATE_ATTEMPTS`
 * attempts, `STATE_RETRY_MS` apart, so one lost write on a daily job's only
 * run is not read as "did not run". `INCR` is not safe to repeat (a retry
 * after a lost reply would count one run twice), so it gets one attempt.
 *
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c
 * item 3. The watchdog's read and dedup helpers join this module in 1d.
 */

import logger from './logger.js';
import { limiterRedis } from './redis.js';
import { Sentry, metrics } from './sentry.js';

/** Twice the longest gap between ticks (the weekly jobs) plus a day. */
const HEARTBEAT_TTL_S = 15 * 86_400;

/** Attempts for a write that is safe to repeat. */
const STATE_ATTEMPTS = 3;

/** The wait between one attempt and the next. */
const STATE_RETRY_MS = 250;

/** The flush after a lost write, the same 2 s as the wrappers' own. */
const STATE_FLUSH_MS = 2_000;

/** Which write gave up: the `op` attribute of `cron.state_failed`. */
type StateOp = 'start' | 'end-ok' | 'end-failed' | 'end-counted' | 'count';

const heartbeatKey = (job: string) => `cron:hb:${job}`;
const runningKey = (job: string) => `cron:running:${job}`;
const streakKey = (job: string) => `cron:streak:${job}`;

function inProduction(): boolean {
  return process.env.VERCEL_ENV === 'production';
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type Attempted<T> = { ok: true; value: T } | { ok: false; err: unknown };

/**
 * Run `send` up to `attempts` times, `STATE_RETRY_MS` apart, and report how it
 * ended: its value from the first attempt that resolves, or the last error.
 * `send` may throw before it returns a promise; that counts as a failed
 * attempt. It never rejects.
 */
async function tryUpTo<T>(
  attempts: number,
  send: () => Promise<T>,
): Promise<Attempted<T>> {
  let err: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await pause(STATE_RETRY_MS);
    try {
      return { ok: true, value: await send() };
    } catch (caught) {
      err = caught;
    }
  }
  return { ok: false, err };
}

/** Run one piece of failure reporting so that nothing it throws escapes. */
async function quietly(report: () => unknown): Promise<void> {
  try {
    await report();
  } catch {
    /* swallowed: reporting a lost write must not make the caller throw */
  }
}

/**
 * Note a write that gave up: a warning and the `cron.state_failed` count, each
 * guarded on its own, so a failing one does not skip the next. Nothing is
 * flushed: the caller must flush, or the count can be lost with the instance.
 */
async function noteStateFailure(
  job: string,
  op: StateOp,
  err: unknown,
): Promise<void> {
  await quietly(() => logger.warn({ err, job, op }, 'cron state write failed'));
  await quietly(() => metrics.cronStateFailed(job, op));
}

/**
 * Report a write that gave up: `noteStateFailure`, then a flush, so the count
 * leaves the instance before it is frozen. The flush is guarded too.
 */
async function reportStateFailure(
  job: string,
  op: StateOp,
  err: unknown,
): Promise<void> {
  await noteStateFailure(job, op, err);
  await quietly(() => Sentry.flush(STATE_FLUSH_MS));
}

/**
 * The streak an `INCR` replied with. It throws on anything else, so a reply
 * that is not a count fails the attempt instead of passing for a streak.
 */
function streakFrom(reply: unknown): number {
  if (typeof reply === 'number' && Number.isInteger(reply) && reply >= 1) {
    return reply;
  }
  throw new TypeError(
    `INCR did not reply with a count (got ${reply === null ? 'null' : typeof reply})`,
  );
}

/** `DEL` each key, one command each, in one pipeline. */
async function deleteKeys(keys: readonly string[]): Promise<void> {
  const pipeline = limiterRedis.pipeline();
  for (const key of keys) pipeline.del(key);
  await pipeline.exec();
}

/**
 * Record that Vercel invoked `job` and its module loaded: refresh the
 * heartbeat and set the "still running" marker if there is none. `NX` keeps
 * the earliest start since a run of the job last ended (the module doc gives
 * the marker's meaning and life), so if every run of a job dies, the marker
 * keeps the first one's time. Both writes carry one `Date.now()`, read once, so
 * a retry sends the same value. Resolves `undefined`, whatever happens.
 */
export async function startCronRun(job: string): Promise<void> {
  if (!inProduction()) return;

  const now = String(Date.now());
  const sent = await tryUpTo(STATE_ATTEMPTS, async () => {
    await limiterRedis
      .pipeline()
      .set(heartbeatKey(job), now, { ex: HEARTBEAT_TTL_S })
      .set(runningKey(job), now, { ex: HEARTBEAT_TTL_S, nx: true })
      .exec();
  });
  if (!sent.ok) await reportStateFailure(job, 'start', sent.err);
}

/**
 * Close a run's state. `outcome` says how it ended:
 *   - `'ok'`: `DEL` the marker and the streak, so the next failure starts a
 *     new streak. Resolves `null`.
 *   - `'counted'`: `DEL` the marker only. The deadline alarm already counted
 *     this run as a failure (`countCronFailure`), so the run's own end must
 *     not count it again and must not reset that count either. Resolves `null`.
 *   - `'failed'`: `DEL` the marker, `INCR` the streak and `EXPIRE` it, in one
 *     pipeline and one attempt, and resolve the new streak. `INCR` is never
 *     retried. If that attempt errors it resolves `null`, an unknown streak,
 *     and retries the marker's `DEL` on its own (up to `STATE_ATTEMPTS - 1`
 *     more times, since a marker left behind becomes a false "never finished"
 *     and `DEL` is safe to repeat).
 *
 * `'ok'` and `'counted'` retry up to `STATE_ATTEMPTS` times; `'failed'` makes
 * one attempt, then retries only its `DEL`. Always resolves; outside
 * production, with `null`.
 */
export async function endCronRun(
  job: string,
  outcome: 'ok' | 'failed' | 'counted',
): Promise<number | null> {
  if (!inProduction()) return null;
  if (outcome === 'failed') return endFailedRun(job);

  const op: StateOp = outcome === 'ok' ? 'end-ok' : 'end-counted';
  const keys =
    outcome === 'ok' ? [runningKey(job), streakKey(job)] : [runningKey(job)];
  const sent = await tryUpTo(STATE_ATTEMPTS, () => deleteKeys(keys));
  if (!sent.ok) await reportStateFailure(job, op, sent.err);
  return null;
}

async function endFailedRun(job: string): Promise<number | null> {
  const sent = await tryUpTo(1, async () => {
    const [, streak] = await limiterRedis
      .pipeline()
      .del(runningKey(job))
      .incr(streakKey(job))
      .expire(streakKey(job), HEARTBEAT_TTL_S)
      .exec();
    return streakFrom(streak);
  });
  if (sent.ok) return sent.value;

  // The attempt may have reached Redis or not. Either way the marker must not
  // outlive the run, and the DEL alone is safe to repeat. The INCR is not.
  await pause(STATE_RETRY_MS);
  await tryUpTo(STATE_ATTEMPTS - 1, () => deleteKeys([runningKey(job)]));
  await reportStateFailure(job, 'end-failed', sent.err);
  return null;
}

/**
 * Count a failed run for the deadline alarm: `INCR` the streak and `EXPIRE`
 * it, one attempt, and resolve the new streak, or `null` if the attempt
 * errors. It leaves the marker alone: the run may still finish, and its own
 * end (`endCronRun(job, 'counted')`) clears it. Always resolves; outside
 * production, with `null`.
 *
 * A failed attempt is logged and counted, but not flushed here: its one
 * caller, the deadline alarm, flushes straight after inside the same
 * `waitUntil` promise, and that flush carries the count. A flush here would
 * add 2 s and push the alarm's work past its 5 s lead (`ALARM_LEAD_MS` in
 * cron-instrumentation.ts). A new caller must flush the same way.
 */
export async function countCronFailure(job: string): Promise<number | null> {
  if (!inProduction()) return null;

  const sent = await tryUpTo(1, async () => {
    const [streak] = await limiterRedis
      .pipeline()
      .incr(streakKey(job))
      .expire(streakKey(job), HEARTBEAT_TTL_S)
      .exec();
    return streakFrom(streak);
  });
  if (sent.ok) return sent.value;

  await noteStateFailure(job, 'count', sent.err);
  return null;
}
