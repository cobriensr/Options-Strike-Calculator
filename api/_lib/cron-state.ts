/**
 * Per-run state for the cron wrappers, kept in Upstash: a short history of
 * each job's start times, a "still running" marker and a failure streak per
 * job, and one key for each run the deadline alarm has counted. The cron
 * watchdog reads the history and the marker (1d), through the helpers at the
 * end of this module, which also keep the watchdog's own keys; the wrappers
 * read the streak back through the number `endCronRun` and `countCronFailure`
 * return, and use it to decide which failure opens an incident. A job that
 * reports on parts of its own run (a ticker, say) also keeps one failure
 * streak per part and trading day, through `endCronPart`.
 *
 * Keys, all `HEARTBEAT_TTL_S` long-lived, so a retired job's keys age out and
 * a live job's never expire between two normal runs, except the part streak,
 * which lives `PART_STREAK_TTL_S` (the part streak, below):
 *   - `cron:runs:<job>`     the start times of the job's last `RUNS_KEPT`
 *                           runs, a list, newest first (the history, below);
 *   - `cron:running:<job>`  when the earliest run since a run of this job
 *                           last ended began (the marker, below);
 *   - `cron:streak:<job>`   failed runs in a row;
 *   - `cron:alarmed:<job>:<start ms>`
 *                           set when the deadline alarm counted the run that
 *                           began at `<start ms>` (the alarm key, below);
 *   - `cron:part-streak:<job>:<part>:<day>`
 *                           failed runs in a row of one part of the job, on
 *                           one trading day (the part streak, below).
 * Values are epoch milliseconds as decimal strings (the history and the
 * marker), a count (the streaks) and `1` (the alarm key). Upstash parses a
 * numeric string back to a number when it reads one.
 *
 * One start time names a run. The wrapper reads `Date.now()` once, when the
 * run starts, and hands that `startedAtMs` to `startCronRun` (the history's
 * entry and the marker's value) and, if the alarm fires, to `countCronFailure`
 * (the alarm key's name), so the three agree on which run they mean.
 *
 * The history. Each run's start pushes its `startedAtMs` onto the list
 * (`LPUSH`), trims the list to `RUNS_KEPT` (`LTRIM`) and sets its TTL again
 * (`EXPIRE`), in one pipeline with the marker's `SET`. A start write that is
 * retried after its first attempt landed pushes the same value twice, and
 * starts that overlap or are retried can land out of order, so the list is
 * not a clean sequence: the watchdog sorts it and reads a repeated value as
 * one start. It replaces 1c's `cron:hb:<job>`, which nothing read; those keys
 * age out. Its life (R6):
 *   - renew: every start pushes, trims and sets the TTL again;
 *   - fail: a start that gives up leaves no entry, which the watchdog reads
 *     as a run that did not start: the loud side, and `cron.state_failed`
 *     names the cause;
 *   - expire: after `HEARTBEAT_TTL_S` with no start, so a retired job's list
 *     ages out.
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
 * run's end clears as not caught (Phase 1d item 3.5, "Not caught"). A run the
 * alarm already reported is told apart by its alarm key, not by the `DEL`.
 *
 * The alarm key. The deadline alarm counts a run that is about to be killed
 * and files its event, and the run leaves its marker behind. The count also
 * sets `cron:alarmed:<job>:<start ms>`, named by that run's own start, so the
 * watchdog can see that a stale marker holding that start is a run the alarm
 * already reported, and not report it a second time. It is one key per run,
 * not one per job: the marker holds the earliest start since a run last
 * ended, so a later run's alarm must not overwrite what an earlier run's said.
 * Its life (R6):
 *   - renew: never. A repeat of the same run's count sets the same key again;
 *   - fail: if the count's pipeline fails there is no key, and the watchdog
 *     reports the run too, after the alarm did: the loud side, and
 *     `cron.state_failed` names the cause;
 *   - expire: after `HEARTBEAT_TTL_S`. It is set when the alarm fires, 5 s
 *     before the run's deadline, which is well after the start write landed
 *     (that write gives up within about 5 s). Only for that reason does it
 *     outlive the marker it matches, which expires `HEARTBEAT_TTL_S` after
 *     that start. A key left by a run that then finished ends with its TTL,
 *     and no later marker can match it.
 *
 * The part streak. A run can succeed as a whole while one part of it fails
 * (`fetch-strike-iv` with 2 of 17 tickers down is `partial`, and the wrapper
 * files nothing for that), so a job that wants to hear about a part counts the
 * part's failed runs itself, through `endCronPart(job, part, day, outcome)`. The
 * `day` is the run's trading date, `YYYY-MM-DD`, and is part of the key: a
 * streak that ran across days would reach its threshold once in an outage that
 * lasts several days, and a streak of 2 left at Friday's close would turn
 * Monday's first failure into an alert. Each trading day starts its own streak
 * at 0. Its life (R6):
 *   - renew: every failed run `INCR`s the key and sets its TTL again, in one
 *     pipeline. A new trading day starts a new key. A good run `DEL`s the key,
 *     so the next failure starts the day's streak again;
 *   - fail: a failed `INCR` (one attempt, never repeated) gives an unknown
 *     streak, which the caller treats as the loud side and alerts on. A failed
 *     `DEL` (`STATE_ATTEMPTS` attempts) leaves the day's streak in place:
 *     below the caller's threshold the next failure alerts early, at or above
 *     it later failures that day climb past it and stay quiet, because that
 *     day's alert has already gone out;
 *   - expire: `PART_STREAK_TTL_S` after the day's last failure. The next
 *     trading day's key has another name, so the TTL only sweeps up: a key
 *     written at 16:05 ET lives to 16:05 ET two days later, and nothing reads
 *     it after its own day.
 *
 * The watchdog's keys (1d). `cron-watchdog` keeps four more, all written by
 * its one write pipeline:
 *   - `cron:sched:<job>`        `{ crontabs, since }`: the job's crontabs and
 *                               the first tick the watchdog holds it to;
 *   - `cron:watchdog:jobs`      the list of jobs the last run checked;
 *   - `cron:missed:<job>:<a>`   a miss the watchdog reported, named by the
 *                               start just before its gap `<a>` (ms), or by
 *                               the literal `none` for an empty history;
 *   - `cron:unfinished:<job>:<m>`  an unfinished run it reported, named by the
 *                               marker's value `<m>` (ms).
 * The first two have no TTL: an expired entry would make a job look new, and
 * a retired job leaves one small key behind, which is accepted. They are
 * rewritten whenever the watchdog sees a change (the entry) or every run (the
 * list). The last two are incident keys, `SET key 1 NX EX HEARTBEAT_TTL_S`,
 * and only the run whose `NX` wins reports the incident. Their life (R6):
 *   - renew: never. An incident reported again later has a new name, because
 *     the next outage follows a later start;
 *   - fail: if the write's reply is lost although its `NX` landed, the
 *     watchdog files every candidate and rethrows (item 3.7), because a later
 *     run's `NX` would otherwise fail and the incident would never be filed;
 *   - expire: after `HEARTBEAT_TTL_S`. No key is ever deleted.
 *
 * Everything runs on `limiterRedis`, the fail-fast client (one fetch, 1.5 s),
 * and only when `VERCEL_ENV` is `production`, like the check-ins: on Upstash's
 * defaults a stalled Upstash would hold every cron instance open for about a
 * minute. No function here rejects or throws, except the watchdog's three
 * helpers below. Every other function, when a write gives up, logs a warning,
 * counts `cron.state_failed` and flushes, inside the promise it returns, so a
 * caller that hands that promise to `waitUntil` doesn't lose the count with the
 * instance; `countCronFailure` is the one that leaves the flush to its caller,
 * the deadline alarm, so that the alarm's work fits its lead.
 * Outside production nothing is sent and the functions answer as if the write
 * had failed quietly: `undefined`, or `null` for a streak, which the caller
 * treats as unknown (the loud side).
 *
 * The watchdog's helpers (`readWatchdogState`, `readKeysPresent`,
 * `writeWatchdogState`) are the exception to all of that. Each makes one
 * attempt and throws on any Upstash error, or on a reply that is not the shape
 * it asked for, and none checks `VERCEL_ENV`: their one caller returns
 * `skipped` before any call outside production, and answers a throw itself. A
 * read gets one attempt because the watchdog runs again in 10 minutes and its
 * own monitor reports two failed runs in a row. The write gets one because a
 * retry after a first attempt that landed would get `null` from every `NX`,
 * and the events of those incidents would never be filed.
 *
 * Retries: a write that is safe to repeat (`SET`, `DEL`, and the start's
 * `LPUSH`, whose repeat the watchdog reads as one start) gets `STATE_ATTEMPTS`
 * attempts, `STATE_RETRY_MS` apart, so one lost write on a daily job's only
 * run is not read as "did not run". `INCR` is not safe to repeat (a retry
 * after a lost reply would count one run twice), so it gets one attempt.
 *
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c
 * item 3, and Phase 1d items 1, 3.1 and 3.4 to 3.8 (the history, the alarm
 * key, the watchdog's incident keys, its reads and its one write) and 4 (its
 * `since` entries and job list); the part streak:
 * docs/superpowers/specs/2026-12-15-strike-iv-index-ticker-alert.md, Design 1.
 */

