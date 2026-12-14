/**
 * cron-watchdog: reports a job that did not run and a run that never
 * finished, so that most Sentry cron monitors can go. It reads each job's
 * start history and "still running" marker from Upstash, which the cron
 * wrappers write (1c and 1d), and files one Sentry event per incident.
 *
 * Each run, for every job in vercel.json except itself:
 *   1. reads every history, marker and `since` entry in one pipeline;
 *   2. finds the misses (a gap of `cronAlertThreshold(job)` ticks or more with
 *      no start) and the stale markers (a run that began 15 minutes ago or
 *      more and never ended), by the rules in cron-watchdog-rules.ts;
 *   3. reads, in one `MGET`, which incidents are already on record (only when
 *      it found one): a miss's `cron:missed` key, and a stale marker's
 *      `cron:alarmed` key (the deadline alarm already reported that run) and
 *      `cron:unfinished` key;
 *   4. writes everything in one pipeline: the new `since` entries, the job
 *      list and an `NX` set per incident it would report;
 *   5. files an event for each incident whose `NX` won, each in its own
 *      try/catch (see below).
 * No write is sent before both reads have finished.
 *
 * An incident is reported once: its key is set with `NX`, and only the run
 * that set it files the event, so two overlapping runs and later runs of the
 * same outage file nothing more. If the write throws, its `NX` sets may or
 * may not have landed, so the run files every candidate it found, then
 * rethrows: a duplicate event is the loud side, and a lost one would never be
 * filed again (item 3.7). The same holds for the filing itself: the `NX` keys
 * are set before the first event goes out, so an event that throws is logged at
 * `error` with its job, kind and key, the rest are still filed, and the run
 * rethrows afterwards (the write's error first, else the first filing error).
 *
 * A run that finds incidents still answers `success`, with them in its
 * metadata: its findings go out as events, and its own monitor and
 * `cron-status-error` stay for the watchdog's own failure. Any Upstash error
 * throws, so the wrapper files `cron-exception` and the monitor goes red.
 *
 * The events are not `cron-health` events of the wrappers (a per-job
 * fingerprint of a failed run): they have kinds of their own, each its own
 * issue, so a job's misses, unfinished runs and failed runs read as different
 * problems. The wrapper flushes Sentry after a run that returns `success`,
 * so the events leave the instance without a flush here.
 *
 * Production only: a preview may carry the production Upstash variables, and
 * its run would set incident keys whose events the SDK drops, and rewrite the
 * entries from the branch's `vercel.json`.
 *
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1d.
 */

