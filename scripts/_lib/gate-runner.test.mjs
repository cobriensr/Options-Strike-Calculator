// @vitest-environment node

/**
 * Tests for the gate runner (gate-runner.mjs): it runs the review chain while
 * holding a gate lock, passes the chain's exit code through, kills the chain's
 * own processes at the hold cap its caller gives, hands the chain the
 * environment its caller adds, runs it at below-normal CPU priority, and always
 * releases the lock; and `jointLock`, one lock that frees several in order.
 * Spec:
 * docs/superpowers/specs/gate-lock-2026-11-21.md, Design 1, 6 and 7,
 * docs/superpowers/specs/gate-kill-pid-reuse-2026-12-03.md (the Windows kill:
 * only processes whose start time fits the chain), and
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3 to 5
 * (the cap and environment per call, and the joint lock sync-deps hands over).
 *
 * Two kinds of test. The ones with a real chain (a real shell running real
 * node children) show what the runner does on this machine: exit codes, the
 * environment, a spawn failure, the wait for the chain after a signal, and the
 * hold cap that kills a sleeping chain and its grandchild. The ones with a
 * fake chain (a stand-in for the spawned process, and process.platform set by
 * hand) show the platform branches that this machine cannot run for real: the
 * Linux process group and the Windows kill by explicit pid.
 *
 * The lock is the `{ release() }` handle the runner is given; here a stub that
 * counts releases.
 */

