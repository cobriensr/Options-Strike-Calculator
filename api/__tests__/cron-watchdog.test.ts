// @vitest-environment node

/**
 * cron-watchdog: the cron that reports a job that did not run, a run that
 * never finished, and several at once. Spec:
 * docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1d items 1, 3.4
 * to 3.8, 4, 5 and 6 and its Tests list. The rules (gaps, stale markers, `since`
 * and parsing) are tested in cron-watchdog-rules.test.ts, and each helper's
 * exact commands in cron-state.test.ts; this file drives the handler.
 *
 * What is mocked, and why: `limiterRedis` at the module boundary, with a small
 * stateful in-memory Redis (the commands the code sends, keys that persist
 * between runs, `NX` that loses to a key that exists, replies JSON-parsed as
 * Upstash parses them). Mocking it, rather than the helpers in cron-state.js,
 * lets the real helpers run, so the handler's key names, the helpers' reply
 * mapping and the rules are tested together, and the "reported once across two
 * runs" tests are real: the second run reads what the first one wrote. The
 * real cronGuard, withCronInstrumentation, crontab evaluator and cron-jobs
 * (the real vercel.json) run too, on a faked clock. Sentry, Axiom and the
 * logger are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// =============================================================
// The in-memory Redis behind `limiterRedis`
// =============================================================

type Command = [name: string, ...args: unknown[]];

const redis = vi.hoisted(() => {
  interface Fault {
    when: (commands: Command[]) => boolean;
    err: Error;
    /** The commands take effect, then the reply is lost: a timed-out request. */
    landed: boolean;
  }

  /** Strings, and lists (the run histories) of strings. */
  const store = new Map<string, string | string[]>();
  /** Every pipeline and client command sent, in order, faulted or not. */
  const sent: { via: 'pipeline' | 'client'; commands: Command[] }[] = [];
  const state: {
    fault: Fault | null;
    /** Runs just before the watchdog's write takes effect: another run got there first. */
    beforeWrite: (() => void) | null;
  } = { fault: null, beforeWrite: null };

  const toText = (value: unknown): string =>
    typeof value === 'string' ? value : JSON.stringify(value);
  // Upstash parses a reply as JSON and falls back to the text.
  const fromText = (text: string): unknown => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  };

  function apply([name, ...args]: Command): unknown {
    switch (name) {
      case 'lpush': {
        const [key, value] = args as [string, unknown];
        const list = (store.get(key) as string[] | undefined) ?? [];
        store.set(key, [toText(value), ...list]);
        return list.length + 1;
      }
      case 'ltrim': {
        const [key, start, stop] = args as [string, number, number];
        const list = (store.get(key) as string[] | undefined) ?? [];
        store.set(key, list.slice(start, stop + 1));
        return 'OK';
      }
      case 'lrange': {
        const [key, start, stop] = args as [string, number, number];
        const list = (store.get(key) as string[] | undefined) ?? [];
        return list.slice(start, stop + 1).map(fromText);
      }
      case 'mget': {
        const [keys] = args as [string[]];
        return keys.map((key) => {
          const value = store.get(key);
          return value === undefined ? null : fromText(value as string);
        });
      }
      case 'set': {
        const [key, value, opts] = args as [
          string,
          unknown,
          { nx?: boolean } | undefined,
        ];
        if (opts?.nx === true && store.has(key)) return null;
        store.set(key, toText(value));
        return 'OK';
      }
      case 'del': {
        const [key] = args as [string];
        return store.delete(key) ? 1 : 0;
      }
      case 'incr': {
        const [key] = args as [string];
        const next = Number(store.get(key) ?? 0) + 1;
        store.set(key, String(next));
        return next;
      }
      case 'expire':
        return 1;
      default:
        throw new Error(`the fake Redis has no ${name}`);
    }
  }

  /** The watchdog's one write: the only pipeline that sets the job list. */
  const isWatchdogWrite = (commands: Command[]): boolean =>
    commands.some(
      ([name, key]) => name === 'set' && key === 'cron:watchdog:jobs',
    );

  function execute(via: 'pipeline' | 'client', commands: Command[]): unknown[] {
    sent.push({ via, commands });
    const fault = state.fault?.when(commands) === true ? state.fault : null;
    if (fault && !fault.landed) throw fault.err;
    if (isWatchdogWrite(commands)) state.beforeWrite?.();
    const replies = commands.map(apply);
    if (fault) throw fault.err;
    return replies;
  }

  class FakePipeline {
    commands: Command[] = [];
    private add(name: string, args: unknown[]): this {
      this.commands.push([name, ...args]);
      return this;
    }
    lpush(...args: unknown[]) {
      return this.add('lpush', args);
    }
    ltrim(...args: unknown[]) {
      return this.add('ltrim', args);
    }
    lrange(...args: unknown[]) {
      return this.add('lrange', args);
    }
    mget(...args: unknown[]) {
      return this.add('mget', args);
    }
    set(...args: unknown[]) {
      return this.add('set', args);
    }
    del(...args: unknown[]) {
      return this.add('del', args);
    }
    incr(...args: unknown[]) {
      return this.add('incr', args);
    }
    expire(...args: unknown[]) {
      return this.add('expire', args);
    }
    async exec() {
      return execute('pipeline', this.commands);
    }
  }

  const limiterRedis = {
    pipeline: () => new FakePipeline(),
    mget: async (keys: string[]) => execute('client', [['mget', keys]])[0],
  };

  return { store, sent, state, fromText, toText, limiterRedis };
});

vi.mock('../_lib/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/redis.js')>()),
  limiterRedis: redis.limiterRedis,
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// cronGuard reports a failed secret check through this module; its own test
// covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    flush: vi.fn(),
  },
  metrics: {
    increment: vi.fn(),
    cronDeadlineBudget: vi.fn(),
    cronDeadlineMissing: vi.fn(),
    cronStateFailed: vi.fn(),
  },
}));

vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));

import handler from '../cron/cron-watchdog.js';
import { reportCronRun } from '../_lib/axiom.js';
import {
  cronAlertThreshold,
  cronCrontabs,
  cronJobNames,
} from '../_lib/cron-jobs.js';
import {
  WATCHDOG_JOBS_KEY,
  alarmedKey,
  missedKey,
  runningKey,
  runsKey,
  schedKey,
  unfinishedKey,
} from '../_lib/cron-state.js';
import {
  MISS_MARGIN_MS,
  UNFINISHED_AFTER_MS,
  crontabsString,
} from '../_lib/cron-watchdog-rules.js';
import { previousTick } from '../_lib/crontab.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';

// =============================================================
// Fixtures
// =============================================================

