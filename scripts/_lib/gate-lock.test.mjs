// @vitest-environment node

/**
 * Tests for the machine-wide review-gate lock (gate-lock.mjs): one named pipe
 * the OS holds, so only one gate that queued with a plan that is not small
 * (and sync-deps) runs at a time across every worktree of this repo, given to
 * waiting gates in the order they queued. And for the pipes beside it: the
 * small lane, which one small gate (or sync-deps) holds at a time and whose
 * waiters name it and the holder's own hold cap, and the worktree lock, a
 * pipe per worktree that a second gate there is refused on at once. And for
 * tryGateLock, one try at a lock that says who holds it instead of joining its
 * line.
 * Specs: docs/superpowers/specs/gate-lock-2026-11-21.md,
 * docs/superpowers/specs/2026-12-23-gate-first-come-design.md,
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md (Design 2, 5
 * and 6) and docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md
 * (Design 2's try and Design 7's arrival time).
 *
 * Every lock test takes its own pipe name (a fresh scratch directory), so the
 * tests never meet and never touch the real gate's pipe. Real pipes and real
 * sockets throughout; only the clock is faked, and only the timers and Date
 * (not setImmediate or nextTick, which the sockets themselves use). A handover
 * that is event-driven needs no fake time to pass, so those tests never
 * advance the clock: if the code leaned on a timer, they would hang and time
 * out.
 */

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_MS,
  GITHUB_PIPE_PREFIX,
  HANDOVER_GRACE_MS,
  HANDSHAKE_MS,
  HOLD_CAP_MS,
  LANE_PIPE_PREFIX,
  MAIN_PIPE_PREFIX,
  MAX_LINE_LENGTH,
  PROGRESS_MS,
  REFUSALS_BEFORE_ANNOUNCING,
  RETRY_MS,
  SMALL_HOLD_CAP_MS,
  WAIT_CAP_MS,
  WORKTREE_BUSY,
  WORKTREE_PIPE_PREFIX,
  acquireGateLock,
  gatePipeName,
  githubPipeName,
  lanePipeName,
  takeWorktreeLock,
  tryGateLock,
  worktreePipeName,
} from './gate-lock.mjs';
import { holderArgv } from './gate-lock.fixtures.mjs';
import { laneOf } from './gate-plan.mjs';
import {
  FIXTURE_TIMEOUT,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import {
  CHILD_TEST_TIMEOUT,
  CHILD_TIMEOUT,
} from './spawn-timeout.fixtures.mjs';

setupScratchGit();

/**
 * Ceiling for one lock test or hook. setupScratchGit gives the file 600 s, for
 * the git fixtures; a pipe test that hangs should fail in seconds, with the
 * hang named, not sit for ten minutes.
 */
const TEST_TIMEOUT = 30_000;

/**
 * How long a test waits, in real time, for one thing it expects to happen (a
 * line, a connection, a release). Past it the wait fails and names the thing,
 * so a guard that is broken fails its test in seconds and says what never
 * came, instead of hanging until TEST_TIMEOUT and then hanging the clean-up.
 */
const WAIT_DEADLINE_MS = 10_000;

const T0 = Date.UTC(2026, 10, 22, 12, 0, 0);
const MINUTE = 60_000;
const MODULE_URL = new URL('./gate-lock.mjs', import.meta.url).href;

/** A fresh, unused pipe name: the real gatePipeName over a scratch repo dir. */
function uniquePipe() {
  const repo = makeTempDir('gate-lock-');
  mkdirSync(path.join(repo, '.git'));
  return gatePipeName('.git', repo);
}

/**
 * A scratch repo dir with an empty `.git` (a lone checkout, where the git dir
 * and the common dir are one folder), and its four pipe names: the gate lock,
 * the small lane, the GitHub lock and the worktree pipe.
 */
function uniqueNames() {
  const repo = makeTempDir('gate-lock-names-');
  const gitDir = path.join(repo, '.git');
  mkdirSync(gitDir);
  return {
    repo,
    main: gatePipeName('.git', repo),
    lane: lanePipeName('.git', repo),
    github: githubPipeName('.git', repo),
    worktree: worktreePipeName(gitDir, repo),
  };
}

/** The label a small-lane gate queues under. */
const SMALL_LANE = 'small lane';

/** One event-loop turn of real I/O. setImmediate is not faked here. */
function turn() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * `promise`, or a failure naming `what` once WAIT_DEADLINE_MS of real time has
 * passed. Real timers: the fake clock is whatever the test left it at.
 */
function soon(promise, what) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = realSetTimeout(
      () =>
        reject(
          new Error(
            `gave up after ${WAIT_DEADLINE_MS / 1000} s waiting for ${what}`,
          ),
        ),
      WAIT_DEADLINE_MS,
    );
  });
  return Promise.race([promise, deadline]).finally(() =>
    realClearTimeout(timer),
  );
}

/**
 * The calls to an `onWait`: a promise for the nth one, or for the first moment
 * the calls so far meet a test (`until`, named `what` if it never comes).
 */
function recorder() {
  const calls = [];
  let waiting = [];
  const until = (met, what) => {
    if (met(calls)) return Promise.resolve();
    return soon(new Promise((resolve) => waiting.push({ met, resolve })), what);
  };
  return {
    calls,
    onWait(info) {
      calls.push(info);
      waiting = waiting.filter((entry) => {
        if (!entry.met(calls)) return true;
        entry.resolve();
        return false;
      });
    },
    reach: (count) =>
      until((all) => all.length >= count, `waiting line ${count}`),
    until,
  };
}

/**
 * A test for `until`: the last waiting line names the gate in `worktree`, in
 * a line of `n` waiting gates.
 */
function lastLineIn(worktree, n) {
  return (calls) => {
    const last = calls.at(-1);
    return last?.holder?.worktree === worktree && last.place?.n === n;
  };
}

/** A count of something that happens one at a time, and a promise for the nth. */
function counter(label) {
  let count = 0;
  let waiting = [];
  return {
    get count() {
      return count;
    },
    hit() {
      count += 1;
      waiting = waiting.filter((entry) => {
        if (count < entry.target) return true;
        entry.resolve();
        return false;
      });
    },
    reach(target) {
      if (count >= target) return Promise.resolve();
      return soon(
        new Promise((resolve) => waiting.push({ target, resolve })),
        `${label} number ${target}`,
      );
    },
  };
}

/** A promise for the socket or server closing. (events.once rejects on an 'error'.) */
function closed(emitter) {
  return soon(
    new Promise((resolve) => emitter.once('close', resolve)),
    'a socket to close',
  );
}

/**
 * The holder's line, as a client sees it (net.createConnection: see below).
 * Rejects on an error, a close before the line, or WAIT_DEADLINE_MS, and
 * destroys its socket whichever way it ends.
 */
function readHolderLine(pipeName) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipeName);
    let text = '';
    const finish = (error, line) => {
      realClearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(line);
    };
    const timer = realSetTimeout(
      () =>
        finish(
          new Error(
            `gave up after ${WAIT_DEADLINE_MS / 1000} s waiting for the holder line`,
          ),
        ),
      WAIT_DEADLINE_MS,
    );
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end === -1) return;
      try {
        finish(undefined, JSON.parse(text.slice(0, end)));
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', (error) => finish(error));
    socket.on('close', () =>
      finish(new Error('the holder closed before it sent its line')),
    );
  });
}

/** A lock's release, failing with that named if it does not finish. */
function release(lock) {
  return soon(lock.release(), 'a lock to release');
}

const cleanups = [];
const tracked = [];
const settled = new WeakSet();

/**
 * acquireGateLock, remembered so afterEach can release or drain it. `label`,
 * `holdCapMin`, `full`, `branch` and `queuedAt` go to it as given, and are left
 * out when not.
 */
function acquire(pipeName, worktree, onWait = () => {}, options = {}) {
  const entry = { lock: null, released: false, settled: false };
  entry.promise = acquireGateLock({
    pipeName,
    holder: {
      worktree,
      holdCapMin: options.holdCapMin,
      full: options.full,
      branch: options.branch,
    },
    onWait,
    label: options.label,
    queuedAt: options.queuedAt,
  });
  entry.promise.then(
    (lock) => {
      entry.lock = lock;
      entry.settled = true;
      settled.add(entry.promise);
    },
    () => {
      entry.settled = true;
      settled.add(entry.promise);
    },
  );
  tracked.push(entry);
  return entry.promise;
}

const isSettled = (promise) => settled.has(promise);

/**
 * setTimeout as it was before the fake clock went in: the child's start-up
 * limit and the clean-up run on real time, whatever the test did to the clock.
 */
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

/**
 * Await what a handover causes: a waiter winning, or one that lost seeing the
 * winner. The holder's socket closing hands the lock over at once, with no
 * timer. But the OS can still list the name for a few
 * milliseconds after its holder is gone (a probe on 11-21 saw up to 300 ms),
 * and then the waiter's listen fails once, its connect finds nothing, and it
 * takes the lock at its RETRY_MS retry. So the fake clock moves here in
 * retry-sized steps, each after a real tenth of a second for the sockets, and
 * never as far as the fallback tick: a handover that needs that is a missed
 * close event, and fails (after about six seconds of real time). It fails with
 * the "gave up after" wording of a time limit, which the gate's reporter
 * counts, since a loaded box can bring it about too.
 */
async function handover(promise) {
  const started = Date.now();
  let done = false;
  const mark = () => {
    done = true;
  };
  promise.then(mark, mark);
  while (!done) {
    await Promise.race([promise.catch(() => {}), realSleep(100)]);
    if (done) break;
    vi.advanceTimersByTime(RETRY_MS);
    if (Date.now() - started >= FALLBACK_MS - RETRY_MS) {
      throw new Error(
        `gave up after ${(FALLBACK_MS - RETRY_MS) / 1000} s waiting for a handover, on the fake clock`,
      );
    }
  }
  return promise;
}

/**
 * handover, for one that must finish inside the grace of the gates that began
 * holding back at `releasedAt`. The fake clock moves as handover moves it, but
 * it stops RETRY_MS short of that grace's end. However slowly the box hands
 * the name over, no gate in a line runs out of grace while this waits, so it
 * can't join a race and win out of turn. After that only real time passes.
 * Work that needs the grace to run out (a gate still holding back, say)
 * never finishes, and the wait fails after WAIT_DEADLINE_MS, naming `what`.
 */
async function inGrace(promise, releasedAt, what) {
  const stopsAt = releasedAt + HANDOVER_GRACE_MS - RETRY_MS;
  const started = performance.now();
  let done = false;
  const mark = () => {
    done = true;
  };
  promise.then(mark, mark);
  while (!done) {
    await Promise.race([promise.catch(() => {}), realSleep(100)]);
    if (done) break;
    const step = Math.min(RETRY_MS, stopsAt - Date.now());
    if (step > 0) vi.advanceTimersByTime(step);
    if (performance.now() - started > WAIT_DEADLINE_MS) {
      throw new Error(
        `gave up after ${WAIT_DEADLINE_MS / 1000} s waiting for ${what}, ` +
          'with the clock stopped short of the grace',
      );
    }
  }
  return promise;
}

/**
 * Release every lock won and let every waiter that is left win in its turn,
 * so no test leaves a pipe held or a socket open for the next one. A waiter
 * parked on a retry timer needs the fake clock to move, so each round moves
 * it, then gives the sockets a few real milliseconds. It gives up, and says
 * so, after WAIT_DEADLINE_MS of real time, so a test that broke a guard fails
 * in its own words and does not hang its hook.
 */
async function drain() {
  const started = performance.now();
  for (;;) {
    if (performance.now() - started > WAIT_DEADLINE_MS) {
      const open = tracked.filter((entry) => !entry.settled).length;
      throw new Error(
        `gave up after ${WAIT_DEADLINE_MS / 1000} s waiting for clean-up: ${open} waiter(s) still waiting`,
      );
    }
    const winner = tracked.find((entry) => entry.lock && !entry.released);
    if (winner) {
      winner.released = true;
      await release(winner.lock);
      continue;
    }
    const open = tracked.filter((entry) => !entry.settled);
    if (open.length === 0) break;
    vi.advanceTimersByTime(FALLBACK_MS);
    await Promise.race([
      realSleep(5),
      ...open.map((entry) =>
        entry.promise.then(
          () => {},
          () => {},
        ),
      ),
    ]);
  }
  tracked.length = 0;
}

/**
 * A server on the pipe that is not the real holder: it says whatever the test
 * wants, so the waiter's handling of a bad or silent holder can be seen.
 * `onConnection` gets each socket.
 */
async function fakeHolder(pipeName, onConnection = () => {}) {
  const sockets = [];
  const connections = counter('a connection to the stand-in holder');
  const server = new net.Server((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    onConnection(socket);
    connections.hit();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipeName, resolve);
  });
  const holder = {
    sockets,
    connections,
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening)
        await soon(
          new Promise((resolve) => server.close(resolve)),
          'the stand-in holder to close',
        );
    },
  };
  cleanups.push(() => holder.close());
  return holder;
}

/** A waiter's ticket line: when it queued, and its pid. */
function ticket(queuedAt, pid) {
  return `${JSON.stringify({ queuedAt, pid })}\n`;
}

/**
 * A stand-in holder's line: today's three fields, then whatever `extra` adds
 * (`{ queue: 1 }` for a holder that keeps a line). `pid` stays first.
 */
function holderLine(extra = {}) {
  return `${JSON.stringify({ pid: 4321, worktree: 'fake-wt', startedAt: T0, ...extra })}\n`;
}

/** A place line, as a holder writes it. */
function placeLine(place, of) {
  return `${JSON.stringify({ place, of })}\n`;
}

/**
 * Every complete line `socket` receives, parsed, in `lines`, and `reach(n)`,
 * which resolves once n have arrived.
 */
function linesFrom(socket, label) {
  const lines = [];
  const arrived = counter(label);
  let text = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    text += chunk;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n')) {
      lines.push(JSON.parse(text.slice(0, end)));
      text = text.slice(end + 1);
      arrived.hit();
    }
  });
  return { lines, reach: (count) => arrived.reach(count) };
}

/**
 * A client that stands in for a gate, with none of a real waiter's logic: it
 * reads whole lines from the holder and sends exactly what the test hands it,
 * so a test can send a bad ticket, a split one, or none, and can make a gate
 * "die" by destroying the socket. `lines` is every complete line received so
 * far, parsed: the holder's own line first, then each place line.
 */
function rawWaiter(pipeName) {
  const socket = net.createConnection(pipeName);
  socket.on('error', () => {});
  const { lines, reach } = linesFrom(socket, 'a line to a raw waiter');
  cleanups.push(() => socket.destroy());
  return {
    socket,
    lines,
    /** Resolves once `count` lines have arrived. */
    reach,
    /** Writes `data` as given: no newline is added. */
    send: (data) => socket.write(data),
  };
}

/**
 * A stand-in holder that keeps a line: on each connection it writes a holder
 * line with `queue: 1` (and `after`, when given, in the same write), and
 * reads what the waiter sends back. `tickets(i)` is the lines read from the
 * ith connection (from 0), once it has come.
 */
async function queueHolder(pipeName, after = '') {
  const read = [];
  const holder = await fakeHolder(pipeName, (socket) => {
    read.push(linesFrom(socket, 'a ticket to the stand-in holder'));
    socket.write(holderLine({ queue: 1 }) + after);
  });
  return { ...holder, tickets: (i) => read[i] };
}

