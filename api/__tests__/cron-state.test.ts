// @vitest-environment node

/**
 * The per-run state the cron wrappers keep in Upstash: a history of start
 * times, a "still running" marker and a failure streak, plus the key that
 * names a run the deadline alarm counted. Spec:
 * docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1c item 3
 * (State store) and the "state module" bullets of its Tests list, and Phase 1d
 * items 3.1 and 3.5 ("In 1c's modules" in its Tests list), then the watchdog's
 * three helpers (items 1, 3.4 to 3.8 and 4): the two reads and the one write
 * pipeline, which make one attempt each and throw on any Upstash error.
 *
 * `limiterRedis` is mocked at the module boundary with a pipeline that records
 * each chained command and its arguments, and whose `exec` each test scripts.
 * Time is fake, so the 250 ms waits between attempts cost nothing and can be
 * measured to the millisecond.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RecordedCommand = [name: string, ...args: unknown[]];

const { mockPipeline, newPipeline, mockExec, mockMget, pipelines } = vi.hoisted(
  () => {
    /** The commands of every pipeline built, in the order it was built. */
    const pipelines: RecordedCommand[][] = [];
    const mockExec =
      vi.fn<(commands: RecordedCommand[]) => Promise<unknown[]>>();

    // Chained like Upstash's Pipeline: each command is added to the pipeline and
    // the same pipeline comes back.
    class FakePipeline {
      commands: RecordedCommand[] = [];
      constructor() {
        pipelines.push(this.commands);
      }
      set(...args: unknown[]) {
        this.commands.push(['set', ...args]);
        return this;
      }
      del(...args: unknown[]) {
        this.commands.push(['del', ...args]);
        return this;
      }
      incr(...args: unknown[]) {
        this.commands.push(['incr', ...args]);
        return this;
      }
      expire(...args: unknown[]) {
        this.commands.push(['expire', ...args]);
        return this;
      }
      lpush(...args: unknown[]) {
        this.commands.push(['lpush', ...args]);
        return this;
      }
      ltrim(...args: unknown[]) {
        this.commands.push(['ltrim', ...args]);
        return this;
      }
      lrange(...args: unknown[]) {
        this.commands.push(['lrange', ...args]);
        return this;
      }
      mget(...args: unknown[]) {
        this.commands.push(['mget', ...args]);
        return this;
      }
      exec() {
        return mockExec(this.commands);
      }
    }

    const newPipeline = () => new FakePipeline();
    // The client's own MGET, which the second read sends outside a pipeline.
    const mockMget = vi.fn<(keys: string[]) => Promise<unknown>>();
    return {
      mockPipeline: vi.fn(newPipeline),
      newPipeline,
      mockExec,
      mockMget,
      pipelines,
    };
  },
);

const { mockFlush, mockStateFailed, mockWarn } = vi.hoisted(() => ({
  mockFlush: vi.fn(),
  mockStateFailed: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../_lib/redis.js', () => ({
  limiterRedis: { pipeline: mockPipeline, mget: mockMget },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { flush: mockFlush },
  metrics: { cronStateFailed: mockStateFailed },
}));

vi.mock('../_lib/logger.js', () => ({ default: { warn: mockWarn } }));

import {
  RUNS_KEPT,
  WATCHDOG_JOBS_KEY,
  countCronFailure,
  endCronPart,
  endCronRun,
  missedKey,
  readKeysPresent,
  readWatchdogState,
  startCronRun,
  unfinishedKey,
  writeWatchdogState,
} from '../_lib/cron-state.js';

const JOB = 'fetch-spx-candles-1m';
const NOW = new Date('2026-12-14T15:00:00Z');
// The start the wrapper read, 30 s before the clock the code sees, so a write
// that read the clock again would not match it.
const STARTED_AT_MS = NOW.getTime() - 30_000;
const STARTED = String(STARTED_AT_MS);
const HEARTBEAT_TTL_S = 15 * 86_400;
const STATE_RETRY_MS = 250;
const FLUSH_MS = 2_000;
const FAILURE_MESSAGE = 'cron state write failed';

const RUNS = `cron:runs:${JOB}`;
const RUNNING = `cron:running:${JOB}`;
const STREAK = `cron:streak:${JOB}`;
const ALARMED = `cron:alarmed:${JOB}:${STARTED_AT_MS}`;

// A part's streak (`endCronPart`): one key per job, part and trading day, kept
// two days, not the 15 of the other keys.
const PART_JOB = 'fetch-strike-iv';
const PART = 'SPXW';
const DAY = '2026-12-14';
const PART_STREAK_TTL_S = 2 * 86_400;
const PART_STREAK = `cron:part-streak:${PART_JOB}:${PART}:${DAY}`;

/** What Redis answers each command with, when a test scripts nothing else. */
const REPLY: Record<string, unknown> = {
  set: 'OK',
  del: 1,
  incr: 1,
  expire: 1,
  lpush: 1,
  ltrim: 'OK',
};

/** Let every pending timer run, then wait for the call: for a call that retries. */
async function settle<T>(call: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return call;
}

