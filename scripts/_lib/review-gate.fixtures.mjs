/**
 * Shared helpers for the commit-gate tests (review-gate.test.mjs,
 * review-gate.cli.test.mjs and review-gate.plan.cli.test.mjs): git and the gate
 * CLI run the way a Claude commit runs them, against throwaway repos wired to
 * this repo's real .githooks/ through an absolute core.hooksPath. The generic
 * temp-repo helpers are in scratch-git.fixtures.mjs, and each test file calls
 * setupScratchGit() itself. sync-deps.test.mjs takes the two lock preloads
 * from here too (fastCapPreload, lingerPreload). Not itself a test file;
 * vitest only collects *.test.mjs.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, expect } from 'vitest';
import { chainShell } from './chain-shell.mjs';
import { holderArgv } from './gate-lock.fixtures.mjs';
import { WAIT_CAP_MS, gatePipeName } from './gate-lock.mjs';
import { buildPlan } from './gate-plan.mjs';
import { PLAN_FILE } from './review-gate.mjs';
import { adminDir, cleanEnv, makeTempDir } from './scratch-git.fixtures.mjs';
import {
  CHILD_TIMEOUT,
  SLOW_CHILD_TIMEOUT,
  spawnChild,
} from './spawn-timeout.fixtures.mjs';

// vitest runs from the repo root (same convention as check-coverage-floor).
export const ROOT = process.cwd();
export const CLI = path.join(ROOT, 'scripts', 'review-gate.mjs');
// Forward slashes: the hook finds the CLI with `dirname "$0"`, and sh's
// dirname splits on `/` only.
const HOOKS_DIR = path.join(ROOT, '.githooks').replaceAll('\\', '/');
export const MARKER = 'review-gate.json';

export const NO_MARKER =
  'No passing `npm run review` is on record for this worktree';
export const SEAL_REFUSED =
  'review-gate seal failed: only `npm run review` may seal the review marker';
export const CHECK_FAILED = 'review-gate: commit blocked, the check failed:';
export const DRIFTED =
  'review-gate: commit blocked. These staged files changed after the last passing `npm run review`:';

/**
 * Gate inputs each test sets explicitly instead of inheriting, so cleanEnv
 * drops them along with GIT_*: CLAUDECODE (set in Claude Code's shells),
 * npm_lifecycle_event (set to "review" when `npm run review` runs these
 * tests) and npm_package_json (the path of this repo's package.json then: the
 * `run` subcommand would read the real `review:steps` from it, not the
 * scratch repo's), CI and npm_config_full (set to "true" on a CI runner,
 * and by `npm run review --full`, where either would make every spawned `run`
 * a full one; a test that wants that passes them itself), npm_config_github
 * (`npm run review --github` sets it, and a spawned `run` would be sent to
 * GitHub), GITHUB_ACTIONS (on
 * a runner it adds a reporter to the list `run` hands its chain), and
 * VITEST_MAX_WORKERS and REVIEW_GATE_VITEST_REPORTERS (a gate's chain sets
 * them for the tests it runs, and so can a shell: a spawned gate that kept one
 * would run a chain with a worker cap it never set, and a Vitest run under it
 * would write into the outer gate's time-limit file). cleanEnv matches names
 * upper-cased.
 */
const DROPPED_ENV = new Set([
  'CI',
  'CLAUDECODE',
  'GITHUB_ACTIONS',
  'NPM_CONFIG_FULL',
  'NPM_CONFIG_GITHUB',
  'NPM_LIFECYCLE_EVENT',
  'NPM_PACKAGE_JSON',
  'REVIEW_GATE_VITEST_REPORTERS',
  'VITEST_MAX_WORKERS',
]);

/**
 * The environment of a gate child: every gate input set explicitly (cleanEnv
 * plus `extraEnv`). Shared by `run` below and by tests that spawn the CLI
 * asynchronously.
 */
export function gateEnv(extraEnv = {}) {
  return cleanEnv(extraEnv, DROPPED_ENV);
}

/**
 * Run a command with every gate input set explicitly (gateEnv); returns
 * `{ status, stdout, stderr }` whatever its exit code.
 * Throws when it can't be spawned, or runs past SLOW_CHILD_TIMEOUT: a commit
 * runs the whole gate hook, which makes many git calls of its own. The error
 * names the command, the limit and the stderr so far (spawnChild).
 */