const WATCHDOG = 'cron-watchdog';
const MIN = 60_000;
const DAY = 86_400_000;
const HEARTBEAT_TTL_S = 15 * 86_400;

// A Tuesday inside the cron window, 30 s into a minute.
const NOW_MS = Date.parse('2026-12-15T16:20:30.000Z');
const WATCHED = cronJobNames().filter((job) => job !== WATCHDOG);

// Per-minute (k = 3), then the jobs that run once a day or a week (k = 1).
const EVERY_MINUTE = 'fetch-spx-candles-1m';
const DAILY = WATCHED.filter((job) => cronAlertThreshold(job) === 1);

/** The 16:00:00.200 start of a per-minute job, 20 ticks before NOW_MS. */
const START_A = Date.parse('2026-12-15T16:00:00.200Z');

const iso = (ms: number): string => new Date(ms).toISOString();

function put(key: string, value: unknown): void {
  redis.store.set(key, redis.toText(value));
}

function putList(key: string, startsNewestFirst: number[]): void {
  redis.store.set(key, startsNewestFirst.map(String));
}

function stored(key: string): unknown {
  const value = redis.store.get(key);
  return value === undefined ? undefined : redis.fromText(value as string);
}

/** One start at the job's last tick that is at least the miss margin old. */
function seedLastTick(job: string, nowMs: number): void {
  const tick = previousTick(
    cronCrontabs(job),
    new Date(nowMs - MISS_MARGIN_MS),
  );
  putList(runsKey(job), [tick!.getTime() + 200]);
}

/**
 * The state of a watchdog that has seen every job before and found each
 * healthy: its entry, the job list, and a start at the job's last tick past the
 * miss margin, so that no gap holds `k` ticks.
 */
function seedHealthy(nowMs: number = NOW_MS): void {
  put(WATCHDOG_JOBS_KEY, WATCHED);
  for (const job of WATCHED) {
    put(schedKey(job), {
      crontabs: crontabsString(cronCrontabs(job)),
      since: nowMs - 30 * DAY,
    });
    seedLastTick(job, nowMs);
  }
}

/** A later moment: every job but `except` has run again at its last tick. */
function reseed(nowMs: number, except: readonly string[] = []): void {
  for (const job of WATCHED) {
    if (!except.includes(job)) seedLastTick(job, nowMs);
  }
}

/** A job with no start on record: its whole life since `since` is one open gap. */
function neverRan(job: string): void {
  redis.store.delete(runsKey(job));
}

/** A marker old enough to be an unfinished run, for a job that needs one tick. */
function markUnfinished(job: string, ageMs = 20 * MIN): number {
  const marker = NOW_MS - ageMs;
  put(runningKey(job), marker);
  return marker;
}

/** The first job in `jobs`, which a test has made sure is there. */
function first(jobs: readonly string[]): string {
  const [job] = jobs;
  if (job == null) throw new Error('the fixture has no such job');
  return job;
}

async function run(
  at: number = NOW_MS,
  authorization = 'Bearer test-secret',
): Promise<{
  res: ReturnType<typeof mockResponse>;
  body: Record<string, unknown>;
}> {
  vi.setSystemTime(at);
  const res = mockResponse();
  await handler(
    mockRequest({ method: 'GET', headers: { authorization } }),
    res,
  );
  return { res, body: res._json as Record<string, unknown> };
}

type CaptureCall = [
  message: string,
  context: { tags: Record<string, string>; extra: unknown },
];

const WATCHDOG_KINDS = new Set([
  'cron-missed',
  'cron-unfinished',
  'cron-watchdog-mass',
]);

/** Every `captureMessage` call, the wrapper's events included. */
function captured(): CaptureCall[] {
  return vi.mocked(Sentry.captureMessage).mock
    .calls as unknown as CaptureCall[];
}

/** The watchdog's own events, in the order filed. */
function filed(): CaptureCall[] {
  return captured().filter(([, context]) =>
    WATCHDOG_KINDS.has(context.tags['cron.failure'] ?? ''),
  );
}

/** The capture context of one of the watchdog's events: four tags, a fingerprint, error level. */
function eventContext(
  job: string,
  kind: string,
  fingerprint: string[],
  extra: unknown,
) {
  return {
    level: 'error',
    fingerprint,
    tags: {
      component: 'cron_health',
      'cron.job': job,
      'cron.failure': kind,
      'cron.alert': 'open',
    },
    extra,
  };
}

/** The Upstash requests the watchdog made, by step; the wrapper's own writes are left out. */
function steps(): string[] {
  const out: string[] = [];
  for (const { via, commands } of redis.sent) {
    if (commands.some(([name]) => name === 'lrange')) out.push('read-1');
    else if (via === 'client') out.push('read-2');
    else if (commands.some(([, key]) => key === WATCHDOG_JOBS_KEY)) {
      out.push('write');
    }
  }
  return out;
}

/** The commands of one of the watchdog's pipelines: its first read or its write. */
function pipelineOf(step: 'read-1' | 'write'): Command[] {
  const found = redis.sent.find(({ commands }) =>
    step === 'read-1'
      ? commands.some(([name]) => name === 'lrange')
      : commands.some(([, key]) => key === WATCHDOG_JOBS_KEY),
  );
  return found?.commands ?? [];
}

const failsOnWrite = {
  when: (commands: Command[]) =>
    commands.some(([, key]) => key === WATCHDOG_JOBS_KEY),
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW_MS);
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('CRON_SECRET', 'test-secret');
  redis.store.clear();
  redis.sent.length = 0;
  redis.state.fault = null;
  redis.state.beforeWrite = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// =============================================================
// The guard, the production gate and the wrapper's options
// =============================================================

