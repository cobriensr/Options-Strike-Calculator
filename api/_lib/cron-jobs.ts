/**
 * The cron jobs in vercel.json, and how many failed runs in a row open an
 * incident for each one.
 *
 * vercel.json is the source of truth for what runs and when, so this module
 * imports it (as flow-regime.ts imports its baseline JSON) instead of keeping
 * a second list. Every cron function that reaches this module therefore also
 * loads vercel.json.
 *
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c.
 */

import vercelConfig from '../../vercel.json' with { type: 'json' };
import { tightestSpan } from './crontab.js';

/** A cron path under `/api/cron/`: the capture is the job name. */
const CRON_JOB_PATH = /^\/api\/cron\/([^/]+)$/;

/**
 * Three consecutive ticks that span at most this long make a job a frequent
 * one. The rule asks whether some 3 consecutive ticks in the week fall within
 * this long of each other, first to last, so its ticks come at most 10 minutes
 * apart there on average. It does not need every tick of the week to be that
 * close: a job that runs every 10 minutes in a trading window and not at all
 * overnight still counts.
 */
export const STREAK_SPAN_LIMIT_MS = 20 * 60_000;

/**
 * Failed runs in a row that open an incident for a frequent job. It is also
 * the number of consecutive ticks the span rule looks at: a streak of 3
 * failures is 3 ticks in a row.
 */
const FREQUENT_JOB_THRESHOLD = 3;

/**
 * The threshold of every other job, and of a job that is not in vercel.json.
 * A single failure opens an incident, the loud side.
 */
const DEFAULT_THRESHOLD = 1;

/**
 * Jobs whose threshold differs from the rule above, each with its reason.
 * The first two reasons are the ones the SCHEDULE_MAP comments give today; the
 * watchdog's is the spec's (Phase 1d item 1).
 */
export const ALERT_THRESHOLD_OVERRIDES: ReadonlyMap<
  string,
  { threshold: number; reason: string }
> = new Map([
  [
    'cleanup-ws-option-trades',
    {
      threshold: 2,
      reason:
        'A failed run self-heals on the next hourly run, so two failures in a row open an incident rather than one.',
    },
  ],
  [
    'check-live-snapshots',
    {
      threshold: 2,
      reason:
        'One lost completion check-in should not page; two in a row page within 30 minutes. A run that reaches no device returns an error and releases its claim, so the next tick errors too.',
    },
  ],
  [
    'cron-watchdog',
    {
      threshold: 2,
      reason:
        'Three ticks of */10 span 20 minutes, so the computed threshold is 3. Its monitor opens an incident after 2 failed runs in a row, so its streak alerts at the same count; without the override the monitor would email at 20 minutes and the Phase 2 rule again at 30.',
    },
  ],
]);

/**
 * The crontabs of each job, in vercel.json order. Built once at load from a
 * static file, so it is bounded by the jobs in vercel.json.
 */
const JOB_CRONTABS: ReadonlyMap<string, readonly string[]> = (() => {
  const byJob = new Map<string, string[]>();
  for (const { path, schedule } of vercelConfig.crons) {
    const job = CRON_JOB_PATH.exec(path)?.[1];
    if (job != null) byJob.set(job, [...(byJob.get(job) ?? []), schedule]);
  }
  return byJob;
})();

const JOB_NAMES: readonly string[] = [...JOB_CRONTABS.keys()];

/** The threshold of each job already asked about, at most one per job in vercel.json. */
const thresholdByJob = new Map<string, number>();

/** The `vercel.json` crontabs of a job, or an empty list for any other name. */
export function cronCrontabs(job: string): readonly string[] {
  return JOB_CRONTABS.get(job) ?? [];
}

/** Every job with an `/api/cron/<job>` entry in vercel.json, once each, in file order. */
export function cronJobNames(): readonly string[] {
  return JOB_NAMES;
}

/**
 * How many failed runs in a row open an incident for `job`:
 *   - the override's value, when the job has one;
 *   - 3 when three consecutive ticks span at most STREAK_SPAN_LIMIT_MS;
 *   - 1 for every other job, including one that is not in vercel.json.
 *
 * A job's threshold is computed on first use and kept. A name that is not in
 * vercel.json is answered without being kept, so the memo never outgrows the
 * jobs in vercel.json (R1).
 */
export function cronAlertThreshold(job: string): number {
  const override = ALERT_THRESHOLD_OVERRIDES.get(job);
  if (override != null) return override.threshold;

  const known = thresholdByJob.get(job);
  if (known != null) return known;

  const crontabs = JOB_CRONTABS.get(job);
  if (crontabs == null) return DEFAULT_THRESHOLD;

  const span = tightestSpan(crontabs, FREQUENT_JOB_THRESHOLD);
  const threshold =
    span != null && span <= STREAK_SPAN_LIMIT_MS
      ? FREQUENT_JOB_THRESHOLD
      : DEFAULT_THRESHOLD;
  thresholdByJob.set(job, threshold);
  return threshold;
}