export function run(cwd, command, args, extraEnv = {}) {
  // Test-only: `git` from PATH, as the module under test and the hook use.
  return spawnChild(command, args, {
    cwd,
    env: gateEnv(extraEnv),
    encoding: 'utf8',
    timeout: SLOW_CHILD_TIMEOUT,
    windowsHide: true,
  });
}

/**
 * Run git for test setup; stdout (trimmed) on success, throws otherwise.
 * Not the shared fixture `git`: this one drops CLAUDECODE (DROPPED_ENV), so
 * setup commits pass the real hook.
 */
export function git(cwd, ...args) {
  const result = run(cwd, 'git', args);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** The gate CLI, as `npm run review` or the hook would run it. */
export function gate(cwd, command, extraEnv = {}) {
  return run(cwd, process.execPath, [CLI, command], extraEnv);
}

/** A plan that runs every check, as `--full` makes. */
export const FULL_PLAN = buildPlan({ paths: null, full: true, ci: false });

/** Where `cwd`'s worktree keeps the plan record. */
export function planFile(cwd) {
  return path.join(adminDir(cwd), PLAN_FILE);
}

/**
 * Put `plan` on record for `cwd`'s worktree, as `npm run review` does once it
 * holds the lock and before its chain runs `seal`.
 */
export function recordPlan(cwd, plan) {
  writeFileSync(planFile(cwd), `${JSON.stringify({ plan })}\n`);
}

/**
 * Seal the way `npm run review` does, against the full plan it would have
 * recorded; fails the test if sealing fails.
 */
export function review(cwd) {
  recordPlan(cwd, FULL_PLAN);
  const result = gate(cwd, 'seal', { npm_lifecycle_event: 'review' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}

/** `git commit` from a Claude Code shell (CLAUDECODE=1), through the hook. */
export function claudeCommit(cwd, ...args) {
  return run(cwd, 'git', ['commit', '-q', '-m', 'claude', ...args], {
    CLAUDECODE: '1',
  });
}

export function write(cwd, file, body) {
  const full = path.join(cwd, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, body);
}

export function headSubject(cwd) {
  return git(cwd, 'log', '-1', '--format=%s');
}

export function markerFile(cwd) {
  return path.join(adminDir(cwd), MARKER);
}

/**
 * A repo at <base>/repo using the real hook, with a.txt and b.txt committed
 * and ignored.txt gitignored.
 */
export function initRepo(base) {
  const repo = path.join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'core.hooksPath', HOOKS_DIR);
  write(repo, 'a.txt', 'a\n');
  write(repo, 'b.txt', 'b\n');
  write(repo, '.gitignore', 'ignored.txt\n');
  git(repo, 'add', '-A');
  // No CLAUDECODE in setup git calls, so the hook lets this through.
  git(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

// The helpers below drive `node scripts/review-gate.mjs run`: the CLI tests of
// the hook and of `run` (review-gate.cli.test.mjs) and those of the plan
// (review-gate.plan.cli.test.mjs) share them.

/** Wait for `promise`, or fail naming `what` after `ms` of real time. */
export function soon(promise, what, ms = CHILD_TIMEOUT) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`gave up after ${ms / 1000} s waiting for ${what}`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// The shell npm runs `review:steps` under lives in chain-shell.mjs, which the
// syntax check of the Claude Code tooling shares; the tests that import it from
// here keep doing so.
export { chainShell };

/** A path as a bash command line can take it. */
export const forBash = (file) => file.replaceAll('\\', '/');

const LOCK_MODULE_URL = new URL('./gate-lock.mjs', import.meta.url).href;

/**
 * A chain that leaves a file behind, so a test can tell whether it ran. It ends
 * in the scripts Vitest segment, which a partial plan copies out of
 * `review:steps`; no test lets this chain run in full, each asserts that
 * `ran.txt` is never written.
 */
export const RAN_MARKER_CHAIN =
  "node -e \"require('fs').writeFileSync('ran.txt', 'x')\" && vitest run --config vitest.scripts.config.ts";

/** A scratch package.json whose `review:steps` is `steps`; its path. */
export function writePackage(dir, steps) {
  const scripts = steps === undefined ? {} : { 'review:steps': steps };
  write(dir, 'package.json', JSON.stringify({ name: 'scratch', scripts }));
  return path.join(dir, 'package.json');
}

/** A chain script: says where it ran, then exits with $CHAIN_EXIT. */
export function writeChain(dir) {
  write(
    dir,
    'chain.cjs',
    "console.log('chain ran in ' + process.cwd());\n" +
      'process.exit(Number(process.env.CHAIN_EXIT ?? 0));\n',
  );
}

/**
 * `node scripts/review-gate.mjs run [...flags]` in `cwd`, to the end; the
 * usual result.
 */
export function runCli(cwd, extraEnv = {}, flags = []) {
  return run(cwd, process.execPath, [CLI, 'run', ...flags], {
    npm_config_script_shell: chainShell(),
    ...extraEnv,
  });
}

/**
 * Make `repo` level with origin/main, as a clone with nothing to push is: the
 * files a run needs (package.json, chain.cjs) are committed, what a run leaves
 * behind is ignored, and refs/remotes/origin/main is HEAD. A test then adds
 * the one file whose plan it is after. Returns the merge-base (HEAD).
 */
export function levelWithOrigin(repo) {
  const exclude = path.join(adminDir(repo), 'info', 'exclude');
  mkdirSync(path.dirname(exclude), { recursive: true });
  appendFileSync(exclude, '.cache/\ncoverage/\nran.txt\n');
  git(repo, 'add', '--all');
  git(repo, 'commit', '-q', '-m', 'the files a run of the gate needs');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * The plan line for `count` changed files, as a plan with no reason prints it.
 * `vitest` is the plan's Vitest stages, which the line shows in brackets after
 * the label.
 */
export function planLine(label, count, mergeBase, vitest = []) {
  const stages = vitest.length > 0 ? ` [${vitest.join('+')}]` : '';
  return (
    `review-gate: plan ${label}${stages}, ${count} changed files since ` +
    `origin/main (merge-base ${mergeBase.slice(0, 9)}); --full runs everything`
  );
}

const children = [];

/** What a test registers to undo what it started, run after it, pass or fail. */
export const cleanups = [];

/**
 * Register, in the file that calls it (once, at the top), the afterEach that
 * runs the `cleanups` and kills every child `spawnCollected` started.
 */
export function setupGateChildren() {
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
}

/**
 * A node child run asynchronously, with its output collected. `reaches(key,
 * pattern)` resolves with the match when stdout or stderr shows the pattern.
 * The file must call setupGateChildren, which kills the child after the test.
 */
export function spawnCollected(args, cwd, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: gateEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  const out = { stdout: '', stderr: '' };
  const watching = [];
  const check = () => {
    for (const watcher of [...watching]) {
      const match = watcher.pattern.exec(out[watcher.key]);
      if (match) {
        watching.splice(watching.indexOf(watcher), 1);
        watcher.resolve(match);
      }
    }
  };
  for (const key of ['stdout', 'stderr']) {
    child[key].setEncoding('utf8');
    child[key].on('data', (chunk) => {
      out[key] += chunk;
      check();
    });
  }
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    out,
    exited,
    reaches: (key, pattern) =>
      new Promise((resolve) => {
        watching.push({ key, pattern, resolve });
        check();
      }),
  };
}

/**
 * A child that asks for this repository's gate lock, as a gate in another
 * session would, or, given `pipeName`, for that pipe instead: it holds a free
 * one, and waits in the holder's line for a held one, printing its waiting
 * lines to stderr (HOLDER_SCRIPT). `told` is what its holder line says of its
 * gate (holderArgv); with none, the line says nothing of it.
 */
export function spawnLockChild(
  repo,
  worktree,
  pipeName = gatePipeName('.git', repo),
  told = undefined,
) {
  // The lock name goes to the child URI-encoded: on Linux it starts with NUL,
  // which an argument cannot carry (holderArgv).
  return spawnCollected(
    holderArgv(pipeName, worktree, LOCK_MODULE_URL, told),
    repo,
  );
}

/**
 * A spawnLockChild that holds its lock: this repository's gate lock, or, given
 * `pipeName`, that pipe (a worktree pipe, say), with the same holder line.
 * `told` is what that line says of its gate, `{ full: true }` say.
 */
export async function startHolder(repo, worktree, pipeName, told) {
  const holder = spawnLockChild(repo, worktree, pipeName, told);
  await soon(holder.reaches('stdout', /held/), 'the holder to take the lock');
  return holder;
}

/** The first line a holder of the lock named `pipeName` sends a client, parsed. */
export function readHolderLine(pipeName) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipeName);
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end === -1) return;
      socket.destroy();
      resolve(JSON.parse(text.slice(0, end)));
    });
    socket.on('error', reject);
  });
}