describe('cron-watchdog: guard and gate', () => {
  it('answers 401 without the cron bearer and sends nothing to Upstash', async () => {
    const { res } = await run(NOW_MS, 'Bearer wrong');

    expect(res._status).toBe(401);
    expect(redis.sent).toStrictEqual([]);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it.each([['preview'], ['development'], [undefined]])(
    'with VERCEL_ENV %s answers skipped before any Upstash call',
    async (env) => {
      vi.stubEnv('VERCEL_ENV', env);
      seedHealthy();
      neverRan(EVERY_MINUTE);

      const { res, body } = await run();

      expect(res._status).toBe(200);
      expect(body).toMatchObject({
        job: WATCHDOG,
        status: 'skipped',
        message: expect.stringContaining('production') as unknown,
      });
      expect(redis.sent).toStrictEqual([]);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    },
  );

  it('runs on a Sunday night with no UW key: the market-hours gate and the key check are off', async () => {
    const sunday = Date.parse('2026-12-13T03:00:30Z');
    vi.stubEnv('UW_API_KEY', '');
    seedHealthy(sunday);

    const { res, body } = await run(sunday);

    expect(res._status).toBe(200);
    expect(body.status).toBe('success');
    expect(steps()).toStrictEqual(['read-1', 'write']);
  });
});

// =============================================================
// What it reads
// =============================================================

describe('cron-watchdog: the reads', () => {
  it('reads every job but itself in one pipeline: an LRANGE per job and one MGET, never a per-key call', async () => {
    seedHealthy();

    await run();

    const read = pipelineOf('read-1');
    expect(read.map(([name]) => name)).toStrictEqual([
      ...WATCHED.map(() => 'lrange'),
      'mget',
    ]);
    expect(read.slice(0, -1).map(([, key]) => key)).toStrictEqual(
      WATCHED.map(runsKey),
    );
    const mgetKeys = read.at(-1)?.[1] as string[];
    expect(mgetKeys).toHaveLength(WATCHED.length * 2 + 1);
    expect(mgetKeys.at(-1)).toBe(WATCHDOG_JOBS_KEY);
  });

  it('skips itself: it reads and writes no history, marker or entry for cron-watchdog', async () => {
    seedHealthy();

    await run();

    expect(cronJobNames()).toContain(WATCHDOG);
    const keys = [...pipelineOf('read-1'), ...pipelineOf('write')].flatMap(
      ([, ...args]) => args.flat().map(String),
    );
    expect(keys).not.toContain(runsKey(WATCHDOG));
    expect(keys).not.toContain(runningKey(WATCHDOG));
    expect(keys).not.toContain(schedKey(WATCHDOG));
    expect(stored(WATCHDOG_JOBS_KEY)).not.toContain(WATCHDOG);
  });

  it('sends no second read when no job missed and no marker is stale', async () => {
    seedHealthy();

    const { body } = await run();

    expect(body.status).toBe('success');
    expect(steps()).toStrictEqual(['read-1', 'write']);
    expect(redis.sent.some(({ via }) => via === 'client')).toBe(false);
  });

  it('sends one second read for a miss: the incident key of that miss', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);

    await run();

    expect(steps()).toStrictEqual(['read-1', 'read-2', 'write']);
    expect(redis.sent.filter(({ via }) => via === 'client')).toStrictEqual([
      {
        via: 'client',
        commands: [['mget', [missedKey(EVERY_MINUTE, START_A)]]],
      },
    ]);
  });

  it('asks for the alarm key and the incident key of a stale marker, in that order', async () => {
    seedHealthy();
    const job = first(DAILY);
    const marker = markUnfinished(job);

    await run();

    expect(steps()).toStrictEqual(['read-1', 'read-2', 'write']);
    expect(
      redis.sent.find(({ via }) => via === 'client')?.commands,
    ).toStrictEqual([
      ['mget', [alarmedKey(job, marker), unfinishedKey(job, marker)]],
    ]);
  });

  it('sends no write before both reads have finished, and one write pipeline in all', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    markUnfinished(first(DAILY));

    await run();

    expect(steps()).toStrictEqual(['read-1', 'read-2', 'write']);
  });
});

// =============================================================
// What it files
// =============================================================

describe('cron-watchdog: a miss', () => {
  it('files one cron-missed event with the spec message, four tags, the per-job fingerprint and the extra fields', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);

    const { body } = await run();

    // 16:01 to 16:15: the ticks after the 16:00 start, up to now minus 5 minutes.
    expect(filed()).toStrictEqual([
      [
        `Cron ${EVERY_MINUTE} did not run: 15 scheduled runs missed after its run at ${iso(START_A)}`,
        eventContext(
          EVERY_MINUTE,
          'cron-missed',
          ['cron-missed', EVERY_MINUTE],
          {
            firstMissedTick: '2026-12-15T16:01:00.000Z',
            lastMissedTick: '2026-12-15T16:15:00.000Z',
            startAfterGap: 'none yet',
            k: 3,
            key: runsKey(EVERY_MINUTE),
          },
        ),
      ],
    ]);
    expect(body.status).toBe('success');
  });

  it('names the start after a closed gap in extra, and counts only that gap', async () => {
    seedHealthy();
    const before = Date.parse('2026-12-15T16:05:00.200Z');
    const after = Date.parse('2026-12-15T16:12:00.300Z');
    const latest = Date.parse('2026-12-15T16:15:00.100Z');
    putList(runsKey(EVERY_MINUTE), [latest, after, before]);

    await run();

    // 16:06 to 16:11 lie between the 16:05 and 16:12 runs. The 2 ticks between
    // the 16:12 and 16:15 runs are fewer than k.
    expect(filed()).toStrictEqual([
      [
        `Cron ${EVERY_MINUTE} did not run: 6 scheduled runs missed after its run at ${iso(before)}`,
        eventContext(
          EVERY_MINUTE,
          'cron-missed',
          ['cron-missed', EVERY_MINUTE],
          {
            firstMissedTick: '2026-12-15T16:06:00.000Z',
            lastMissedTick: '2026-12-15T16:11:00.000Z',
            startAfterGap: iso(after),
            k: 3,
            key: runsKey(EVERY_MINUTE),
          },
        ),
      ],
    ]);
  });

  it('files under none for a job with no run on record, with the other message', async () => {
    seedHealthy();
    neverRan(EVERY_MINUTE);

    await run();

    const [event] = filed();
    expect(event?.[0]).toMatch(
      new RegExp(
        `^Cron ${EVERY_MINUTE} did not run: \\d+ scheduled runs missed; it has no run on record$`,
      ),
    );
    expect(event?.[1].tags['cron.failure']).toBe('cron-missed');
    expect(redis.store.has(`cron:missed:${EVERY_MINUTE}:none`)).toBe(true);
  });

  it('sets the incident key with NX and the heartbeat TTL', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);

    await run();

    expect(pipelineOf('write')).toContainEqual([
      'set',
      `cron:missed:${EVERY_MINUTE}:${START_A}`,
      1,
      { ex: HEARTBEAT_TTL_S, nx: true },
    ]);
  });

  it('files an outage once however many runs see it, while the gap grows', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    await run();
    expect(filed()).toHaveLength(1);

    // Ten minutes on the open gap holds 10 more ticks, and is the same incident.
    reseed(NOW_MS + 10 * MIN, [EVERY_MINUTE]);
    const second = await run(NOW_MS + 10 * MIN);

    expect(second.body).toMatchObject({ status: 'success', newMisses: [] });
    expect(filed()).toHaveLength(1);
  });

  it('files the next outage again, under a new name, once the job has run in between', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    await run();

    // The job runs at 16:16, then stops: a later start names a new incident.
    const later = Date.parse('2026-12-15T16:16:00.200Z');
    putList(runsKey(EVERY_MINUTE), [later, START_A]);
    reseed(NOW_MS + 30 * MIN, [EVERY_MINUTE]);
    await run(NOW_MS + 30 * MIN);

    expect(filed()).toHaveLength(2);
    expect(filed()[1]?.[0]).toContain(`after its run at ${iso(later)}`);
  });
});