/** The pipelines that carry an INCR. */
function incrPipelines(): RecordedCommand[][] {
  return pipelines.filter((commands) =>
    commands.some(([name]) => name === 'incr'),
  );
}

/** Make the next `n` pipeline executions fail with a numbered error. */
function failExecs(n: number): Error[] {
  const errors = Array.from(
    { length: n },
    (_, i) => new Error(`attempt ${i + 1}`),
  );
  for (const err of errors) mockExec.mockRejectedValueOnce(err);
  return errors;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv('VERCEL_ENV', 'production');
  pipelines.length = 0;
  mockPipeline.mockReset();
  mockPipeline.mockImplementation(newPipeline);
  mockExec.mockReset();
  mockExec.mockImplementation(async (commands) =>
    commands.map(([name]) => REPLY[name]),
  );
  mockMget.mockReset();
  mockFlush.mockReset();
  mockFlush.mockResolvedValue(true);
  mockStateFailed.mockReset();
  mockWarn.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// =============================================================
// The production gate
// =============================================================

describe.each([['development'], ['preview'], [undefined]])(
  'when VERCEL_ENV is %s',
  (env) => {
    beforeEach(() => {
      vi.stubEnv('VERCEL_ENV', env);
    });

    afterEach(() => {
      expect(mockPipeline).not.toHaveBeenCalled();
      expect(mockWarn).not.toHaveBeenCalled();
      expect(mockStateFailed).not.toHaveBeenCalled();
      expect(mockFlush).not.toHaveBeenCalled();
    });

    it('startCronRun makes no Redis call and resolves undefined', async () => {
      await expect(startCronRun(JOB, STARTED_AT_MS)).resolves.toBeUndefined();
    });

    it.each(['ok', 'failed', 'counted'] as const)(
      'endCronRun(%s) makes no Redis call and resolves null, the unknown streak',
      async (outcome) => {
        await expect(endCronRun(JOB, outcome)).resolves.toBeNull();
      },
    );

    it('countCronFailure makes no Redis call and resolves null', async () => {
      await expect(countCronFailure(JOB, STARTED_AT_MS)).resolves.toBeNull();
    });

    it.each(['ok', 'failed'] as const)(
      'endCronPart(%s) makes no Redis call and resolves null, the unknown streak',
      async (outcome) => {
        await expect(
          endCronPart(PART_JOB, PART, DAY, outcome),
        ).resolves.toBeNull();
      },
    );
  },
);

// =============================================================
// startCronRun
// =============================================================

describe('startCronRun', () => {
  it('sends one pipeline: LPUSH, LTRIM, EXPIRE of the history, then the marker with NX, and nothing else', async () => {
    await expect(startCronRun(JOB, STARTED_AT_MS)).resolves.toBeUndefined();

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(pipelines).toStrictEqual([
      [
        ['lpush', RUNS, STARTED],
        ['ltrim', RUNS, 0, 63],
        ['expire', RUNS, HEARTBEAT_TTL_S],
        ['set', RUNNING, STARTED, { ex: HEARTBEAT_TTL_S, nx: true }],
      ],
    ]);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('keeps RUNS_KEPT starts: the LTRIM runs from 0 to RUNS_KEPT - 1', async () => {
    expect(RUNS_KEPT).toBe(64);

    await startCronRun(JOB, STARTED_AT_MS);

    expect(pipelines[0]?.[1]).toStrictEqual(['ltrim', RUNS, 0, RUNS_KEPT - 1]);
  });

  it('pushes and marks the start it is given, as a decimal string, and never reads the clock for it', async () => {
    // The clock reads NOW, 30 s after the start the caller names.
    expect(Date.now()).not.toBe(STARTED_AT_MS);

    await startCronRun(JOB, STARTED_AT_MS);

    const [push, , , marker] = pipelines[0] ?? [];
    expect(push?.[2]).toBe('1797260370000');
    expect(marker?.[2]).toBe('1797260370000');
  });

  it('names the history and the marker by job, so two jobs share nothing', async () => {
    await startCronRun('other-job', STARTED_AT_MS);

    const [push, trim, expire, marker] = pipelines[0] ?? [];
    expect(push?.[1]).toBe('cron:runs:other-job');
    expect(trim?.[1]).toBe('cron:runs:other-job');
    expect(expire?.[1]).toBe('cron:runs:other-job');
    expect(marker?.[1]).toBe('cron:running:other-job');
  });

  it('no longer writes the heartbeat key', async () => {
    await startCronRun(JOB, STARTED_AT_MS);

    const commands = pipelines.flat();
    expect(
      commands.filter(([, key]) => String(key).startsWith('cron:hb')),
    ).toStrictEqual([]);
    // The marker's SET is the only one.
    expect(commands.filter(([name]) => name === 'set')).toHaveLength(1);
  });

  it('retries 250 ms after a failed attempt and stops at the first success', async () => {
    failExecs(1);

    const run = startCronRun(JOB, STARTED_AT_MS);
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS - 1);
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await expect(run).resolves.toBeUndefined();

    await vi.runAllTimersAsync();
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('sends the same commands again on a retry, with the start it was given and not the clock', async () => {
    failExecs(1);

    const run = startCronRun(JOB, STARTED_AT_MS);
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    await run;

    expect(Date.now()).toBe(NOW.getTime() + STATE_RETRY_MS);
    expect(pipelines).toHaveLength(2);
    expect(pipelines[1]).toStrictEqual(pipelines[0]);
    // A first attempt that landed and lost its reply is pushed again: the same
    // value twice, which the watchdog reads as one start.
    expect(pipelines[1]?.[0]).toStrictEqual(['lpush', RUNS, STARTED]);
  });

  it('makes exactly three attempts, 250 ms apart, then logs, counts, flushes and resolves', async () => {
    const errors = failExecs(3);

    const run = startCronRun(JOB, STARTED_AT_MS);
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(mockPipeline).toHaveBeenCalledTimes(3);
    await expect(run).resolves.toBeUndefined();
    await vi.runAllTimersAsync();

    expect(mockPipeline).toHaveBeenCalledTimes(3);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: errors[2], job: JOB, op: 'start' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'start');
    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
  });

  it('reports in the order log, count, flush', async () => {
    failExecs(3);

    await settle(startCronRun(JOB, STARTED_AT_MS));

    const order = [mockWarn, mockStateFailed, mockFlush].map(
      (mock) => mock.mock.invocationCallOrder[0],
    );
    expect(order).toEqual([...order].sort((a, b) => (a ?? 0) - (b ?? 0)));
    expect(order.every((n) => n != null)).toBe(true);
  });

  it('does not resolve until the flush has', async () => {
    failExecs(3);
    let release: () => void = () => {};
    mockFlush.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        release = () => resolve(true);
      }),
    );
    let settled = false;

    const run = startCronRun(JOB, STARTED_AT_MS).then(() => {
      settled = true;
    });
    await vi.runAllTimersAsync();
    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    release();
    await run;
    expect(settled).toBe(true);
  });
});