/**
 * What fastCapPreload cuts a cap to in a child: the lock wait cap
 * (WAIT_CAP_MS, 120 min) by default, for a test that makes the child give up,
 * or another cap the test names. The wait cap's clock starts when the child
 * queues, and the holder's line has to arrive and be read before it fires for
 * the message to name the holder. A starved child (the whole gate runs on a
 * machine other sessions are loading) can take seconds to read that line, so
 * this is generous, and the test still costs only this long. It equals
 * HANDOVER_GRACE_MS (5 s), so a waiter that holds back loses the race to a
 * fast wait cap: a test that needs a wait to end cuts only the wait it means
 * to end (`skip`).
 */
export const FAST_CAP_MS = 5_000;

/**
 * A `--require` preload, in a temp dir of its own (so it is never a changed
 * file of the plan under test), that cuts the lock wait cap to FAST_CAP_MS in
 * the child; given `capMs`, it cuts that cap instead (the small lane's hold
 * cap, say). The first `skip` setTimeout calls of that length keep it, and
 * each later one is cut: each acquire of a lock arms one wait cap timer, so
 * `skip` 1 leaves a gate's first wait (the lane's) at 120 min and cuts the
 * next. `toMs` is what a cut cap becomes, for a test whose child has to get
 * through more than FAST_CAP_MS allows before the cap fires. It changes
 * nothing else, and only setTimeout calls of exactly that length. Returns its
 * path.
 */