describe('cron-watchdog: an unfinished run', () => {
  it('files one cron-unfinished event with the spec message, four tags, the per-job fingerprint and the marker in extra', async () => {
    seedHealthy();
    const job = first(DAILY);
    const marker = markUnfinished(job);

    await run();

    expect(filed()).toStrictEqual([
      [
        `Cron ${job} started at ${iso(marker)} and never finished`,
        eventContext(job, 'cron-unfinished', ['cron-unfinished', job], {
          startedAt: iso(marker),
          key: runningKey(job),
        }),
      ],
    ]);
    expect(pipelineOf('write')).toContainEqual([
      'set',
      unfinishedKey(job, marker),
      1,
      { ex: HEARTBEAT_TTL_S, nx: true },
    ]);
  });

  it('files nothing on a later run that finds the same marker, and files again for a new marker', async () => {
    seedHealthy();
    const job = first(DAILY);
    markUnfinished(job);
    await run();
    expect(filed()).toHaveLength(1);

    reseed(NOW_MS + 10 * MIN);
    await run(NOW_MS + 10 * MIN);
    expect(filed()).toHaveLength(1);

    // A run ended, a later one started and died: a marker with a new value.
    const newer = NOW_MS + 5 * MIN;
    put(runningKey(job), newer);
    reseed(NOW_MS + 30 * MIN);
    await run(NOW_MS + 30 * MIN);
    expect(filed()).toHaveLength(2);
    expect(filed()[1]?.[0]).toBe(
      `Cron ${job} started at ${iso(newer)} and never finished`,
    );
  });

  it('files nothing for a marker 14 minutes old', async () => {
    seedHealthy();
    markUnfinished(first(DAILY), UNFINISHED_AFTER_MS - MIN);

    await run();

    expect(filed()).toStrictEqual([]);
    expect(steps()).toStrictEqual(['read-1', 'write']);
  });

  it('files nothing for a stale marker whose alarm key exists: the deadline alarm already reported that run', async () => {
    seedHealthy();
    const job = first(DAILY);
    const marker = markUnfinished(job);
    put(alarmedKey(job, marker), 1);

    const { body } = await run();

    expect(filed()).toStrictEqual([]);
    expect(body).toMatchObject({ status: 'success', newUnfinished: [] });
    // Nothing to report, so no incident key is set for it either.
    expect(redis.store.has(unfinishedKey(job, marker))).toBe(false);
  });

  it('files cron-unfinished for a stale marker when the alarm key holds a different run', async () => {
    seedHealthy();
    const job = first(DAILY);
    const marker = markUnfinished(job);
    put(alarmedKey(job, marker - DAY), 1);

    await run();

    expect(filed()).toHaveLength(1);
    expect(filed()[0]?.[0]).toBe(
      `Cron ${job} started at ${iso(marker)} and never finished`,
    );
  });
});

describe('cron-watchdog: a lost race and the mass event', () => {
  it('files nothing for an incident whose NX loses to another run, and still files the others', async () => {
    seedHealthy();
    const lost = DAILY[0];
    const won = DAILY[1];
    neverRan(lost!);
    neverRan(won!);
    // Between this run's second read and its write, another watchdog run sets
    // the first job's incident key.
    redis.state.beforeWrite = () => {
      put(missedKey(lost!, null), 1);
    };

    const { body } = await run();

    expect(
      filed().map(([, context]) => context.tags['cron.job']),
    ).toStrictEqual([won]);
    expect(body).toMatchObject({ status: 'success', massEvent: false });
    expect(body.newMisses).toHaveLength(1);
  });

  // The write's replies run misses first, then unfinished runs: each reply
  // must go back to its own incident, across that boundary.
  it('keeps each NX reply with its own incident: a lost miss does not hide an unfinished run that won', async () => {
    seedHealthy();
    const missed = DAILY[0]!;
    const stuck = DAILY[1]!;
    neverRan(missed);
    const marker = markUnfinished(stuck);
    redis.state.beforeWrite = () => {
      put(missedKey(missed, null), 1);
    };

    await run();

    expect(filed().map(([message]) => message)).toStrictEqual([
      `Cron ${stuck} started at ${iso(marker)} and never finished`,
    ]);
  });

  it('keeps each NX reply with its own incident: a lost unfinished run does not file the miss that won', async () => {
    seedHealthy();
    const missed = DAILY[0]!;
    const stuck = DAILY[1]!;
    neverRan(missed);
    const marker = markUnfinished(stuck);
    redis.state.beforeWrite = () => {
      put(unfinishedKey(stuck, marker), 1);
    };

    await run();

    expect(
      filed().map(([, context]) => [
        context.tags['cron.failure'],
        context.tags['cron.job'],
      ]),
    ).toStrictEqual([['cron-missed', missed]]);
  });

  /**
   * Jobs with an incident each: `unfinished` stale markers, and `misses` jobs
   * that never ran. Returns the jobs that never ran.
   */
  function incidents(misses: number, unfinished: number): string[] {
    seedHealthy();
    const marked = DAILY.slice(0, unfinished);
    for (const job of marked) markUnfinished(job);
    const missed = WATCHED.filter((job) => !marked.includes(job)).slice(
      0,
      misses,
    );
    missed.forEach(neverRan);
    return missed;
  }

  it('files 9 incidents as 9 events', async () => {
    incidents(6, 3);

    const { body } = await run();

    expect(filed()).toHaveLength(9);
    expect(filed().map(([, c]) => c.tags['cron.failure'])).not.toContain(
      'cron-watchdog-mass',
    );
    expect(body).toMatchObject({ massEvent: false });
  });

  it('files 10 incidents as one cron-watchdog-mass event and no per-job event', async () => {
    incidents(6, 4);

    const { body } = await run();

    expect(filed()).toHaveLength(1);
    const [message, context] = filed()[0]!;
    expect(message).toBe(
      'Cron watchdog: 10 incidents across 10 jobs (missed runs or runs that never finished)',
    );
    expect(context).toStrictEqual(
      eventContext(WATCHDOG, 'cron-watchdog-mass', ['cron-watchdog-mass'], {
        missedJobs: expect.any(Array) as unknown,
        unfinishedRuns: expect.any(Array) as unknown,
      }),
    );
    const extra = context.extra as {
      missedJobs: unknown[];
      unfinishedRuns: unknown[];
    };
    expect(extra.missedJobs).toHaveLength(6);
    expect(extra.unfinishedRuns).toHaveLength(4);
    expect(extra.missedJobs[0]).toStrictEqual({
      job: expect.any(String) as unknown,
      missed: expect.any(Number) as unknown,
      after: 'none',
    });
    expect(extra.unfinishedRuns[0]).toStrictEqual({
      job: first(DAILY),
      startedAt: iso(NOW_MS - 20 * MIN),
    });
    expect(body).toMatchObject({ status: 'success', massEvent: true });
  });

  it('still sets every per-job incident key under a mass event, so the next run files none of them', async () => {
    const missed = incidents(6, 4);
    await run();
    expect(filed()).toHaveLength(1);

    // Ten minutes on, the same jobs are still down and the others have run.
    reseed(NOW_MS + 10 * MIN, missed);
    await run(NOW_MS + 10 * MIN);

    expect(filed()).toHaveLength(1);
    const keys = [...redis.store.keys()];
    expect(keys.filter((key) => key.startsWith('cron:missed:'))).toHaveLength(
      6,
    );
    expect(
      keys.filter((key) => key.startsWith('cron:unfinished:')),
    ).toHaveLength(4);
  });

  it('counts misses alone the same way: 10 of them are one mass event with no unfinished runs', async () => {
    incidents(10, 0);

    await run();

    expect(filed()).toHaveLength(1);
    const [message, context] = filed()[0]!;
    expect(message).toBe(
      'Cron watchdog: 10 incidents across 10 jobs (missed runs or runs that never finished)',
    );
    expect(
      (context.extra as { unfinishedRuns: unknown[] }).unfinishedRuns,
    ).toStrictEqual([]);
  });

  it('counts a job once in the message when it brings two incidents: a miss and an unfinished run', async () => {
    seedHealthy();
    // Six misses and four unfinished runs, two of them on jobs that also missed:
    // 10 incidents on 8 jobs.
    const missed = DAILY.slice(0, 6);
    const stuck = DAILY.slice(4, 8);
    for (const job of missed) neverRan(job);
    for (const job of stuck) markUnfinished(job);

    const { body } = await run();

    expect(filed()).toHaveLength(1);
    expect(filed()[0]?.[0]).toBe(
      'Cron watchdog: 10 incidents across 8 jobs (missed runs or runs that never finished)',
    );
    expect(body).toMatchObject({ massEvent: true });
    const extra = filed()[0]![1].extra as {
      missedJobs: unknown[];
      unfinishedRuns: unknown[];
    };
    expect(extra.missedJobs).toHaveLength(6);
    expect(extra.unfinishedRuns).toHaveLength(4);
  });

  it('keeps the result under the Axiom meta cap even when every job missed and every daily job is unfinished', async () => {
    seedHealthy();
    for (const job of WATCHED) neverRan(job);
    for (const job of DAILY) markUnfinished(job);

    const { body } = await run();

    expect(body.newMisses).toHaveLength(WATCHED.length);
    expect((body.newUnfinished as unknown[]).length).toBeGreaterThan(10);
    const meta = JSON.stringify({
      newMisses: body.newMisses,
      newUnfinished: body.newUnfinished,
      massEvent: body.massEvent,
      malformed: body.malformed,
    });
    expect(meta.length).toBeLessThan(16_000);
  });
});