/**
 * Connect to `squatter` `times` times, each a round trip through its server:
 * the next starts when the last has arrived. The server takes connections in
 * order, so a lock that connected in between would show in its count, and a
 * lock that sits on its timer would not.
 */
async function probe(pipeName, squatter, times) {
  for (let i = 0; i < times; i += 1) {
    const target = squatter.connections.count + 1;
    const socket = net.createConnection(pipeName);
    socket.on('error', () => {});
    cleanups.push(() => socket.destroy());
    await squatter.connections.reach(target);
  }
}

/** A holder in a child process, so the test can kill it the hard way. */
async function spawnHolder(pipeName, worktree) {
  const child = spawn(
    process.execPath,
    holderArgv(pipeName, worktree, MODULE_URL),
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  cleanups.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, 'exit');
  });
  // A node start-up plus an import, on a machine other sessions are gating
  // on: slow, so the child gets the repo's usual child limit, and a child
  // that misses it fails with that said, not as a bare test timeout.
  await new Promise((resolve, reject) => {
    const limit = realSetTimeout(
      () =>
        reject(
          new Error(
            `gave up after ${CHILD_TIMEOUT / 1000} s waiting for the holder child to hold the lock: ${stderr}`,
          ),
        ),
      CHILD_TIMEOUT,
    );
    child.stdout.once('data', () => {
      realClearTimeout(limit);
      resolve();
    });
    child.once('exit', (code) => {
      realClearTimeout(limit);
      reject(
        new Error(`holder child exited (${code}) before it held: ${stderr}`),
      );
    });
  });
  return child;
}

/**
 * Spy on net.connect, passing through, and record each socket it returns. The
 * helpers above use net.createConnection, which is not spied, so only the
 * lock's own connections are counted.
 */
function spyOnConnect() {
  const original = net.connect;
  const sockets = [];
  const made = counter('a connect by the lock');
  vi.spyOn(net, 'connect').mockImplementation((...args) => {
    const socket = original(...args);
    sockets.push(socket);
    made.hit();
    return socket;
  });
  return { sockets, made };
}

/** Spy on net.createServer, passing through: the servers the lock made. */
function spyOnServers() {
  const spy = vi.spyOn(net, 'createServer');
  return () => spy.mock.results.map((result) => result.value);
}

/**
 * Spy on every `listen` from here on, passing through, and return the fake
 * clock's time at each call: a waiter that holds back makes none.
 */
function spyOnListens() {
  const realListen = net.Server.prototype.listen;
  const times = [];
  vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (
    ...args
  ) {
    times.push(Date.now());
    return realListen.apply(this, args);
  });
  return times;
}

/**
 * Move the fake clock `ms` forward in RETRY_MS steps, with a moment of real
 * time after each for the sockets, so a waiter's retries run as they would
 * over that much time and none of its timers is skipped past.
 */
async function pass(ms) {
  for (let left = ms; left > 0; left -= RETRY_MS) {
    vi.advanceTimersByTime(Math.min(RETRY_MS, left));
    await realSleep(10);
  }
}

/**
 * fakeHolder, on a name a holder has just released: the OS can list the name
 * for a moment after its holder went, and a listen then fails with
 * EADDRINUSE, so this tries again until it gets the name. A name still taken
 * after WAIT_DEADLINE_MS fails in words the gate's reporter counts as a time
 * limit; any other error is rethrown as it is.
 */
async function fakeHolderOnceFree(pipeName, onConnection) {
  const started = performance.now();
  for (;;) {
    try {
      return await fakeHolder(pipeName, onConnection);
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
      if (performance.now() - started > WAIT_DEADLINE_MS) {
        throw new Error(
          `gave up after ${WAIT_DEADLINE_MS / 1000} s waiting for ${pipeName} to be free: ${error.message}`,
          { cause: error },
        );
      }
      await realSleep(20);
    }
  }
}

/** An error with a code, as Node's own socket errors carry. */
function codeError(message, code) {
  return Object.assign(new Error(message), { code });
}

/** A stand-in for Server#listen that finds the name taken. */
function inUse() {
  process.nextTick(() => this.emit('error', codeError('in use', 'EADDRINUSE')));
  return this;
}

/** Set process.platform for the rest of the test; afterEach puts it back. */
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
function pretendPlatform(platform) {
  Object.defineProperty(process, 'platform', {
    ...realPlatform,
    value: platform,
  });
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'Date',
    ],
  });
  vi.setSystemTime(T0);
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', realPlatform);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  await drain();
  vi.useRealTimers();
}, TEST_TIMEOUT);

describe('the lock name a test hands to a child process', () => {
  // The Linux form of the name starts with NUL (an abstract socket). Only a
  // Linux run has such a name, so these tests hand the child one made by hand,
  // and the checks are about the argument, not the socket.
  const abstractName = '\0strike-calc-review-gate-0123456789ab';

  it('cannot be an argument as it is: spawn refuses a NUL, on every platform', () => {
    expect(() => spawn(process.execPath, ['-e', '0', abstractName])).toThrow(
      /null bytes/,
    );
  });

  it('is URI-encoded in the holder child argv, and the child decodes it whole', () => {
    const argv = holderArgv(abstractName, 'holder-wt', MODULE_URL);

    expect(argv.some((arg) => arg.includes('\0'))).toBe(false);
    // argv[3] is the lock name (after the flags and the script).
    const decoded = spawnSync(
      process.execPath,
      [
        '-e',
        'process.stdout.write(JSON.stringify(decodeURIComponent(process.argv[1])))',
        argv[3],
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    expect(JSON.parse(decoded.stdout)).toBe(abstractName);
  });

  it('takes any other name through the same way, a Windows pipe path included', () => {
    const windowsName = '\\\\.\\pipe\\strike-calc-review-gate-0123456789ab';
    const argv = holderArgv(windowsName, 'holder-wt', MODULE_URL);

    expect(decodeURIComponent(argv[3])).toBe(windowsName);
  });
});

describe('gatePipeName', { timeout: TEST_TIMEOUT }, () => {
  // Real git, six spawns: on a loaded machine that took 34 s (11-22), so this
  // test gets the git fixtures' ceiling, not the pipe tests'.
  it(
    'is one name for a main checkout, its subfolder and a linked worktree',
    { timeout: FIXTURE_TIMEOUT },
    () => {
      const main = makeTempDir('gate-lock-main-');
      git(main, 'init', '-q', '-b', 'main');
      git(main, 'commit', '-q', '--allow-empty', '-m', 'base');
      const sub = path.join(main, 'sub');
      mkdirSync(sub);
      const linked = path.join(makeTempDir('gate-lock-linked-'), 'wt');
      git(main, 'worktree', 'add', '-q', linked, '-b', 'feature');

      const cwds = [main, sub, linked];
      const raws = cwds.map((cwd) => git(cwd, 'rev-parse', '--git-common-dir'));
      const names = cwds.map((cwd, i) => gatePipeName(raws[i], cwd));

      // git prints three different spellings of one directory.
      expect(new Set(raws).size).toBe(3);
      expect(new Set(names).size).toBe(1);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'ignores the case of the drive letter',
    () => {
      const repo = makeTempDir('gate-lock-drive-');
      mkdirSync(path.join(repo, '.git'));
      const lower = repo[0].toLowerCase() + repo.slice(1);
      const upper = repo[0].toUpperCase() + repo.slice(1);

      expect(lower).not.toBe(upper);
      expect(gatePipeName('.git', lower)).toBe(gatePipeName('.git', upper));
    },
  );

  it('is a different name for a different repository', () => {
    expect(uniquePipe()).not.toBe(uniquePipe());
  });

  it('lowercases the path on Windows only', () => {
    // realpath.native already returns the on-disk case on Windows, so the
    // lowercasing is a second line of defence; the stub is what lets the
    // test tell it from the first.
    const real = vi.spyOn(realpathSync, 'native');

    pretendPlatform('win32');
    real
      .mockReturnValueOnce('C:\\Repo\\.git')
      .mockReturnValueOnce('c:\\repo\\.git');
    expect(gatePipeName('.git', 'x')).toBe(gatePipeName('.git', 'x'));

    pretendPlatform('linux');
    real.mockReturnValueOnce('/Repo/.git').mockReturnValueOnce('/repo/.git');
    expect(gatePipeName('.git', 'x')).not.toBe(gatePipeName('.git', 'x'));
  });

  it('is a pipe name on Windows and an abstract socket name on Linux', () => {
    const repo = makeTempDir('gate-lock-form-');
    mkdirSync(path.join(repo, '.git'));

    pretendPlatform('win32');
    expect(gatePipeName('.git', repo)).toMatch(
      /^\\\\\.\\pipe\\strike-calc-review-gate-[0-9a-f]{12}$/,
    );
    pretendPlatform('linux');
    expect(gatePipeName('.git', repo)).toMatch(
      /^\0strike-calc-review-gate-[0-9a-f]{12}$/,
    );
  });

  it('throws when the common git dir does not exist', () => {
    const repo = makeTempDir('gate-lock-missing-');
    expect(() => gatePipeName('.git', repo)).toThrow(/ENOENT/);
  });

  it('refuses a platform it has no lock name for, instead of failing to listen for two hours', () => {
    const repo = makeTempDir('gate-lock-platform-');
    mkdirSync(path.join(repo, '.git'));
    pretendPlatform('darwin');
    expect(() => gatePipeName('.git', repo)).toThrow(
      /supports Windows and Linux, not darwin/,
    );
  });
});

describe('worktreePipeName', { timeout: TEST_TIMEOUT }, () => {
  /** The worktree pipe for `cwd`, from what git prints there, as `run` asks. */
  const nameIn = (cwd) =>
    worktreePipeName(git(cwd, 'rev-parse', '--absolute-git-dir'), cwd);

  // Real git, several spawns: the git fixtures' ceiling, as gatePipeName's.
  it(
    'is the same from the worktree root and from a subfolder, and differs in another worktree',
    { timeout: FIXTURE_TIMEOUT },
    () => {
      const main = makeTempDir('gate-lock-wt-main-');
      git(main, 'init', '-q', '-b', 'main');
      git(main, 'commit', '-q', '--allow-empty', '-m', 'base');
      const linked = path.join(makeTempDir('gate-lock-wt-linked-'), 'wt');
      git(main, 'worktree', 'add', '-q', linked, '-b', 'feature');
      for (const root of [main, linked]) mkdirSync(path.join(root, 'sub'));

      expect(nameIn(path.join(main, 'sub'))).toBe(nameIn(main));
      expect(nameIn(path.join(linked, 'sub'))).toBe(nameIn(linked));
      expect(nameIn(linked)).not.toBe(nameIn(main));
    },
  );

  it(
    'differs from gatePipeName in a lone checkout, where the git dir and the common dir are one folder',
    { timeout: FIXTURE_TIMEOUT },
    () => {
      const lone = makeTempDir('gate-lock-wt-lone-');
      git(lone, 'init', '-q', '-b', 'main');
      const gitDir = git(lone, 'rev-parse', '--absolute-git-dir');
      const commonDir = git(lone, 'rev-parse', '--git-common-dir');
      const real = (raw) => realpathSync.native(path.resolve(lone, raw));
      expect(real(gitDir)).toBe(real(commonDir));

      const worktreeName = worktreePipeName(gitDir, lone);
      const mainName = gatePipeName(commonDir, lone);

      // Only the prefix keeps them apart: on one name, this gate would hold
      // the worktree pipe and then wait on itself for the main lock.
      expect(worktreeName).not.toBe(mainName);
      expect(worktreeName.slice(-12)).toBe(mainName.slice(-12));
    },
  );

  it.runIf(process.platform === 'win32')(
    'is the same from f: and F: working directories',
    () => {
      const repo = makeTempDir('gate-lock-wt-drive-');
      const gitDir = path.join(repo, '.git');
      mkdirSync(gitDir);
      const lower = (p) => p[0].toLowerCase() + p.slice(1);
      const upper = (p) => p[0].toUpperCase() + p.slice(1);

      expect(lower(repo)).not.toBe(upper(repo));
      expect(worktreePipeName(lower(gitDir), lower(repo))).toBe(
        worktreePipeName(upper(gitDir), upper(repo)),
      );
    },
  );

  it('starts with strike-calc-review-gate-wt- and has the platform form', () => {
    const repo = makeTempDir('gate-lock-wt-form-');
    mkdirSync(path.join(repo, '.git'));

    expect(WORKTREE_PIPE_PREFIX).toBe('strike-calc-review-gate-wt-');
    pretendPlatform('win32');
    expect(worktreePipeName('.git', repo)).toMatch(
      /^\\\\\.\\pipe\\strike-calc-review-gate-wt-[0-9a-f]{12}$/,
    );
    pretendPlatform('linux');
    expect(worktreePipeName('.git', repo)).toMatch(
      /^\0strike-calc-review-gate-wt-[0-9a-f]{12}$/,
    );
  });
});

describe('lanePipeName', { timeout: TEST_TIMEOUT }, () => {
  it("starts with LANE_PIPE_PREFIX and carries the gate lock's id, under a name of its own", () => {
    const { main, lane } = uniqueNames();
    const id = main.slice(-12);

    expect(MAIN_PIPE_PREFIX).toBe('strike-calc-review-gate-');
    expect(LANE_PIPE_PREFIX).toBe('strike-calc-review-gate-small-');
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(main.endsWith(`${MAIN_PIPE_PREFIX}${id}`)).toBe(true);
    expect(lane.endsWith(`${LANE_PIPE_PREFIX}${id}`)).toBe(true);
    expect(lane).not.toBe(main);
  });

  it('is a pipe name on Windows and an abstract socket name on Linux', () => {
    const { repo } = uniqueNames();

    pretendPlatform('win32');
    expect(lanePipeName('.git', repo)).toMatch(
      /^\\\\\.\\pipe\\strike-calc-review-gate-small-[0-9a-f]{12}$/,
    );
    pretendPlatform('linux');
    expect(lanePipeName('.git', repo)).toMatch(
      /^\0strike-calc-review-gate-small-[0-9a-f]{12}$/,
    );
  });

  it('throws when the common git dir does not exist', () => {
    const repo = makeTempDir('gate-lock-lane-missing-');
    expect(() => lanePipeName('.git', repo)).toThrow(/ENOENT/);
  });

  it('reads back through laneOf: the gate lock is main, the lane small, and the worktree pipe neither', () => {
    const { main, lane, worktree } = uniqueNames();

    expect(laneOf(main, 'main')).toMatchObject({
      lane: 'main',
      holdCapMs: HOLD_CAP_MS,
    });
    expect(laneOf(lane, 'small')).toMatchObject({
      lane: 'small',
      holdCapMs: SMALL_HOLD_CAP_MS,
    });
    expect(() => laneOf(worktree, 'small')).toThrow(
      /is not the gate lock's pipe or the small lane's/,
    );
  });
});

describe('githubPipeName', { timeout: TEST_TIMEOUT }, () => {
  it("starts with GITHUB_PIPE_PREFIX and carries the gate lock's id, under a name of its own", () => {
    const { main, lane, github, worktree } = uniqueNames();
    const id = main.slice(-12);

    expect(GITHUB_PIPE_PREFIX).toBe('strike-calc-review-gate-github-');
    expect(github.endsWith(`${GITHUB_PIPE_PREFIX}${id}`)).toBe(true);
    expect(new Set([main, lane, github, worktree]).size).toBe(4);
  });

  // A chain of a local gate must never run under it.
  it('is neither the gate lock nor the small lane to laneOf', () => {
    const { github } = uniqueNames();

    for (const kind of ['main', 'small', 'app']) {
      expect(() => laneOf(github, kind), kind).toThrow(
        /is not the gate lock's pipe or the small lane's/,
      );
    }
  });

  it('throws when the common git dir does not exist', () => {
    const repo = makeTempDir('gate-lock-github-missing-');
    expect(() => githubPipeName('.git', repo)).toThrow(/ENOENT/);
  });
});

describe('the small lane', { timeout: TEST_TIMEOUT }, () => {
  it(
    'can be held while another process holds the gate lock',
    { timeout: CHILD_TEST_TIMEOUT },
    async () => {
      const { main, lane } = uniqueNames();
      const child = await spawnHolder(main, 'child-wt');
      const wait = recorder();

      await soon(
        acquire(lane, 'wt-lane', wait.onWait, {
          label: SMALL_LANE,
          holdCapMin: 5,
        }),
        'the small lane, with the gate lock held',
      );

      // Taken at once: it never waited on the gate lock's holder.
      expect(wait.calls).toEqual([]);
      expect(await readHolderLine(main)).toMatchObject({
        pid: child.pid,
        worktree: 'child-wt',
      });
      expect(await readHolderLine(lane)).toMatchObject({
        pid: process.pid,
        worktree: 'wt-lane',
        holdCapMin: 5,
      });
    },
  );

  it('gives the lane to one of two lane waiters per release', async () => {
    const { lane: pipe } = uniqueNames();
    const options = { label: SMALL_LANE, holdCapMin: 5 };
    const first = await acquire(pipe, 'wt-0', undefined, options);
    const waits = [recorder(), recorder()];
    const waiters = waits.map((wait, i) =>
      acquire(pipe, `wt-${i + 1}`, wait.onWait, options),
    );
    const winners = [];
    waiters.forEach((promise, i) => promise.then(() => winners.push(i)));
    // Both ranked in a line of two, so no late place line from wt-0 can pass
    // for the next holder's.
    await handover(
      Promise.all(
        waits.map((wait, i) =>
          wait.until(
            lastLineIn('wt-0', 2),
            `wt-${i + 1} ranked in a line of 2 under wt-0`,
          ),
        ),
      ),
    );
    for (const wait of waits) {
      expect(wait.calls.at(-1).line).toMatch(
        /^review-gate: waiting for the gate \(small lane\) in wt-0 \(pid \d+, running 0 min\); place [12] of 2 in line$/,
      );
    }

    const releasedAt = Date.now();
    await release(first);
    await inGrace(
      Promise.race(waiters),
      releasedAt,
      'a lane waiter to take the lane',
    );
    await turn();
    expect(winners).toHaveLength(1);
    const [winner] = winners;
    const other = 1 - winner;
    // The other one sees the winner take the lane, and still waits.
    await inGrace(
      waits[other].until(
        lastLineIn(`wt-${winner + 1}`, 1),
        `wt-${other + 1} waiting on wt-${winner + 1}`,
      ),
      releasedAt,
      `wt-${other + 1} to see wt-${winner + 1} take the lane`,
    );
    expect(isSettled(waiters[other])).toBe(false);

    await release(await waiters[winner]);
    await handover(waiters[other]);
    expect(winners).toEqual([winner, other]);
    expect(await readHolderLine(pipe)).toMatchObject({
      worktree: `wt-${other + 1}`,
      holdCapMin: 5,
    });
  });

  it('writes holdCapMin in the holder line when the holder names one, and leaves it out when not', async () => {
    const withCap = uniquePipe();
    const without = uniquePipe();
    await acquire(withCap, 'wt-A', undefined, { holdCapMin: 5 });
    await acquire(without, 'wt-B');

    expect(await readHolderLine(withCap)).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
      queue: 1,
      holdCapMin: 5,
    });
    const line = await readHolderLine(without);
    expect(line).toEqual({
      pid: process.pid,
      worktree: 'wt-B',
      startedAt: T0,
      queue: 1,
    });
    expect(line).not.toHaveProperty('holdCapMin');
    expect(line).not.toHaveProperty('full');
  });

  it.each([true, false])(
    'writes full: %s in the holder line when the holder says so',
    async (full) => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A', undefined, { full, holdCapMin: 75 });

      expect(await readHolderLine(pipe)).toEqual({
        pid: process.pid,
        worktree: 'wt-A',
        startedAt: T0,
        queue: 1,
        holdCapMin: 75,
        full,
      });
    },
  );

  it('writes branch: true in the holder line of a branch gate', async () => {
    const pipe = uniquePipe();
    await acquire(pipe, 'wt-A', undefined, {
      full: false,
      branch: true,
      holdCapMin: 75,
    });

    expect(await readHolderLine(pipe)).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
      queue: 1,
      holdCapMin: 75,
      full: false,
      branch: true,
    });
  });

  it.each([undefined, false])(
    'writes no branch key for a holder given branch: %s',
    async (branch) => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A', undefined, { full: false, branch });

      expect(await readHolderLine(pipe)).not.toHaveProperty('branch');
    },
  );

  describe("the waiting line and the give-up message: the lane, and the holder's own hold cap", () => {
    /**
     * A gate waiting on a stand-in holder that writes `holderText` on each
     * connection: its first waiting line, then the message it gives up with
     * at the wait cap.
     */
    async function giveUpOn(holderText, options) {
      const pipe = uniquePipe();
      await fakeHolder(pipe, (socket) => socket.write(holderText));
      const wait = recorder();
      const waiter = acquire(pipe, 'wt-B', wait.onWait, options);
      await wait.reach(1);

      vi.advanceTimersByTime(WAIT_CAP_MS);
      const error = await soon(
        waiter.catch((caught) => caught),
        'the wait cap to reject',
      );
      expect(error).toBeInstanceOf(Error);
      return { first: wait.calls[0], message: error.message };
    }

    it('names the small lane in the waiting line and in the give-up message', async () => {
      const { first, message } = await giveUpOn(holderLine(), {
        label: SMALL_LANE,
      });

      expect(first.line).toBe(
        'review-gate: waiting for the gate (small lane) in fake-wt (pid 4321, running 0 min)',
      );
      expect(message).toContain(
        `gave up after waiting ${WAIT_CAP_MS / MINUTE} min for the gate (small lane) in fake-wt (pid 4321, running ${WAIT_CAP_MS / MINUTE} min). `,
      );
    });

    it('names the small lane for an unknown holder too', async () => {
      const { first, message } = await giveUpOn('hello\n', {
        label: SMALL_LANE,
      });

      expect(first.line).toBe(
        'review-gate: waiting for the gate (small lane) held by an unknown holder',
      );
      expect(message).toContain(
        'for the gate (small lane) held by an unknown holder. ',
      );
    });

    it('quotes the hold cap the holder line names', async () => {
      const { first, message } = await giveUpOn(holderLine({ holdCapMin: 5 }));

      // onWait's holder keeps its three fields: the cap is not one of them.
      expect(first.holder).toEqual({
        pid: 4321,
        worktree: 'fake-wt',
        startedAt: T0,
      });
      expect(message).toContain(
        'The hold cap ends a hung holder at 5 min, so a long wait is queue, not a hang. ',
      );
    });

    it('quotes 75 min for a holder line with no holdCapMin, as older code wrote it', async () => {
      const { message } = await giveUpOn(holderLine());

      expect(message).toContain(
        'in fake-wt (pid 4321, running 120 min). The hold cap ends a hung holder at 75 min, so a long wait is queue, not a hang. ',
      );
    });

    it.each([
      ['0', '0'],
      ['negative', '-5'],
      ['a fraction', '2.5'],
      ['a string', '"5"'],
      ['null', 'null'],
      ['past the largest number JSON can hold', '1e400'],
    ])(
      'quotes 75 min, never another number, for a holdCapMin that is %s',
      async (_what, raw) => {
        const text = `{"pid":4321,"worktree":"fake-wt","startedAt":${T0},"holdCapMin":${raw}}\n`;
        const { first, message } = await giveUpOn(text);

        // Still a holder: only the cap is ignored.
        expect(first.holder).toEqual({
          pid: 4321,
          worktree: 'fake-wt',
          startedAt: T0,
        });
        expect(message).toContain(
          'The hold cap ends a hung holder at 75 min, so a long wait is queue, not a hang. ',
        );
      },
    );

    it('names every cap for an unknown holder', async () => {
      const { message } = await giveUpOn('hello\n');

      expect(message).toContain(
        'for the gate held by an unknown holder. The hold cap ends a hung holder at 75 min, or 5 min in the small lane (8 for an app gate), so a long wait is queue, not a hang. ',
      );
    });
  });
});