import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { chainShell } from './chain-shell.mjs';
import { HOLD_CAP_MS, SMALL_HOLD_CAP_MS } from './gate-lock.mjs';
import {
  KILL_WAIT_MS,
  chainProcesses,
  deepestCommand,
  jointLock,
  runGate,
  survivorsOf,
} from './gate-runner.mjs';
import {
  FIXTURE_TIMEOUT,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import {
  CHILD_TEST_TIMEOUT,
  CHILD_TIMEOUT,
  SLOW_CHILD_TIMEOUT,
  spawnChild,
} from './spawn-timeout.fixtures.mjs';

setupScratchGit();

const { PRIORITY_ABOVE_NORMAL, PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } =
  os.constants.priority;

/** A fake-chain test or a quick real one: a hang fails in seconds. */
const TEST_TIMEOUT = 30_000;

/**
 * Real time one wait may take for something the fake-chain tests expect to
 * happen. The real-chain tests start node and PowerShell on a machine other
 * sessions are gating on, so they wait CHILD_TIMEOUT, the repo's usual limit
 * for a child.
 */
const WAIT_DEADLINE_MS = 15_000;

/** What a real chain's own script does at the latest, whatever the test did. */
const CHAIN_BACKSTOP_MS = 120_000;

/** A hint the cap line ends with, as a lane's runGate call gives one. */
const CAP_HINT = 'A test hint: report to the owner.';

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** `promise`, or a failure naming `what` after `ms` of real time. */
function soon(promise, what, ms = WAIT_DEADLINE_MS) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = realSetTimeout(
      () =>
        reject(new Error(`gave up after ${ms / 1000} s waiting for ${what}`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() =>
    realClearTimeout(timer),
  );
}

/** Poll `check` in real time until it is true. */
async function waitFor(check, what, ms = WAIT_DEADLINE_MS) {
  const started = performance.now();
  for (;;) {
    if (check()) return;
    if (performance.now() - started > ms) {
      throw new Error(`gave up after ${ms / 1000} s waiting for ${what}`);
    }
    await realSleep(25);
  }
}

/**
 * Kill one process, for the real-chain tests' clean-up. The pid is one the
 * test recorded itself (a process it saw start), never one found by walking a
 * tree: on Windows a parent pid can be a dead process's reused pid, so a walk
 * can reach processes that are not the test's. Never throws, because it runs
 * after a test that may already have failed.
 *
 * Only a process that is still alive is touched. Windows reuses pids, so a
 * pid the test has already seen die may be somebody else's by now, another
 * session's included: a test that has watched a pid die forgets it (sets it
 * to undefined) and this is never called for it. What is alive here is what
 * the test started and never saw die, or, in a rare race, a new owner of a
 * pid that died in the last moments, which the clean-up runs too soon after to
 * make likely.
 */
function killRecorded(pid) {
  if (pid === undefined || !isAlive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone, or not ours to stop: nothing more to do here.
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** A path as a bash command line can take it. */
const forBash = (file) => file.replaceAll('\\', '/');

/** The lock handle the runner is given. */
function fakeLock() {
  return { release: vi.fn(() => Promise.resolve()) };
}

/** Set process.platform for the rest of the test; afterEach puts it back. */
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
function pretendPlatform(platform) {
  Object.defineProperty(process, 'platform', {
    ...realPlatform,
    value: platform,
  });
}

/** A stand-in for the spawned chain: the events and fields the runner uses. */
function fakeChain(pid = 4242) {
  const child = Object.assign(new EventEmitter(), { pid, kill: vi.fn() });
  const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => child);
  return { child, spawn };
}

/**
 * Stand-in for the OS tool the runner runs: the process list (PowerShell on
 * Windows, ps elsewhere). `list` is the listing every call gets, or a queue
 * that answers one call each, in turn: a listing, an Error for a call that
 * fails, or a promise of either, for a call that answers late. A call past the
 * end of the queue fails. Any other tool it is asked to run is recorded in
 * `others` and fails, so a test can show the runner started nothing else.
 */
function fakeTools({ list = '', listFails = false } = {}) {
  const listings = [];
  const others = [];
  const queue = Array.isArray(list) ? [...list] : null;
  vi.spyOn(childProcess, 'execFile').mockImplementation(
    (file, args, options, callback) => {
      const tool = path.win32.basename(path.posix.basename(file)).toLowerCase();
      if (tool === 'powershell.exe' || tool === 'ps') {
        listings.push({ file, args });
        let next = list;
        if (queue) next = queue.shift() ?? new Error('one listing too many');
        if (listFails) next = new Error('process list unavailable');
        Promise.resolve(next).then((answer) => {
          if (answer instanceof Error) callback(answer, '', '');
          else callback(null, answer, '');
        });
      } else {
        others.push({ file, args, options });
        callback(new Error(`unexpected tool ${tool}`), '', '');
      }
      return new EventEmitter();
    },
  );
  return { listings, others };
}

/**
 * A process-start time as a Windows file time (100 ns ticks since 1601), the
 * way the listing carries it: `seconds` after an arbitrary start. Above 2^53,
 * like the real ones.
 */
const startedAt = (seconds) => 134_000_000_000_000_000 + seconds * 10_000_000;

/** One line of the Windows listing; `created` null is an empty field. */
const winLine = (pid, ppid, created, cmd) =>
  [pid, ppid, created === null ? '' : String(created), cmd].join('\t');

/**
 * Run the fake chain on Windows to the hold cap and through the kill, with
 * the given listing and `process.kill`, under the cap and hint given (the main
 * lock's cap and no hint by default). Resolves with what the test looks at.
 */
async function hitWindowsCap({
  list = '',
  listFails = false,
  kill: killImplementation = () => true,
  holdCapMs = HOLD_CAP_MS,
  capHint,
}) {
  pretendPlatform('win32');
  vi.useFakeTimers(FAKE_TIMERS);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const kill = vi.spyOn(process, 'kill').mockImplementation(killImplementation);
  const tools = fakeTools({ list, listFails });
  const { child, spawn } = fakeChain(4242);

  const run = runGate({
    stepsCmd: 'x',
    shell: 'C:\\bash.exe',
    lock: fakeLock(),
    holdCapMs,
    capHint,
  });
  vi.advanceTimersByTime(holdCapMs);
  await waitFor(
    () => kill.mock.calls.length + child.kill.mock.calls.length > 0,
    'the kill',
  );
  child.emit('exit', 1, null);
  const result = await run;
  const lines = error.mock.calls.map((call) => String(call[0]));
  return {
    result,
    kill,
    child,
    spawn,
    tools,
    lines,
    capLine: lines.find((line) => line.includes('hold cap')),
  };
}

/** The pids `process.kill` was called with for SIGKILL, in order. */
const killedPids = (kill) =>
  kill.mock.calls
    .filter(([, signal]) => signal === 'SIGKILL')
    .map(([pid]) => pid);

/** The listener a runGate call added for `signal`, whichever others exist. */
function ownListener(signal, before) {
  return process
    .listeners(signal)
    .find((listener) => !before.includes(listener));
}

const signalListeners = () => ({
  SIGINT: [...process.listeners('SIGINT')],
  SIGTERM: [...process.listeners('SIGTERM')],
});

function expectSignalListenersRestored(before) {
  expect(process.listeners('SIGINT')).toEqual(before.SIGINT);
  expect(process.listeners('SIGTERM')).toEqual(before.SIGTERM);
}

/**
 * What a test that started real processes registers to stop them, run after it
 * whether it passed or failed (the equivalent of a try/finally round the whole
 * test, last registered first).
 */
const cleanups = [];

/** The stand-in for `os.setPriority` that every test runs with. */
let setPriority;

/** The worker's own priority, which no test here may change. */
const WORKER_PRIORITY = os.getPriority();

// A call that got past the stand-in would leave the worker lowered, and every
// test would still pass.
afterAll(() => {
  expect(os.getPriority()).toBe(WORKER_PRIORITY);
});

// The runner lowers the priority of the process it runs in, and most tests here
// run it in the Vitest worker. Unstubbed, the first would leave the worker, and
// whatever a later test starts, below normal, on Linux for good (an
// unprivileged process cannot go back up). The real lowering is tested with a
// runner in a process of its own.
beforeEach(() => {
  setPriority = vi.spyOn(os, 'setPriority').mockImplementation(() => {});
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      cleanup();
    } catch {
      // A clean-up that cannot run must not hide the failure that led to it.
    }
  }
  Object.defineProperty(process, 'platform', realPlatform);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const FAKE_TIMERS = {
  toFake: [
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'Date',
  ],
};

describe('runGate, with a fake chain', { timeout: TEST_TIMEOUT }, () => {
  it('maps a chain that died of a signal to 1', async () => {
    const { child } = fakeChain();
    const lock = fakeLock();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: HOLD_CAP_MS,
    });
    child.emit('exit', null, 'SIGKILL');

    expect(await run).toEqual({ code: 1, cap: 'none' });
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['win32', false],
    ['linux', true],
    ['darwin', false],
  ])(
    'spawns the chain on %s with detached %s, the shell given, and the inherited stdio and environment',
    async (platform, detached) => {
      pretendPlatform(platform);
      const { child, spawn } = fakeChain();

      const run = runGate({
        stepsCmd: 'echo hi',
        shell: '/bin/sh',
        lock: fakeLock(),
        holdCapMs: HOLD_CAP_MS,
      });
      child.emit('exit', 0, null);
      await run;

      // Exactly these options: the runner's own environment with nothing
      // added (no `env` was given), the group leader only where the chain is
      // killed as a group, and no console window: started from a detached
      // process (the post-push sync), a shell child would otherwise open a
      // visible one for the whole run.
      expect(spawn).toHaveBeenCalledWith('echo hi', {
        shell: '/bin/sh',
        stdio: 'inherit',
        detached,
        windowsHide: true,
        env: { ...process.env },
      });
    },
  );

  it('kills at the cap it is given', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const tools = fakeTools({
      list: [' 4242     1 bash -c x', ' 4243  4242 node hung-test.js'].join(
        '\n',
      ),
    });
    const { child } = fakeChain(4242);
    const lock = fakeLock();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: SMALL_HOLD_CAP_MS,
      capHint: CAP_HINT,
    });
    // One millisecond short of the cap given, and a real tenth of a second for
    // the cap's own (asynchronous) work to show if it had started: nothing.
    vi.advanceTimersByTime(SMALL_HOLD_CAP_MS - 1);
    await realSleep(100);
    expect(kill).not.toHaveBeenCalled();
    expect(tools.listings).toHaveLength(0);
    vi.advanceTimersByTime(1);
    await waitFor(() => kill.mock.calls.length > 0, 'the group kill');
    child.emit('exit', 0, null);

    expect((await run).code).toBe(1);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    const capLine = error.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes('hold cap'));
    expect(
      capLine.startsWith('review-gate: the chain hit the 5 min hold cap'),
    ).toBe(true);
    expect(capLine).toContain('Running at that moment: node hung-test.js.');
    expect(capLine.endsWith(` ${CAP_HINT}`)).toBe(true);
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('gives the chain the env it was given, on top of its own', async () => {
    // Set in the runner's own environment too (a shell or a test run can
    // leave it there): the value given wins.
    vi.stubEnv('VITEST_MAX_WORKERS', '6');
    const { child, spawn } = fakeChain();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
      env: { VITEST_MAX_WORKERS: '1' },
    });
    child.emit('exit', 0, null);
    await run;

    const { env } = spawn.mock.calls[0][1];
    expect(env.VITEST_MAX_WORKERS).toBe('1');
    // The runner's own environment is still all there: PATH under whichever
    // case the platform gives it (`Path` on Windows), and the rest too.
    const pathKey = Object.keys(process.env).find(
      (name) => name.toUpperCase() === 'PATH',
    );
    expect(pathKey).toBeDefined();
    expect(env[pathKey]).toBe(process.env[pathKey]);
    expect(env).toEqual({ ...process.env, VITEST_MAX_WORKERS: '1' });
    // Given to the chain only: the runner's own environment is unchanged.
    expect(process.env.VITEST_MAX_WORKERS).toBe('6');
  });

  it.each([
    ['above normal', PRIORITY_ABOVE_NORMAL],
    ['normal', PRIORITY_NORMAL],
  ])(
    'lowers its own priority from %s to below normal before it spawns the chain',
    async (_what, priority) => {
      vi.spyOn(os, 'getPriority').mockReturnValue(priority);
      const { child, spawn } = fakeChain();

      const run = runGate({
        stepsCmd: 'x',
        shell: '/bin/sh',
        lock: fakeLock(),
        holdCapMs: HOLD_CAP_MS,
      });
      child.emit('exit', 0, null);
      await run;

      // No pid: its own process, which the chain then starts from.
      expect(setPriority.mock.calls).toEqual([[PRIORITY_BELOW_NORMAL]]);
      // Before the spawn: a priority set afterwards would miss whatever the
      // shell had started by then.
      expect(setPriority.mock.invocationCallOrder[0]).toBeLessThan(
        spawn.mock.invocationCallOrder[0],
      );
    },
  );

  // A larger number is a lower priority: 19 is low (idle on Windows).
  it.each([
    ['below normal', PRIORITY_BELOW_NORMAL],
    ['low', os.constants.priority.PRIORITY_LOW],
  ])('leaves a priority that is already %s', async (_what, priority) => {
    vi.spyOn(os, 'getPriority').mockReturnValue(priority);
    const { child, spawn } = fakeChain();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    child.emit('exit', 0, null);
    await run;

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(setPriority).not.toHaveBeenCalled();
  });

  it.each(['getPriority', 'setPriority'])(
    'runs the chain, and says it runs at normal priority and why, when %s throws',
    async (failing) => {
      vi.spyOn(os, 'getPriority').mockReturnValue(PRIORITY_NORMAL);
      vi.spyOn(os, failing).mockImplementation(() => {
        throw new Error('access denied');
      });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { child, spawn } = fakeChain();
      const lock = fakeLock();

      const run = runGate({
        stepsCmd: 'x',
        shell: '/bin/sh',
        lock,
        holdCapMs: HOLD_CAP_MS,
      });
      child.emit('exit', 3, null);

      expect(await run).toEqual({ code: 3, cap: 'none' });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        [
          'review-gate: the gate runs at normal priority, as it could not be lowered: access denied',
        ],
      ]);
      expect(lock.release).toHaveBeenCalledTimes(1);
    },
  );

  it('runs as today with sync-deps arguments', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    fakeTools({
      list: [' 4242     1 bash -c x', ' 4243  4242 node install.js'].join('\n'),
    });
    const { child, spawn } = fakeChain(4242);

    const run = runGate({
      stepsCmd: 'x',
      shell: true,
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    vi.advanceTimersByTime(HOLD_CAP_MS);
    await waitFor(() => error.mock.calls.length > 0, 'the cap line');
    child.emit('exit', null, 'SIGKILL');

    expect((await run).code).toBe(1);
    expect(spawn.mock.calls[0][1].env).toEqual({ ...process.env });
    // The 75 min cap, and nothing after what was running: no hint.
    expect(error).toHaveBeenCalledWith(
      'review-gate: the chain hit the 75 min hold cap and is being killed. Running at that moment: node install.js.',
    );
  });

  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    // Node fires a longer timer after 1 ms, so the cap would kill at once.
    ['past the longest timer Node keeps (2 ** 31 - 1 ms)', 2 ** 31],
    ['a string', String(HOLD_CAP_MS)],
  ])(
    'rejects a missing or bad holdCapMs before it spawns, and releases the lock: %s',
    async (_what, holdCapMs) => {
      const { spawn } = fakeChain();
      const lock = fakeLock();
      const before = signalListeners();

      await expect(
        runGate({ stepsCmd: 'x', shell: '/bin/sh', lock, holdCapMs }),
      ).rejects.toThrow('runGate: holdCapMs must be a positive number of ms');

      expect(spawn).not.toHaveBeenCalled();
      expect(lock.release).toHaveBeenCalledTimes(1);
      expectSignalListenersRestored(before);
    },
  );

  it('forwards SIGINT and SIGTERM to the chain process group on Linux, and releases only after the chain exits', async () => {
    pretendPlatform('linux');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child } = fakeChain(4242);
    const lock = fakeLock();
    const before = signalListeners();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: HOLD_CAP_MS,
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      ownListener(signal, before[signal])(signal);
      expect(kill).toHaveBeenLastCalledWith(-4242, signal);
    }
    await realSleep(20);
    expect(lock.release).not.toHaveBeenCalled();

    child.emit('exit', 130, null);
    expect(await run).toEqual({ code: 130, cap: 'none' });
    expect(lock.release).toHaveBeenCalledTimes(1);
    expectSignalListenersRestored(before);
  });

  it.each([
    ['win32', 'where Ctrl+C already reaches the chain'],
    ['darwin', 'where the chain is not a process group of its own'],
  ])('forwards nothing on %s, %s, but still waits for it', async (platform) => {
    pretendPlatform(platform);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child } = fakeChain();
    const lock = fakeLock();
    const before = signalListeners();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: HOLD_CAP_MS,
    });
    ownListener('SIGINT', before.SIGINT)('SIGINT');
    ownListener('SIGTERM', before.SIGTERM)('SIGTERM');
    await realSleep(20);

    expect(kill).not.toHaveBeenCalled();
    expect(lock.release).not.toHaveBeenCalled();
    child.emit('exit', 0, null);
    expect(await run).toEqual({ code: 0, cap: 'none' });
    expectSignalListenersRestored(before);
  });

  it('is not hurt by a signal that arrives after the chain has gone', async () => {
    pretendPlatform('linux');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    const { child } = fakeChain();
    const before = signalListeners();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    expect(() =>
      ownListener('SIGTERM', before.SIGTERM)('SIGTERM'),
    ).not.toThrow();
    expect(kill).toHaveBeenCalled();
    child.emit('exit', 0, null);
    expect(await run).toEqual({ code: 0, cap: 'none' });
  });

  it('leaves no signal listener behind when the spawn fails', async () => {
    const child = new EventEmitter();
    vi.spyOn(childProcess, 'spawn').mockImplementation(() => child);
    const lock = fakeLock();
    const before = signalListeners();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: HOLD_CAP_MS,
    });
    child.emit(
      'error',
      Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    );

    await soon(
      expect(run).rejects.toThrow('spawn ENOENT'),
      'the spawn failure to reject the run',
    );
    expect(lock.release).toHaveBeenCalledTimes(1);
    expectSignalListenersRestored(before);
  });

  it('kills the process group on Linux at the hold cap, and says what ran', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const tools = fakeTools({
      list: [
        '    1     0 /sbin/init',
        ' 4242     1 bash -c node a.js && echo never',
        ' 4243  4242 node a.js',
        ' 4244  4243 node vitest-worker.js --marker-linux',
        ' 9999     1 unrelated',
      ].join('\n'),
    });
    const { child } = fakeChain(4242);
    const lock = fakeLock();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: HOLD_CAP_MS,
    });
    // One millisecond short of the cap, and a real tenth of a second for the
    // cap's own (asynchronous) work to show if it had started: nothing.
    vi.advanceTimersByTime(HOLD_CAP_MS - 1);
    await realSleep(100);
    expect(kill).not.toHaveBeenCalled();
    expect(tools.listings).toHaveLength(0);
    vi.advanceTimersByTime(1);
    await waitFor(() => kill.mock.calls.length > 0, 'the group kill');
    // A chain killed at the cap that still reports a clean exit is a 1.
    child.emit('exit', 0, null);

    expect((await run).code).toBe(1);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    // The list before the kill, and the one after the exit.
    expect(tools.listings).toHaveLength(2);
    expect(tools.listings[0].file).toBe('/bin/ps');
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(
        /75 min hold cap.*node vitest-worker\.js --marker-linux/s,
      ),
    );
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  describe('on Windows at the hold cap', () => {
    // The chain: the shell 4242 and four processes under it (4243 and 4245 at
    // depth 1, 4244 at 2, 4246 at 3). 5000 says its parent is 4243 but was
    // started before it: the parent pid is a dead process's, reused. The two
    // processes below 5000 are deeper than the chain and newer than it.
    // 5003 is the late case: it started after the shell (10) but before the
    // parent it names, 4246 (13), as when a process started mid-chain names a
    // dead parent whose pid a newer process then took. Only a check against
    // the named parent, not the shell, leaves it out.
    const chainListing = [
      winLine(4, 0, startedAt(0), 'System'),
      winLine(4242, 1, startedAt(10), 'bash.exe -c "node a.js && echo never"'),
      winLine(4243, 4242, startedAt(11), 'node.exe a.js'),
      winLine(4244, 4243, startedAt(12), 'node.exe b.js'),
      winLine(4245, 4242, startedAt(12), 'echo shallow'),
      winLine(
        4246,
        4244,
        startedAt(13),
        'node.exe vitest-worker.js --marker-windows',
      ),
      winLine(5000, 4243, startedAt(5), 'msedgewebview2.exe --foreign-root'),
      winLine(5001, 5000, startedAt(20), 'msedgewebview2.exe --foreign-child'),
      winLine(5002, 5001, startedAt(21), 'msedgewebview2.exe --foreign-leaf'),
      winLine(5003, 4246, startedAt(12), 'node.exe foreign-late-child'),
      winLine(9999, 1, startedAt(1), 'unrelated'),
    ].join('\n');

    it('kills the chain by explicit pid, deepest first and the shell last, never a foreign one, and says what ran', async () => {
      const { result, kill, child, tools, capLine } = await hitWindowsCap({
        list: chainListing,
      });

      expect(result.code).toBe(1);
      const killed = killedPids(kill);
      // Exactly the chain: no foreign pid, none of the unrelated ones.
      expect([...killed].sort((a, b) => a - b)).toEqual([
        4242, 4243, 4244, 4245, 4246,
      ]);
      expect(killed.at(-1)).toBe(4242);
      const depth = { 4243: 1, 4245: 1, 4244: 2, 4246: 3 };
      const below = killed.slice(0, -1).map((pid) => depth[pid]);
      expect(below).toEqual([...below].sort((a, b) => b - a));
      expect(kill.mock.calls.every(([, signal]) => signal === 'SIGKILL')).toBe(
        true,
      );
      expect(child.kill).not.toHaveBeenCalled();
      expect(capLine).toMatch(
        /75 min hold cap.*vitest-worker\.js --marker-windows/s,
      );
      expect(capLine).not.toContain('foreign');
      expect(capLine).not.toContain('start time');
      expect(path.win32.basename(tools.listings[0].file)).toBe(
        'powershell.exe',
      );
    });

    it('starts only the process list: no other tool to do the kill', async () => {
      const spawnSync = vi.spyOn(childProcess, 'spawnSync');
      const execFileSync = vi.spyOn(childProcess, 'execFileSync');

      const { tools, spawn } = await hitWindowsCap({ list: chainListing });

      // The list before the kill, and the one after the exit.
      expect(tools.listings).toHaveLength(2);
      expect(tools.others).toEqual([]);
      // The one spawn is the chain itself: a kill done through a tool started
      // with spawn would show here.
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][0]).toBe('x');
      expect(spawnSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
    });

    it('reads the listing as PowerShell writes it: CRLF lines, an empty start time that costs only its own line, and a command line with a tab or a line break', async () => {
      const list = [
        winLine(4242, 1, startedAt(10), 'bash.exe -c x'),
        winLine(4250, 4242, null, 'node.exe no-start-time'),
        winLine(
          4243,
          4242,
          startedAt(11),
          'node.exe a.js\t--flag\nsecond line of the same command',
        ),
      ].join('\r\n');

      const { kill, capLine } = await hitWindowsCap({ list });

      // 4243 parses up to its line break, and 4250 does not take it with it.
      expect(killedPids(kill)).toEqual([4243, 4242]);
      expect(capLine).toContain(
        'Running at that moment: node.exe a.js --flag.',
      );
      expect(capLine).toContain('1 process under the chain had no start time');
    });

    it('reads the start time from the listing: a child that is older than its parent is not the chain', async () => {
      // 4243 names the shell as its parent but started before it, so it is
      // not the shell's child, and nothing below it is either.
      const list = [
        winLine(4242, 1, startedAt(10), 'bash.exe -c x'),
        winLine(4243, 4242, startedAt(9), 'node.exe older-than-the-shell'),
        winLine(4244, 4243, startedAt(11), 'node.exe below-it'),
        winLine(4245, 4242, startedAt(10), 'node.exe same-tick-child'),
      ].join('\n');

      const { kill, capLine } = await hitWindowsCap({ list });

      // 4245 started in the shell's own tick: accepted, a child cannot predate
      // its parent and the clock may not tell them apart.
      expect(killedPids(kill)).toEqual([4245, 4242]);
      expect(capLine).toContain('same-tick-child');
    });

    it('still kills only the shell, and says what that leaves, when the process list cannot be read', async () => {
      const { result, kill, child, capLine } = await hitWindowsCap({
        listFails: true,
      });

      expect(result.code).toBe(1);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(kill).not.toHaveBeenCalled();
      expect(capLine).toContain(
        "Running at that moment: not known (the process list could not be read); only the chain's shell was stopped, so commands it started may still be running.",
      );
    });

    it.each([
      [
        'the shell is missing from the listing',
        [
          winLine(4243, 4242, startedAt(11), 'node.exe a.js'),
          winLine(4244, 4243, startedAt(12), 'node.exe b.js'),
        ],
      ],
      [
        'the shell has no start time',
        [
          winLine(4242, 1, null, 'bash.exe -c x'),
          winLine(4243, 4242, startedAt(11), 'node.exe a.js'),
        ],
      ],
    ])('kills only the shell, and says so, when %s', async (_what, lines) => {
      const { kill, child, capLine } = await hitWindowsCap({
        list: lines.join('\n'),
      });

      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(kill).not.toHaveBeenCalled();
      expect(capLine).toContain(
        "Running at that moment: not known (the chain's shell was missing from the process list or had no start time); only the chain's shell was stopped, so commands it started may still be running.",
      );
    });

    it.each([
      [
        1,
        ['4250'],
        '1 process under the chain had no start time and was left running.',
      ],
      [
        2,
        ['4250', '4251'],
        '2 processes under the chain had no start time and were left running.',
      ],
    ])(
      'leaves %i process(es) with no start time running, kills the rest of the chain, and says so',
      async (_count, noStart, sentence) => {
        const list = [
          winLine(4242, 1, startedAt(10), 'bash.exe -c x'),
          winLine(4243, 4242, startedAt(11), 'node.exe a.js'),
          winLine(
            4244,
            4243,
            startedAt(12),
            'node.exe vitest-worker.js --marker-windows',
          ),
          ...noStart.map((pid) => winLine(pid, 4242, null, `node.exe ${pid}`)),
          // Below a process with no start time: unreachable, and not counted.
          winLine(4260, 4250, startedAt(30), 'node.exe below-no-start'),
        ].join('\n');

        const { kill, capLine } = await hitWindowsCap({ list });

        expect(killedPids(kill)).toEqual([4244, 4243, 4242]);
        expect(capLine).toMatch(
          /Running at that moment: node\.exe vitest-worker\.js --marker-windows\./,
        );
        expect(capLine.endsWith(` ${sentence}`)).toBe(true);
      },
    );

    it('ends the cap line with the hint it is given, after what the kill left running', async () => {
      const list = [
        winLine(4242, 1, startedAt(10), 'bash.exe -c x'),
        winLine(4243, 4242, startedAt(11), 'node.exe hung-test.js'),
        winLine(4250, 4242, null, 'node.exe no-start-time'),
      ].join('\n');

      const { kill, capLine } = await hitWindowsCap({
        list,
        holdCapMs: SMALL_HOLD_CAP_MS,
        capHint: CAP_HINT,
      });

      expect(killedPids(kill)).toEqual([4243, 4242]);
      expect(capLine).toBe(
        'review-gate: the chain hit the 5 min hold cap and is being killed. ' +
          'Running at that moment: node.exe hung-test.js. ' +
          '1 process under the chain had no start time and was left running. ' +
          CAP_HINT,
      );
    });

    it('kills the shell, and says nothing is left over, when it has no children', async () => {
      const list = [
        winLine(4242, 1, startedAt(10), 'bash.exe -c x'),
        winLine(9999, 1, startedAt(1), 'unrelated'),
      ].join('\n');

      const { kill, child, capLine } = await hitWindowsCap({ list });

      expect(killedPids(kill)).toEqual([4242]);
      expect(child.kill).not.toHaveBeenCalled();
      expect(capLine.endsWith('Running at that moment: not known.')).toBe(true);
    });

    it('ignores a process that is already gone and kills the rest', async () => {
      const { kill, lines } = await hitWindowsCap({
        list: chainListing,
        kill: (pid) => {
          if (pid === 4244) {
            throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
          }
          return true;
        },
      });

      expect(killedPids(kill)).toContain(4244);
      expect(killedPids(kill)).toHaveLength(5);
      expect(lines.filter((line) => line.includes('could not stop'))).toEqual(
        [],
      );
    });

    it('reports a process it cannot stop, once, with its pid and the code, and kills the rest', async () => {
      const { kill, lines } = await hitWindowsCap({
        list: chainListing,
        kill: (pid) => {
          if (pid === 4243) {
            throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
          }
          return true;
        },
      });

      expect(killedPids(kill)).toHaveLength(5);
      expect(killedPids(kill).at(-1)).toBe(4242);
      const said = lines.filter((line) => line.includes('could not stop'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('4243');
      expect(said[0]).toContain('EPERM');
    });
  });

  describe('whether a capped chain is confirmed dead', () => {
    // The chain at the cap: the shell 4242 and one process under it.
    const shell = winLine(4242, 1, startedAt(10), 'bash.exe -c x');
    const step = winLine(4243, 4242, startedAt(11), 'node.exe a.js');
    const atKill = [shell, step].join('\n');
    const unrelated = winLine(9999, 1, startedAt(1), 'unrelated');
    // The gate itself: a real listing always holds the process that took it.
    const runner = winLine(process.pid, 1, startedAt(5), 'node.exe gate.mjs');
    const runnerPs = ` ${process.pid}     1 node gate.mjs`;

    it('is confirmed when the exit was seen and the second listing holds only the gate itself', async () => {
      const { result, tools } = await hitWindowsCap({
        list: [atKill, runner],
      });

      expect(result).toEqual({ code: 1, cap: 'confirmed' });
      expect(tools.listings).toHaveLength(2);
    });

    it("is confirmed when the second listing holds nothing of the chain, a chain pid's new owner among it", async () => {
      const after = [
        runner,
        unrelated,
        winLine(4243, 9999, startedAt(40), 'node.exe a-new-owner-of-the-pid'),
      ].join('\n');

      const { result } = await hitWindowsCap({ list: [atKill, after] });

      expect(result).toEqual({ code: 1, cap: 'confirmed' });
    });

    it.each([
      ['a process of the chain is still alive', step],
      [
        'a worker absent from the first listing has a listed parent',
        winLine(4300, 4243, startedAt(30), 'node.exe vitest-worker.js'),
      ],
      [
        'a process absent from the first listing has the root shell for parent',
        winLine(4301, 4242, startedAt(30), 'node.exe gate-select.mjs'),
      ],
    ])('is unconfirmed when %s', async (_what, left) => {
      const { result } = await hitWindowsCap({
        list: [atKill, [runner, unrelated, left].join('\n')],
      });

      expect(result).toEqual({ code: 1, cap: 'unconfirmed' });
    });

    // The second listing holds only the gate in each, so only the first one
    // is why.
    it.each([
      ['the first listing cannot be read', new Error('timed out')],
      ['only the shell is stopped, as it is not listed', step],
      [
        'only the shell is stopped, as it has no start time',
        [winLine(4242, 1, null, 'bash.exe -c x'), step].join('\n'),
      ],
      [
        'a process under the chain had no start time',
        [atKill, winLine(4250, 4242, null, 'node.exe no-start-time')].join(
          '\n',
        ),
      ],
    ])('is unconfirmed when %s', async (_what, first) => {
      const { result } = await hitWindowsCap({ list: [first, runner] });

      expect(result).toEqual({ code: 1, cap: 'unconfirmed' });
    });

    it.each([
      ['empty', ''],
      ['without the gate itself, though it lists others', unrelated],
    ])(
      'is unconfirmed when the second listing is %s: a listing without the process that took it has failed',
      async (_what, after) => {
        const { result, tools } = await hitWindowsCap({
          list: [atKill, after],
        });

        expect(result).toEqual({ code: 1, cap: 'unconfirmed' });
        expect(tools.listings).toHaveLength(2);
      },
    );

    it('is unconfirmed when the second listing rejects: an unreadable listing is not an empty one', async () => {
      const { result, tools } = await hitWindowsCap({
        list: [atKill, new Error('timed out')],
      });

      expect(result).toEqual({ code: 1, cap: 'unconfirmed' });
      expect(tools.listings).toHaveLength(2);
    });

    it('takes the second listing once the exit is seen, and waits past the give-up time for its answer', async () => {
      pretendPlatform('win32');
      vi.useFakeTimers(FAKE_TIMERS);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const late = Promise.withResolvers();
      const tools = fakeTools({ list: [atKill, late.promise] });
      const { child } = fakeChain(4242);
      const lock = fakeLock();

      let settled = false;
      const run = runGate({
        stepsCmd: 'x',
        shell: 'C:\\bash.exe',
        lock,
        holdCapMs: HOLD_CAP_MS,
      }).finally(() => {
        settled = true;
      });
      vi.advanceTimersByTime(HOLD_CAP_MS);
      await waitFor(() => kill.mock.calls.length > 0, 'the kill');
      // Not before the exit: a list taken now could still hold the chain.
      expect(tools.listings).toHaveLength(1);
      child.emit('exit', 1, null);
      expect(tools.listings).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(2 * KILL_WAIT_MS);
      await realSleep(50);
      expect(settled).toBe(false);
      expect(lock.release).not.toHaveBeenCalled();
      late.resolve(runner);

      expect(await soon(run, 'the second listing to be read')).toEqual({
        code: 1,
        cap: 'confirmed',
      });
      expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['confirmed', 'the second listing holds nothing of the chain', ''],
      [
        'unconfirmed',
        'a chain process is still there under the same pid',
        ' 4243     1 node a.js',
      ],
    ])('on Linux is %s when %s', async (cap, _what, left) => {
      pretendPlatform('linux');
      vi.useFakeTimers(FAKE_TIMERS);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      fakeTools({
        list: [
          ' 4242     1 bash -c x\n 4243  4242 node a.js',
          `${left}\n${runnerPs}\n 9999     1 unrelated`,
        ],
      });
      const { child } = fakeChain(4242);

      const run = runGate({
        stepsCmd: 'x',
        shell: '/bin/sh',
        lock: fakeLock(),
        holdCapMs: HOLD_CAP_MS,
      });
      vi.advanceTimersByTime(HOLD_CAP_MS);
      await waitFor(() => kill.mock.calls.length > 0, 'the group kill');
      child.emit('exit', null, 'SIGKILL');

      expect(await run).toEqual({ code: 1, cap });
    });

    it('on Linux is unconfirmed when the first listing has no root process, so the root is not known', async () => {
      pretendPlatform('linux');
      vi.useFakeTimers(FAKE_TIMERS);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      fakeTools({ list: [' 4243  4242 node a.js', runnerPs] });
      const { child } = fakeChain(4242);

      const run = runGate({
        stepsCmd: 'x',
        shell: '/bin/sh',
        lock: fakeLock(),
        holdCapMs: HOLD_CAP_MS,
      });
      vi.advanceTimersByTime(HOLD_CAP_MS);
      await waitFor(() => kill.mock.calls.length > 0, 'the group kill');
      child.emit('exit', null, 'SIGKILL');

      expect(await run).toEqual({ code: 1, cap: 'unconfirmed' });
    });
  });

  it('still kills the process group on Linux, and says it does not know what ran, when ps fails', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    fakeTools({ listFails: true });
    const { child } = fakeChain(4242);

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    vi.advanceTimersByTime(HOLD_CAP_MS);
    await waitFor(() => kill.mock.calls.length > 0, 'the group kill');
    child.emit('exit', null, 'SIGKILL');

    expect((await run).code).toBe(1);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
    const line = error.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes('hold cap'));
    expect(
      line.endsWith('not known (the process list could not be read).'),
    ).toBe(true);
  });

  it('keeps its give-up wait long enough to be a wait', () => {
    expect(KILL_WAIT_MS).toBeGreaterThanOrEqual(5_000);
  });

  it.each([
    ['linux', ' 4242     1 bash -c x'],
    ['win32', winLine(4242, 1, startedAt(10), 'bash.exe -c x')],
  ])(
    'gives up on %s when the chain never reports its exit after the kill, releases once, and resolves 1, unconfirmed',
    async (platform, list) => {
      pretendPlatform(platform);
      vi.useFakeTimers(FAKE_TIMERS);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const tools = fakeTools({ list });
      const { child } = fakeChain(4242);
      const lock = fakeLock();

      let settled = false;
      const run = runGate({
        stepsCmd: 'x',
        shell: '/bin/sh',
        lock,
        holdCapMs: HOLD_CAP_MS,
      }).finally(() => {
        settled = true;
      });
      vi.advanceTimersByTime(HOLD_CAP_MS);
      await waitFor(
        () => kill.mock.calls.length + child.kill.mock.calls.length > 0,
        'the kill',
      );
      // The give-up wait starts when the cap decides to kill, so a chain that
      // never reports its exit cannot hold the lock for ever. One millisecond
      // short of it the runner is still waiting; the millisecond that
      // completes it ends the wait.
      await vi.advanceTimersByTimeAsync(KILL_WAIT_MS - 1);
      await realSleep(50);
      expect(settled).toBe(false);
      expect(lock.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(await soon(run, 'the runner to give up waiting')).toEqual({
        code: 1,
        cap: 'unconfirmed',
      });
      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      // An exit that comes after the give-up has nothing left to confirm.
      child.emit('exit', null, 'SIGKILL');
      expect(tools.listings).toHaveLength(1);
    },
  );

  it('falls back to killing the shell on Linux when the group kill fails', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    fakeTools({ list: '' });
    const { child } = fakeChain(4242);

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    vi.advanceTimersByTime(HOLD_CAP_MS);
    await waitFor(() => child.kill.mock.calls.length > 0, 'the fallback kill');
    child.emit('exit', null, 'SIGKILL');

    expect((await run).code).toBe(1);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('kills only the shell where the chain is neither a process group nor a Windows chain with a checked pid set', async () => {
    pretendPlatform('darwin');
    vi.useFakeTimers(FAKE_TIMERS);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const tools = fakeTools({ list: '' });
    const { child } = fakeChain(4242);

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    vi.advanceTimersByTime(HOLD_CAP_MS);
    await waitFor(() => child.kill.mock.calls.length > 0, 'the shell kill');
    child.emit('exit', null, 'SIGKILL');

    expect((await run).code).toBe(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    // No group to signal: it was not started as a group leader.
    expect(kill).not.toHaveBeenCalled();
    expect(tools.others).toEqual([]);
  });

  it('keeps waiting for the chain when an error comes from it after it has started', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { child } = fakeChain(4242);
    const lock = fakeLock();
    const before = signalListeners();

    let settled = false;
    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock,
      holdCapMs: HOLD_CAP_MS,
    }).finally(() => {
      settled = true;
    });
    // A failed kill or a failed send: the chain is still running. Twice, so a
    // listener that only takes the first one shows (an unhandled 'error' on
    // an emitter with no listener throws).
    child.emit('error', new Error('kill EPERM'));
    child.emit('error', new Error('kill EPERM again'));
    await realSleep(50);

    expect(settled).toBe(false);
    expect(lock.release).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('kill EPERM'));
    child.emit('exit', 2, null);
    expect(await run).toEqual({ code: 2, cap: 'none' });
    expect(lock.release).toHaveBeenCalledTimes(1);
    expectSignalListenersRestored(before);
  });

  it('says only "not known" when the process list was read but held nothing under the chain', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    fakeTools({ list: ' 4242     1 bash -c x\n 9999     1 unrelated' });
    const { child } = fakeChain(4242);

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    vi.advanceTimersByTime(HOLD_CAP_MS);
    await waitFor(() => kill.mock.calls.length > 0, 'the group kill');
    child.emit('exit', null, 'SIGKILL');
    await run;

    const line = error.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes('hold cap'));
    expect(line).toMatch(/Running at that moment: not known\.$/);
  });

  it('does not touch the chain when it ends before the hold cap', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const tools = fakeTools();
    const { child } = fakeChain();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    child.emit('exit', 0, null);
    expect(await run).toEqual({ code: 0, cap: 'none' });
    vi.advanceTimersByTime(2 * HOLD_CAP_MS);

    expect(kill).not.toHaveBeenCalled();
    expect(tools.listings).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exits with the chain code, not 1, when the chain ends just as the cap fires', async () => {
    pretendPlatform('linux');
    vi.useFakeTimers(FAKE_TIMERS);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    fakeTools();
    const { child } = fakeChain();

    const run = runGate({
      stepsCmd: 'x',
      shell: '/bin/sh',
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
    });
    vi.advanceTimersByTime(HOLD_CAP_MS);
    // The cap has fired and is looking at the process list; the chain finishes.
    child.emit('exit', 0, null);

    expect(await run).toEqual({ code: 0, cap: 'none' });
    // The cap then finds the chain gone and does nothing: no kill (the pid may
    // be somebody else's by now) and no line saying the chain was killed.
    await realSleep(100);
    expect(kill).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('survivorsOf', () => {
  const at = (pid, ppid, created) => ({ pid, ppid, cmd: `p${pid}`, created });
  // The root shell and two processes under it, as the list at the kill had them.
  const first = [at(100, 1, 10), at(101, 100, 11), at(102, 101, 12)];
  const survivors = (second, checkCreation = true) =>
    survivorsOf(first, second, { checkCreation }).sort((a, b) => a - b);

  it.each([
    ['an empty second listing', [], []],
    ['only processes outside the chain', [at(7, 1, 5), at(8, 7, 20)], []],
    ['a pid reused with another start time', [at(101, 1, 30)], []],
    ['a process of the chain still alive', [at(102, 101, 12)], [102]],
    ['the root itself still alive', [at(100, 1, 10)], [100]],
    ['an orphan created after its listed parent', [at(200, 101, 15)], [200]],
    [
      'a child of the root created after the first listing',
      [at(201, 100, 40)],
      [201],
    ],
    ["a child started in its parent's own tick", [at(206, 101, 11)], [206]],
    ['a child dated before its parent', [at(202, 101, 9)], []],
    [
      'a grandchild listed before its parent',
      [at(204, 203, 42), at(203, 102, 41)],
      [203, 204],
    ],
    [
      'what hangs below a child that is left out',
      [at(202, 101, 9), at(207, 202, 50)],
      [],
    ],
    [
      'a child with no start time, which nothing rules out',
      [at(205, 101, null)],
      [205],
    ],
    // The root's parent is no process of the chain, so only its pid finds it.
    [
      'a chain pid with no start time, which nothing rules out',
      [at(100, 1, null)],
      [100],
    ],
  ])('with start times checked: %s', (_what, second, expected) => {
    expect(survivors(second)).toEqual(expected);
  });

  it('with checkCreation false (Linux) goes by the pid alone', () => {
    // The same pid with another start time, and a child dated before the
    // process it names: neither is ruled out.
    expect(survivors([at(101, 1, 30), at(202, 102, 1)], false)).toEqual([
      101, 202,
    ]);
  });
});

describe('runGate, with a real chain', { timeout: CHILD_TEST_TIMEOUT }, () => {
  it.each([
    [0, 'exit 0'],
    [3, 'exit 3'],
    [127, 'exit 127'],
  ])(
    'passes exit code %i through, and releases the lock',
    async (code, stepsCmd) => {
      const lock = fakeLock();

      const result = await runGate({
        stepsCmd,
        shell: chainShell(),
        lock,
        holdCapMs: HOLD_CAP_MS,
      });

      expect(result).toEqual({ code, cap: 'none' });
      expect(lock.release).toHaveBeenCalledTimes(1);
    },
  );

  it('runs the chain with the environment it was started with', async () => {
    vi.stubEnv('GATE_RUNNER_PROBE', 'yes');
    const lock = fakeLock();

    const result = await runGate({
      stepsCmd: 'test "$GATE_RUNNER_PROBE" = yes',
      shell: chainShell(),
      lock,
      holdCapMs: HOLD_CAP_MS,
    });

    expect(result).toEqual({ code: 0, cap: 'none' });
  });

  it('runs the chain with the env it was given on top of the one it was started with', async () => {
    vi.stubEnv('GATE_RUNNER_PROBE', 'yes');

    const result = await runGate({
      stepsCmd:
        'test "$GATE_RUNNER_PROBE" = yes && test "$GATE_RUNNER_GIVEN" = given',
      shell: chainShell(),
      lock: fakeLock(),
      holdCapMs: HOLD_CAP_MS,
      env: { GATE_RUNNER_GIVEN: 'given' },
    });

    expect(result).toEqual({ code: 0, cap: 'none' });
  });

  // Its chain runs below normal on purpose, so on a busy machine it waits for
  // the CPU behind everything else. Hence the limits of a slow child, and a
  // hold cap in the runner that cannot fire first.
  it(
    'runs the chain, down to a grandchild of the shell, at below-normal priority',
    { timeout: FIXTURE_TIMEOUT },
    () => {
      const middle = path.join(makeTempDir('gate-runner-'), 'middle.cjs');
      // The chain's shell runs this node, which starts one more that prints the
      // priority it got.
      writeFileSync(
        middle,
        [
          "const { spawnSync } = require('node:child_process');",
          "spawnSync(process.execPath, ['-p', \"'grandchild ' + require('node:os').getPriority()\"], { stdio: 'inherit' });",
        ].join('\n'),
      );
      // The runner, in a process of its own (see the beforeEach above). It first
      // goes back to normal where the OS allows that (Windows), so this shows the
      // runner's own lowering even under a gate, which is itself below normal.
      // Elsewhere the raise is refused, and it starts where this worker is.
      // `--eval` resolves the relative import from the working directory, which
      // is the repo's for every run of this suite.
      const runner = [
        "import os from 'node:os';",
        "import { runGate } from './scripts/_lib/gate-runner.mjs';",
        'try { os.setPriority(os.constants.priority.PRIORITY_NORMAL); } catch {}',
        'console.log(`start ${os.getPriority()}`);',
        'const { code } = await runGate({ stepsCmd: process.env.GATE_RUNNER_CHAIN, shell: process.env.GATE_RUNNER_SHELL, lock: { release: async () => {} }, holdCapMs: 3_600_000 });',
        'console.log(`runner ${os.getPriority()}`);',
        'process.exitCode = code;',
      ].join('\n');

      const { status, stdout, stderr } = spawnChild(
        process.execPath,
        ['--input-type=module', '--eval', runner],
        {
          encoding: 'utf8',
          timeout: SLOW_CHILD_TIMEOUT,
          windowsHide: true,
          env: {
            ...process.env,
            // The `echo` keeps the shell as the parent: bash runs a lone command
            // in its own place.
            GATE_RUNNER_CHAIN: `node "${forBash(middle)}" && echo chain-done`,
            GATE_RUNNER_SHELL: chainShell(),
          },
        },
      );

      expect(status, stderr).toBe(0);
      const start = Number(/^start (-?\d+)/m.exec(stdout)?.[1]);
      expect(Number.isInteger(start), stdout).toBe(true);
      if (process.platform === 'win32') expect(start).toBe(PRIORITY_NORMAL);
      // Never raised: a start already lower stays as it is.
      const lowered = Math.max(start, PRIORITY_BELOW_NORMAL);
      expect(stdout.split(/\r?\n/)).toEqual(
        expect.arrayContaining([`grandchild ${lowered}`, `runner ${lowered}`]),
      );
      expect(stderr).not.toContain('review-gate:');
    },
  );

  it('rejects when the shell cannot be started, and still releases the lock', async () => {
    const lock = fakeLock();
    const before = signalListeners();
    const missing = path.join(makeTempDir('gate-runner-'), 'no-such-shell');

    await soon(
      expect(
        runGate({
          stepsCmd: 'exit 0',
          shell: missing,
          lock,
          holdCapMs: HOLD_CAP_MS,
        }),
      ).rejects.toMatchObject({ code: 'ENOENT' }),
      'the spawn failure to reject the run',
      CHILD_TIMEOUT,
    );

    expect(lock.release).toHaveBeenCalledTimes(1);
    expectSignalListenersRestored(before);
  });

  it('reports a release that fails, and still returns the chain exit code', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lock = {
      release: vi.fn(() => Promise.reject(new Error('pipe gone'))),
    };

    const result = await runGate({
      stepsCmd: 'exit 3',
      shell: chainShell(),
      lock,
      holdCapMs: HOLD_CAP_MS,
    });

    expect(result).toEqual({ code: 3, cap: 'none' });
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/could not release the gate lock.*pipe gone/s),
    );
  });

  it('waits for the chain to exit after a SIGINT, and releases only then', async () => {
    const dir = makeTempDir('gate-runner-');
    const started = path.join(dir, 'started');
    const trigger = path.join(dir, 'trigger');
    const waiter = path.join(dir, 'waiter.cjs');
    // Exits 5 when the trigger file appears, or at once on a forwarded SIGINT
    // (Linux forwards it to the group; Windows leaves Ctrl+C to the console).
    // The handler goes in before `started` is written, so a SIGINT sent as
    // soon as the test sees the file cannot beat it. The backstop ends the
    // script whatever the test did.
    writeFileSync(
      waiter,
      [
        "const fs = require('node:fs');",
        "process.on('SIGINT', () => process.exit(5));",
        `setTimeout(() => process.exit(0), ${CHAIN_BACKSTOP_MS});`,
        'fs.writeFileSync(process.env.GATE_RUNNER_STARTED, String(process.pid));',
        'setInterval(() => {',
        '  if (fs.existsSync(process.env.GATE_RUNNER_TRIGGER)) process.exit(5);',
        '}, 50);',
      ].join('\n'),
    );
    vi.stubEnv('GATE_RUNNER_STARTED', started);
    vi.stubEnv('GATE_RUNNER_TRIGGER', trigger);
    let aliveAtRelease;
    let chainPid;
    const lock = {
      release: vi.fn(() => {
        aliveAtRelease = isAlive(chainPid);
        return Promise.resolve();
      }),
    };
    const before = signalListeners();
    // However the test ends, the waiter is told to leave and then killed. Its
    // pid is the waiter node itself (the script writes its own), a leaf under
    // the shell, so killing it alone is the whole clean-up.
    cleanups.push(() => {
      writeFileSync(trigger, 'go');
      killRecorded(chainPid);
    });

    let settled = false;
    const run = runGate({
      stepsCmd: `node "${forBash(waiter)}" && echo never`,
      shell: chainShell(),
      lock,
      holdCapMs: HOLD_CAP_MS,
    }).finally(() => {
      settled = true;
    });
    await waitFor(
      () => existsSync(started) && readFileSync(started, 'utf8') !== '',
      'the chain to start',
      CHILD_TIMEOUT,
    );
    chainPid = Number(readFileSync(started, 'utf8'));

    ownListener('SIGINT', before.SIGINT)('SIGINT');
    await realSleep(300);
    if (process.platform === 'win32') {
      // Nothing is forwarded on Windows, so the chain is still running, and
      // the runner is still waiting for it.
      expect(settled).toBe(false);
      expect(lock.release).not.toHaveBeenCalled();
      writeFileSync(trigger, 'go');
    }

    const result = await soon(run, 'the chain to exit', CHILD_TIMEOUT);
    // A chain seen to be gone has its pid forgotten, so the clean-up never
    // kills whatever Windows hands that pid to next. One still alive stays
    // recorded, for the clean-up to stop, whatever the assertions below say.
    if (!isAlive(chainPid)) chainPid = undefined;
    expect(result).toEqual({ code: 5, cap: 'none' });
    expect(aliveAtRelease).toBe(false);
    expect(chainPid).toBeUndefined();
    expect(lock.release).toHaveBeenCalledTimes(1);
    expectSignalListenersRestored(before);
  });

  describe('the clean-up of a test that started real processes', () => {
    it('never touches a pid that is not alive, or none at all', () => {
      const { pid: gone } = childProcess.spawnSync(process.execPath, [
        '-e',
        '0',
      ]);
      expect(isAlive(gone)).toBe(false);
      const spawnSync = vi.spyOn(childProcess, 'spawnSync');
      // Signal 0 (the liveness check) goes to the real kill. Anything else
      // would send a real signal to a pid that may be somebody else's by now,
      // so it throws instead; the clean-up swallows that, which the call
      // record below does not.
      const realKill = process.kill.bind(process);
      const kill = vi
        .spyOn(process, 'kill')
        .mockImplementation((pid, signal) => {
          if (signal === 0) return realKill(pid, 0);
          throw new Error(`clean-up sent ${signal} to ${pid}`);
        });

      killRecorded(gone);
      killRecorded(undefined);

      expect(spawnSync).not.toHaveBeenCalled();
      // The liveness check itself is `kill(pid, 0)`; nothing stronger.
      expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    });

    it('stops a pid that is alive directly, and starts no other process to do it', () => {
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const spawn = vi.spyOn(childProcess, 'spawn');
      const spawnSync = vi.spyOn(childProcess, 'spawnSync');
      const execFile = vi.spyOn(childProcess, 'execFile');

      killRecorded(31_337);

      expect(kill.mock.calls).toEqual([
        [31_337, 0],
        [31_337, 'SIGKILL'],
      ]);
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
    });

    it('does not throw when the kill itself fails', () => {
      vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
        if (signal === 0) return true;
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });

      expect(() => killRecorded(31_337)).not.toThrow();
    });
  });

  it('kills the whole chain at the hold cap, grandchild included, and names what was running', async () => {
    const dir = makeTempDir('gate-runner-');
    const pids = path.join(dir, 'pids.json');
    const outer = path.join(dir, 'outer.cjs');
    // The shell runs this node, and this node starts another node: the tree
    // the hold cap has to reach. Both end on their own at the backstop.
    //
    // On Windows the inner node is detached. libuv puts every child that is
    // not detached in a job object that kills it when its parent dies, so a
    // plain child would die with the outer node whatever the runner's kill
    // reaches, and the test would pass even if the kill stopped one level
    // short. Detached, the inner node dies only if the kill reaches it, which
    // it can only do through the walk's checked pid set. (Not detached on
    // Linux: there a detached child leads a group of its own and the group
    // kill would miss it.)
    writeFileSync(
      outer,
      [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `setTimeout(() => process.exit(0), ${CHAIN_BACKSTOP_MS});`,
        `const inner = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), ${CHAIN_BACKSTOP_MS}); setInterval(() => {}, 1000) // gate-runner-inner-marker'], { stdio: 'ignore', detached: process.platform === 'win32', windowsHide: true });`,
        'fs.writeFileSync(process.env.GATE_RUNNER_PIDS, JSON.stringify({ outer: process.pid, inner: inner.pid }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    vi.stubEnv('GATE_RUNNER_PIDS', pids);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lock = fakeLock();
    const before = signalListeners();
    let tree;
    // However the test ends, what it started is killed: the recorded pids,
    // each on its own.
    cleanups.push(() => {
      if (tree) {
        killRecorded(tree.outer);
        killRecorded(tree.inner);
      }
    });
    vi.useFakeTimers(FAKE_TIMERS);

    const run = runGate({
      stepsCmd: `node "${forBash(outer)}" && echo never`,
      shell: chainShell(),
      lock,
      holdCapMs: HOLD_CAP_MS,
    });
    await waitFor(
      () => {
        try {
          tree = JSON.parse(readFileSync(pids, 'utf8'));
          return true;
        } catch {
          return false;
        }
      },
      'the chain to start its grandchild',
      CHILD_TIMEOUT,
    );
    expect(isAlive(tree.outer)).toBe(true);
    expect(isAlive(tree.inner)).toBe(true);

    vi.advanceTimersByTime(HOLD_CAP_MS);
    const result = await soon(
      run,
      'the hold cap to end the chain',
      CHILD_TIMEOUT,
    );

    expect(result.code).toBe(1);
    // What the real second list says on this machine. Linux is not held to
    // 'confirmed': a process not yet reaped is still listed there.
    expect(['confirmed', 'unconfirmed']).toContain(result.cap);
    if (process.platform === 'win32') expect(result.cap).toBe('confirmed');
    // Each pid is forgotten the moment it is seen dead, not when both are: if
    // the outer node dies and the inner one does not (the regression this test
    // is for), the clean-up must not still hold the outer's pid for the rest
    // of the wait, when Windows may have handed it to somebody else's process.
    await waitFor(
      () => {
        for (const name of ['outer', 'inner']) {
          if (tree[name] !== undefined && !isAlive(tree[name])) {
            tree[name] = undefined;
          }
        }
        return tree.outer === undefined && tree.inner === undefined;
      },
      'the chain and its grandchild to die',
      CHILD_TIMEOUT,
    );
    expect(lock.release).toHaveBeenCalledTimes(1);
    expectSignalListenersRestored(before);
    const lines = error.mock.calls.map((call) => String(call[0]));
    const capLine = lines.find((line) => line.includes('hold cap'));
    expect(capLine).toContain(`${HOLD_CAP_MS / 60_000} min`);
    expect(capLine).toContain('gate-runner-inner-marker');
  });

  it.runIf(process.platform === 'win32')(
    'reads one line per process from the real Windows listing: a line break in a command line is flattened, and a process with no command line keeps its line',
    async () => {
      // A real process whose command line holds a line break, and after it
      // text shaped like a listing line (pid, parent pid, start time, command).
      // Unflattened, the break would end the process's own line and the rest
      // would parse as an entry of its own, with a parent of the forger's
      // choosing. 99999 is no pid Windows hands out (pids are multiples of 4).
      const forged = '99999\t4242\t134000000000000000\tforged-entry';
      const probe = childProcess.spawn(
        process.execPath,
        [
          '-e',
          'setTimeout(() => {}, 120000)',
          `first-half-marker\n${forged} second-half-marker`,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      cleanups.push(() => probe.kill());

      // The runner's own listing command, taken from the call it makes at the
      // cap, and run for real.
      const { tools } = await hitWindowsCap({ list: '' });
      const { file, args } = tools.listings[0];
      const output = childProcess.execFileSync(file, args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT,
        maxBuffer: 16 * 1024 * 1024,
      });
      const lines = output.split('\n').map((line) => line.replace(/\r$/, ''));

      const own = lines.filter((line) => line.startsWith(`${probe.pid}\t`));
      expect(own).toHaveLength(1);
      expect(own[0]).toContain('first-half-marker');
      expect(own[0]).toContain('second-half-marker');
      expect(lines.some((line) => line.startsWith('99999\t'))).toBe(false);
      // The System process has no command line: its line stays, the field empty.
      expect(lines).toContainEqual(expect.stringMatching(/^4\t0\t\d+\t$/));
    },
  );
});

describe('jointLock', () => {
  /**
   * A lock whose release records when it starts and when it is done, and is
   * done only a real moment later, so a release that did not wait for the one
   * before it shows in the order.
   */
  function recordingLock(name, events, fail = null) {
    return {
      release: vi.fn(() => {
        events.push(`${name} start`);
        if (fail === 'throw') throw new Error(`${name} pipe gone`);
        return realSleep(20).then(() => {
          events.push(`${name} done`);
          if (fail === 'reject') throw new Error(`${name} pipe gone`);
        });
      }),
    };
  }

  it('releases in the order given, each after the one before it is done', async () => {
    const events = [];
    const lane = recordingLock('lane', events);
    const main = recordingLock('main', events);

    await jointLock([lane, main]).release();

    expect(events).toEqual([
      'lane start',
      'lane done',
      'main start',
      'main done',
    ]);
    expect(lane.release).toHaveBeenCalledTimes(1);
    expect(main.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['throws', 'throw'],
    ['rejects', 'reject'],
  ])(
    'prints a first release that %s, still runs the second, and resolves',
    async (_what, fail) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const events = [];
      const lane = recordingLock('lane', events, fail);
      const main = recordingLock('main', events);

      await expect(jointLock([lane, main]).release()).resolves.toBeUndefined();

      expect(events.slice(-2)).toEqual(['main start', 'main done']);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        'review-gate: could not release the gate lock: lane pipe gone',
      );
    },
  );
});