// =============================================================
// Failure modes (R4)
// =============================================================

describe('cron-watchdog: failures', () => {
  it('throws when the first read throws: the run is a 500, nothing is written and nothing is filed', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    const err = new Error('upstash read 1 is down');
    redis.state.fault = {
      when: (commands) => commands.some(([name]) => name === 'lrange'),
      err,
      landed: false,
    };

    const { res, body } = await run();

    expect(res._status).toBe(500);
    expect(body).toStrictEqual({ job: WATCHDOG, error: 'Internal error' });
    expect(steps()).toStrictEqual(['read-1']);
    expect(filed()).toStrictEqual([]);
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(reportCronRun).toHaveBeenCalledWith(
      WATCHDOG,
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('throws when the second read throws: the run is a 500, nothing is written and nothing is filed', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    const err = new Error('upstash read 2 is down');
    redis.state.fault = {
      when: (commands) =>
        commands.some(([name]) => name === 'mget') &&
        !commands.some(([name]) => name === 'lrange'),
      err,
      landed: false,
    };

    const { res } = await run();

    expect(res._status).toBe(500);
    expect(steps()).toStrictEqual(['read-1', 'read-2']);
    expect(filed()).toStrictEqual([]);
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(
      [...redis.store.keys()].filter((key) => key.startsWith('cron:missed')),
    ).toStrictEqual([]);
  });

  it('files every candidate when the write throws, then throws: the run is a 500 and reports an error', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    markUnfinished(first(DAILY));
    const err = new Error('upstash write is down');
    redis.state.fault = { ...failsOnWrite, err, landed: false };

    const { res, body } = await run();

    expect(res._status).toBe(500);
    expect(body).toStrictEqual({ job: WATCHDOG, error: 'Internal error' });
    expect(filed().map(([, c]) => c.tags['cron.failure'])).toStrictEqual([
      'cron-missed',
      'cron-unfinished',
    ]);
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(reportCronRun).toHaveBeenCalledWith(
      WATCHDOG,
      expect.objectContaining({ status: 'error' }),
    );
    // The wrapper files its own cron-exception event for the run as well.
    expect(
      captured().some(
        ([, context]) => context.tags['cron.failure'] === 'cron-exception',
      ),
    ).toBe(true);
  });

  it('files the events before it throws, so the throw cannot drop them', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    redis.state.fault = {
      ...failsOnWrite,
      err: new Error('upstash write is down'),
      landed: false,
    };

    await run();

    const firstCapture = Math.min(
      ...vi.mocked(Sentry.captureMessage).mock.invocationCallOrder,
    );
    const firstException = Math.min(
      ...vi.mocked(Sentry.captureException).mock.invocationCallOrder,
    );
    expect(firstCapture).toBeLessThan(firstException);
  });

  it('files a candidate whose NX landed with its reply lost, and a later run files nothing again', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    redis.state.fault = {
      ...failsOnWrite,
      err: new Error('the write timed out'),
      landed: true,
    };

    const failed = await run();

    expect(failed.res._status).toBe(500);
    expect(filed()).toHaveLength(1);
    expect(redis.store.has(missedKey(EVERY_MINUTE, START_A))).toBe(true);

    redis.state.fault = null;
    reseed(NOW_MS + 10 * MIN, [EVERY_MINUTE]);
    const later = await run(NOW_MS + 10 * MIN);

    expect(later.res._status).toBe(200);
    expect(filed()).toHaveLength(1);
  });

  it('leaves out a job whose incident key was already set when read, when the write throws', async () => {
    seedHealthy();
    const reported = DAILY[0]!;
    const fresh = DAILY[1]!;
    neverRan(reported);
    neverRan(fresh);
    put(missedKey(reported, null), 1);
    redis.state.fault = {
      ...failsOnWrite,
      err: new Error('upstash write is down'),
      landed: false,
    };

    await run();

    expect(
      filed().map(([, context]) => context.tags['cron.job']),
    ).toStrictEqual([fresh]);
  });

  it('leaves out a stale marker whose incident key was already set when read, when the write throws', async () => {
    seedHealthy();
    const reported = DAILY[0]!;
    const fresh = DAILY[1]!;
    put(unfinishedKey(reported, markUnfinished(reported)), 1);
    markUnfinished(fresh);
    redis.state.fault = {
      ...failsOnWrite,
      err: new Error('upstash write is down'),
      landed: false,
    };

    await run();

    expect(
      filed().map(([, context]) => context.tags['cron.job']),
    ).toStrictEqual([fresh]);
  });

  it('files one mass event for a mass of candidates when the write throws, then throws', async () => {
    seedHealthy();
    for (const job of WATCHED.slice(0, 10)) neverRan(job);
    redis.state.fault = {
      ...failsOnWrite,
      err: new Error('upstash write is down'),
      landed: false,
    };

    const { res } = await run();

    expect(res._status).toBe(500);
    expect(filed()).toHaveLength(1);
    expect(filed()[0]?.[1].tags['cron.failure']).toBe('cron-watchdog-mass');
  });

  describe('when filing an event throws', () => {
    // By the time an event is filed its NX key is set, so a later run would
    // never file it again: one throw must not skip the events after it.
    const err = new Error('the sentry transport is down');
    const throwOnce = () =>
      vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
        throw err;
      });

    /** What the run logged at `error` for an event it could not file. */
    function filingErrors(): Record<string, unknown>[] {
      return (
        vi.mocked(logger.error).mock.calls as unknown as [
          Record<string, unknown>,
          string,
        ][]
      )
        .filter(
          ([, message]) => message === 'cron watchdog: could not file event',
        )
        .map(([fields]) => fields);
    }

    it('still files the next miss, logs the one that threw with its job and key, and ends the run as an error', async () => {
      seedHealthy();
      const [a, b] = [DAILY[0]!, DAILY[1]!];
      neverRan(a);
      neverRan(b);
      throwOnce();

      const { res } = await run();

      // The first call threw; the second miss went out after it.
      expect(
        filed().map(([, context]) => context.tags['cron.job']),
      ).toStrictEqual([a, b]);
      expect(filingErrors()).toStrictEqual([
        { err, job: a, kind: 'cron-missed', key: missedKey(a, null) },
      ]);
      expect(res._status).toBe(500);
      expect(Sentry.captureException).toHaveBeenCalledWith(err);
      expect(reportCronRun).toHaveBeenCalledWith(
        WATCHDOG,
        expect.objectContaining({ status: 'error' }),
      );
      // Both incidents stay on record: neither is filed again by a later run.
      expect(redis.store.has(missedKey(a, null))).toBe(true);
      expect(redis.store.has(missedKey(b, null))).toBe(true);
    });

    it('still files the unfinished runs after a miss that threw', async () => {
      seedHealthy();
      const [missed, stuck] = [DAILY[0]!, DAILY[1]!];
      neverRan(missed);
      const marker = markUnfinished(stuck);
      throwOnce();

      const { res } = await run();

      expect(filed().map(([message]) => message)).toStrictEqual([
        expect.stringContaining(`Cron ${missed} did not run`),
        `Cron ${stuck} started at ${iso(marker)} and never finished`,
      ]);
      expect(res._status).toBe(500);
    });

    it('still files the next unfinished run, and logs the one that threw with its job and key', async () => {
      seedHealthy();
      const [a, b] = [DAILY[0]!, DAILY[1]!];
      const markerA = markUnfinished(a);
      markUnfinished(b);
      throwOnce();

      const { res } = await run();

      expect(
        filed().map(([, context]) => context.tags['cron.job']),
      ).toStrictEqual([a, b]);
      expect(filingErrors()).toStrictEqual([
        {
          err,
          job: a,
          kind: 'cron-unfinished',
          key: unfinishedKey(a, markerA),
        },
      ]);
      expect(res._status).toBe(500);
    });

    it('logs a mass event that threw with the keys of every incident in it, misses and unfinished runs', async () => {
      seedHealthy();
      const missed = DAILY.slice(0, 6);
      const stuck = DAILY.slice(6, 10);
      for (const job of missed) neverRan(job);
      const marker = markUnfinished(stuck[0]!);
      for (const job of stuck.slice(1)) markUnfinished(job);
      throwOnce();

      const { res } = await run();

      expect(filingErrors()).toStrictEqual([
        {
          err,
          job: WATCHDOG,
          kind: 'cron-watchdog-mass',
          keys: [
            ...missed.map((job) => missedKey(job, null)),
            ...stuck.map((job) => unfinishedKey(job, marker)),
          ],
        },
      ]);
      expect(res._status).toBe(500);
    });

    it('rethrows the write error, not the filing error, when both happen', async () => {
      seedHealthy();
      neverRan(DAILY[0]!);
      const writeErr = new Error('upstash write is down');
      redis.state.fault = { ...failsOnWrite, err: writeErr, landed: false };
      throwOnce();

      const { res } = await run();

      expect(res._status).toBe(500);
      expect(Sentry.captureException).toHaveBeenCalledWith(writeErr);
      expect(Sentry.captureException).not.toHaveBeenCalledWith(err);
      // The filing error is still logged: it is not lost behind the write's.
      expect(filingErrors()).toHaveLength(1);
    });

    it('answers success with no filing error logged when every event goes out', async () => {
      seedHealthy();
      neverRan(DAILY[0]!);

      const { res } = await run();

      expect(res._status).toBe(200);
      expect(filingErrors()).toStrictEqual([]);
    });
  });

  it('warns for each malformed value with its key and files no event for it', async () => {
    seedHealthy();
    const [a, b, c] = [DAILY[0]!, DAILY[1]!, DAILY[2]!];
    redis.store.set(runsKey(a), [
      'abc',
      ...(redis.store.get(runsKey(a)) as string[]),
    ]);
    put(runningKey(b), 'not a time');
    put(schedKey(c), { crontabs: 5 });
    redis.store.set(WATCHDOG_JOBS_KEY, '"nope"');

    const { body } = await run();

    const fieldsOfWarnings = vi.mocked(logger.warn).mock.calls as unknown as [
      Record<string, unknown>,
      string,
    ][];
    expect(fieldsOfWarnings.map(([fields]) => fields.key).sort()).toStrictEqual(
      [runsKey(a), runningKey(b), schedKey(c), WATCHDOG_JOBS_KEY].sort(),
    );
    expect(fieldsOfWarnings).toContainEqual([
      { key: runsKey(a), count: 1 },
      expect.any(String),
    ]);
    expect(filed()).toStrictEqual([]);
    expect(body).toMatchObject({ status: 'success', malformed: 4 });
    // A job list that cannot be read gives every job a new entry, since now.
    expect(stored(schedKey(c))).toStrictEqual({
      crontabs: crontabsString(cronCrontabs(c)),
      since: NOW_MS,
    });
  });

  it('treats a history entry of 1e20 as malformed, not as a crash: it warns with the key, files nothing for that job, and still reports another job miss', async () => {
    seedHealthy();
    const bad = DAILY[0]!;
    const missed = DAILY[1]!;
    // 1e20 is a finite number but no valid Date: the evaluator would throw on it.
    redis.store.set(runsKey(bad), [
      String(1e20),
      ...(redis.store.get(runsKey(bad)) as string[]),
    ]);
    neverRan(missed);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({ status: 'success', malformed: 1 });
    expect(logger.warn).toHaveBeenCalledWith(
      { key: runsKey(bad), count: 1 },
      expect.any(String),
    );
    expect(
      filed().map(([, context]) => context.tags['cron.job']),
    ).toStrictEqual([missed]);
    expect(redis.store.has(missedKey(bad, null))).toBe(false);
  });

  it.each([
    [
      'a marker',
      (job: string) => put(runningKey(job), 1e20),
      (job: string) => runningKey(job),
    ],
    [
      'a since',
      (job: string) =>
        put(schedKey(job), {
          crontabs: crontabsString(cronCrontabs(job)),
          since: 1e20,
        }),
      (job: string) => schedKey(job),
    ],
  ])(
    'treats %s of 1e20 as malformed, not as a crash: it warns with the key and files nothing',
    async (_what, plant, keyOf) => {
      seedHealthy();
      const bad = DAILY[0]!;
      plant(bad);

      const { res, body } = await run();

      expect(res._status).toBe(200);
      expect(body).toMatchObject({ status: 'success', malformed: 1 });
      expect(filed()).toStrictEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { key: keyOf(bad), count: 1 },
        expect.any(String),
      );
    },
  );

  it('treats a stored since later than now as malformed: it warns with the key, rewrites the entry to now, counts it and files no event', async () => {
    seedHealthy();
    const job = DAILY[0]!;
    // This job missed a run, and the entry's since sits a day ahead: left as it
    // is, the watchdog would be blind to the job until then.
    neverRan(job);
    put(schedKey(job), {
      crontabs: crontabsString(cronCrontabs(job)),
      since: NOW_MS + DAY,
    });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({ status: 'success', malformed: 1 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { key: schedKey(job), count: 1 },
      expect.any(String),
    );
    expect(stored(schedKey(job))).toStrictEqual({
      crontabs: crontabsString(cronCrontabs(job)),
      since: NOW_MS,
    });
    expect(filed()).toStrictEqual([]);
  });

  it('keeps a stored since equal to now: no warning, the entry is left alone', async () => {
    seedHealthy();
    const job = DAILY[0]!;
    const entry = {
      crontabs: crontabsString(cronCrontabs(job)),
      since: NOW_MS,
    };
    put(schedKey(job), entry);

    const { body } = await run();

    expect(body).toMatchObject({ status: 'success', malformed: 0 });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(stored(schedKey(job))).toStrictEqual(entry);
    // No entry was written for it: its since stands.
    const written = pipelineOf('write').filter(
      ([name, key]) => name === 'set' && key === schedKey(job),
    );
    expect(written).toStrictEqual([]);
  });

  it('logs nothing when every stored value is well formed', async () => {
    seedHealthy();

    await run();

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

// =============================================================
// `since`, the entries and the job list
// =============================================================

describe('cron-watchdog: since and the stored entries', () => {
  // cleanup-gexbot runs `15 12 * * 1-5`. Monday's run is on record and
  // Tuesday's 12:15 tick has no run, 15 minutes before this watchdog run.
  const JOB = 'cleanup-gexbot';
  const TUESDAY_1230 = Date.parse('2026-12-15T12:30:30Z');
  const MONDAY_START = Date.parse('2026-12-14T12:15:00.200Z');

  beforeEach(() => {
    seedHealthy(TUESDAY_1230);
    putList(runsKey(JOB), [MONDAY_START]);
  });

  it('reports a known job whose tick fell just after a deploy: its since is weeks old', async () => {
    await run(TUESDAY_1230);

    expect(filed()).toHaveLength(1);
    expect(filed()[0]?.[0]).toBe(
      `Cron ${JOB} did not run: 1 scheduled runs missed after its run at ${iso(MONDAY_START)}`,
    );
  });

  it('gives a job with no entry since = now, and does not count the tick before it', async () => {
    redis.store.delete(schedKey(JOB));

    const { body } = await run(TUESDAY_1230);

    expect(stored(schedKey(JOB))).toStrictEqual({
      crontabs: crontabsString(cronCrontabs(JOB)),
      since: TUESDAY_1230,
    });
    expect(body).toMatchObject({ status: 'success', newMisses: [] });
    expect(filed()).toStrictEqual([]);
  });

  it('gives a job whose crontabs changed since = now, and still skips its earlier tick on the next run', async () => {
    put(schedKey(JOB), {
      crontabs: '30 12 * * 1-5',
      since: TUESDAY_1230 - DAY,
    });

    await run(TUESDAY_1230);
    expect(stored(schedKey(JOB))).toMatchObject({ since: TUESDAY_1230 });

    // The 12:15 tick is earlier than since on every later run, too.
    reseed(TUESDAY_1230 + 10 * MIN, [JOB]);
    await run(TUESDAY_1230 + 10 * MIN);

    expect(filed()).toStrictEqual([]);
    expect(stored(schedKey(JOB))).toMatchObject({ since: TUESDAY_1230 });
  });

  it('gives a job missing from the stored job list since = now', async () => {
    put(
      WATCHDOG_JOBS_KEY,
      WATCHED.filter((job) => job !== JOB),
    );

    await run(TUESDAY_1230);

    expect(stored(schedKey(JOB))).toMatchObject({ since: TUESDAY_1230 });
    expect(filed()).toStrictEqual([]);
  });

  it('writes the job list on every run and writes no entry for an unchanged job', async () => {
    const entries = new Map(WATCHED.map((job) => [job, stored(schedKey(job))]));
    // The last run's list holds a job that has since left vercel.json.
    put(WATCHDOG_JOBS_KEY, [...WATCHED, 'a-retired-job']);

    await run(TUESDAY_1230);

    expect(stored(WATCHDOG_JOBS_KEY)).toStrictEqual(WATCHED);
    for (const job of WATCHED) {
      expect(stored(schedKey(job)), job).toStrictEqual(entries.get(job));
    }
    expect(
      pipelineOf('write').filter(([, key]) =>
        String(key).startsWith('cron:sched:'),
      ),
    ).toStrictEqual([]);
  });

  it('on a first run writes every entry with no TTL, in one pipeline, and files nothing', async () => {
    redis.store.clear();

    const { body } = await run(TUESDAY_1230);

    expect(body.status).toBe('success');
    expect(steps()).toStrictEqual(['read-1', 'write']);
    const sets = pipelineOf('write').filter(([, key]) =>
      String(key).startsWith('cron:sched:'),
    );
    expect(sets).toHaveLength(WATCHED.length);
    // `SET key value`: no options, so no TTL.
    for (const set of sets) expect(set).toHaveLength(3);
    expect(filed()).toStrictEqual([]);
  });
});

// =============================================================
// Its own status
// =============================================================

describe('cron-watchdog: its result', () => {
  it('answers success with the new misses and unfinished runs in the result, though it found some', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    const daily = first(DAILY);
    const marker = markUnfinished(daily);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      job: WATCHDOG,
      status: 'success',
      newMisses: [
        {
          job: EVERY_MINUTE,
          startBefore: START_A,
          missed: 15,
          firstTick: Date.parse('2026-12-15T16:01:00Z'),
          lastTick: Date.parse('2026-12-15T16:15:00Z'),
        },
      ],
      newUnfinished: [{ job: daily, marker }],
      massEvent: false,
      malformed: 0,
    });
    expect(reportCronRun).toHaveBeenCalledWith(
      WATCHDOG,
      expect.objectContaining({
        status: 'success',
        newMisses: body.newMisses,
        newUnfinished: body.newUnfinished,
      }),
    );
  });

  it('lists a miss on an empty history with a null start before it', async () => {
    seedHealthy();
    neverRan(EVERY_MINUTE);

    const { body } = await run();

    expect(body.newMisses).toStrictEqual([
      expect.objectContaining({ job: EVERY_MINUTE, startBefore: null }),
    ]);
  });

  it('lists only the incidents it filed, not the ones an earlier run already reported', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);
    await run();

    reseed(NOW_MS + 10 * MIN, [EVERY_MINUTE]);
    const { body } = await run(NOW_MS + 10 * MIN);

    expect(body).toMatchObject({ newMisses: [], newUnfinished: [] });
  });

  it('has its events flushed by the wrapper, after they are filed, with no flush of its own', async () => {
    seedHealthy();
    putList(runsKey(EVERY_MINUTE), [START_A]);

    await run();

    expect(Sentry.flush).toHaveBeenCalled();
    const lastCapture = Math.max(
      ...vi.mocked(Sentry.captureMessage).mock.invocationCallOrder,
    );
    const lastFlush = Math.max(
      ...vi.mocked(Sentry.flush).mock.invocationCallOrder,
    );
    expect(lastFlush).toBeGreaterThan(lastCapture);
  });
});