import logger from './logger.js';
import { limiterRedis } from './redis.js';
import { Sentry, metrics } from './sentry.js';
import type { SchedEntry } from './cron-watchdog-rules.js';

/** Twice the longest gap between ticks (the weekly jobs) plus a day. */
const HEARTBEAT_TTL_S = 15 * 86_400;

/**
 * How long a part's streak key lives after its last failure: 2 days. Long
 * enough to outlive its trading day, short enough that one key per part and
 * day doesn't pile up (the part streak, in the module doc).
 */
const PART_STREAK_TTL_S = 2 * 86_400;

/**
 * How many start times a job's history keeps. Twice the starts an every-minute
 * job makes in the watchdog's 30-minute lookback, plus the start before the
 * oldest gap it checks, so a doubled delivery doesn't push that start off the
 * list. The watchdog's `LRANGE` reads this many.
 */
export const RUNS_KEPT = 64;

/** Attempts for a write that is safe to repeat. */
const STATE_ATTEMPTS = 3;

/** The wait between one attempt and the next. */
const STATE_RETRY_MS = 250;

/** The flush after a lost write, the same 2 s as the wrappers' own. */
const STATE_FLUSH_MS = 2_000;

/** Which write gave up: the `op` attribute of `cron.state_failed`. */
type StateOp =
  | 'start'
  | 'end-ok'
  | 'end-failed'
  | 'end-counted'
  | 'count'
  | 'part';