export function fastCapPreload(
  capMs = WAIT_CAP_MS,
  skip = 0,
  toMs = FAST_CAP_MS,
) {
  const preload = path.join(
    makeTempDir('review-gate-fast-cap-'),
    'fast-cap.cjs',
  );
  writeFileSync(
    preload,
    [
      'const realSetTimeout = globalThis.setTimeout;',
      // Counted only for a call of the cap's length.
      'let seen = 0;',
      'globalThis.setTimeout = (fn, ms, ...rest) =>',
      '  realSetTimeout(',
      '    fn,',
      `    ms === ${capMs} && seen++ >= ${skip} ? ${toMs} : ms,`,
      '    ...rest,',
      '  );',
    ].join('\n'),
  );
  return preload;
}

/**
 * A `--require` preload that keeps the child up after its work is done, until
 * `release()`: it turns `process.exit` into setting the exit code, so the
 * child's exit code is what its own exit asked for, and an interval holds the
 * event loop open. So while it lingers, a lock it still holds is one its code
 * never gave back: the OS frees a lock only at the exit. `release` also goes
 * onto `afterTest`, a list of functions the caller's afterEach runs, so the
 * child leaves however the test ends.
 *
 * @param {(() => void)[]} afterTest
 * @returns {{ preload: string, release: () => void }}
 */
export function lingerPreload(afterTest) {
  const dir = makeTempDir('review-gate-linger-');
  const go = path.join(dir, 'go');
  const preload = path.join(dir, 'linger.cjs');
  writeFileSync(
    preload,
    [
      "const fs = require('node:fs');",
      `const go = ${JSON.stringify(go)};`,
      'process.exit = (code) => {',
      '  process.exitCode = code;',
      '};',
      'const waiting = setInterval(() => {',
      '  if (fs.existsSync(go)) clearInterval(waiting);',
      '}, 50);',
    ].join('\n'),
  );
  const release = () => writeFileSync(go, 'go');
  afterTest.push(release);
  return { preload, release };
}