/** The parent pid alone decides: the rule on every platform but Windows. */
const BY_PARENT_PID = { checkCreation: false };

/** The Windows rule: a child must not be older than its parent. */
const BY_START_TIME = { checkCreation: true };

/** A listing entry; `created` is a start time, or null when unknown. */
const proc = (pid, ppid, cmd, created = null) => ({ pid, ppid, cmd, created });

/**
 * A listing entry whose command line throws if it is read a second time. The
 * walk reads a process's command once, when it takes the process in, so a walk
 * that visits one twice (a cycle with no visited set) fails by name at once,
 * instead of looping until the worker runs out of memory.
 */
function readOnce(pid, ppid, created) {
  let reads = 0;
  return {
    pid,
    ppid,
    created,
    get cmd() {
      reads += 1;
      if (reads > 1) throw new Error(`process ${pid} was visited twice`);
      return `p${pid}`;
    },
  };
}

describe('chainProcesses, with start times (the Windows rule)', () => {
  // The chain: 10 (the root) -> 11 -> 12. 50 names 11 as its parent but is
  // older than 11: a process that got a dead parent's reused pid. 51 and 52
  // are 50's own children, newer than it, so they pass every check on their
  // own and only the parent walk can keep them out.
  const listing = [
    proc(10, 1, 'root', startedAt(0)),
    proc(11, 10, 'a', startedAt(1)),
    proc(12, 11, 'b', startedAt(2)),
    proc(50, 11, 'foreign root', startedAt(-5)),
    proc(51, 50, 'foreign child', startedAt(-4)),
    proc(52, 51, 'foreign leaf', startedAt(-3)),
  ];

  it('keeps the chain and leaves out a process older than its named parent, with everything below it', () => {
    const walk = chainProcesses(10, listing, BY_START_TIME);

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([11, 12]);
    expect(walk.descendants.map(({ depth }) => depth)).toEqual([1, 2]);
    // The entries carry what the kill and the naming need.
    expect(walk.descendants[1]).toEqual({
      pid: 12,
      ppid: 11,
      cmd: 'b',
      created: startedAt(2),
      depth: 2,
    });
    // Neither the impostor nor its subtree is a shortfall: they are not the
    // chain's.
    expect(walk.rootProblem).toBeNull();
    expect(walk.noStartTime).toBe(0);
  });

  it('accepts a child with the same start time as its parent', () => {
    const walk = chainProcesses(
      10,
      [proc(10, 1, 'root', startedAt(0)), proc(11, 10, 'a', startedAt(0))],
      BY_START_TIME,
    );

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([11]);
  });

  it('leaves out a child with no start time, and everything below it, and counts it', () => {
    const walk = chainProcesses(
      10,
      [
        proc(10, 1, 'root', startedAt(0)),
        proc(11, 10, 'a', null),
        proc(12, 11, 'below', startedAt(2)),
        proc(13, 10, 'b', startedAt(3)),
        proc(14, 10, 'c', null),
      ],
      BY_START_TIME,
    );

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([13]);
    // Counted where they were found (11 and 14), not below them (12).
    expect(walk.noStartTime).toBe(2);
    expect(walk.rootProblem).toBeNull();
  });

  it('gives an empty set, and names the problem, for a root with no start time', () => {
    const walk = chainProcesses(
      10,
      [proc(10, 1, 'root', null), proc(11, 10, 'a', startedAt(1))],
      BY_START_TIME,
    );

    expect(walk.descendants).toEqual([]);
    expect(walk.rootProblem).toBe('no-start-time');
  });

  it('gives an empty set, and names the problem, for a root that is not in the listing', () => {
    const walk = chainProcesses(
      10,
      [proc(11, 10, 'a', startedAt(1)), proc(12, 11, 'b', startedAt(2))],
      BY_START_TIME,
    );

    expect(walk.descendants).toEqual([]);
    expect(walk.rootProblem).toBe('missing');
  });

  it('gives an empty set and no problem for a shell with no children', () => {
    const walk = chainProcesses(
      10,
      [proc(10, 1, 'root', startedAt(0)), proc(99, 1, 'other', startedAt(1))],
      BY_START_TIME,
    );

    expect(walk).toEqual({
      descendants: [],
      rootProblem: null,
      noStartTime: 0,
    });
  });

  it('compares a child with the parent it names, not with the shell', () => {
    // A 40 minute chain: 60 started 20 minutes in and names 12, whose pid is a
    // newer process's (started at 40 minutes) after the real parent died. 60
    // is newer than the shell (0) and than 11 (1 s), but older than 12.
    const walk = chainProcesses(
      10,
      [
        proc(10, 1, 'root', startedAt(0)),
        proc(11, 10, 'a', startedAt(1)),
        proc(12, 11, 'b', startedAt(2400)),
        proc(60, 12, 'late impostor', startedAt(1200)),
      ],
      BY_START_TIME,
    );

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([11, 12]);
  });

  it('visits each process once, so a listing that points back at itself ends', () => {
    // Pids are reused, so a listing can hold a cycle: 10's parent is 12, and
    // 12 is below 10. Every start time is equal, so the start-time rule lets
    // each entry through and only the visited set can end the walk. An entry
    // throws if its command is read twice (readOnce), so a walk that goes
    // round the cycle fails by name instead of running on.
    const walk = chainProcesses(
      10,
      [
        readOnce(10, 12, startedAt(0)),
        readOnce(11, 10, startedAt(0)),
        readOnce(12, 11, startedAt(0)),
      ],
      BY_START_TIME,
    );

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([11, 12]);
  });
});

