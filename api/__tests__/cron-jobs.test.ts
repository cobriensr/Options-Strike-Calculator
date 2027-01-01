// @vitest-environment node

/**
 * The job table read from vercel.json and the failure-streak threshold each
 * job gets. Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md
 * ("Phase 1c", item 2). The jobs below are real vercel.json jobs, so a
 * schedule change that moves one across a threshold shows up here. The
 * match against SCHEDULE_MAP's `failureIssueThreshold` is in
 * cron-schedules.test.ts.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../_lib/crontab.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/crontab.js')>();
  return { ...actual, tightestSpan: vi.fn(actual.tightestSpan) };
});

import { tightestSpan } from '../_lib/crontab.js';
import {
  ALERT_THRESHOLD_OVERRIDES,
  STREAK_SPAN_LIMIT_MS,
  cronAlertThreshold,
  cronCrontabs,
  cronJobNames,
} from '../_lib/cron-jobs.js';

interface VercelCron {
  path: string;
  schedule: string;
}

const vercelCrons = (
  JSON.parse(readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8')) as {
    crons: VercelCron[];
  }
).crons;

/** The job in an `/api/cron/<job>` path, or null for any other path. */
function jobOf(path: string): string | null {
  return /^\/api\/cron\/([^/]+)$/.exec(path)?.[1] ?? null;
}

describe('cronCrontabs', () => {
  it('lists the three crontabs of a multi-window job, in vercel.json order', () => {
    expect(cronCrontabs('fetch-gexbot-fast')).toEqual([
      '30-59 13 * * 1-5',
      '* 14-20 * * 1-5',
      '0-1 21 * * 1-5',
    ]);
  });

  it('lists both crontabs of fetch-futures-session-stats', () => {
    expect(cronCrontabs('fetch-futures-session-stats')).toEqual([
      '30 12 * * 2-6',
      '30 21 * * 1-5',
    ]);
  });

  it('lists the one crontab of a single-window job', () => {
    expect(cronCrontabs('audit-migration-drift')).toEqual(['0 12 * * *']);
  });

  it.each(['no-such-job', 'health', '/api/health', 'constructor', '__proto__'])(
    'is empty for "%s", which is not a job in vercel.json',
    (job) => {
      expect(cronCrontabs(job)).toEqual([]);
    },
  );

  it('matches every job exactly as vercel.json lists it', () => {
    const want = new Map<string, string[]>();
    for (const { path, schedule } of vercelCrons) {
      const job = jobOf(path);
      if (job != null) want.set(job, [...(want.get(job) ?? []), schedule]);
    }
    expect(want.size).toBe(80);
    for (const [job, schedules] of want) {
      expect(cronCrontabs(job), job).toEqual(schedules);
    }
  });
});

describe('cronJobNames', () => {
  it('covers the 80 jobs in vercel.json, once each, in vercel.json order', () => {
    const want = [
      ...new Set(
        vercelCrons.flatMap(({ path }) => {
          const job = jobOf(path);
          return job == null ? [] : [job];
        }),
      ),
    ];
    const names = cronJobNames();
    expect(names).toHaveLength(80);
    expect(new Set(names).size).toBe(80);
    expect(names).toEqual(want);
  });

  it('leaves out /api/health, which is not a job', () => {
    expect(cronJobNames()).not.toContain('health');
    expect(cronJobNames().every((job) => !job.includes('/'))).toBe(true);
  });
});