// =============================================================
// One outage, end to end, with the real crontabs
// =============================================================

describe('cron-watchdog: the 08:00 to 08:07 CT fetch-spx-candles-1m outage', () => {
  // CT is UTC-6 in December: 08:00 CT is 14:00 UTC, on a Monday. The job runs
  // every minute from 13:00 UTC; it has no run from 14:00 to 14:06 and is back
  // at 14:07. The watchdog runs every ten minutes, at :10 and :20.
  const T0 = Date.parse('2026-12-14T13:00:05Z');
  const AT_1410 = Date.parse('2026-12-14T14:10:05Z');
  const AT_1420 = Date.parse('2026-12-14T14:20:05Z');

  /** Per-minute starts, 200 ms after each tick from `from` back to 13:00 UTC, newest first. */
  function starts(from: string, downTo = '2026-12-14T13:00:00Z'): number[] {
    const out: number[] = [];
    for (let t = Date.parse(from); t >= Date.parse(downTo); t -= MIN) {
      out.push(t + 200);
    }
    return out;
  }

  it('is reported once across two watchdog runs', async () => {
    // Run 0, at 13:00, sees every job for the first time and files nothing.
    await run(T0);
    expect(filed()).toStrictEqual([]);

    // 14:10: no run from 14:00 to 14:06, back at 14:07.
    reseed(AT_1410);
    const backAt = Date.parse('2026-12-14T14:07:00.300Z');
    const history = [backAt, ...starts('2026-12-14T13:59:00Z')].slice(0, 64);
    putList(runsKey(EVERY_MINUTE), history);
    const run1410 = await run(AT_1410);

    const before = Date.parse('2026-12-14T13:59:00.200Z');
    expect(filed()).toStrictEqual([
      [
        `Cron ${EVERY_MINUTE} did not run: 7 scheduled runs missed after its run at ${iso(before)}`,
        eventContext(
          EVERY_MINUTE,
          'cron-missed',
          ['cron-missed', EVERY_MINUTE],
          {
            firstMissedTick: '2026-12-14T14:00:00.000Z',
            lastMissedTick: '2026-12-14T14:06:00.000Z',
            startAfterGap: iso(backAt),
            k: 3,
            key: runsKey(EVERY_MINUTE),
          },
        ),
      ],
    ]);
    expect(run1410.body).toMatchObject({
      status: 'success',
      newMisses: [
        {
          job: EVERY_MINUTE,
          startBefore: before,
          missed: 7,
          firstTick: Date.parse('2026-12-14T14:00:00Z'),
          lastTick: Date.parse('2026-12-14T14:06:00Z'),
        },
      ],
    });

    // 14:20: the gap is still inside the 30-minute look-back and is found
    // again, but its incident key says it was reported.
    reseed(AT_1420, [EVERY_MINUTE]);
    putList(
      runsKey(EVERY_MINUTE),
      [
        ...starts('2026-12-14T14:15:00Z', '2026-12-14T14:08:00Z'),
        ...history,
      ].slice(0, 64),
    );
    const run1420 = await run(AT_1420);

    expect(filed()).toHaveLength(1);
    expect(run1420.body).toMatchObject({
      status: 'success',
      newMisses: [],
      newUnfinished: [],
    });
    expect(redis.store.has(missedKey(EVERY_MINUTE, before))).toBe(true);
    expect(redis.sent.some(({ via }) => via === 'client')).toBe(true);
  });
});