// =============================================================
// endCronRun: a good end, and a counted one
// =============================================================

describe("endCronRun 'ok'", () => {
  it('sends the two DELs in one pipeline and resolves null', async () => {
    await expect(endCronRun(JOB, 'ok')).resolves.toBeNull();

    expect(pipelines).toStrictEqual([
      [
        ['del', RUNNING],
        ['del', STREAK],
      ],
    ]);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('retries 250 ms after a failed attempt and stops at the first success', async () => {
    failExecs(1);

    const run = endCronRun(JOB, 'ok');
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS - 1);
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await expect(run).resolves.toBeNull();

    expect(pipelines[1]).toStrictEqual(pipelines[0]);
    expect(mockStateFailed).not.toHaveBeenCalled();
  });

  it('makes exactly three attempts, then reports end-ok and resolves null', async () => {
    const errors = failExecs(3);

    await expect(settle(endCronRun(JOB, 'ok'))).resolves.toBeNull();

    expect(mockPipeline).toHaveBeenCalledTimes(3);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: errors[2], job: JOB, op: 'end-ok' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'end-ok');
    expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
  });
});

describe("endCronRun 'counted'", () => {
  it('sends one DEL of the marker, and leaves the streak alone', async () => {
    await expect(endCronRun(JOB, 'counted')).resolves.toBeNull();

    expect(pipelines).toStrictEqual([[['del', RUNNING]]]);
  });

  it('retries a failed attempt 250 ms later', async () => {
    failExecs(2);

    const run = endCronRun(JOB, 'counted');
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(mockPipeline).toHaveBeenCalledTimes(3);
    await expect(run).resolves.toBeNull();

    expect(pipelines).toStrictEqual([
      [['del', RUNNING]],
      [['del', RUNNING]],
      [['del', RUNNING]],
    ]);
    expect(mockStateFailed).not.toHaveBeenCalled();
  });

  it('makes exactly three attempts, then reports end-counted and resolves null', async () => {
    const errors = failExecs(3);

    await expect(settle(endCronRun(JOB, 'counted'))).resolves.toBeNull();

    expect(mockPipeline).toHaveBeenCalledTimes(3);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: errors[2], job: JOB, op: 'end-counted' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'end-counted');
    expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
  });
});

// =============================================================
// endCronRun: a failed end
// =============================================================