describe('the lock', { timeout: TEST_TIMEOUT }, () => {
  it('is taken at once on a free name, and a client reads who holds it', async () => {
    const pipe = uniquePipe();
    const wait = recorder();

    await acquire(pipe, 'wt-A', wait.onWait);

    expect(await readHolderLine(pipe)).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
      queue: 1,
    });
    expect(wait.calls).toEqual([]);
  });

  it('tells a queued gate who holds the lock at once, then every minute', async () => {
    const pipe = uniquePipe();
    const wait = recorder();
    await acquire(pipe, 'wt-A');

    acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);

    expect(wait.calls[0].holder).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
    });
    expect(wait.calls[0].line).toBe(
      `review-gate: waiting for the gate in wt-A (pid ${process.pid}, running 0 min); place 1 of 1 in line`,
    );
    expect(wait.calls[0].place).toEqual({ k: 1, n: 1 });

    vi.advanceTimersByTime(PROGRESS_MS - 1);
    expect(wait.calls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(wait.calls).toHaveLength(2);
    expect(wait.calls[1].line).toBe(
      `review-gate: waiting for the gate in wt-A (pid ${process.pid}, running 1 min); place 1 of 1 in line`,
    );
    expect(wait.calls[1].runningMin).toBe(1);

    vi.advanceTimersByTime(2 * PROGRESS_MS);
    expect(wait.calls).toHaveLength(4);
    expect(wait.calls[3].runningMin).toBe(3);
  });

  it('hands the lock to a waiter the moment the holder releases', async () => {
    const pipe = uniquePipe();
    const wait = recorder();
    const holder = await acquire(pipe, 'wt-A');
    const waiter = acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);

    await release(holder);
    // At most a retry's worth of fake time passes, never a fallback tick: the
    // holder's socket closing hands the lock over.
    await handover(waiter);

    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-B' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can be released twice, and the name is free afterwards', async () => {
    const pipe = uniquePipe();
    const holder = await acquire(pipe, 'wt-A');

    await release(holder);
    await release(holder);

    const again = await acquire(pipe, 'wt-B');
    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-B' });
    await release(again);
  });

  it(
    'hands the lock over when the holder process is killed',
    { timeout: CHILD_TEST_TIMEOUT },
    async () => {
      const pipe = uniquePipe();
      const child = await spawnHolder(pipe, 'child-wt');
      const wait = recorder();
      const waiter = acquire(pipe, 'wt-B', wait.onWait);
      await wait.reach(1);

      expect(wait.calls[0].holder).toMatchObject({
        pid: child.pid,
        worktree: 'child-wt',
      });

      child.kill('SIGKILL');
      await handover(waiter);

      expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-B' });
    },
  );

  it('lets exactly one of three waiters take each release', async () => {
    const pipe = uniquePipe();
    const first = await acquire(pipe, 'wt-0');
    const waits = [recorder(), recorder(), recorder()];
    const waiters = waits.map((wait, i) =>
      acquire(pipe, `wt-${i + 1}`, wait.onWait),
    );
    const winners = [];
    waiters.forEach((promise, i) => promise.then(() => winners.push(i)));
    await Promise.all(waits.map((wait) => wait.reach(1)));

    let holder = first;
    let holderWorktree = 'wt-0';
    const remaining = new Set([0, 1, 2]);
    while (remaining.size > 0) {
      // A ranked waiter prints again whenever the line moves, so its count
      // is read only once the line under this holder has settled: else a late
      // place line from this holder would pass for the next one's.
      await handover(
        Promise.all(
          [...remaining].map((i) =>
            waits[i].until(
              lastLineIn(holderWorktree, remaining.size),
              `wt-${i + 1} ranked in a line of ${remaining.size} under ${holderWorktree}`,
            ),
          ),
        ),
      );
      const before = new Map(
        [...remaining].map((i) => [i, waits[i].calls.length]),
      );
      winners.length = 0;
      await release(holder);
      await handover(Promise.race([...remaining].map((i) => waiters[i])));
      await turn();
      expect(winners).toHaveLength(1);
      const [winner] = winners;
      remaining.delete(winner);
      // Every other waiter saw the winner take over, and is still waiting.
      for (const i of remaining) {
        await handover(waits[i].reach(before.get(i) + 1));
        expect(waits[i].calls.at(-1).holder.worktree).toBe(`wt-${winner + 1}`);
        expect(isSettled(waiters[i])).toBe(false);
      }
      holder = await waiters[winner];
      holderWorktree = `wt-${winner + 1}`;
    }
  });

  it('survives a waiter that dies mid-handshake, and serves the next one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const servers = spyOnServers();
    const pipe = uniquePipe();
    await acquire(pipe, 'wt-A');

    // The holder's write to a waiter that has already gone fails with EPIPE
    // (as it does when the waiter is killed between connect and read). Only
    // the holder's own line is failed, and only once: any other write in this
    // process goes through.
    const realWrite = net.Socket.prototype.write;
    let failed = false;
    vi.spyOn(net.Socket.prototype, 'write').mockImplementation(function (
      data,
      ...rest
    ) {
      if (failed || typeof data !== 'string' || !data.startsWith('{"pid"')) {
        return realWrite.call(this, data, ...rest);
      }
      failed = true;
      process.nextTick(() => this.destroy(codeError('write EPIPE', 'EPIPE')));
      return false;
    });
    const gone = net.createConnection(pipe);
    gone.on('error', () => {});
    await closed(gone);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EPIPE'));

    // And the real thing: a client that hangs up as soon as it connects.
    const hangup = net.createConnection(pipe);
    hangup.on('error', () => {});
    hangup.once('connect', () => hangup.destroy());
    await closed(hangup);

    // The server itself can fail too (a failed accept): logged, not fatal.
    servers()[0].emit('error', codeError('accept failed', 'EMFILE'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EMFILE'));

    // The lock is still held, and the next waiter is served.
    const wait = recorder();
    acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);
    expect(wait.calls[0].holder).toMatchObject({ worktree: 'wt-A' });
  });

  describe('the holder keeps a line of waiting gates', () => {
    it('ranks waiting gates oldest first and tells each its place', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const a = rawWaiter(pipe);
      const b = rawWaiter(pipe);
      await Promise.all([a.reach(1), b.reach(1)]);

      a.send(ticket(T0 + 2 * MINUTE, 11));
      await a.reach(2);
      expect(a.lines[1]).toEqual({ place: 1, of: 1 });

      // B queued earlier, so it goes in front of A.
      b.send(ticket(T0 + MINUTE, 12));
      await Promise.all([b.reach(2), a.reach(3)]);
      expect(b.lines.slice(1)).toEqual([{ place: 1, of: 2 }]);
      expect(a.lines.slice(1)).toEqual([
        { place: 1, of: 1 },
        { place: 2, of: 2 },
      ]);
    });

    it('moves the line up when a ranked waiter goes', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const waiters = [rawWaiter(pipe), rawWaiter(pipe), rawWaiter(pipe)];
      await Promise.all(waiters.map((waiter) => waiter.reach(1)));
      const [first, second, third] = waiters;
      // One at a time, so each ticket is ranked before the next is sent.
      first.send(ticket(T0 + MINUTE, 21));
      await first.reach(2);
      second.send(ticket(T0 + 2 * MINUTE, 22));
      await second.reach(2);
      third.send(ticket(T0 + 3 * MINUTE, 23));
      await third.reach(2);
      await second.reach(3);

      first.socket.destroy();
      // The second had {2,2}, then {2,3} when the third joined; now {1,2}.
      await Promise.all([second.reach(4), third.reach(3)]);
      expect(second.lines.at(-1)).toEqual({ place: 1, of: 2 });
      expect(third.lines.at(-1)).toEqual({ place: 2, of: 2 });
    });

    it('ranks a tie in the order the tickets came', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const first = rawWaiter(pipe);
      const second = rawWaiter(pipe);
      await Promise.all([first.reach(1), second.reach(1)]);

      first.send(ticket(T0 + MINUTE, 31));
      await first.reach(2);
      second.send(ticket(T0 + MINUTE, 32));
      await Promise.all([second.reach(2), first.reach(3)]);

      expect(first.lines.at(-1)).toEqual({ place: 1, of: 2 });
      expect(second.lines.at(-1)).toEqual({ place: 2, of: 2 });
    });

    it('never ranks a connection that sends no ticket', async () => {
      const servers = spyOnServers();
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      // The holder's own close listener on each socket was added first, so
      // when this one runs the holder has seen the close too.
      const serverClosed = counter('a holder-side socket to close');
      servers()[0].on('connection', (socket) =>
        socket.on('close', () => serverClosed.hit()),
      );
      const silent = rawWaiter(pipe);
      await silent.reach(1);

      const b = rawWaiter(pipe);
      await b.reach(1);
      b.send(ticket(T0 + MINUTE, 41));
      await b.reach(2);
      // Alone in the line: the silent connection took no place.
      expect(b.lines[1]).toEqual({ place: 1, of: 1 });

      // The silent connection closes and the holder sees it. Nobody was in
      // line under it, so the line must be as it was: B still first, and
      // nobody told anything.
      silent.socket.destroy();
      await serverClosed.reach(1);

      // The proof is the next arrival: C is second behind B (had the close
      // evicted B, C would be first), and B is told only that, with no line
      // between the two.
      const c = rawWaiter(pipe);
      await c.reach(1);
      c.send(ticket(T0 + 2 * MINUTE, 42));
      await Promise.all([c.reach(2), b.reach(3)]);
      expect(b.lines.slice(1)).toEqual([
        { place: 1, of: 1 },
        { place: 1, of: 2 },
      ]);
      expect(c.lines[1]).toEqual({ place: 2, of: 2 });
    });

    it('does not write a place to a waiter that can no longer be written to', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const servers = spyOnServers();
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const held = [];
      let endedState;
      servers()[0].on('connection', (socket) => {
        held.push(socket);
        // The second connection is C's. Just before the holder reads C's
        // ticket (this listener goes first), B's holder-side socket is ended:
        // it can no longer be written to, but its 'close' cannot have come,
        // because no event runs between this listener and the holder's. That
        // is the state of a gate that has hung up and whose close is still on
        // its way. It rests on no socket's teardown beating another's, so it
        // holds on a Windows pipe and on a Linux socket alike. A write to B
        // here would end in a spurious error in the holder's log.
        if (held.length === 2) {
          socket.prependListener('data', () => {
            held[0].end();
            endedState = {
              writable: held[0].writable,
              destroyed: held[0].destroyed,
            };
          });
        }
      });
      const b = rawWaiter(pipe);
      await b.reach(1);
      b.send(ticket(T0 + MINUTE, 43));
      await b.reach(2);

      const c = rawWaiter(pipe);
      await c.reach(1);
      c.send(ticket(T0 + 2 * MINUTE, 44));
      await c.reach(2);

      expect(endedState).toEqual({ writable: false, destroyed: false });
      // B was still in the line when C joined, so C's first place line is
      // second of two. (B's close, when it comes, moves C up after that.)
      expect(c.lines[1]).toEqual({ place: 2, of: 2 });
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['not JSON', 'not json\n', 'not JSON'],
      [
        'a line past the limit with no newline',
        'x'.repeat(MAX_LINE_LENGTH + 1),
        'longer than 4096 characters',
      ],
      [
        'a queuedAt that is not a number',
        '{"queuedAt":"soon","pid":1}\n',
        'wrong fields',
      ],
      [
        'a queuedAt that is not finite',
        '{"queuedAt":1e400,"pid":1}\n',
        'wrong fields',
      ],
      [
        'a pid that is not an integer',
        '{"queuedAt":1,"pid":1.5}\n',
        'wrong fields',
      ],
      ['a missing pid', '{"queuedAt":1}\n', 'wrong fields'],
      ['null', 'null\n', 'wrong fields'],
      ['an array', '[1]\n', 'wrong fields'],
    ])(
      'ignores a bad ticket with one warning and keeps holding: %s',
      async (_what, text, reason) => {
        const warned = counter('a holder warning');
        const warn = vi
          .spyOn(console, 'warn')
          .mockImplementation(() => warned.hit());
        const pipe = uniquePipe();
        await acquire(pipe, 'wt-A');
        const bad = rawWaiter(pipe);
        await bad.reach(1);

        bad.send(text);
        await warned.reach(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          `review-gate: gate lock ${pipe.replaceAll('\0', '@')}: ignored a waiting gate's ticket (${reason})`,
        );

        // Still holding: a good ticket is ranked first in the line, and a
        // client still reads the holder's line.
        const good = rawWaiter(pipe);
        await good.reach(1);
        good.send(ticket(T0 + MINUTE, 51));
        await good.reach(2);
        expect(good.lines[1]).toEqual({ place: 1, of: 1 });
        expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-A' });
        expect(warn).toHaveBeenCalledTimes(1);
      },
    );

    it('reads one ticket per connection', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const a = rawWaiter(pipe);
      await a.reach(1);

      // Two valid tickets in one write, then a third in a later write.
      a.send(ticket(T0 + MINUTE, 61) + ticket(T0 + 2 * MINUTE, 62));
      await a.reach(2);
      await turn();
      a.send(ticket(T0, 63));
      await turn();
      await turn();

      const b = rawWaiter(pipe);
      await b.reach(1);
      b.send(ticket(T0 + 3 * MINUTE, 64));
      await Promise.all([b.reach(2), a.reach(3)]);
      expect(b.lines[1]).toEqual({ place: 2, of: 2 });
      expect(a.lines.slice(1)).toEqual([
        { place: 1, of: 1 },
        { place: 1, of: 2 },
      ]);
    });

    it('reads a ticket that arrives in two writes', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const a = rawWaiter(pipe);
      await a.reach(1);

      a.send('{"queuedAt":');
      await turn();
      await realSleep(20);
      a.send(`${T0 + MINUTE},"pid":71}\n`);
      await a.reach(2);

      expect(a.lines[1]).toEqual({ place: 1, of: 1 });
    });

    it('logs and drops a failed place write, and keeps serving', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');

      // The holder's first place line fails with EPIPE, as a write to a gate
      // that has just died does. Any other write goes through.
      const realWrite = net.Socket.prototype.write;
      let failed = false;
      vi.spyOn(net.Socket.prototype, 'write').mockImplementation(function (
        data,
        ...rest
      ) {
        if (
          failed ||
          typeof data !== 'string' ||
          !data.startsWith('{"place"')
        ) {
          return realWrite.call(this, data, ...rest);
        }
        failed = true;
        process.nextTick(() => this.destroy(codeError('write EPIPE', 'EPIPE')));
        return false;
      });
      const doomed = rawWaiter(pipe);
      await doomed.reach(1);
      doomed.send(ticket(T0 + MINUTE, 81));
      await closed(doomed.socket);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('EPIPE'));

      // The dropped gate is out of the line, and the next one is ranked.
      const next = rawWaiter(pipe);
      await next.reach(1);
      next.send(ticket(T0 + 2 * MINUTE, 82));
      await next.reach(2);
      expect(next.lines[1]).toEqual({ place: 1, of: 1 });
    });

    it('writes no place to the waiters it is closing at release', async () => {
      const placeWrites = [];
      const realWrite = net.Socket.prototype.write;
      vi.spyOn(net.Socket.prototype, 'write').mockImplementation(function (
        data,
        ...rest
      ) {
        if (typeof data === 'string' && data.startsWith('{"place"')) {
          placeWrites.push(data);
        }
        return realWrite.call(this, data, ...rest);
      });
      const servers = spyOnServers();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      const serverClosed = counter('a holder-side socket to close');
      servers()[0].on('connection', (socket) =>
        socket.on('close', () => serverClosed.hit()),
      );
      const a = rawWaiter(pipe);
      const b = rawWaiter(pipe);
      await Promise.all([a.reach(1), b.reach(1)]);
      a.send(ticket(T0 + MINUTE, 91));
      await a.reach(2);
      b.send(ticket(T0 + 2 * MINUTE, 92));
      await Promise.all([b.reach(2), a.reach(3)]);
      // A: {1,1} then {1,2}; B: {2,2}. Three in all.
      expect(placeWrites).toHaveLength(3);

      await release(holder);
      // The server reports itself closed before its sockets' own close events
      // run, so wait for those: the holder's listener on each was added first,
      // so by the time this one runs the holder has re-ranked the line.
      await serverClosed.reach(2);

      // Closing the two ranked sockets re-ranked the line twice over; it told
      // nobody, and the release finished.
      expect(placeWrites).toHaveLength(3);
    });
  });

  describe('a waiting gate takes its turn in the line', () => {
    /** A raw gate with the oldest ticket, in first place under the holder. */
    async function firstInLine(pipe, pid) {
      const first = rawWaiter(pipe);
      await first.reach(1);
      first.send(ticket(T0, pid));
      await first.reach(2);
      return first;
    }

    /** A real waiter whose ticket says it queued at `queuedAt`. */
    function queueAt(queuedAt, pipe, worktree, wait) {
      vi.setSystemTime(queuedAt);
      return acquire(pipe, worktree, wait.onWait);
    }

    it('gives each release to the gate that queued first, until none is left', async () => {
      const pipe = uniquePipe();
      let holder = await acquire(pipe, 'wt-A');
      const names = ['wt-B', 'wt-C', 'wt-D'];
      const waits = names.map(() => recorder());
      const waiters = [];
      for (const [i, name] of names.entries()) {
        waiters.push(queueAt(T0 + (i + 1) * MINUTE, pipe, name, waits[i]));
        await waits[i].reach(1);
        // Ranked before its first line: last in a line of all so far.
        expect(waits[i].calls[0].place).toEqual({ k: i + 1, n: i + 1 });
      }

      let holderName = 'wt-A';
      for (let next = 0; next < names.length; next += 1) {
        // Every gate left is ranked under this holder. A gate still holding
        // back from the last release would race when its grace ran out.
        const left = names.length - next;
        await handover(
          Promise.all(
            waits
              .slice(next)
              .map((wait, j) =>
                wait.until(
                  lastLineIn(holderName, left),
                  `${names[next + j]} ranked under ${holderName}`,
                ),
              ),
          ),
        );
        const releasedAt = Date.now();
        await release(holder);
        const winner = await inGrace(
          Promise.race(
            waiters.slice(next).map((promise, j) => promise.then(() => j)),
          ),
          releasedAt,
          `a gate to take the name after ${holderName}`,
        );
        expect(names[next + winner]).toBe(names[next]);
        holder = await waiters[next];
        holderName = names[next];
      }
    });

    it('tells each gate its place in its first line, and again whenever the line moves', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const first = await firstInLine(pipe, 101);
      const b = recorder();
      const c = recorder();

      queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].line).toBe(
        `review-gate: waiting for the gate in wt-A (pid ${process.pid}, running 1 min); place 2 of 2 in line`,
      );
      expect(b.calls[0].place).toEqual({ k: 2, n: 2 });

      queueAt(T0 + 2 * MINUTE, pipe, 'wt-C', c);
      await Promise.all([c.reach(1), b.reach(2)]);
      expect(c.calls[0].line).toMatch(
        /\(pid \d+, running 2 min\); place 3 of 3 in line$/,
      );
      expect(b.calls[1].line).toMatch(/; place 2 of 3 in line$/);

      // The gate in first place dies: the two behind it move up, and say so.
      first.socket.destroy();
      await Promise.all([b.reach(3), c.reach(2)]);
      expect(b.calls[2].line).toMatch(/; place 1 of 2 in line$/);
      expect(c.calls[1].line).toMatch(/; place 2 of 2 in line$/);
      expect(b.calls.map((call) => call.place)).toEqual([
        { k: 2, n: 2 },
        { k: 2, n: 3 },
        { k: 1, n: 2 },
      ]);
    });

    it('ranks a gate by the queuedAt it is given, ahead of one that queued before it in wall time', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const b = recorder();
      const c = recorder();
      queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });

      // C joins after B, carrying a time from before B queued.
      vi.setSystemTime(T0 + 2 * MINUTE);
      acquire(pipe, 'wt-C', c.onWait, { queuedAt: T0 });
      await Promise.all([c.reach(1), b.reach(2)]);

      expect(c.calls[0].place).toEqual({ k: 1, n: 2 });
      expect(b.calls[1].place).toEqual({ k: 2, n: 2 });
    });

    it('holds back at a release when an older ticket has moved it down the line', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });

      // Tickets reach a new holder in the order the gates reconnect, so an
      // older one often joins after a younger one is told it is first.
      await firstInLine(pipe, 102);
      await b.reach(2);
      expect(b.calls[1].place).toEqual({ k: 2, n: 2 });

      const listens = spyOnListens();
      const releasedAt = Date.now();
      await release(holder);
      // B has seen the release: it connects again, and does not listen.
      await connects.made.reach(2);
      await pass(HANDOVER_GRACE_MS - RETRY_MS);
      expect(listens).toEqual([]);
      expect(isSettled(waiter)).toBe(false);

      // Nobody took the name in the grace, so B does.
      await handover(waiter);
      expect(Math.min(...listens)).toBeGreaterThanOrEqual(
        releasedAt + HANDOVER_GRACE_MS,
      );
    });

    it('lets nobody listen in the grace when the first in line is gone at the release, and prints nothing in it', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      await firstInLine(pipe, 103);
      const b = recorder();
      const c = recorder();
      const waiterB = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      const waiterC = queueAt(T0 + 2 * MINUTE, pipe, 'wt-C', c);
      await Promise.all([c.reach(1), b.reach(2)]);
      expect(b.calls.at(-1).place).toEqual({ k: 2, n: 3 });

      // Both printed just now, so their next progress lines are due a
      // minute from here. Release 2 s before that: the tick falls in the
      // grace. (The fallback ticks on the way find the name taken.)
      vi.advanceTimersByTime(PROGRESS_MS - 2_000);
      await realSleep(50);
      const printed = [b.calls.length, c.calls.length];
      const listens = spyOnListens();
      const releasedAt = Date.now();
      // The raw gate in first place goes with the release, and never listens.
      await release(holder);
      await connects.made.reach(4);
      await pass(HANDOVER_GRACE_MS - 1);

      expect(listens).toEqual([]);
      // No progress line naming the holder that left, and no refusal counted
      // up to an "answers nobody" line: nothing at all.
      expect([b.calls.length, c.calls.length]).toEqual(printed);

      // The grace is over with nobody on the name: B and C race for it, as
      // every gate did before first-come order, and one of them wins.
      const winner = await handover(
        Promise.race([waiterB.then(() => 'wt-B'), waiterC.then(() => 'wt-C')]),
      );
      await turn();
      expect([waiterB, waiterC].filter(isSettled)).toHaveLength(1);
      expect(Math.min(...listens)).toBeGreaterThanOrEqual(
        releasedAt + HANDOVER_GRACE_MS,
      );
      const loser = winner === 'wt-B' ? c : b;
      await handover(
        loser.until(
          lastLineIn(winner, 1),
          'the other gate ranked under the winner',
        ),
      );
      const after = [
        ...b.calls.slice(printed[0]),
        ...c.calls.slice(printed[1]),
      ];
      for (const call of after) expect(call.line).not.toContain('wt-A');
    });

    it('gives a release inside the grace to the gate that queued first, too', async () => {
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-H');
      const names = ['wt-A', 'wt-B', 'wt-C'];
      const waits = names.map(() => recorder());
      const waiters = names.map((name, i) =>
        queueAt(T0 + (i + 1) * MINUTE, pipe, name, waits[i]),
      );
      await handover(
        Promise.all(
          waits.map((wait, i) =>
            wait.until(lastLineIn('wt-H', 3), `${names[i]} ranked under wt-H`),
          ),
        ),
      );

      // Every wait from here on ends inside the grace from this release.
      const releasedAt = Date.now();
      await release(holder);
      const a = await inGrace(waiters[0], releasedAt, 'wt-A to take the name');
      // B and C were holding back: they connect to A at once and are ranked.
      await inGrace(
        Promise.all(
          [1, 2].map((i) =>
            waits[i].until(
              lastLineIn('wt-A', 2),
              `${names[i]} ranked under wt-A`,
            ),
          ),
        ),
        releasedAt,
        'wt-B and wt-C ranked under wt-A',
      );
      expect(waits[1].calls.at(-1).place).toEqual({ k: 1, n: 2 });

      // A is a gate of a second or two, done inside that grace. B takes the
      // name at once: its hold-back from the first release ended when it
      // connected to A. Still holding back, it would wait for that grace to
      // run out, which it never does here.
      await release(a);
      const next = await inGrace(
        Promise.race([
          waiters[1].then(() => 'wt-B'),
          waiters[2].then(() => 'wt-C'),
        ]),
        releasedAt,
        'a gate to take the name after wt-A',
      );
      expect(next).toBe('wt-B');
    });

    it('keeps the go-ahead through a failed first listen, and takes the lock with the next', async () => {
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });

      // On a loaded box the name stays taken until the old holder has closed
      // every connection, so the first listen after the release fails.
      const listens = spyOnListens();
      vi.mocked(net.Server.prototype.listen).mockImplementationOnce(
        function () {
          listens.push(Date.now());
          process.nextTick(() =>
            this.emit('error', codeError('in use', 'EADDRINUSE')),
          );
          return this;
        },
      );
      const releasedAt = Date.now();
      await release(holder);
      // First in line, it waits for no grace to run out.
      await inGrace(waiter, releasedAt, 'wt-B to take the name');

      // The failed listen, then a listen RETRY_MS later that took it.
      expect(listens.length).toBeGreaterThanOrEqual(2);
    });

    it('names no gate that has gone when, first in line, it finds the name taken by nobody', async () => {
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });

      // After the release the name looks taken for three listens in a row,
      // and no connect finds anyone on it: three refusals, which say so.
      vi.spyOn(net.Server.prototype, 'listen')
        .mockImplementationOnce(inUse)
        .mockImplementationOnce(inUse)
        .mockImplementationOnce(inUse);
      await release(holder);
      await handover(waiter);

      // Whoever has a name that answers nobody is unknown. It is not wt-A,
      // which has gone.
      const after = b.calls.slice(1);
      for (const call of after) expect(call.line).not.toContain('wt-A');
      expect(after.map((call) => call.line)).toEqual([
        'review-gate: waiting for the gate held by an unknown holder',
      ]);
    });

    it('ends the hold-back when a connection opens, and sends its ticket to a holder that speaks late', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      await firstInLine(pipe, 104);
      const b = recorder();
      const queuedAt = T0 + MINUTE;
      queueAt(queuedAt, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 2 });

      const releasedAt = Date.now();
      await release(holder);
      await connects.made.reach(2);
      // The next holder takes the name, and is busy: it says nothing yet.
      let tickets;
      const slow = await fakeHolderOnceFree(pipe, (socket) => {
        tickets = linesFrom(socket, "B's ticket");
      });
      // B connects inside its grace, so the grace can't be what ends its
      // hold-back.
      await inGrace(
        slow.connections.reach(1),
        releasedAt,
        'wt-B to connect to the next holder',
      );
      const listens = spyOnListens();

      vi.advanceTimersByTime(HANDSHAKE_MS);
      await b.reach(2);
      expect(b.calls[1].line).toBe(
        'review-gate: waiting for the gate held by an unknown holder',
      );
      // The connection ended the hold-back: B waits on it, and does not
      // listen when the grace would have run out.
      await pass(releasedAt + HANDOVER_GRACE_MS + RETRY_MS - Date.now());
      expect(listens).toEqual([]);

      // The line comes late. B names the holder at once and sends its ticket.
      slow.sockets[0].write(holderLine({ queue: 1 }));
      await Promise.all([b.reach(3), tickets.reach(1)]);
      expect(tickets.lines).toEqual([{ queuedAt, pid: process.pid }]);
      const running = Math.floor((Date.now() - T0) / MINUTE);
      expect(b.calls[2].line).toBe(
        `review-gate: waiting for the gate in fake-wt (pid 4321, running ${running} min)`,
      );
      expect(b.calls[2].place).toBeNull();

      // Its place is one more line.
      slow.sockets[0].write(placeLine(1, 1));
      await b.reach(4);
      expect(b.calls[3].line).toBe(
        `review-gate: waiting for the gate in fake-wt (pid 4321, running ${running} min); place 1 of 1 in line`,
      );
    });

    it('prints at once, with no place, and sends no ticket to a holder that keeps no line', async () => {
      const tickets = [];
      const realWrite = net.Socket.prototype.write;
      vi.spyOn(net.Socket.prototype, 'write').mockImplementation(function (
        data,
        ...rest
      ) {
        if (typeof data === 'string' && data.startsWith('{"queuedAt"')) {
          tickets.push(data);
        }
        return realWrite.call(this, data, ...rest);
      });
      const pipe = uniquePipe();
      let received = '';
      await fakeHolder(pipe, (socket) => {
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          received += chunk;
        });
        socket.write(holderLine());
      });
      const b = recorder();
      acquire(pipe, 'wt-B', b.onWait);

      await b.reach(1);
      expect(b.calls[0].line).toBe(
        'review-gate: waiting for the gate in fake-wt (pid 4321, running 0 min)',
      );
      expect(b.calls[0].place).toBeNull();
      // A ticket would be written in the handler that printed the line.
      expect(tickets).toEqual([]);
      await realSleep(50);
      expect(received).toBe('');
    });

    it.each([
      ['in the same write as its line', true],
      ['in a later write', false],
    ])(
      'reads no place from a holder that keeps no line, %s',
      async (_what, together) => {
        const pipe = uniquePipe();
        const old = await fakeHolder(pipe, (socket) =>
          socket.write(holderLine() + (together ? placeLine(1, 1) : '')),
        );
        const b = recorder();
        acquire(pipe, 'wt-B', b.onWait);
        await b.reach(1);
        if (!together) old.sockets[0].write(placeLine(1, 1));
        await realSleep(20);

        // It sent no ticket, so a place cannot be its own: a progress line
        // still shows none.
        vi.advanceTimersByTime(PROGRESS_MS);
        await b.reach(2);
        expect(b.calls.map((call) => call.place)).toEqual([null, null]);
      },
    );

    it("prints a reconnect's first line to the same holder only when it says something new", async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const told = [placeLine(2, 3), placeLine(2, 3), placeLine(1, 2)];
      const tickets = [];
      const same = await fakeHolder(pipe, (socket) => {
        const i = tickets.length;
        tickets.push(linesFrom(socket, `a ticket on connection ${i + 1}`));
        const lines = holderLine({ queue: 1 }) + told[i];
        // It hangs up on the first connection, as a holder that is not a
        // real gate can, again and again.
        if (i === 0) socket.end(lines);
        else socket.write(lines);
      });
      const b = recorder();
      acquire(pipe, 'wt-B', b.onWait);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 3 });

      // B is in again, at the same place: no new line, but the progress
      // lines, which the hang-up held, go on.
      await same.connections.reach(2);
      await tickets[1].reach(1);
      vi.advanceTimersByTime(PROGRESS_MS);
      await b.reach(2);
      expect(b.calls).toHaveLength(2);
      expect(b.calls[1].place).toEqual({ k: 2, n: 3 });

      // Once more, and this time the place has moved: that is a line.
      same.sockets[1].end();
      await closed(connects.sockets[1]);
      vi.advanceTimersByTime(RETRY_MS);
      await b.reach(3);
      expect(b.calls[2].place).toEqual({ k: 1, n: 2 });
      expect(b.calls[2].line).toMatch(/in fake-wt .*; place 1 of 2 in line$/);
    });

    it('waits for its place before its first line, and names the holder when the wait runs out', async () => {
      const pipe = uniquePipe();
      const holder = await queueHolder(pipe);
      const b = recorder();
      acquire(pipe, 'wt-B', b.onWait);
      await holder.connections.reach(1);
      await holder.tickets(0).reach(1);

      vi.advanceTimersByTime(HANDSHAKE_MS - 1);
      await turn();
      expect(b.calls).toEqual([]);
      vi.advanceTimersByTime(1);
      await b.reach(1);
      expect(b.calls[0].line).toBe(
        'review-gate: waiting for the gate in fake-wt (pid 4321, running 0 min)',
      );
      expect(b.calls[0].place).toBeNull();
    });

    it.each([
      ['keeps no line', holderLine()],
      ['never says who it is', ''],
    ])(
      'takes the lock at once when a holder that %s goes',
      async (_what, line) => {
        const pipe = uniquePipe();
        const old = await fakeHolder(pipe, (socket) => {
          if (line !== '') socket.write(line);
        });
        const b = recorder();
        const waiter = acquire(pipe, 'wt-B', b.onWait);
        await old.connections.reach(1);
        if (line === '') vi.advanceTimersByTime(HANDSHAKE_MS);
        await b.reach(1);
        expect(b.calls[0].place).toBeNull();

        const goneAt = Date.now();
        await old.close();
        // No hold-back: it waits for no grace to run out.
        await inGrace(waiter, goneAt, 'wt-B to take the name');
      },
    );

    it('does not listen on a fallback tick during a hold-back', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      await firstInLine(pipe, 105);
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 2 });

      // B's fallback tick is a second away when the holder releases.
      vi.advanceTimersByTime(FALLBACK_MS - 1_000);
      const listens = spyOnListens();
      const releasedAt = Date.now();
      await release(holder);
      await connects.made.reach(2);
      await pass(1_000);
      expect(listens).toEqual([]);

      await pass(releasedAt + HANDOVER_GRACE_MS - Date.now());
      await handover(waiter);
      expect(listens.length).toBeGreaterThan(0);
      expect(Math.min(...listens)).toBeGreaterThanOrEqual(
        releasedAt + HANDOVER_GRACE_MS,
      );
    });

    it('gives its place in the give-up message', async () => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A');
      const b = recorder();
      const waiter = acquire(pipe, 'wt-B', b.onWait);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });

      vi.advanceTimersByTime(WAIT_CAP_MS);
      const error = await soon(
        waiter.catch((caught) => caught),
        'the wait cap to reject',
      );

      expect(error.message).toContain(
        `for the gate in wt-A (pid ${process.pid}, running ${WAIT_CAP_MS / MINUTE} min) (place 1 of 1 in line). The hold cap`,
      );
    });

    it('stops its hold-back too when the wait cap fires in one, naming an unknown holder and not the gate that left', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      await firstInLine(pipe, 108);
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 2 });

      vi.advanceTimersByTime(WAIT_CAP_MS - 1_000);
      await realSleep(50);
      await release(holder);
      await connects.made.reach(2);
      vi.advanceTimersByTime(1_000);
      const error = await soon(
        waiter.catch((caught) => caught),
        'the wait cap to reject',
      );

      // Between holders it has no place, so the message gives none. And wt-A
      // has gone: whoever takes the name is not known yet, so neither is its
      // cap, and every cap is named.
      expect(error.message).toContain(
        'for the gate held by an unknown holder. The hold cap ends a hung holder at 75 min, or 5 min in the small lane (8 for an app gate), so a long wait is queue, not a hang. ',
      );
      expect(error.message).not.toContain('wt-A');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('reads a holder line and a place line that come in one write', async () => {
      const pipe = uniquePipe();
      await queueHolder(pipe, placeLine(1, 1));
      const b = recorder();
      acquire(pipe, 'wt-B', b.onWait);

      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });
      expect(b.calls[0].line).toMatch(/; place 1 of 1 in line$/);
    });

    it('reads a place line that comes in two writes', async () => {
      const pipe = uniquePipe();
      const holder = await queueHolder(pipe);
      const b = recorder();
      acquire(pipe, 'wt-B', b.onWait);
      await holder.connections.reach(1);
      await holder.tickets(0).reach(1);

      holder.sockets[0].write('{"place":2,');
      await realSleep(20);
      holder.sockets[0].write('"of":3}\n');
      await b.reach(1);

      expect(b.calls).toHaveLength(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 3 });
    });

    it.each([
      ['not JSON', 'not json\n'],
      ['a place of 0', placeLine(0, 1)],
      ['a place past the end of the line', placeLine(4, 3)],
      ['a place that is not a whole number', placeLine(1.5, 3)],
      ['a line with no length', '{"place":1}\n'],
      ['the JSON null', 'null\n'],
      ['the same place again', placeLine(2, 3)],
    ])(
      'keeps its place, and prints nothing, on a place line that is %s',
      async (_what, line) => {
        const pipe = uniquePipe();
        const holder = await queueHolder(pipe, placeLine(2, 3));
        const b = recorder();
        acquire(pipe, 'wt-B', b.onWait);
        await b.reach(1);
        expect(b.calls[0].place).toEqual({ k: 2, n: 3 });

        holder.sockets[0].write(line);
        await realSleep(20);
        // A progress line shows the place it holds now.
        vi.advanceTimersByTime(PROGRESS_MS);
        await b.reach(2);
        // A good line after it: every line before this one has been read.
        holder.sockets[0].write(placeLine(1, 3));
        await b.reach(3);

        expect(b.calls.map((call) => call.place)).toEqual([
          { k: 2, n: 3 },
          { k: 2, n: 3 },
          { k: 1, n: 3 },
        ]);
        expect(b.calls[1].line).toMatch(/; place 2 of 3 in line$/);
      },
    );

    it('starts its count of refused connects again at every connection that opens', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      // Two refusals before any holder: the name looks taken, by nobody.
      vi.spyOn(net.Server.prototype, 'listen')
        .mockImplementationOnce(inUse)
        .mockImplementationOnce(inUse);
      const b = recorder();
      const waiter = acquire(pipe, 'wt-B', b.onWait);
      await connects.made.reach(1);
      await closed(connects.sockets[0]);
      vi.advanceTimersByTime(RETRY_MS);
      await connects.made.reach(2);
      await closed(connects.sockets[1]);

      // A holder takes the name, and B connects to it and is first in line.
      const holder = await acquire(pipe, 'wt-A');
      vi.advanceTimersByTime(RETRY_MS);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 1 });

      // One more refusal at the release is the first of a new run, not the
      // third in a row: no line naming the holder that left.
      vi.mocked(net.Server.prototype.listen).mockImplementationOnce(inUse);
      await release(holder);
      await handover(waiter);
      expect(b.calls).toHaveLength(1);
    });

    it('tries the name the moment the grace runs out, with no retry waiting', async () => {
      const warned = counter('a warning');
      vi.spyOn(console, 'warn').mockImplementation(() => warned.hit());
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      await firstInLine(pipe, 107);
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 2 });

      // B's connect after the release fails in a way that is not a refusal:
      // warned about, and left to the next tick, which is 15 s away.
      vi.spyOn(net, 'connect').mockImplementationOnce(() => {
        const socket = new net.Socket();
        process.nextTick(() =>
          socket.destroy(codeError('connect EACCES', 'EACCES')),
        );
        return socket;
      });
      const releasedAt = Date.now();
      await release(holder);
      await warned.reach(1);

      await pass(HANDOVER_GRACE_MS);
      await soon(waiter, 'B to take the name when the grace ran out');
      expect(Date.now() - releasedAt).toBe(HANDOVER_GRACE_MS);
    });

    it('opens no second connection in a hold-back while a connect is still pending', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const holder = await acquire(pipe, 'wt-A');
      await firstInLine(pipe, 106);
      const b = recorder();
      const waiter = queueAt(T0 + MINUTE, pipe, 'wt-B', b);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 2, n: 2 });

      // The fallback tick comes 3 s into the grace. B's connect after the
      // release hangs: a socket that never connects and never fails.
      vi.advanceTimersByTime(FALLBACK_MS - 3_000);
      vi.mocked(net.connect).mockImplementationOnce(() => {
        const socket = new net.Socket();
        cleanups.push(() => socket.destroy());
        connects.sockets.push(socket);
        connects.made.hit();
        return socket;
      });
      const listens = spyOnListens();
      const releasedAt = Date.now();
      await release(holder);
      await connects.made.reach(2);
      // The wait for its line runs out (it is shown as unknown), then the
      // tick: B is still on that connect, and opens no other.
      await pass(3_000);
      expect(connects.sockets).toHaveLength(2);
      expect(listens).toEqual([]);

      await pass(releasedAt + HANDOVER_GRACE_MS - Date.now());
      await handover(waiter);
      expect(connects.sockets).toHaveLength(2);
    });

    it('drops its place on a line from the holder past the limit, so it holds back when that holder goes', async () => {
      const pipe = uniquePipe();
      // First in line, then a line that is not one of ours, then the holder
      // goes. Data comes before the close on the one connection, so the
      // waiter has read it all by the time it decides how to take over.
      let served = 0;
      const old = await fakeHolder(pipe, (socket) => {
        served += 1;
        if (served === 1) {
          socket.write(holderLine({ queue: 1 }) + placeLine(1, 2));
        }
      });
      const b = recorder();
      acquire(pipe, 'wt-B', b.onWait);
      await b.reach(1);
      expect(b.calls[0].place).toEqual({ k: 1, n: 2 });

      const listens = spyOnListens();
      old.sockets[0].end('x'.repeat(MAX_LINE_LENGTH + 1));
      // Not first any more: it holds back and connects, and the stand-in,
      // still on the name, takes the connection. First in line, it would
      // have tried to listen first.
      await old.connections.reach(2);
      expect(listens).toEqual([]);
    });
  });

  describe('a holder that does not identify itself', () => {
    it.each([
      ['says nothing', ''],
      ['is cut short', '{"pid":12,"work'],
    ])(
      'keeps waiting, as an unknown holder, when its line %s',
      async (_what, payload) => {
        const pipe = uniquePipe();
        const squatter = await fakeHolder(pipe, (socket) => {
          if (payload !== '') socket.write(payload);
        });
        const wait = recorder();
        const waiter = acquire(pipe, 'wt-B', wait.onWait);
        await squatter.connections.reach(1);

        vi.advanceTimersByTime(HANDSHAKE_MS);
        await wait.reach(1);

        expect(wait.calls[0].holder).toBeNull();
        expect(wait.calls[0].line).toBe(
          'review-gate: waiting for the gate held by an unknown holder',
        );
        await turn();
        expect(isSettled(waiter)).toBe(false);

        // It is still a holder: the waiter takes the lock when it is gone.
        await squatter.close();
        await handover(waiter);
      },
    );

    it.each([
      ['not JSON', 'hello\n'],
      ['an array', '[1,2]\n'],
      ['a number', '42\n'],
      ['the JSON null', 'null\n'],
      [
        'a pid that is not a number',
        '{"pid":"7","worktree":"w","startedAt":1}\n',
      ],
      ['no worktree', '{"pid":7,"startedAt":1}\n'],
      ['no start time', '{"pid":7,"worktree":"w"}\n'],
      ['longer than any line of ours, with no end', 'x'.repeat(5000)],
    ])(
      'treats a line that is %s as an unknown holder, at once',
      async (_what, line) => {
        const pipe = uniquePipe();
        const squatter = await fakeHolder(pipe, (socket) => socket.write(line));
        const wait = recorder();
        const waiter = acquire(pipe, 'wt-B', wait.onWait);

        await wait.reach(1);

        expect(wait.calls[0].holder).toBeNull();
        expect(wait.calls[0].line).toContain('unknown holder');
        await turn();
        expect(isSettled(waiter)).toBe(false);
        await squatter.close();
        await handover(waiter);
      },
    );

    it('names the holder when its line arrives after the wait for it ended', async () => {
      const pipe = uniquePipe();
      const squatter = await fakeHolder(pipe);
      const wait = recorder();
      acquire(pipe, 'wt-B', wait.onWait);
      await squatter.connections.reach(1);
      vi.advanceTimersByTime(HANDSHAKE_MS);
      await wait.reach(1);
      expect(wait.calls[0].holder).toBeNull();

      squatter.sockets[0].write(
        `${JSON.stringify({ pid: 4321, worktree: 'late-wt', startedAt: T0 })}\n`,
      );
      await wait.reach(2);

      expect(wait.calls[1].holder).toEqual({
        pid: 4321,
        worktree: 'late-wt',
        startedAt: T0,
      });
    });

    it('does not spin on a holder that hangs up before it speaks', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const squatter = await fakeHolder(pipe, (socket) => socket.destroy());
      const wait = recorder();
      acquire(pipe, 'wt-B', wait.onWait);
      await wait.reach(1);
      expect(wait.calls[0].holder).toBeNull();

      // A waiter that retried at once would get in among the probes and the
      // count would run past them; a waiter that waits for its timer does not.
      await probe(pipe, squatter, 5);
      expect(squatter.connections.count).toBe(1 + 5);
      expect(connects.sockets).toHaveLength(1);

      // One millisecond short of the retry delay, still nothing; the
      // millisecond that completes it brings the retry. The delay is pinned to
      // RETRY_MS here, not only to whatever RETRY_MS is.
      vi.advanceTimersByTime(RETRY_MS - 1);
      await probe(pipe, squatter, 1);
      expect(squatter.connections.count).toBe(1 + 5 + 1);
      expect(connects.sockets).toHaveLength(1);

      vi.advanceTimersByTime(1);
      await squatter.connections.reach(1 + 5 + 1 + 1);
      await closed(connects.sockets[1]);
      expect(connects.sockets).toHaveLength(2);
      // The same unknown holder is not announced a second time.
      expect(wait.calls).toHaveLength(1);
    });

    it('does not spin on a holder that names itself and hangs up, again and again', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const line = `${JSON.stringify({ pid: 4321, worktree: 'flaky-wt', startedAt: T0 })}\n`;
      const squatter = await fakeHolder(pipe, (socket) => socket.end(line));
      const wait = recorder();
      acquire(pipe, 'wt-B', wait.onWait);
      await wait.reach(1);
      expect(wait.calls[0].holder).toMatchObject({ worktree: 'flaky-wt' });

      // The first hang-up is how a real handover looks, so it is retried at
      // once: one more connect. The same holder hanging up again is something
      // squatting on the name, and the retry after it waits for its timer.
      await connects.made.reach(2);
      await closed(connects.sockets[1]);
      await probe(pipe, squatter, 5);
      expect(connects.sockets).toHaveLength(2);
      expect(squatter.connections.count).toBe(2 + 5);

      vi.advanceTimersByTime(RETRY_MS - 1);
      await probe(pipe, squatter, 1);
      expect(connects.sockets).toHaveLength(2);

      vi.advanceTimersByTime(1);
      await connects.made.reach(3);
      await closed(connects.sockets[2]);
      await probe(pipe, squatter, 1);
      expect(connects.sockets).toHaveLength(3);
      // The holder is the same one each time: one line, however many rounds.
      expect(wait.calls).toHaveLength(1);
    });

    it('does not spin on a holder that keeps a line, names itself and hangs up, again and again', async () => {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const squatter = await fakeHolder(pipe, (socket) =>
        socket.end(holderLine({ queue: 1 })),
      );
      acquire(pipe, 'wt-B');

      // Each hang-up comes before any place, so the waiter holds back and
      // only connects. The first is retried at once, as a handover is; the
      // same again waits for the retry timer.
      await connects.made.reach(2);
      await closed(connects.sockets[1]);
      await probe(pipe, squatter, 5);
      expect(connects.sockets).toHaveLength(2);
      expect(squatter.connections.count).toBe(2 + 5);

      vi.advanceTimersByTime(RETRY_MS - 1);
      await probe(pipe, squatter, 1);
      expect(connects.sockets).toHaveLength(2);

      vi.advanceTimersByTime(1);
      await connects.made.reach(3);
      await closed(connects.sockets[2]);
      await probe(pipe, squatter, 1);
      expect(connects.sockets).toHaveLength(3);
    });

    it.each([
      ['keeps no line', holderLine(), ''],
      [
        'puts the waiter first in its line',
        holderLine({ queue: 1 }) + placeLine(1, 1),
        '; place 1 of 1 in line',
      ],
    ])(
      'tells a waiting gate once a minute about a holder that %s, names itself and hangs up, again and again',
      async (_what, lines, where) => {
        const connects = spyOnConnect();
        const pipe = uniquePipe();
        await fakeHolder(pipe, (socket) => socket.end(lines));
        const wait = recorder();
        acquire(pipe, 'wt-B', wait.onWait);
        await wait.reach(1);

        // A round every few seconds of the clock, each one a reconnect to the
        // same holder at the same place, which says nothing new. The minute
        // between lines still counts from the last line printed.
        const step = 5_000;
        for (let made = 2; made <= 2 + (2 * PROGRESS_MS) / step; made += 1) {
          await connects.made.reach(made);
          await closed(connects.sockets[made - 1]);
          vi.advanceTimersByTime(step);
        }

        expect(wait.calls.map((call) => call.line)).toEqual(
          [0, 1, 2].map(
            (minutes) =>
              `review-gate: waiting for the gate in fake-wt (pid 4321, running ${minutes} min)${where}`,
          ),
        );
      },
    );

    /**
     * B waiting on a holder that keeps a line and puts it first. The holder
     * hangs up on the first two connections, as a squatter does, and stays
     * on the third. `third()` resolves once B has read its lines there.
     */
    async function waitOnHolderThatStaysOnTheThird() {
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      const lines = holderLine({ queue: 1 }) + placeLine(1, 1);
      let tickets;
      let served = 0;
      const same = await fakeHolder(pipe, (socket) => {
        served += 1;
        if (served < 3) {
          socket.end(lines);
          return;
        }
        tickets = linesFrom(socket, 'the ticket on the third connection');
        socket.write(lines);
      });
      const wait = recorder();
      acquire(pipe, 'wt-B', wait.onWait);
      await wait.reach(1);
      // The first hang-up is retried at once; the next waits for its timer.
      await connects.made.reach(2);
      await closed(connects.sockets[1]);
      const third = async () => {
        await same.connections.reach(3);
        // B writes its ticket as it reads the holder's line, and reads the
        // place that came in the same write right after it.
        await tickets.reach(1);
        await realSleep(20);
      };
      return { wait, third };
    }

    const running = (minutes) =>
      `review-gate: waiting for the gate in fake-wt (pid 4321, running ${minutes} min); place 1 of 1 in line`;

    it('keeps the minute through a reconnect that prints nothing: the next line is due a minute after the last one printed', async () => {
      const { wait, third } = await waitOnHolderThatStaysOnTheThird();

      // Half a minute on, the retry finds the same holder at the same place,
      // and stays connected: no new line.
      vi.advanceTimersByTime(PROGRESS_MS / 2);
      await third();
      expect(wait.calls).toHaveLength(1);

      // The next line is due a minute after the first, not after the
      // reconnect.
      vi.advanceTimersByTime(PROGRESS_MS / 2 - 1);
      expect(wait.calls).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(wait.calls.map((call) => call.line)).toEqual([
        running(0),
        running(1),
      ]);
    });

    it('prints a line that fell due between connections once it is connected again, and counts the next minute from it', async () => {
      const { wait, third } = await waitOnHolderThatStaysOnTheThird();

      // The minute runs out while B is between connections: that line is
      // owed, and the reconnect a second later prints it.
      vi.advanceTimersByTime(PROGRESS_MS + 1_000);
      await third();
      expect(wait.calls.map((call) => call.line)).toEqual([
        running(0),
        running(1),
      ]);

      // A minute after that line, not after the first.
      vi.advanceTimersByTime(PROGRESS_MS - 1);
      expect(wait.calls).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(wait.calls.map((call) => call.line).at(-1)).toBe(running(2));
    });
  });

  it('opens one connection to a holder and never a second, however many ticks pass', async () => {
    const connects = spyOnConnect();
    const servers = spyOnServers();
    const pipe = uniquePipe();
    await acquire(pipe, 'wt-A');
    const wait = recorder();
    acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);
    expect(connects.sockets).toHaveLength(1);
    const madeBefore = servers().length;

    // Two ticks in one go start one attempt, not two. (Three ticks would land
    // on the one-minute progress line.)
    vi.advanceTimersByTime(2 * FALLBACK_MS);
    expect(servers()).toHaveLength(madeBefore + 1);
    await soon(once(servers().at(-1), 'error'), 'the listen to fail');
    expect(connects.sockets).toHaveLength(1);

    // Each later tick is one more listen that finds the name taken, and
    // still no second connection.
    vi.advanceTimersByTime(FALLBACK_MS);
    expect(servers()).toHaveLength(madeBefore + 2);
    await soon(once(servers().at(-1), 'error'), 'the listen to fail');
    expect(connects.sockets).toHaveLength(1);
    expect(wait.calls).toHaveLength(1);
  });

  it('stops every timer and connection when it wins, and never connects to itself', async () => {
    const connects = spyOnConnect();
    const servers = spyOnServers();
    const pipe = uniquePipe();
    const holder = await acquire(pipe, 'wt-A');
    const wait = recorder();
    const waiter = acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await release(holder);
    await handover(waiter);

    expect(vi.getTimerCount()).toBe(0);
    expect(connects.sockets).toHaveLength(1);
    expect(connects.sockets[0].destroyed).toBe(true);
    const made = servers().length;
    const lines = wait.calls.length;
    vi.advanceTimersByTime(10 * PROGRESS_MS);
    await turn();
    expect(connects.sockets).toHaveLength(1);
    expect(servers()).toHaveLength(made);
    expect(wait.calls).toHaveLength(lines);
  });

  it('retries soon when the holder left between the failed listen and the connect', async () => {
    const connects = spyOnConnect();
    const pipe = uniquePipe();
    // A listen that reports the name taken, though nobody holds it: the
    // holder that had it has just gone, so the connect finds nothing.
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(
      function () {
        process.nextTick(() =>
          this.emit('error', codeError('in use', 'EADDRINUSE')),
        );
        return this;
      },
    );

    const waiter = acquire(pipe, 'wt-A');
    await connects.made.reach(1);
    await closed(connects.sockets[0]);

    // One millisecond short of the retry delay the waiter has not retried: a
    // retry that fired early would have taken the free name in the real tenth
    // of a second given here. The millisecond that completes it does.
    vi.advanceTimersByTime(RETRY_MS - 1);
    await realSleep(100);
    expect(isSettled(waiter)).toBe(false);
    vi.advanceTimersByTime(1);
    await soon(waiter, 'the retry to take the lock');
    expect(connects.sockets).toHaveLength(1);
  });

  it('keeps its retry delay long enough that a taken but unreachable name cannot spin', () => {
    expect(RETRY_MS).toBeGreaterThanOrEqual(100);
  });

  it('says so once, as an unknown holder, when the name is taken but nothing answers', async () => {
    const connects = spyOnConnect();
    const pipe = uniquePipe();
    // Every listen finds the name taken, and every connect finds nothing: a
    // broken name, not a handover. The first refusal is the blip a handover
    // makes and prints nothing; the third says something is wrong.
    vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function () {
      process.nextTick(() =>
        this.emit('error', codeError('in use', 'EADDRINUSE')),
      );
      return this;
    });
    const wait = recorder();
    acquire(pipe, 'wt-A', wait.onWait);

    for (let refusal = 1; refusal <= REFUSALS_BEFORE_ANNOUNCING; refusal += 1) {
      await connects.made.reach(refusal);
      await closed(connects.sockets[refusal - 1]);
      if (refusal < REFUSALS_BEFORE_ANNOUNCING) {
        expect(wait.calls).toEqual([]);
        vi.advanceTimersByTime(RETRY_MS);
      }
    }

    await wait.reach(1);
    expect(wait.calls[0].holder).toBeNull();
    expect(wait.calls[0].line).toBe(
      'review-gate: waiting for the gate held by an unknown holder',
    );

    // Said once: the next refusal adds no line.
    vi.advanceTimersByTime(RETRY_MS);
    await connects.made.reach(REFUSALS_BEFORE_ANNOUNCING + 1);
    await closed(connects.sockets[REFUSALS_BEFORE_ANNOUNCING]);
    expect(wait.calls).toHaveLength(1);
  });

  it.each([
    [
      'a connect error',
      () =>
        vi.mocked(net.connect).mockImplementationOnce(() => {
          const socket = new net.Socket();
          process.nextTick(() =>
            socket.destroy(codeError('connect EACCES', 'EACCES')),
          );
          return socket;
        }),
    ],
    [
      'a listen error',
      () =>
        vi
          .mocked(net.Server.prototype.listen)
          .mockImplementationOnce(function () {
            process.nextTick(() =>
              this.emit('error', codeError('listen EACCES', 'EACCES')),
            );
            return this;
          }),
    ],
  ])(
    'counts only refused connects that come one after another: %s starts the count again',
    async (_what, breakTheRun) => {
      const warned = counter('a warning');
      vi.spyOn(console, 'warn').mockImplementation(() => warned.hit());
      const connects = spyOnConnect();
      const pipe = uniquePipe();
      vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function () {
        process.nextTick(() =>
          this.emit('error', codeError('in use', 'EADDRINUSE')),
        );
        return this;
      });
      const wait = recorder();
      acquire(pipe, 'wt-A', wait.onWait);
      const refused = async (nth) => {
        await connects.made.reach(nth);
        await closed(connects.sockets[nth - 1]);
      };

      // Two refusals, then something else goes wrong once.
      await refused(1);
      vi.advanceTimersByTime(RETRY_MS);
      await refused(2);
      breakTheRun();
      vi.advanceTimersByTime(RETRY_MS);
      await warned.reach(1);
      expect(wait.calls).toEqual([]);

      // Refusals 3 and 4 are only the first two of a new run, though four have
      // happened in all.
      vi.advanceTimersByTime(FALLBACK_MS);
      await refused(3);
      expect(wait.calls).toEqual([]);
      vi.advanceTimersByTime(RETRY_MS);
      await refused(4);
      expect(wait.calls).toEqual([]);

      // The third of the run speaks.
      vi.advanceTimersByTime(RETRY_MS);
      await refused(5);
      await wait.reach(1);
      expect(wait.calls[0].holder).toBeNull();
    },
  );

  it('reports a listen error that is not EADDRINUSE by code, and retries it', async () => {
    const warned = counter('a warning');
    const warn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => warned.hit());
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(
      function () {
        process.nextTick(() =>
          this.emit('error', codeError('listen EACCES', 'EACCES')),
        );
        return this;
      },
    );
    const pipe = uniquePipe();
    const wait = recorder();

    const waiter = acquire(pipe, 'wt-A', wait.onWait);
    await warned.reach(1);
    await turn();

    // Not free: the error is not a verdict on the name, and nothing is held.
    expect(isSettled(waiter)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('EACCES');
    expect(warn.mock.calls[0][0]).toContain(pipe.replaceAll('\0', '@'));
    // The warning says it. A "waiting for the gate" line would name a holder
    // that is not there.
    expect(wait.calls).toEqual([]);

    // The next tick tries again, and this time the name is free.
    vi.advanceTimersByTime(FALLBACK_MS);
    await soon(waiter, 'the retry to take the lock');
    expect(wait.calls).toEqual([]);
  });

  it('reports a connect error that is not a missing holder by code, and retries it', async () => {
    const warned = counter('a warning');
    const warn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => warned.hit());
    const pipe = uniquePipe();
    const squatter = await fakeHolder(pipe);
    vi.spyOn(net, 'connect').mockImplementationOnce(() => {
      const socket = new net.Socket();
      process.nextTick(() =>
        socket.destroy(codeError('connect EACCES', 'EACCES')),
      );
      return socket;
    });
    const wait = recorder();

    const waiter = acquire(pipe, 'wt-B', wait.onWait);
    await warned.reach(1);
    await turn();

    expect(isSettled(waiter)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('EACCES');
    expect(warn.mock.calls[0][0]).toContain(pipe.replaceAll('\0', '@'));
    expect(squatter.connections.count).toBe(0);
    // The warning says it; no holder has been seen to wait for.
    expect(wait.calls).toEqual([]);

    // The tick after it finds the name taken and connects for real.
    vi.advanceTimersByTime(FALLBACK_MS);
    await squatter.connections.reach(1);
    expect(isSettled(waiter)).toBe(false);
  });

  it('gives up after two hours, naming the holder and telling the reader to report', async () => {
    const pipe = uniquePipe();
    const connects = spyOnConnect();
    await acquire(pipe, 'wt-A');
    const wait = recorder();
    const waiter = acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);

    vi.advanceTimersByTime(WAIT_CAP_MS);
    const error = await soon(
      waiter.catch((caught) => caught),
      'the wait cap to reject',
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('wt-A');
    expect(error.message).toContain(`pid ${process.pid}`);
    expect(error.message).toContain(`running ${WAIT_CAP_MS / MINUTE} min`);
    expect(error.message).toContain(`${HOLD_CAP_MS / MINUTE} min`);
    expect(error.message).toContain('report to the owner');
    expect(error.message).toContain("another session's process");
    // It stopped: no timer left, and the connection to the holder is closed.
    expect(vi.getTimerCount()).toBe(0);
    expect(connects.sockets[0].destroyed).toBe(true);
  });

  it('never says a holder has been running for a negative time', async () => {
    const pipe = uniquePipe();
    const ahead = JSON.stringify({
      pid: 7,
      worktree: 'w',
      startedAt: T0 + 5 * MINUTE,
    });
    await fakeHolder(pipe, (socket) => socket.write(`${ahead}\n`));
    const wait = recorder();
    acquire(pipe, 'wt-B', wait.onWait);

    await wait.reach(1);

    expect(wait.calls[0].runningMin).toBe(0);
    expect(wait.calls[0].line).toBe(
      'review-gate: waiting for the gate in w (pid 7, running 0 min)',
    );
  });

  it('names an unknown holder when it gives up on one', async () => {
    const pipe = uniquePipe();
    await fakeHolder(pipe, (socket) => socket.write('hello\n'));
    const wait = recorder();
    const waiter = acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);

    vi.advanceTimersByTime(WAIT_CAP_MS);
    const error = await soon(
      waiter.catch((caught) => caught),
      'the wait cap to reject',
    );

    expect(error.message).toContain('unknown holder');
    expect(error.message).toContain('report to the owner');
  });

  it('closes a lock it wins after it gave up', async () => {
    const servers = spyOnServers();
    const pipe = uniquePipe();
    // Hold the first listen back, so the cap fires while it is in flight.
    const realListen = net.Server.prototype.listen;
    let startListen = () => {};
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(function (
      ...args
    ) {
      startListen = () => realListen.apply(this, args);
      return this;
    });
    const waiter = acquire(pipe, 'wt-A');
    vi.advanceTimersByTime(WAIT_CAP_MS);
    await expect(waiter).rejects.toThrow(/report to the owner/);

    const server = servers()[0];
    startListen();
    await soon(once(server, 'listening'), 'the held-back listen to finish');

    // The listen succeeded after the caller was told "no": it must not keep
    // the name, or every later gate would queue behind a lock nobody has.
    expect(server.listening).toBe(false);
  });
});