// The keys the watchdog reads or names in its events are exported; the
// wrappers' own streak key stays private.
export const runsKey = (job: string) => `cron:runs:${job}`;
export const runningKey = (job: string) => `cron:running:${job}`;
const streakKey = (job: string) => `cron:streak:${job}`;
const partStreakKey = (job: string, part: string, day: string) =>
  `cron:part-streak:${job}:${part}:${day}`;
export const alarmedKey = (job: string, startedAtMs: number) =>
  `cron:alarmed:${job}:${startedAtMs}`;
export const schedKey = (job: string) => `cron:sched:${job}`;
/** The one key holding the list of jobs the last watchdog run checked. */
export const WATCHDOG_JOBS_KEY = 'cron:watchdog:jobs';
/** A miss's incident key: `startBeforeMs` is `null` for an empty history. */
export const missedKey = (job: string, startBeforeMs: number | null) =>
  `cron:missed:${job}:${startBeforeMs ?? 'none'}`;
export const unfinishedKey = (job: string, markerMs: number) =>
  `cron:unfinished:${job}:${markerMs}`;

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
 * Record that Vercel invoked `job` and its module loaded, in one pipeline:
 * push `startedAtMs`, the start the caller read when the run began, onto the
 * job's history (newest first, trimmed to `RUNS_KEPT`, TTL set again), and set
 * the "still running" marker to the same value if there is none. `NX` keeps
 * the earliest start since a run of the job last ended (the module doc gives
 * the history's and the marker's meaning and life), so if every run of a job
 * dies, the marker keeps the first one's time. Every attempt sends the same
 * value, so a retry after a first attempt that landed pushes it a second time:
 * the history may hold one start twice, which the watchdog reads as one start.
 * Resolves `undefined`, whatever happens.
 */