describe('chainProcesses, by parent pid alone (every platform but Windows)', () => {
  it('walks every descendant, in order of depth, whatever the start times', () => {
    // No start times at all, as on Linux; and a root that is not listed is no
    // problem there, the group kill does not need it.
    const walk = chainProcesses(
      10,
      [
        proc(11, 10, 'a'),
        proc(12, 11, 'b'),
        proc(13, 10, 'c'),
        proc(99, 1, 'unrelated'),
      ],
      BY_PARENT_PID,
    );

    expect(walk.descendants.map(({ pid, depth }) => [pid, depth])).toEqual([
      [11, 1],
      [13, 1],
      [12, 2],
    ]);
    expect(walk.rootProblem).toBeNull();
    expect(walk.noStartTime).toBe(0);
  });

  it('does not apply the start-time rule: an older child under its parent still counts', () => {
    const walk = chainProcesses(
      10,
      [proc(10, 1, 'root', startedAt(5)), proc(11, 10, 'older', startedAt(1))],
      BY_PARENT_PID,
    );

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([11]);
  });

  it('visits each process once, so a listing that points back at itself ends', () => {
    // Here nothing but the visited set can end a cycle. Without it the walk
    // would run until the heap is gone, so each entry throws if its command is
    // read twice (readOnce) and the failure comes by name.
    const walk = chainProcesses(
      10,
      [readOnce(11, 10, null), readOnce(10, 11, null)],
      BY_PARENT_PID,
    );

    expect(walk.descendants.map(({ pid }) => pid)).toEqual([11]);
  });
});