describe('takeWorktreeLock', { timeout: TEST_TIMEOUT }, () => {
  /** A holder's start, 21:07 UTC: 15:07 in Chicago, which is on CST then. */
  const STARTED = Date.UTC(2026, 11, 25, 21, 7);

  /** The refusal, for the holder as `who` names it. */
  const busy = (who) =>
    `${WORKTREE_BUSY} (${who}, queued or running); let it finish, then run npm run review again`;

  /**
   * takeWorktreeLock for `worktree` on `pipeName`, its lock released after the
   * test, and the promise marked for isSettled.
   */
  function takeWorktree(pipeName, worktree) {
    let lock = null;
    const taking = takeWorktreeLock({ pipeName, holder: { worktree } });
    taking.then(
      (won) => {
        lock = won;
        settled.add(taking);
      },
      () => settled.add(taking),
    );
    cleanups.push(async () => {
      if (lock !== null) await release(lock);
    });
    return taking;
  }

  /** The message `taking` rejects with; fails, naming it, if it never does. */
  async function refusal(taking) {
    const outcome = await soon(
      taking.then(
        () => null,
        (error) => error,
      ),
      'the worktree lock to refuse',
    );
    expect(outcome).toBeInstanceOf(Error);
    return outcome.message;
  }

  it('resolves on a free name and serves the holder line, then frees the name on release', async () => {
    const pipe = uniquePipe();

    const lock = await soon(takeWorktree(pipe, 'wt-A'), 'the worktree lock');

    expect(await readHolderLine(pipe)).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
      queue: 1,
    });
    await release(lock);
    // The next gate in this worktree takes it.
    await handover(takeWorktree(pipe, 'wt-A'));
    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-A' });
  });

  it('refuses at once when another process holds the name, naming its pid and since when', async () => {
    const pipe = uniquePipe();
    await fakeHolder(pipe, (socket) =>
      socket.write(holderLine({ startedAt: STARTED, queue: 1 })),
    );
    const listens = spyOnListens();

    const message = await refusal(takeWorktree(pipe, 'wt-B'));

    expect(message).toBe(busy('pid 4321, since 15:07 CT'));
    // No wait and no retry: one listen, the clock never moved, and nothing is
    // left to fire.
    expect(listens).toEqual([T0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads a holder line that arrives in two writes', async () => {
    const pipe = uniquePipe();
    const line = holderLine({ startedAt: STARTED, queue: 1 });
    const cut = line.indexOf('"worktree"');
    await fakeHolder(pipe, (socket) => {
      socket.write(line.slice(0, cut));
      realSetTimeout(() => socket.write(line.slice(cut)), 50);
    });

    const message = await refusal(takeWorktree(pipe, 'wt-B'));

    expect(message).toBe(busy('pid 4321, since 15:07 CT'));
  });

  it.each([
    ['is not a holder line', 'hello\n'],
    [
      'has a start time no clock can show',
      holderLine({ startedAt: 1e16, queue: 1 }),
    ],
    ['runs past MAX_LINE_LENGTH', 'x'.repeat(MAX_LINE_LENGTH + 1)],
  ])(
    'refuses, naming an unknown holder, for a line that %s',
    async (_what, payload) => {
      const pipe = uniquePipe();
      await fakeHolder(pipe, (socket) => socket.write(payload));

      // At once: the clock never moves, so the handshake wait cannot be what
      // ends it.
      const message = await refusal(takeWorktree(pipe, 'wt-B'));

      expect(message).toBe(busy('an unknown holder'));
    },
  );

  it('refuses, naming an unknown holder, when the holder says nothing for HANDSHAKE_MS', async () => {
    const pipe = uniquePipe();
    const squatter = await fakeHolder(pipe);
    const taking = takeWorktree(pipe, 'wt-B');
    await squatter.connections.reach(1);

    vi.advanceTimersByTime(HANDSHAKE_MS - 1);
    await realSleep(100);
    expect(isSettled(taking)).toBe(false);
    vi.advanceTimersByTime(1);

    expect(await refusal(taking)).toBe(busy('an unknown holder'));
  });

  it('tries the listen again after a refused connect, and takes the name when it frees', async () => {
    const connects = spyOnConnect();
    // The name is listed as taken, but nothing is there to answer: the holder
    // has just gone.
    const listen = vi
      .spyOn(net.Server.prototype, 'listen')
      .mockImplementationOnce(inUse);
    const pipe = uniquePipe();

    const taking = takeWorktree(pipe, 'wt-A');
    await connects.made.reach(1);
    await closed(connects.sockets[0]);

    // The retry waits RETRY_MS, to the millisecond.
    vi.advanceTimersByTime(RETRY_MS - 1);
    await realSleep(100);
    expect(isSettled(taking)).toBe(false);
    vi.advanceTimersByTime(1);
    await soon(taking, 'the retry to take the name');

    expect(listen).toHaveBeenCalledTimes(2);
    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-A' });
  });

  it('tries the listen again when the holder hangs up before its line', async () => {
    const pipe = uniquePipe();
    const squatter = await fakeHolder(pipe, (socket) => socket.end());
    const listens = spyOnListens();

    const taking = takeWorktree(pipe, 'wt-A');
    await squatter.connections.reach(1);
    await turn();
    expect(isSettled(taking)).toBe(false);
    // The name frees, and the retry takes it.
    await squatter.close();
    await handover(taking);

    expect(listens.length).toBeGreaterThanOrEqual(2);
    expect(squatter.connections.count).toBe(1);
    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-A' });
  });

  it('tries the listen again when the connection opens and then fails before the line', async () => {
    const pipe = uniquePipe();
    const squatter = await fakeHolder(pipe);
    // The lock's one connect opens, then resets at once: before the holder
    // could send a line, as a holder dying mid-handshake looks.
    const realConnect = net.connect;
    let gone;
    vi.spyOn(net, 'connect').mockImplementationOnce((...args) => {
      const socket = realConnect(...args);
      gone = new Promise((resolve) => socket.once('close', resolve));
      socket.prependListener('connect', () =>
        socket.destroy(codeError('read ECONNRESET', 'ECONNRESET')),
      );
      return socket;
    });
    const listens = spyOnListens();

    const taking = takeWorktree(pipe, 'wt-A');
    await squatter.connections.reach(1);
    await soon(gone, 'the reset connection to close');
    await turn();

    // A blip, not a connect error: nothing settled, and no listen yet.
    expect(isSettled(taking)).toBe(false);
    expect(listens).toEqual([T0]);
    // The name frees; the retry comes RETRY_MS after the reset, and takes it.
    await squatter.close();
    vi.advanceTimersByTime(RETRY_MS - 1);
    await realSleep(100);
    expect(listens).toEqual([T0]);
    vi.advanceTimersByTime(1);
    await handover(taking);

    expect(listens.slice(0, 2)).toEqual([T0, T0 + RETRY_MS]);
    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-A' });
  });

  it('refuses, naming an unknown holder, on the third blip in a row', async () => {
    const connects = spyOnConnect();
    // Every listen finds the name taken, and every connect finds nothing.
    const listen = vi
      .spyOn(net.Server.prototype, 'listen')
      .mockImplementation(inUse);
    const pipe = uniquePipe();

    const taking = takeWorktree(pipe, 'wt-A');
    for (let blip = 1; blip <= REFUSALS_BEFORE_ANNOUNCING; blip += 1) {
      await connects.made.reach(blip);
      await closed(connects.sockets[blip - 1]);
      expect(listen).toHaveBeenCalledTimes(blip);
      if (blip < REFUSALS_BEFORE_ANNOUNCING) {
        expect(isSettled(taking)).toBe(false);
        vi.advanceTimersByTime(RETRY_MS);
      }
    }

    expect(await refusal(taking)).toBe(busy('an unknown holder'));
    // And no fourth try, however long the clock runs.
    vi.advanceTimersByTime(10 * RETRY_MS);
    await turn();
    expect(listen).toHaveBeenCalledTimes(REFUSALS_BEFORE_ANNOUNCING);
    expect(connects.sockets).toHaveLength(REFUSALS_BEFORE_ANNOUNCING);
  });

  it('fails closed on a listen error other than EADDRINUSE', async () => {
    const connects = spyOnConnect();
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(
      function () {
        process.nextTick(() =>
          this.emit('error', codeError('listen EACCES', 'EACCES')),
        );
        return this;
      },
    );
    const pipe = uniquePipe();

    const message = await refusal(takeWorktree(pipe, 'wt-A'));

    expect(message).toBe(
      `review-gate: cannot take the worktree lock ${pipe.replaceAll('\0', '@')}: EACCES`,
    );
    await turn();
    expect(connects.sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed on a connect error other than a refused one', async () => {
    const pipe = uniquePipe();
    const squatter = await fakeHolder(pipe);
    vi.spyOn(net, 'connect').mockImplementationOnce(() => {
      const socket = new net.Socket();
      process.nextTick(() =>
        socket.destroy(codeError('connect EACCES', 'EACCES')),
      );
      return socket;
    });

    const message = await refusal(takeWorktree(pipe, 'wt-B'));

    expect(message).toBe(
      `review-gate: cannot take the worktree lock ${pipe.replaceAll('\0', '@')}: EACCES`,
    );
    expect(squatter.connections.count).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('tryGateLock', { timeout: TEST_TIMEOUT }, () => {
  /**
   * tryGateLock for `worktree` on `pipeName`, as a gate that is not full, with
   * a lock it takes released after the test, and the promise marked for
   * isSettled.
   */
  function tryLock(pipeName, worktree = 'wt-try') {
    let lock = null;
    const trying = tryGateLock({
      pipeName,
      holder: { worktree, full: false },
    });
    trying.then(
      (result) => {
        lock = result.lock ?? null;
        settled.add(trying);
      },
      () => settled.add(trying),
    );
    cleanups.push(async () => {
      if (lock !== null) await release(lock);
    });
    return trying;
  }

  /** What `trying` resolves with; fails, naming it, if it never does. */
  const outcome = (trying) => soon(trying, 'the try at the gate lock');

  /** The message `trying` rejects with; fails if it resolves or never does. */
  async function rejection(trying) {
    const error = await outcome(
      trying.then(
        () => null,
        (caught) => caught,
      ),
    );
    expect(error).toBeInstanceOf(Error);
    return error.message;
  }

  /**
   * Make the lock's next connects fail, one with each code of `codes` in turn,
   * as a connect to a name that answers nobody does; later ones go through.
   * `closes.reach(n)` resolves once the nth failed socket has closed, so the
   * lock has seen it.
   */
  function failConnects(...codes) {
    const realConnect = net.connect;
    const closes = counter('a failed connect to close');
    vi.spyOn(net, 'connect').mockImplementation((...args) => {
      const code = codes.shift();
      if (code === undefined) return realConnect(...args);
      const socket = new net.Socket();
      socket.once('close', () => closes.hit());
      process.nextTick(() =>
        socket.destroy(codeError(`connect ${code}`, code)),
      );
      return socket;
    });
    return closes;
  }

  it('takes a free name, serves the holder line and ranks a gate that comes after', async () => {
    const pipe = uniquePipe();

    const result = await outcome(tryLock(pipe, 'wt-A'));

    expect(result).toEqual({ lock: { release: expect.any(Function) } });
    expect(vi.getTimerCount()).toBe(0);
    expect(await readHolderLine(pipe)).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
      queue: 1,
      full: false,
    });
    const wait = recorder();
    const waiter = acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);
    expect(wait.calls[0].place).toEqual({ k: 1, n: 1 });
    // onWait's holder keeps its three fields: `full` is not one of them.
    expect(wait.calls[0].holder).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
    });
    await release(result.lock);
    await handover(waiter);
  });

  it.each([true, false])(
    'gives what the holder line of a held name says, full: %s included, and takes no place in its line',
    async (full) => {
      const pipe = uniquePipe();
      await acquire(pipe, 'wt-A', undefined, { full, holdCapMin: 75 });

      const result = await outcome(tryLock(pipe));

      expect(result).toEqual({
        holder: {
          pid: process.pid,
          worktree: 'wt-A',
          startedAt: T0,
          full,
        },
      });
      const wait = recorder();
      acquire(pipe, 'wt-B', wait.onWait);
      await wait.reach(1);
      expect(wait.calls[0].place).toEqual({ k: 1, n: 1 });
    },
  );

  it('hands back branch: true for a branch gate, and onWait keeps its three fields', async () => {
    const pipe = uniquePipe();
    await acquire(pipe, 'wt-A', undefined, {
      full: false,
      branch: true,
      holdCapMin: 75,
    });

    const result = await outcome(tryLock(pipe));

    expect(result).toEqual({
      holder: {
        pid: process.pid,
        worktree: 'wt-A',
        startedAt: T0,
        full: false,
        branch: true,
      },
    });
    const wait = recorder();
    acquire(pipe, 'wt-B', wait.onWait);
    await wait.reach(1);
    expect(wait.calls[0].holder).toEqual({
      pid: process.pid,
      worktree: 'wt-A',
      startedAt: T0,
    });
  });

  it('serves branch: true on a free name it takes for a branch gate', async () => {
    const pipe = uniquePipe();
    let lock = null;
    cleanups.push(async () => {
      if (lock !== null) await release(lock);
    });
    const result = await outcome(
      tryGateLock({
        pipeName: pipe,
        holder: { worktree: 'wt-A', full: false, branch: true },
      }),
    );
    lock = result.lock;

    expect(await readHolderLine(pipe)).toMatchObject({
      full: false,
      branch: true,
    });
  });

  it.each([
    ['a branch that is a string', { branch: 'true' }],
    ['a branch that is a number', { branch: 1 }],
    ['a branch that is null', { branch: null }],
    ['a branch that is false', { branch: false }],
  ])('leaves branch out for a holder line with %s', async (_what, extra) => {
    const pipe = uniquePipe();
    await fakeHolder(pipe, (socket) => socket.write(holderLine(extra)));

    expect(await outcome(tryLock(pipe))).toEqual({
      holder: { pid: 4321, worktree: 'fake-wt', startedAt: T0 },
    });
  });

  it('sends a holder that keeps a line no ticket, and hangs up', async () => {
    const pipe = uniquePipe();
    let received;
    let hungUp;
    await fakeHolder(pipe, (socket) => {
      received = linesFrom(socket, 'a ticket to the stand-in holder');
      hungUp = closed(socket);
      socket.write(holderLine({ queue: 1, full: true }));
    });

    const result = await outcome(tryLock(pipe));

    expect(result.holder).toMatchObject({ worktree: 'fake-wt', full: true });
    await hungUp;
    expect(received.lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['no full field', {}],
    ['a full that is a string', { full: 'true' }],
    ['a full that is a number', { full: 1 }],
    ['a full that is null', { full: null }],
  ])('leaves full out for a holder line with %s', async (_what, extra) => {
    const pipe = uniquePipe();
    await fakeHolder(pipe, (socket) => socket.write(holderLine(extra)));

    expect(await outcome(tryLock(pipe))).toEqual({
      holder: { pid: 4321, worktree: 'fake-wt', startedAt: T0 },
    });
  });

  it('gives an unknown holder when no line comes within HANDSHAKE_MS', async () => {
    const pipe = uniquePipe();
    const squatter = await fakeHolder(pipe);
    const trying = tryLock(pipe);
    await squatter.connections.reach(1);

    vi.advanceTimersByTime(HANDSHAKE_MS - 1);
    await realSleep(100);
    expect(isSettled(trying)).toBe(false);
    vi.advanceTimersByTime(1);

    expect(await outcome(trying)).toEqual({ holder: 'unknown' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['is not JSON', 'hello\n'],
    ['has the wrong fields', '{"pid":"x"}\n'],
    ['runs past MAX_LINE_LENGTH', 'x'.repeat(MAX_LINE_LENGTH + 1)],
  ])(
    'gives an unknown holder, at once, for a line that %s',
    async (_what, payload) => {
      const pipe = uniquePipe();
      await fakeHolder(pipe, (socket) => socket.write(payload));

      // The clock never moves, so the handshake wait cannot be what ends it.
      expect(await outcome(tryLock(pipe))).toEqual({ holder: 'unknown' });
    },
  );

  it('reads a holder line that arrives in two writes', async () => {
    const pipe = uniquePipe();
    const line = holderLine({ full: true });
    const cut = line.indexOf('"worktree"');
    await fakeHolder(pipe, (socket) => {
      socket.write(line.slice(0, cut));
      realSetTimeout(() => socket.write(line.slice(cut)), 50);
    });

    expect(await outcome(tryLock(pipe))).toMatchObject({
      holder: { worktree: 'fake-wt', full: true },
    });
  });

  it('gives a holder that is gone when it hangs up before its line', async () => {
    const pipe = uniquePipe();
    await fakeHolder(pipe, (socket) => socket.end());

    expect(await outcome(tryLock(pipe))).toEqual({ holder: 'gone' });
    // At once: nothing is left to fire.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a holder that is gone when the connection opens and then fails before the line', async () => {
    const pipe = uniquePipe();
    await fakeHolder(pipe);
    const realConnect = net.connect;
    vi.spyOn(net, 'connect').mockImplementationOnce((...args) => {
      const socket = realConnect(...args);
      socket.prependListener('connect', () =>
        socket.destroy(codeError('read ECONNRESET', 'ECONNRESET')),
      );
      return socket;
    });

    expect(await outcome(tryLock(pipe))).toEqual({ holder: 'gone' });
  });

  it('tries again RETRY_MS after a refused connect, listening first, and reads the holder that answers then', async () => {
    const pipe = uniquePipe();
    await fakeHolder(pipe, (socket) =>
      socket.write(holderLine({ full: true })),
    );
    const closes = failConnects('ECONNREFUSED');
    const listens = spyOnListens();

    const trying = tryLock(pipe);
    await closes.reach(1);
    vi.advanceTimersByTime(RETRY_MS - 1);
    await realSleep(100);
    expect(isSettled(trying)).toBe(false);
    expect(listens).toEqual([T0]);
    vi.advanceTimersByTime(1);

    expect(await outcome(trying)).toMatchObject({
      holder: { worktree: 'fake-wt', full: true },
    });
    expect(listens).toEqual([T0, T0 + RETRY_MS]);
  });

  it('takes the name when the listen after a refused connect succeeds', async () => {
    const pipe = uniquePipe();
    // The name is listed as taken once, but nothing is there to answer.
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(inUse);
    const closes = failConnects('ECONNREFUSED');

    const trying = tryLock(pipe, 'wt-A');
    await closes.reach(1);
    vi.advanceTimersByTime(RETRY_MS);

    expect(await outcome(trying)).toEqual({
      lock: { release: expect.any(Function) },
    });
    expect(await readHolderLine(pipe)).toMatchObject({ worktree: 'wt-A' });
  });

  it.each([
    [['ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED'], 'unknown'],
    [['ENOENT', 'ENOENT', 'ENOENT'], 'gone'],
    [['ECONNREFUSED', 'ECONNREFUSED', 'ENOENT'], 'gone'],
    [['ENOENT', 'ENOENT', 'ECONNREFUSED'], 'unknown'],
  ])(
    'gives, after connects that fail with %j, the holder %s, decided by the last',
    async (codes, holder) => {
      const pipe = uniquePipe();
      // Every listen finds the name taken, and every connect finds nothing.
      const listen = vi
        .spyOn(net.Server.prototype, 'listen')
        .mockImplementation(inUse);
      const closes = failConnects(...codes);

      const trying = tryLock(pipe);
      for (let n = 1; n < REFUSALS_BEFORE_ANNOUNCING; n += 1) {
        await closes.reach(n);
        expect(isSettled(trying)).toBe(false);
        vi.advanceTimersByTime(RETRY_MS);
      }

      expect(await outcome(trying)).toEqual({ holder });
      // One listen a try, and no try after the last.
      vi.advanceTimersByTime(10 * RETRY_MS);
      await turn();
      expect(listen).toHaveBeenCalledTimes(REFUSALS_BEFORE_ANNOUNCING);
    },
  );

  it('rejects on a listen error other than EADDRINUSE, and connects to nothing', async () => {
    const connects = spyOnConnect();
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(
      function () {
        process.nextTick(() =>
          this.emit('error', codeError('listen EACCES', 'EACCES')),
        );
        return this;
      },
    );
    const pipe = uniquePipe();

    expect(await rejection(tryLock(pipe))).toBe(
      `review-gate: cannot take the gate lock ${pipe.replaceAll('\0', '@')}: EACCES`,
    );
    await turn();
    expect(connects.sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects on a connect error that is no refusal, without trying again', async () => {
    const pipe = uniquePipe();
    await fakeHolder(pipe);
    failConnects('EACCES');
    const listens = spyOnListens();

    expect(await rejection(tryLock(pipe))).toBe(
      `review-gate: cannot reach the gate lock ${pipe.replaceAll('\0', '@')}: EACCES`,
    );
    expect(listens).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