export async function startCronRun(
  job: string,
  startedAtMs: number,
): Promise<void> {
  if (!inProduction()) return;

  const started = String(startedAtMs);
  const sent = await tryUpTo(STATE_ATTEMPTS, async () => {
    await limiterRedis
      .pipeline()
      .lpush(runsKey(job), started)
      .ltrim(runsKey(job), 0, RUNS_KEPT - 1)
      .expire(runsKey(job), HEARTBEAT_TTL_S)
      .set(runningKey(job), started, { ex: HEARTBEAT_TTL_S, nx: true })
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
 * Count a failed run for the deadline alarm: `INCR` the streak, `EXPIRE` it
 * and `SET` the alarm key `cron:alarmed:<job>:<startedAtMs>` (the module doc
 * says what it is for), in one pipeline and one attempt, and resolve the new
 * streak, or `null` if the attempt errors. `startedAtMs` is the start the
 * caller passed `startCronRun` for this run. The streak is the `INCR` reply
 * alone. It leaves the marker and the history alone: the run may still finish,
 * and its own end (`endCronRun(job, 'counted')`) clears the marker. Always
 * resolves; outside production, with `null`.
 *
 * A failed attempt is logged and counted, but not flushed here: its one
 * caller, the deadline alarm, flushes straight after inside the same
 * `waitUntil` promise, and that flush carries the count. A flush here would
 * add 2 s and push the alarm's work past its 5 s lead (`ALARM_LEAD_MS` in
 * cron-instrumentation.ts). A new caller must flush the same way.
 */
export async function countCronFailure(
  job: string,
  startedAtMs: number,
): Promise<number | null> {
  if (!inProduction()) return null;

  const sent = await tryUpTo(1, async () => {
    const [streak] = await limiterRedis
      .pipeline()
      .incr(streakKey(job))
      .expire(streakKey(job), HEARTBEAT_TTL_S)
      .set(alarmedKey(job, startedAtMs), 1, { ex: HEARTBEAT_TTL_S })
      .exec();
    return streakFrom(streak);
  });
  if (sent.ok) return sent.value;

  await noteStateFailure(job, 'count', sent.err);
  return null;
}

/**
 * Close one part of a run, for a job that counts a part's failed runs in a
 * row (the part streak, in the module doc). `part` is the part's name (a
 * ticker) and `day` the run's trading date, `YYYY-MM-DD`: each day has its own
 * streak. `outcome` says how the part ended:
 *   - `'failed'`: `INCR` the day's streak and `EXPIRE` it (`PART_STREAK_TTL_S`),
 *     in one pipeline and one attempt, and resolve the new streak, or `null`,
 *     an unknown streak, if the attempt errors. `INCR` is never retried.
 *   - `'ok'`: `DEL` the day's streak, up to `STATE_ATTEMPTS` attempts, so the
 *     next failure starts a new streak. Resolves `null`, which is not an
 *     unknown streak here: a good part has none, and its caller does not read
 *     it.
 *
 * A write that gives up is logged, counted as `cron.state_failed` with op
 * `part` and flushed, inside the promise it returns, like `endCronRun`'s. It
 * touches neither the run's marker nor its history. Always resolves; outside
 * production, with `null`.
 */
export async function endCronPart(
  job: string,
  part: string,
  day: string,
  outcome: 'ok' | 'failed',
): Promise<number | null> {
  if (!inProduction()) return null;

  const key = partStreakKey(job, part, day);
  if (outcome === 'ok') {
    const deleted = await tryUpTo(STATE_ATTEMPTS, () => deleteKeys([key]));
    if (!deleted.ok) await reportStateFailure(job, 'part', deleted.err);
    return null;
  }

  const counted = await tryUpTo(1, async () => {
    const [streak] = await limiterRedis
      .pipeline()
      .incr(key)
      .expire(key, PART_STREAK_TTL_S)
      .exec();
    return streakFrom(streak);
  });
  if (counted.ok) return counted.value;

  await reportStateFailure(job, 'part', counted.err);
  return null;
}

// =============================================================
// The watchdog's helpers (1d): one attempt each, and they throw
// =============================================================

/** What a reply was, for an error message. */
function describeReply(reply: unknown): string {
  if (Array.isArray(reply)) return `${reply.length} results`;
  return reply === null ? 'null' : typeof reply;
}

/** `reply` as a list of exactly `expected` values, or a `TypeError`. */
function mgetValues(reply: unknown, expected: number): unknown[] {
  if (!Array.isArray(reply)) {
    throw new TypeError(
      `MGET did not reply with a list (got ${describeReply(reply)})`,
    );
  }
  if (reply.length !== expected) {
    throw new TypeError(
      `MGET replied with ${reply.length} values, expected ${expected}`,
    );
  }
  return reply;
}

/** The replies of a pipeline of `expected` commands, or a `TypeError`. */
function pipelineReplies(
  pipeline: 'read' | 'write',
  replies: unknown,
  expected: number,
): unknown[] {
  if (!Array.isArray(replies) || replies.length !== expected) {
    throw new TypeError(
      `watchdog ${pipeline} pipeline replied with ${describeReply(replies)}, expected ${expected} results`,
    );
  }
  return replies;
}

/** What the watchdog's first read found for one job: raw replies, not yet parsed. */
export interface WatchdogJobState {
  job: string;
  /** The `LRANGE` of `cron:runs:<job>`: the job's start times, newest first. */
  runs: unknown[];
  /** `cron:running:<job>`, the marker, or `null`. */
  marker: unknown;
  /** `cron:sched:<job>`, the entry, or `null`. */
  sched: unknown;
}

/** The watchdog's first read. Upstash JSON-parses every reply, so a stored number is a number. */
export interface WatchdogRead {
  /** One entry per job asked about, in the order asked. */
  jobs: WatchdogJobState[];
  /** `cron:watchdog:jobs`, or `null`. */
  jobList: unknown;
}

/**
 * The watchdog's first read, in one pipeline of one attempt: an `LRANGE` of
 * each job's history (the newest `RUNS_KEPT` starts), then one `MGET` of every
 * job's marker and entry and of the job list. Throws on an Upstash error, and
 * a `TypeError` on a reply that is not that shape: a read that cannot be
 * trusted must not pass for "no history", which the watchdog would report as a
 * miss.
 */
export async function readWatchdogState(
  jobs: readonly string[],
): Promise<WatchdogRead> {
  const pipeline = limiterRedis.pipeline();
  for (const job of jobs) pipeline.lrange(runsKey(job), 0, RUNS_KEPT - 1);
  pipeline.mget([
    ...jobs.flatMap((job) => [runningKey(job), schedKey(job)]),
    WATCHDOG_JOBS_KEY,
  ]);
  const replies = pipelineReplies(
    'read',
    await pipeline.exec<unknown[]>(),
    jobs.length + 1,
  );

  const values = mgetValues(replies[jobs.length], jobs.length * 2 + 1);
  return {
    jobs: jobs.map((job, i) => {
      const runs = replies[i];
      if (!Array.isArray(runs)) {
        throw new TypeError(
          `LRANGE ${runsKey(job)} did not reply with a list (got ${describeReply(runs)})`,
        );
      }
      return {
        job,
        runs: runs as unknown[],
        marker: values[i * 2],
        sched: values[i * 2 + 1],
      };
    }),
    jobList: values[jobs.length * 2],
  };
}

/**
 * The watchdog's second read: one `MGET` of the keys it is given, outside a
 * pipeline and in one attempt, and whether each is set, in the order given.
 * Throws on an Upstash error, and a `TypeError` on a reply that is not a list
 * of one value per key. It sends nothing for no keys, since an `MGET` of none
 * is an error.
 */
export async function readKeysPresent(
  keys: readonly string[],
): Promise<boolean[]> {
  if (keys.length === 0) return [];
  const values = mgetValues(await limiterRedis.mget([...keys]), keys.length);
  return values.map((value) => value != null);
}

/** What the watchdog writes in a run, all in one pipeline. */
export interface WatchdogWrite {
  /** The new `cron:sched:<job>` entries, with no TTL. */
  sched: readonly { job: string; entry: SchedEntry }[];
  /** The job list, with no TTL, written on every run. */
  jobs: readonly string[];
  /** The incident keys to set with `NX` and `HEARTBEAT_TTL_S`. */
  incidentKeys: readonly string[];
}

/** The reply of `SET … NX`: `OK` when it set the key, `null` when the key existed. */
function nxWon(reply: unknown): boolean {
  if (reply === 'OK') return true;
  if (reply === null) return false;
  throw new TypeError(
    `SET NX did not reply with OK or null (got ${describeReply(reply)})`,
  );
}

/**
 * The watchdog's one write, in one pipeline of one attempt (a retry after a
 * first attempt that landed would get `null` from every `NX`, so none of those
 * incidents would be filed): the new entries, the job list, then an `NX` set
 * for each incident key. Resolves, for each incident key in the order given,
 * whether its `NX` won, so the caller files only the incidents it set. Throws
 * on an Upstash error, and a `TypeError` on a reply that is not `OK` or `null`
 * for an `NX`; the caller treats a throw as an unknown outcome.
 */
export async function writeWatchdogState(
  write: WatchdogWrite,
): Promise<boolean[]> {
  const pipeline = limiterRedis.pipeline();
  for (const { job, entry } of write.sched) pipeline.set(schedKey(job), entry);
  pipeline.set(WATCHDOG_JOBS_KEY, write.jobs);
  for (const key of write.incidentKeys) {
    pipeline.set(key, 1, { ex: HEARTBEAT_TTL_S, nx: true });
  }

  const before = write.sched.length + 1;
  const replies = pipelineReplies(
    'write',
    await pipeline.exec<unknown[]>(),
    before + write.incidentKeys.length,
  );
  return replies.slice(before).map(nxWon);
}