describe('deepestCommand', () => {
  const processes = [
    proc(10, 1, 'bash -c chain'),
    proc(11, 10, 'bash (fork stub)'),
    proc(12, 11, 'node outer.js'),
    proc(13, 12, 'node   inner.js\t--flag'),
    proc(14, 10, 'echo shallow'),
    proc(99, 1, 'unrelated'),
  ];
  const nameFor = (root, listing, rule = BY_PARENT_PID) =>
    deepestCommand(chainProcesses(root, listing, rule).descendants);

  it('names the deepest process under the root, with whitespace collapsed', () => {
    expect(nameFor(10, processes)).toBe('node inner.js --flag');
  });

  it('prefers the newest process when two are equally deep', () => {
    expect(nameFor(10, [proc(11, 10, 'first'), proc(12, 10, 'second')])).toBe(
      'second',
    );
  });

  it('is null for a root with no children, or with no command line to show', () => {
    expect(nameFor(99, processes)).toBeNull();
    expect(nameFor(10, [proc(11, 10, '  ')])).toBeNull();
    expect(nameFor(10, [])).toBeNull();
    expect(deepestCommand([])).toBeNull();
  });

  it('cuts a very long command line', () => {
    expect(nameFor(10, [proc(11, 10, 'x'.repeat(1000))])).toHaveLength(200);
  });

  it('names the chain, not a deeper subtree that only looks like part of it', () => {
    // The foreign subtree is deeper than the chain (50 -> 51 -> 52 against
    // 11 -> 12), so a walk that trusted the parent pid would name 52.
    const listing = [
      proc(10, 1, 'root', startedAt(0)),
      proc(11, 10, 'a', startedAt(1)),
      proc(12, 11, 'chain leaf', startedAt(2)),
      proc(50, 11, 'foreign root', startedAt(-5)),
      proc(51, 50, 'foreign child', startedAt(-4)),
      proc(52, 51, 'foreign leaf', startedAt(-3)),
    ];

    expect(nameFor(10, listing, BY_START_TIME)).toBe('chain leaf');
    expect(nameFor(10, listing, BY_PARENT_PID)).toBe('foreign leaf');
  });
});