describe("endCronRun 'failed'", () => {
  it('sends DEL, INCR and EXPIRE in one pipeline and returns the new streak', async () => {
    mockExec.mockResolvedValueOnce([1, 4, 1]);

    await expect(endCronRun(JOB, 'failed')).resolves.toBe(4);

    expect(pipelines).toStrictEqual([
      [
        ['del', RUNNING],
        ['incr', STREAK],
        ['expire', STREAK, HEARTBEAT_TTL_S],
      ],
    ]);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('makes one attempt at the INCR, returns null on an error, and reports end-failed', async () => {
    const [err] = failExecs(1);

    await expect(settle(endCronRun(JOB, 'failed'))).resolves.toBeNull();

    expect(incrPipelines()).toHaveLength(1);
    expect(mockWarn).toHaveBeenCalledWith(
      { err, job: JOB, op: 'end-failed' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'end-failed');
    expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
  });

  it('then retries the DEL of the marker alone, 250 ms later, and never the INCR', async () => {
    failExecs(1);

    const run = endCronRun(JOB, 'failed');
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS - 1);
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await expect(run).resolves.toBeNull();
    await vi.runAllTimersAsync();

    expect(pipelines).toHaveLength(2);
    expect(pipelines[1]).toStrictEqual([['del', RUNNING]]);
    expect(incrPipelines()).toHaveLength(1);
  });

  it('retries that DEL up to twice more, counts end-failed once, and still returns null', async () => {
    const [err] = failExecs(3);

    const run = endCronRun(JOB, 'failed');
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(mockPipeline).toHaveBeenCalledTimes(3);
    await expect(run).resolves.toBeNull();
    await vi.runAllTimersAsync();

    expect(pipelines).toStrictEqual([
      [
        ['del', RUNNING],
        ['incr', STREAK],
        ['expire', STREAK, HEARTBEAT_TTL_S],
      ],
      [['del', RUNNING]],
      [['del', RUNNING]],
    ]);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      { err, job: JOB, op: 'end-failed' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockFlush).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['text', 'x'],
    ['null', null],
    ['undefined', undefined],
    ['a fraction', 1.5],
    ['zero', 0],
  ])(
    'treats an INCR reply of %s as an unknown streak',
    async (_name, reply) => {
      mockExec.mockResolvedValueOnce([1, reply, 1]);

      await expect(settle(endCronRun(JOB, 'failed'))).resolves.toBeNull();

      expect(incrPipelines()).toHaveLength(1);
      expect(mockStateFailed).toHaveBeenCalledTimes(1);
      expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'end-failed');
    },
  );
});

// =============================================================
// countCronFailure
// =============================================================

describe('countCronFailure', () => {
  it('sends INCR, EXPIRE and the alarmed key in one pipeline and returns the new streak', async () => {
    mockExec.mockResolvedValueOnce([7, 1, 'OK']);

    await expect(countCronFailure(JOB, STARTED_AT_MS)).resolves.toBe(7);

    expect(pipelines).toStrictEqual([
      [
        ['incr', STREAK],
        ['expire', STREAK, HEARTBEAT_TTL_S],
        ['set', ALARMED, 1, { ex: HEARTBEAT_TTL_S }],
      ],
    ]);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('names the alarmed key by job and by the run it is given, one key for each run', async () => {
    await countCronFailure(JOB, STARTED_AT_MS);
    await countCronFailure(JOB, STARTED_AT_MS + 86_400_000);
    await countCronFailure('other-job', STARTED_AT_MS);

    const alarmedKeys = pipelines.map(
      (commands) => commands.find(([name]) => name === 'set')?.[1],
    );
    expect(alarmedKeys).toStrictEqual([
      'cron:alarmed:fetch-spx-candles-1m:1797260370000',
      'cron:alarmed:fetch-spx-candles-1m:1797346770000',
      'cron:alarmed:other-job:1797260370000',
    ]);
  });

  it('sets the alarmed key without NX, so a repeat of the same run stays one key', async () => {
    await countCronFailure(JOB, STARTED_AT_MS);

    const alarmed = pipelines[0]?.find(([name]) => name === 'set');
    expect(alarmed?.[3]).toStrictEqual({ ex: HEARTBEAT_TTL_S });
  });

  it('leaves the marker and the history alone', async () => {
    await countCronFailure(JOB, STARTED_AT_MS);

    const touched = (pipelines[0] ?? []).map(([, key]) => String(key));
    expect(touched.some((key) => key.startsWith('cron:running'))).toBe(false);
    expect(touched.some((key) => key.startsWith('cron:runs'))).toBe(false);
  });

  it('makes one attempt only, returns null on an error and reports count, leaving the flush to its caller', async () => {
    const [err] = failExecs(1);

    await expect(
      settle(countCronFailure(JOB, STARTED_AT_MS)),
    ).resolves.toBeNull();

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      { err, job: JOB, op: 'count' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'count');
    // Its one caller, the deadline alarm, flushes straight after inside the
    // same waitUntil promise; a flush here would push the alarm's work past
    // its 5 s lead.
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it.each([
    ['text', 'x'],
    ['null', null],
    ['a fraction', 2.5],
    ['zero', 0],
  ])(
    'treats an INCR reply of %s as an unknown streak',
    async (_name, reply) => {
      mockExec.mockResolvedValueOnce([reply, 1, 'OK']);

      await expect(
        settle(countCronFailure(JOB, STARTED_AT_MS)),
      ).resolves.toBeNull();

      expect(mockPipeline).toHaveBeenCalledTimes(1);
      expect(mockStateFailed).toHaveBeenCalledWith(JOB, 'count');
      expect(mockFlush).not.toHaveBeenCalled();
    },
  );
});

// =============================================================
// endCronPart: a part's failure streak, one key per trading day
// =============================================================

describe("endCronPart 'failed'", () => {
  it('sends INCR and EXPIRE of the day key in one pipeline and returns the new streak', async () => {
    mockExec.mockResolvedValueOnce([3, 1]);

    await expect(endCronPart(PART_JOB, PART, DAY, 'failed')).resolves.toBe(3);

    expect(pipelines).toStrictEqual([
      [
        ['incr', PART_STREAK],
        ['expire', PART_STREAK, PART_STREAK_TTL_S],
      ],
    ]);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('starts the streak at 1 when the key is new', async () => {
    // The default Redis reply to an INCR is 1.
    await expect(endCronPart(PART_JOB, PART, DAY, 'failed')).resolves.toBe(1);
  });

  it('expires the key after two days, not the fifteen of the wrappers own keys', async () => {
    await endCronPart(PART_JOB, PART, DAY, 'failed');

    const expire = pipelines[0]?.find(([name]) => name === 'expire');
    expect(expire?.[2]).toBe(172_800);
    expect(expire?.[2]).not.toBe(HEARTBEAT_TTL_S);
  });

  it('names the key by job, part and day, so two days use two keys', async () => {
    await endCronPart(PART_JOB, PART, '2026-12-14', 'failed');
    await endCronPart(PART_JOB, PART, '2026-12-15', 'failed');
    await endCronPart(PART_JOB, 'NDXP', '2026-12-15', 'failed');
    await endCronPart('other-job', PART, '2026-12-15', 'failed');

    const keys = pipelines.map(
      (commands) => commands.find(([name]) => name === 'incr')?.[1],
    );
    expect(keys).toStrictEqual([
      'cron:part-streak:fetch-strike-iv:SPXW:2026-12-14',
      'cron:part-streak:fetch-strike-iv:SPXW:2026-12-15',
      'cron:part-streak:fetch-strike-iv:NDXP:2026-12-15',
      'cron:part-streak:other-job:SPXW:2026-12-15',
    ]);
  });

  it('leaves the wrapper keys alone', async () => {
    await endCronPart(PART_JOB, PART, DAY, 'failed');

    const touched = (pipelines[0] ?? []).map(([, key]) => String(key));
    expect(touched.every((key) => key.startsWith('cron:part-streak:'))).toBe(
      true,
    );
  });

  it('makes one attempt only, returns null on an error, reports part and flushes', async () => {
    const [err] = failExecs(1);

    await expect(
      settle(endCronPart(PART_JOB, PART, DAY, 'failed')),
    ).resolves.toBeNull();

    // The INCR is never retried: a retry after a lost reply would count one
    // run twice.
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(incrPipelines()).toHaveLength(1);
    expect(mockWarn).toHaveBeenCalledWith(
      { err, job: PART_JOB, op: 'part' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockStateFailed).toHaveBeenCalledWith(PART_JOB, 'part');
    expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
  });

  it.each([
    ['text', 'x'],
    ['null', null],
    ['undefined', undefined],
    ['a fraction', 1.5],
    ['zero', 0],
  ])(
    'treats an INCR reply of %s as an unknown streak',
    async (_name, reply) => {
      mockExec.mockResolvedValueOnce([reply, 1]);

      await expect(
        settle(endCronPart(PART_JOB, PART, DAY, 'failed')),
      ).resolves.toBeNull();

      expect(mockPipeline).toHaveBeenCalledTimes(1);
      expect(mockStateFailed).toHaveBeenCalledTimes(1);
      expect(mockStateFailed).toHaveBeenCalledWith(PART_JOB, 'part');
      expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
    },
  );
});

describe("endCronPart 'ok'", () => {
  it('sends one DEL of the day key, and touches no other key', async () => {
    await expect(endCronPart(PART_JOB, PART, DAY, 'ok')).resolves.toBeNull();

    expect(pipelines).toStrictEqual([[['del', PART_STREAK]]]);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockStateFailed).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it('resolves null whatever the DEL replies, since a good run has no streak', async () => {
    mockExec.mockResolvedValueOnce([5]);

    await expect(endCronPart(PART_JOB, PART, DAY, 'ok')).resolves.toBeNull();
  });

  it('retries 250 ms after a failed attempt and stops at the first success', async () => {
    failExecs(1);

    const run = endCronPart(PART_JOB, PART, DAY, 'ok');
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS - 1);
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockPipeline).toHaveBeenCalledTimes(2);
    await expect(run).resolves.toBeNull();

    expect(pipelines[1]).toStrictEqual(pipelines[0]);
    expect(mockStateFailed).not.toHaveBeenCalled();
  });

  it('makes exactly three attempts, then reports part and resolves null', async () => {
    const errors = failExecs(3);

    await expect(
      settle(endCronPart(PART_JOB, PART, DAY, 'ok')),
    ).resolves.toBeNull();

    expect(mockPipeline).toHaveBeenCalledTimes(3);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: errors[2], job: PART_JOB, op: 'part' },
      FAILURE_MESSAGE,
    );
    expect(mockStateFailed).toHaveBeenCalledTimes(1);
    expect(mockStateFailed).toHaveBeenCalledWith(PART_JOB, 'part');
    expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
  });
});

// =============================================================
// Never rejects
// =============================================================

describe('never rejects', () => {
  const calls: {
    name: string;
    call: () => Promise<unknown>;
    want: unknown;
    op: string;
    pipelineCalls: number;
    /** Whether it flushes the failure itself; the alarm flushes for the count. */
    flushes: boolean;
  }[] = [
    {
      name: 'startCronRun',
      call: () => startCronRun(JOB, STARTED_AT_MS),
      want: undefined,
      op: 'start',
      pipelineCalls: 3,
      flushes: true,
    },
    {
      name: "endCronRun 'ok'",
      call: () => endCronRun(JOB, 'ok'),
      want: null,
      op: 'end-ok',
      pipelineCalls: 3,
      flushes: true,
    },
    {
      name: "endCronRun 'counted'",
      call: () => endCronRun(JOB, 'counted'),
      want: null,
      op: 'end-counted',
      pipelineCalls: 3,
      flushes: true,
    },
    {
      // The INCR attempt, then the marker's DEL up to twice more.
      name: "endCronRun 'failed'",
      call: () => endCronRun(JOB, 'failed'),
      want: null,
      op: 'end-failed',
      pipelineCalls: 3,
      flushes: true,
    },
    {
      name: 'countCronFailure',
      call: () => countCronFailure(JOB, STARTED_AT_MS),
      want: null,
      op: 'count',
      pipelineCalls: 1,
      flushes: false,
    },
    {
      // One attempt: the INCR is never retried.
      name: "endCronPart 'failed'",
      call: () => endCronPart(JOB, PART, DAY, 'failed'),
      want: null,
      op: 'part',
      pipelineCalls: 1,
      flushes: true,
    },
    {
      name: "endCronPart 'ok'",
      call: () => endCronPart(JOB, PART, DAY, 'ok'),
      want: null,
      op: 'part',
      pipelineCalls: 3,
      flushes: true,
    },
  ];

  it.each(calls)(
    'when $name cannot even build a pipeline, it still resolves and reports',
    async ({ call, want, op, pipelineCalls, flushes }) => {
      const err = new Error('Redis client is not configured');
      mockPipeline.mockImplementation(() => {
        throw err;
      });

      await expect(settle(call())).resolves.toBe(want);

      expect(mockPipeline).toHaveBeenCalledTimes(pipelineCalls);
      expect(mockWarn).toHaveBeenCalledWith(
        { err, job: JOB, op },
        FAILURE_MESSAGE,
      );
      expect(mockStateFailed).toHaveBeenCalledWith(JOB, op);
      if (flushes) {
        expect(mockFlush).toHaveBeenCalledWith(FLUSH_MS);
      } else {
        expect(mockFlush).not.toHaveBeenCalled();
      }
    },
  );

  describe('when reporting a lost write', () => {
    beforeEach(() => {
      failExecs(3);
    });

    it('a throwing metric still resolves, and the flush still runs', async () => {
      mockStateFailed.mockImplementation(() => {
        throw new Error('metrics broke');
      });

      await expect(
        settle(startCronRun(JOB, STARTED_AT_MS)),
      ).resolves.toBeUndefined();

      expect(mockWarn).toHaveBeenCalledTimes(1);
      expect(mockFlush).toHaveBeenCalledTimes(1);
    });

    it('a rejecting flush still resolves', async () => {
      mockFlush.mockRejectedValue(new Error('flush failed'));

      await expect(
        settle(startCronRun(JOB, STARTED_AT_MS)),
      ).resolves.toBeUndefined();

      expect(mockStateFailed).toHaveBeenCalledTimes(1);
    });

    it('a throwing logger still resolves, and the metric and flush still run', async () => {
      mockWarn.mockImplementation(() => {
        throw new Error('logger broke');
      });

      await expect(
        settle(startCronRun(JOB, STARTED_AT_MS)),
      ).resolves.toBeUndefined();

      expect(mockStateFailed).toHaveBeenCalledTimes(1);
      expect(mockFlush).toHaveBeenCalledTimes(1);
    });
  });
});

// =============================================================
// The watchdog's helpers (1d)
// =============================================================

const OTHER_JOB = 'backup-tables';
const WATCHED = [JOB, OTHER_JOB];
const SCHED_ENTRY = { crontabs: '* 13-21 * * 1-5', since: 1_797_000_000_000 };

const SCHED = `cron:sched:${JOB}`;
const OTHER_RUNS = `cron:runs:${OTHER_JOB}`;
const OTHER_RUNNING = `cron:running:${OTHER_JOB}`;
const OTHER_SCHED = `cron:sched:${OTHER_JOB}`;

/** A pipeline execution that fails, so the helper under test must throw. */
function execFails(): Error {
  const err = new Error('upstash is down');
  mockExec.mockRejectedValueOnce(err);
  return err;
}

/** What a helper that made one attempt leaves behind: no retry, no report. */
function expectNoRetryAndNoReport(): void {
  expect(vi.getTimerCount()).toBe(0);
  expect(mockWarn).not.toHaveBeenCalled();
  expect(mockStateFailed).not.toHaveBeenCalled();
  expect(mockFlush).not.toHaveBeenCalled();
}

describe('the watchdog key builders', () => {
  it('names a miss by job and by the start before its gap', () => {
    expect(missedKey(JOB, STARTED_AT_MS)).toBe(
      `cron:missed:${JOB}:1797260370000`,
    );
  });

  it('writes the literal none for a job with an empty history', () => {
    expect(missedKey(JOB, null)).toBe(`cron:missed:${JOB}:none`);
  });

  it('names an unfinished run by job and by its marker', () => {
    expect(unfinishedKey(JOB, STARTED_AT_MS)).toBe(
      `cron:unfinished:${JOB}:1797260370000`,
    );
  });

  it('keeps the job list in one key', () => {
    expect(WATCHDOG_JOBS_KEY).toBe('cron:watchdog:jobs');
  });
});

describe('readWatchdogState', () => {
  /** Two jobs: an LRANGE each, then one MGET (marker and entry per job, then the list). */
  function scriptRead(): void {
    mockExec.mockResolvedValueOnce([
      [1_797_260_370_000, 1_797_260_310_000],
      [],
      [1_797_259_000_000, SCHED_ENTRY, null, null, WATCHED],
    ]);
  }

  it('sends one pipeline: an LRANGE per job from 0 to RUNS_KEPT - 1, then one MGET of every marker and entry and the job list', async () => {
    scriptRead();

    await readWatchdogState(WATCHED);

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(pipelines).toStrictEqual([
      [
        ['lrange', RUNS, 0, RUNS_KEPT - 1],
        ['lrange', OTHER_RUNS, 0, RUNS_KEPT - 1],
        [
          'mget',
          [RUNNING, SCHED, OTHER_RUNNING, OTHER_SCHED, WATCHDOG_JOBS_KEY],
        ],
      ],
    ]);
    expect(mockMget).not.toHaveBeenCalled();
  });

  it('returns each job its own raw replies, and the raw job list', async () => {
    scriptRead();

    await expect(readWatchdogState(WATCHED)).resolves.toStrictEqual({
      jobs: [
        {
          job: JOB,
          runs: [1_797_260_370_000, 1_797_260_310_000],
          marker: 1_797_259_000_000,
          sched: SCHED_ENTRY,
        },
        { job: OTHER_JOB, runs: [], marker: null, sched: null },
      ],
      jobList: WATCHED,
    });
  });

  it('with no jobs reads only the job list', async () => {
    mockExec.mockResolvedValueOnce([[null]]);

    await expect(readWatchdogState([])).resolves.toStrictEqual({
      jobs: [],
      jobList: null,
    });

    expect(pipelines).toStrictEqual([[['mget', [WATCHDOG_JOBS_KEY]]]]);
  });

  it('throws the Upstash error as it is, after one attempt and with no report of its own', async () => {
    const err = execFails();

    await expect(readWatchdogState(WATCHED)).rejects.toBe(err);

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expectNoRetryAndNoReport();
  });

  it('throws when the pipeline cannot be built', async () => {
    const err = new Error('Redis client is not configured');
    mockPipeline.mockImplementation(() => {
      throw err;
    });

    await expect(readWatchdogState(WATCHED)).rejects.toBe(err);

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expectNoRetryAndNoReport();
  });

  it.each([
    ['no replies at all', null, /pipeline replied/],
    ['one reply too few', [[], []], /pipeline replied/],
    [
      'an LRANGE that is not a list',
      ['x', [], [null, null, null, null, null]],
      /LRANGE .* did not reply with a list/,
    ],
    [
      'an MGET that is not a list',
      [[], [], 'x'],
      /MGET did not reply with a list/,
    ],
    [
      'an MGET with a value missing',
      [[], [], [null, null, null, null]],
      /MGET replied with 4 values, expected 5/,
    ],
  ])(
    'throws a TypeError for %s, rather than read it as a state',
    async (_name, replies, message) => {
      // `null` is not what Upstash returns; it stands for any non-list reply.
      mockExec.mockResolvedValueOnce(replies as never);

      const read = readWatchdogState(WATCHED);

      await expect(read).rejects.toBeInstanceOf(TypeError);
      await expect(read).rejects.toThrow(message);
    },
  );
});

describe('readKeysPresent', () => {
  const KEYS = [
    `cron:missed:${JOB}:1`,
    `cron:alarmed:${JOB}:2`,
    `cron:unfinished:${JOB}:2`,
  ];

  it('sends one MGET of the keys it is given, outside a pipeline, and says which are set', async () => {
    mockMget.mockResolvedValueOnce([1, null, 1]);

    await expect(readKeysPresent(KEYS)).resolves.toStrictEqual([
      true,
      false,
      true,
    ]);

    expect(mockMget).toHaveBeenCalledTimes(1);
    expect(mockMget).toHaveBeenCalledWith(KEYS);
    expect(mockPipeline).not.toHaveBeenCalled();
  });

  it('sends nothing for no keys, since an MGET of none is an error', async () => {
    await expect(readKeysPresent([])).resolves.toStrictEqual([]);

    expect(mockMget).not.toHaveBeenCalled();
    expect(mockPipeline).not.toHaveBeenCalled();
  });

  it('throws the Upstash error as it is, after one attempt and with no report of its own', async () => {
    const err = new Error('upstash is down');
    mockMget.mockRejectedValueOnce(err);

    await expect(readKeysPresent(KEYS)).rejects.toBe(err);

    expect(mockMget).toHaveBeenCalledTimes(1);
    expectNoRetryAndNoReport();
  });

  it.each([
    ['not a list', 'x'],
    ['a list that is too short', [1, null]],
    ['a list that is too long', [1, null, 1, 1]],
  ])('throws a TypeError for a reply that is %s', async (_name, reply) => {
    mockMget.mockResolvedValueOnce(reply);

    await expect(readKeysPresent(KEYS)).rejects.toBeInstanceOf(TypeError);
  });
});

describe('writeWatchdogState', () => {
  const MISSED = missedKey(JOB, STARTED_AT_MS);
  const UNFINISHED = unfinishedKey(OTHER_JOB, STARTED_AT_MS);

  it('sends one pipeline: the new entries, the job list, then each incident key with NX and the TTL', async () => {
    mockExec.mockResolvedValueOnce(['OK', 'OK', 'OK', 'OK']);

    await writeWatchdogState({
      sched: [{ job: JOB, entry: SCHED_ENTRY }],
      jobs: WATCHED,
      incidentKeys: [MISSED, UNFINISHED],
    });

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(pipelines).toStrictEqual([
      [
        ['set', SCHED, SCHED_ENTRY],
        ['set', WATCHDOG_JOBS_KEY, WATCHED],
        ['set', MISSED, 1, { ex: HEARTBEAT_TTL_S, nx: true }],
        ['set', UNFINISHED, 1, { ex: HEARTBEAT_TTL_S, nx: true }],
      ],
    ]);
  });

  it('gives the entries and the job list no TTL: an expired entry would make a job look new', async () => {
    mockExec.mockResolvedValueOnce(['OK', 'OK']);

    await writeWatchdogState({
      sched: [{ job: JOB, entry: SCHED_ENTRY }],
      jobs: WATCHED,
      incidentKeys: [],
    });

    const [entry, list] = pipelines[0] ?? [];
    // `SET key value`: nothing after the value, so no EX, PX or NX.
    expect(entry).toHaveLength(3);
    expect(list).toHaveLength(3);
  });

  it('writes the job list on every run, even with nothing else to write', async () => {
    mockExec.mockResolvedValueOnce(['OK']);

    await expect(
      writeWatchdogState({ sched: [], jobs: WATCHED, incidentKeys: [] }),
    ).resolves.toStrictEqual([]);

    expect(pipelines).toStrictEqual([[['set', WATCHDOG_JOBS_KEY, WATCHED]]]);
  });

  it('says which NX sets won: OK is a win and null is an incident another run already set', async () => {
    mockExec.mockResolvedValueOnce(['OK', 'OK', null, 'OK']);

    await expect(
      writeWatchdogState({
        sched: [{ job: JOB, entry: SCHED_ENTRY }],
        jobs: WATCHED,
        incidentKeys: [MISSED, UNFINISHED],
      }),
    ).resolves.toStrictEqual([false, true]);
  });

  it('lines the NX replies up with the incident keys however many entries come before them', async () => {
    mockExec.mockResolvedValueOnce(['OK', 'OK', 'OK', 'OK', null]);

    await expect(
      writeWatchdogState({
        sched: [
          { job: JOB, entry: SCHED_ENTRY },
          { job: OTHER_JOB, entry: SCHED_ENTRY },
        ],
        jobs: WATCHED,
        incidentKeys: [MISSED, UNFINISHED],
      }),
    ).resolves.toStrictEqual([true, false]);
  });

  it('throws the Upstash error as it is, after one attempt: a retry would get null from every NX that landed', async () => {
    const err = execFails();

    await expect(
      writeWatchdogState({
        sched: [],
        jobs: WATCHED,
        incidentKeys: [MISSED],
      }),
    ).rejects.toBe(err);

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expectNoRetryAndNoReport();
  });

  it.each([
    ['1', 1],
    ['a string that is not OK', 'QUEUED'],
    ['undefined', undefined],
  ])(
    'throws a TypeError for an NX reply of %s, so the caller treats the write as lost',
    async (_name, reply) => {
      mockExec.mockResolvedValueOnce(['OK', reply]);

      await expect(
        writeWatchdogState({
          sched: [],
          jobs: WATCHED,
          incidentKeys: [MISSED],
        }),
      ).rejects.toBeInstanceOf(TypeError);
    },
  );

  it('throws a TypeError when the replies are not one per command', async () => {
    mockExec.mockResolvedValueOnce(['OK']);

    await expect(
      writeWatchdogState({ sched: [], jobs: WATCHED, incidentKeys: [MISSED] }),
    ).rejects.toBeInstanceOf(TypeError);
  });
});