import {
  withCronInstrumentation,
  type CronContext,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import {
  cronAlertThreshold,
  cronCrontabs,
  cronJobNames,
} from '../_lib/cron-jobs.js';
import {
  WATCHDOG_JOBS_KEY,
  alarmedKey,
  missedKey,
  readKeysPresent,
  readWatchdogState,
  runningKey,
  runsKey,
  schedKey,
  unfinishedKey,
  writeWatchdogState,
  type WatchdogJobState,
  type WatchdogRead,
} from '../_lib/cron-state.js';
import {
  findMisses,
  isMarkerStale,
  parseJobList,
  parseMarker,
  parseRunHistory,
  parseSchedEntry,
  resolveSince,
  type CronMiss,
  type SchedEntry,
} from '../_lib/cron-watchdog-rules.js';
import { Sentry } from '../_lib/sentry.js';

const JOB = 'cron-watchdog';

/**
 * New incidents (misses and unfinished runs together) in one run at which one
 * mass event replaces the per-job events. That many at once point to Vercel's
 * scheduler, the state store or a shared module, not to separate faults, and
 * one email says so (spec, Thresholds and constants).
 */
const MASS_EVENT_THRESHOLD = 10;

/** The `cron.failure` tag of a watchdog event. */
type WatchdogKind = 'cron-missed' | 'cron-unfinished' | 'cron-watchdog-mass';

/** A job's miss, with the `k` it was counted against. */
interface JobMiss {
  job: string;
  k: number;
  miss: CronMiss;
}

/** A job's marker that is a run that never finished. */
interface UnfinishedRun {
  job: string;
  markerMs: number;
}

interface Findings {
  misses: JobMiss[];
  stale: UnfinishedRun[];
  /** The `cron:sched` entries to write: jobs that are new or whose crontabs changed. */
  entries: { job: string; entry: SchedEntry }[];
  /** Stored values that could not be read: each is logged, and none files an event. */
  malformed: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const toError = (err: unknown): Error =>
  err instanceof Error ? err : new Error(String(err));

/**
 * What the first read found, judged: each job's `since`, its misses and its
 * stale marker. A stored value that cannot be read is logged at `warn` with its
 * key and treated as absent (item 3.1, "Malformed state").
 */
function inspect(
  read: WatchdogRead,
  nowMs: number,
  log: CronContext['logger'],
): Findings {
  const found: Findings = { misses: [], stale: [], entries: [], malformed: 0 };
  /** Log the stored value, or the `count` values of one key, that cannot be read. */
  const unusable = (key: string, what: string, count = 1): void => {
    found.malformed += count;
    log.warn({ key, count }, `cron watchdog: unusable ${what}`);
  };

  const jobList = parseJobList(read.jobList);
  if (jobList.malformed) unusable(WATCHDOG_JOBS_KEY, 'job list');

  for (const state of read.jobs) {
    inspectJob(state, jobList.value, nowMs, found, unusable);
  }
  return found;
}

function inspectJob(
  state: WatchdogJobState,
  storedJobs: readonly string[] | null,
  nowMs: number,
  found: Findings,
  unusable: (key: string, what: string, count?: number) => void,
): void {
  const { job } = state;
  const crontabs = cronCrontabs(job);
  const k = cronAlertThreshold(job);

  const history = parseRunHistory(state.runs);
  if (history.skipped > 0) {
    unusable(runsKey(job), 'run history entries', history.skipped);
  }
  const marker = parseMarker(state.marker);
  if (marker.malformed) unusable(runningKey(job), 'marker');
  const entry = parseSchedEntry(state.sched);
  if (entry.malformed) unusable(schedKey(job), 'schedule entry');

  const { since, write, futureSince } = resolveSince({
    job,
    crontabs,
    entry: entry.value,
    storedJobs,
    nowMs,
  });
  // A `since` later than now would hide the job's misses until it passed, and
  // the entry never expires: it is replaced, and logged like any bad entry.
  if (futureSince) {
    unusable(schedKey(job), 'schedule entry (its since is later than now)');
  }
  if (write != null) found.entries.push({ job, entry: write });

  for (const miss of findMisses({
    crontabs,
    k,
    since,
    starts: history.starts,
    nowMs,
  })) {
    found.misses.push({ job, k, miss });
  }
  if (
    marker.value != null &&
    isMarkerStale({ crontabs, k, markerMs: marker.value, nowMs })
  ) {
    found.stale.push({ job, markerMs: marker.value });
  }
}

/** File one watchdog event: error level, the four tags, `cron.alert` open (each is one per incident). */
function fileEvent(
  kind: WatchdogKind,
  job: string,
  message: string,
  fingerprint: string[],
  extra: Record<string, unknown>,
): void {
  Sentry.captureMessage(message, {
    level: 'error',
    fingerprint,
    tags: {
      component: 'cron_health',
      'cron.job': job,
      'cron.failure': kind,
      'cron.alert': 'open',
    },
    extra,
  });
}

function fileMiss({ job, k, miss }: JobMiss): void {
  const missed = `${miss.missed} scheduled runs missed`;
  const message =
    miss.startBeforeMs == null
      ? `Cron ${job} did not run: ${missed}; it has no run on record`
      : `Cron ${job} did not run: ${missed} after its run at ${iso(miss.startBeforeMs)}`;
  fileEvent('cron-missed', job, message, ['cron-missed', job], {
    firstMissedTick: iso(miss.firstTickMs),
    lastMissedTick: iso(miss.lastTickMs),
    startAfterGap:
      miss.startAfterMs == null ? 'none yet' : iso(miss.startAfterMs),
    k,
    key: runsKey(job),
  });
}

function fileUnfinished({ job, markerMs }: UnfinishedRun): void {
  fileEvent(
    'cron-unfinished',
    job,
    `Cron ${job} started at ${iso(markerMs)} and never finished`,
    ['cron-unfinished', job],
    { startedAt: iso(markerMs), key: runningKey(job) },
  );
}

/**
 * One event for a burst of incidents: the missed jobs and the unfinished runs,
 * listed apart. The message counts incidents and, separately, the distinct jobs
 * behind them: one job can bring two (a closed and an open miss, or a miss and
 * an unfinished run).
 */
function fileMass(misses: JobMiss[], unfinished: UnfinishedRun[]): void {
  const incidents = misses.length + unfinished.length;
  const jobs = new Set([...misses, ...unfinished].map(({ job }) => job)).size;
  fileEvent(
    'cron-watchdog-mass',
    JOB,
    `Cron watchdog: ${incidents} incidents across ${jobs} jobs (missed runs or runs that never finished)`,
    ['cron-watchdog-mass'],
    {
      missedJobs: misses.map(({ job, miss }) => ({
        job,
        missed: miss.missed,
        after: miss.startBeforeMs == null ? 'none' : iso(miss.startBeforeMs),
      })),
      unfinishedRuns: unfinished.map(({ job, markerMs }) => ({
        job,
        startedAt: iso(markerMs),
      })),
    },
  );
}

async function watch(ctx: CronContext): Promise<CronResult> {
  if (process.env.VERCEL_ENV !== 'production') {
    return {
      status: 'skipped',
      message: 'cron-watchdog reads and writes Upstash in production only',
    };
  }

  const nowMs = ctx.startTimeMs;
  const jobs = cronJobNames().filter((job) => job !== JOB);

  // Reads: the histories, markers and entries, then (only for something found)
  // which incidents are on record. Nothing is written until both are in.
  const found = inspect(await readWatchdogState(jobs), nowMs, ctx.logger);
  const present = await readKeysPresent([
    ...found.misses.map(({ job, miss }) => missedKey(job, miss.startBeforeMs)),
    ...found.stale.flatMap(({ job, markerMs }) => [
      alarmedKey(job, markerMs),
      unfinishedKey(job, markerMs),
    ]),
  ]);

  // A candidate is an incident not yet on record: a miss whose key is absent,
  // and a stale marker with neither an alarm key (the deadline alarm already
  // reported that run) nor an incident key.
  const misses = found.misses.filter((_, i) => !present[i]);
  const offset = found.misses.length;
  const unfinished = found.stale.filter(
    (_, i) => !present[offset + 2 * i] && !present[offset + 2 * i + 1],
  );

  let won: boolean[] | null = null;
  let writeError: Error | null = null;
  try {
    won = await writeWatchdogState({
      sched: found.entries,
      jobs,
      incidentKeys: [
        ...misses.map(({ job, miss }) => missedKey(job, miss.startBeforeMs)),
        ...unfinished.map(({ job, markerMs }) => unfinishedKey(job, markerMs)),
      ],
    });
  } catch (err) {
    writeError = toError(err);
  }

  // The incidents this run set. With no answer from the write, every
  // candidate: its `NX` may have landed, and no later run would file it.
  const isNew = (i: number): boolean => won == null || won[i] === true;
  const newMisses = misses.filter((_, i) => isNew(i));
  const newUnfinished = unfinished.filter((_, i) => isNew(misses.length + i));

  // Each event is filed on its own: the `NX` keys are set by now, so a throw
  // that skipped the incidents after it would lose them for good. A failed
  // filing is logged and the next one goes ahead.
  const filingErrors: Error[] = [];
  const tryFiling = (fields: Record<string, unknown>, file: () => void) => {
    try {
      file();
    } catch (err) {
      ctx.logger.error(
        { err, ...fields },
        'cron watchdog: could not file event',
      );
      filingErrors.push(toError(err));
    }
  };

  const mass = newMisses.length + newUnfinished.length >= MASS_EVENT_THRESHOLD;
  if (mass) {
    tryFiling(
      {
        job: JOB,
        kind: 'cron-watchdog-mass' satisfies WatchdogKind,
        keys: [
          ...newMisses.map(({ job, miss }) =>
            missedKey(job, miss.startBeforeMs),
          ),
          ...newUnfinished.map(({ job, markerMs }) =>
            unfinishedKey(job, markerMs),
          ),
        ],
      },
      () => fileMass(newMisses, newUnfinished),
    );
  } else {
    for (const { job, k, miss } of newMisses) {
      tryFiling(
        {
          job,
          kind: 'cron-missed' satisfies WatchdogKind,
          key: missedKey(job, miss.startBeforeMs),
        },
        () => fileMiss({ job, k, miss }),
      );
    }
    for (const { job, markerMs } of newUnfinished) {
      tryFiling(
        {
          job,
          kind: 'cron-unfinished' satisfies WatchdogKind,
          key: unfinishedKey(job, markerMs),
        },
        () => fileUnfinished({ job, markerMs }),
      );
    }
  }
  // The write's error first, else the first filing error: either way the
  // wrapper reports the run as an error, after every event has been tried.
  const failure = writeError ?? filingErrors[0];
  if (failure != null) throw failure;

  return {
    status: 'success',
    metadata: {
      newMisses: newMisses.map(({ job, miss }) => ({
        job,
        startBefore: miss.startBeforeMs,
        missed: miss.missed,
        firstTick: miss.firstTickMs,
        lastTick: miss.lastTickMs,
      })),
      newUnfinished: newUnfinished.map(({ job, markerMs }) => ({
        job,
        marker: markerMs,
      })),
      massEvent: mass,
      malformed: found.malformed,
    },
  };
}

export default withCronInstrumentation(JOB, watch, {
  marketHours: false,
  requireApiKey: false,
});