describe('cronAlertThreshold', () => {
  it('is 3 for a job that runs every minute', () => {
    expect(cronAlertThreshold('fetch-spx-candles-1m')).toBe(3);
  });

  it('is 3 for a job that runs every 5 minutes', () => {
    expect(cronAlertThreshold('capture-flow-regime')).toBe(3);
  });

  it('is 3 for a job that runs every 10 minutes: three ticks span exactly the limit', () => {
    // `*/10 14-22 * * 1-5`. The rule is "at most", so 20 minutes qualifies.
    expect(tightestSpan(cronCrontabs('evaluate-round-trip'), 3)).toBe(
      STREAK_SPAN_LIMIT_MS,
    );
    expect(cronAlertThreshold('evaluate-round-trip')).toBe(3);
  });

  it('is 3 for a job with three windows (populate-periscope-from-gexbot)', () => {
    expect(cronAlertThreshold('populate-periscope-from-gexbot')).toBe(3);
    expect(cronAlertThreshold('fetch-gexbot-fast')).toBe(3);
  });

  it('is 1 for a daily job, a weekly job and an hourly job', () => {
    expect(cronAlertThreshold('audit-migration-drift')).toBe(1);
    expect(cronAlertThreshold('backup-tables')).toBe(1);
    expect(cronAlertThreshold('schwab-reauth-reminder')).toBe(1);
  });

  it('is 1 for a job with only two ticks a day, across several days', () => {
    expect(cronAlertThreshold('fetch-futures-session-stats')).toBe(1);
  });

  it('is 2 for check-live-snapshots, which runs every 15 minutes', () => {
    // Without its override the rule would give 1: three ticks span 30 minutes.
    expect(tightestSpan(cronCrontabs('check-live-snapshots'), 3)).toBe(
      30 * 60_000,
    );
    expect(cronAlertThreshold('check-live-snapshots')).toBe(2);
  });

  it('is 2 for cleanup-ws-option-trades, which runs hourly', () => {
    // Without its override the rule would give 1.
    expect(cronAlertThreshold('cleanup-ws-option-trades')).toBe(2);
  });

  it.each(['no-such-job', 'health', 'constructor', '__proto__'])(
    'is 1 for "%s", which is not in vercel.json (the loud side)',
    (job) => {
      expect(cronAlertThreshold(job)).toBe(1);
    },
  );

  it('computes a job once and does not compute a job that is not in vercel.json', async () => {
    // The memo is module state shared across this file, so load a fresh copy
    // of the module: its memo starts empty, whatever an earlier test asked.
    vi.resetModules();
    const fresh = await import('../_lib/cron-jobs.js');
    const { tightestSpan: span } = await import('../_lib/crontab.js');
    const job = 'fetch-nope';
    const computes = () =>
      vi
        .mocked(span)
        .mock.calls.filter(([crontabs]) => crontabs === fresh.cronCrontabs(job))
        .length;

    fresh.cronAlertThreshold(job);
    const afterFirst = computes();
    expect(afterFirst).toBe(1);
    fresh.cronAlertThreshold(job);
    expect(computes()).toBe(afterFirst);

    const all = vi.mocked(span).mock.calls.length;
    fresh.cronAlertThreshold('no-such-job');
    fresh.cronAlertThreshold('no-such-job');
    expect(vi.mocked(span).mock.calls).toHaveLength(all);
  });

  it('is 2 for cron-watchdog: three */10 ticks span exactly the limit, so the rule alone would give 3', () => {
    expect(tightestSpan(cronCrontabs('cron-watchdog'), 3)).toBe(
      STREAK_SPAN_LIMIT_MS,
    );
    expect(cronAlertThreshold('cron-watchdog')).toBe(2);
  });

  it('is 3, 2 or 1 for every job, with the counts after fetch-strike-trade-volume and the ETF per-strike GEX cron left (34 / 3 / 43)', () => {
    const counts = new Map<number, number>();
    for (const job of cronJobNames()) {
      const threshold = cronAlertThreshold(job);
      counts.set(threshold, (counts.get(threshold) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({ 3: 34, 2: 3, 1: 43 });
  });
});

describe('ALERT_THRESHOLD_OVERRIDES', () => {
  it('names exactly cleanup-ws-option-trades, check-live-snapshots and cron-watchdog, at 2', () => {
    expect(
      [...ALERT_THRESHOLD_OVERRIDES].map(([job, { threshold }]) => [
        job,
        threshold,
      ]),
    ).toEqual([
      ['cleanup-ws-option-trades', 2],
      ['check-live-snapshots', 2],
      ['cron-watchdog', 2],
    ]);
  });

  it('gives every override a reason', () => {
    for (const [job, { reason }] of ALERT_THRESHOLD_OVERRIDES) {
      expect(reason.length, job).toBeGreaterThan(20);
    }
  });

  it('only names jobs that are in vercel.json, so a rename cannot orphan one', () => {
    for (const job of ALERT_THRESHOLD_OVERRIDES.keys()) {
      expect(cronJobNames(), job).toContain(job);
    }
  });
});

describe('STREAK_SPAN_LIMIT_MS', () => {
  it('is 20 minutes', () => {
    expect(STREAK_SPAN_LIMIT_MS).toBe(20 * 60_000);
  });
});
