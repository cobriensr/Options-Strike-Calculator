// @vitest-environment node

/**
 * Commit-gate tests, third part: `npm run review`'s plan, run through the
 * CLI. What a plan with nothing to check seals without the lock, which chain
 * a plan builds, the `coverage/` delete, planning again once the lock is
 * held, the lock given back on every way out, the small lane (which lock a
 * plan runs under, the move to the gate lock of a lane gate whose plan grew,
 * and the worker cap), and the gate-runs ledger and warm stamp `run` writes.
 * review-gate.cli.test.mjs has the hook and the rest of `run`; the two are
 * split so vitest runs them on separate workers. Shared helpers are in
 * review-gate.fixtures.mjs.
 * Specs: docs/superpowers/specs/commit-gate-2026-10-28.md,
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md,
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md (Design 3 and
 * 7) and docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md
 * (Design 2's stamp and 6).
 */

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { main as fullGatePush } from './full-gate-push.mjs';
import {
  APP_LANE_HOLD_CAP_MS,
  HOLD_CAP_MS,
  QUEUE_VERSION,
  SMALL_HOLD_CAP_MS,
  WAIT_CAP_MS,
  gatePipeName,
  lanePipeName,
} from './gate-lock.mjs';
import { NOTHING_TO_CHECK, laneOf } from './gate-plan.mjs';
import {
  CLI,
  FAST_CAP_MS,
  FULL_PLAN,
  MARKER,
  RAN_MARKER_CHAIN,
  chainShell,
  claudeCommit,
  cleanups,
  fastCapPreload,
  forBash,
  gate,
  git,
  headSubject,
  initRepo,
  levelWithOrigin,
  lingerPreload,
  markerFile,
  planFile,
  planLine,
  readHolderLine,
  recordPlan,
  review,
  run,
  runCli,
  setupGateChildren,
  soon,
  spawnCollected,
  spawnLockChild,
  startHolder,
  write,
  writeChain,
  writePackage,
} from './review-gate.fixtures.mjs';
import {
  CACHE_DIR,
  FAILURES_FILE,
  GATE_RUNS_FILE,
  LEAVE_LANE_FILE,
  PLAN_FILE,
  TIME_LIMITS_FILE,
  WARM_STAMP,
  writeWarmStamp,
} from './review-gate.mjs';
import {
  adminDir,
  cleanEnv,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

setupScratchGit();
setupGateChildren();

/**
 * A `--require` preload for a gate child, kept outside the repo so it is not a
 * changed file of the plan under test. It makes the child fail the way a file
 * another process holds open does on Windows (EBUSY): a delete
 * (`PRELOAD_FAIL_RM`) or a write (`PRELOAD_FAIL_WRITE`) of a path that ends as
 * the variable says. Returns its path.
 */
function gatePreload() {
  const dir = makeTempDir('review-gate-preload-');
  write(
    dir,
    'preload.cjs',
    [
      "const fs = require('node:fs');",
      'const refuse = (what, target) => {',
      "  const message = 'EBUSY: resource busy or locked, ' + what + ' ' + target;",
      "  throw Object.assign(new Error(message), { code: 'EBUSY' });",
      '};',
      'const realRmSync = fs.rmSync;',
      'fs.rmSync = (target, ...rest) => {',
      '  const suffix = process.env.PRELOAD_FAIL_RM;',
      "  if (suffix && String(target).endsWith(suffix)) refuse('rmdir', target);",
      '  return realRmSync(target, ...rest);',
      '};',
      'const realWriteFileSync = fs.writeFileSync;',
      'fs.writeFileSync = (target, ...rest) => {',
      '  const suffix = process.env.PRELOAD_FAIL_WRITE;',
      "  if (suffix && String(target).endsWith(suffix)) refuse('open', target);",
      '  return realWriteFileSync(target, ...rest);',
      '};',
      "require('node:module').syncBuiltinESMExports();",
    ].join('\n'),
  );
  return path.join(dir, 'preload.cjs');
}

/**
 * A preload that keeps a gate child up after its run is over (lingerPreload),
 * so only giving a lock back, and not the process ending, can free it for the
 * next gate. The child is let go after the test, however it ends.
 */
const lingering = () => lingerPreload(cleanups).preload;

/** A time as the ledger writes it. */
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

/** A hold under which a chain ran to its end and recorded nothing. */
const RAN_QUIETLY = {
  cap: 'none',
  timeLimits: [],
  timeLimitCount: 0,
  failures: [],
  failureCount: 0,
};

/** A hold under which no chain ran. */
const NO_CHAIN = {
  cap: null,
  timeLimits: null,
  timeLimitCount: null,
  failures: null,
  failureCount: null,
};

/**
 * A hold as the ledger records one that was given back, with what `chain` says
 * of it and, for the rest, RAN_QUIETLY.
 */
const held = (pipe, kind, chain = {}) => ({
  pipe,
  kind,
  lockedAt: ISO,
  releasedAt: ISO,
  ...RAN_QUIETLY,
  ...chain,
});

/** A made-up time-limit entry, told apart from another by `n`. */
const limitEntry = (n) => ({
  kind: 'test',
  project: 'scripts-main',
  file: 'scripts/_lib/made-up.test.mjs',
  test: `made up ${n}`,
  ms: 15_000,
  message: 'Test timed out in 15000ms.',
  at: '2026-01-02T03:04:05.000Z',
});

/** A made-up failure note, told apart from another by `n`. */
const noteEntry = (n, extra = {}) => ({
  where: 'test',
  name: 'AssertionError',
  project: 'scripts-main',
  file: 'scripts/_lib/made-up.test.mjs',
  test: `made up ${n}`,
  message: 'expected 1 to be 2',
  expected: '2',
  actual: '1',
  at: '2026-01-02T03:04:05.000Z',
  ...extra,
});

// The two files a stand-in shares with the gate, each as a string literal to
// put in its source.
const LEAVE_LANE_LITERAL = JSON.stringify(`.git/${LEAVE_LANE_FILE}`);
const PLAN_LITERAL = JSON.stringify(`.git/${PLAN_FILE}`);

/**
 * A chain script that does what the reporter does: append `$LIMITS` made-up
 * entries (one, by default) to the file the gate's reporter list names, and
 * each note of `$NOTES` (a JSON list, none by default) to the failures file it
 * names. With `$LIST_TO` set, it also writes the list there, as it was handed
 * over.
 */
const APPEND_LIMITS = [
  "const fs = require('node:fs');",
  'const list = process.env.REVIEW_GATE_VITEST_REPORTERS;',
  'if (process.env.LIST_TO) fs.writeFileSync(process.env.LIST_TO, list);',
  'const [, { file, failuresFile }] = JSON.parse(list).at(-1);',
  'for (let n = 0; n < Number(process.env.LIMITS ?? 1); n++) {',
  `  const entry = ${JSON.stringify(limitEntry(0))};`,
  "  entry.test = 'made up ' + n;",
  "  fs.appendFileSync(file, JSON.stringify(entry) + '\\n');",
  '}',
  "for (const note of JSON.parse(process.env.NOTES ?? '[]')) {",
  "  fs.appendFileSync(failuresFile, JSON.stringify(note) + '\\n');",
  '}',
  // A request to leave the small lane, as gate-select writes one.
  'if (process.env.LEAVE !== undefined) {',
  `  fs.writeFileSync(${LEAVE_LANE_LITERAL}, process.env.LEAVE);`,
  '}',
].join('\n');

/**
 * What the gate-select stand-in does on its `vitest` run in a test of an app
 * gate (toolChain's stub imports it when STUB_ACT names it). It first notes in
 * ACT_TRACE where it runs, which the lane's one worker tells, the `lane` of
 * the plan record, and whether a `coverage/` folder is there; then it makes
 * one, as a run would. Then each, only when its variable is set:
 *
 * - ACT_HOLD (a path): prints `stand-in gate-select is holding` and waits
 *   until that file exists (60 s at most);
 * - ACT_LANE_REQUEST (text): in the lane, writes it as the request to leave
 *   and exits 1, as gate-select does;
 * - ACT_MAIN_REQUEST (text): under the gate lock, writes it and carries on;
 * - ACT_LANE_HANG: in the lane, stays up 19 s, past the cap a test sets;
 * - ACT_LANE_SPAWN (a folder): in the lane, writes a request to leave, then
 *   starts processes that a kill worked from the first process listing does
 *   not reach, and stays up 19 s: one `detached` at once, which a Linux
 *   process-group kill misses, and, from ACT_SPAWN_AFTER ms after the plan
 *   record was written, a new one every 100 ms, which a Windows tree kill
 *   working from that listing misses. Each exits by itself within 20 s, or
 *   sooner once the folder holds a `stop` file; their pids go in `pids`, and
 *   while it runs each one writes to `beats` every 200 ms.
 */
const ACT_SCRIPT = [
  "import { spawn } from 'node:child_process';",
  "import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';",
  "import path from 'node:path';",
  'const env = process.env;',
  "const inLane = env.VITEST_MAX_WORKERS === '1';",
  `const request = ${LEAVE_LANE_LITERAL};`,
  `const planRecord = ${PLAN_LITERAL};`,
  'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
  'const child = [',
  '  "const [stop, beats, life] = process.argv.slice(1);",',
  `  "const fs = require('node:fs');",`,
  '  "setTimeout(() => process.exit(), Number(life));",',
  `  "setInterval(() => { if (fs.existsSync(stop)) process.exit(); fs.appendFileSync(beats, '.'); }, 200);",`,
  "].join('');",
  'function spawnAway(dir) {',
  "  const stop = path.join(dir, 'stop');",
  "  const beats = path.join(dir, 'beats');",
  '  const start = (life) => {',
  "    const one = spawn(process.execPath, ['-e', child, stop, beats, String(life)], {",
  "      detached: true, stdio: 'ignore', windowsHide: true,",
  '    });',
  "    appendFileSync(path.join(dir, 'pids'), one.pid + '\\n');",
  '    one.unref();',
  '  };',
  '  start(15_000);',
  // Timed from the plan record, which the gate writes just before the cap's
  // timer starts, so a slow start of the chain does not push it past the cap.
  '  const wait = statSync(planRecord).mtimeMs + Number(env.ACT_SPAWN_AFTER) - Date.now();',
  '  setTimeout(() => setInterval(() => {',
  '    if (existsSync(stop)) process.exit(1);',
  '    start(8_000);',
  '  }, 100), Math.max(0, wait));',
  '}',
  'async function act() {',
  "  const { lane } = JSON.parse(readFileSync(planRecord, 'utf8'));",
  "  appendFileSync(env.ACT_TRACE, `${inLane ? 'lane' : 'main'} record=${lane ?? 'none'} coverage=${existsSync('coverage')}\\n`);",
  "  mkdirSync('coverage', { recursive: true });",
  '  if (env.ACT_HOLD) {',
  "    console.log('stand-in gate-select is holding');",
  '    const end = Date.now() + 60_000;',
  '    while (!existsSync(env.ACT_HOLD) && Date.now() < end) await sleep(50);',
  '  }',
  '  if (inLane && env.ACT_LANE_REQUEST !== undefined) {',
  '    writeFileSync(request, env.ACT_LANE_REQUEST);',
  '    process.exit(1);',
  '  }',
  '  if (!inLane && env.ACT_MAIN_REQUEST !== undefined) {',
  '    writeFileSync(request, env.ACT_MAIN_REQUEST);',
  '  }',
  '  if (inLane && env.ACT_LANE_SPAWN) {',
  "    writeFileSync(request, JSON.stringify({ stage: 'vitest', reason: 'made up' }));",
  '    spawnAway(env.ACT_LANE_SPAWN);',
  '  }',
  '  if (inLane && (env.ACT_LANE_HANG || env.ACT_LANE_SPAWN)) {',
  '    await sleep(19_000);',
  '    process.exit(1);',
  '  }',
  '}',
  "if (process.argv[2] === 'vitest') await act();",
].join('\n');

/** The gate-runs ledger of `repo`, one run a line; none before the first. */
function ledger(repo) {
  const file = path.join(repo, '.git', GATE_RUNS_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

/**
 * Set `repo` up to run a partial chain for real. Its `scripts/review-gate.mjs`
 * hands on to this repo's own CLI (the chain's `clear`, marker and `seal`
 * steps run it), and `vitest` is a stand-in first on the PATH that writes down
 * each run it is asked for as `$VITEST_MAX_WORKERS|<its arguments>`: a line
 * starts `1|` under the small lane's worker cap, and `|` with none. With
 * STANDIN_APPEND set, it appends a made-up time-limit entry, and any notes of
 * $NOTES, as APPEND_LIMITS does. With STANDIN_HOLD set to a path, the stand-in then prints `stand-in
 * vitest is holding` and waits until that file exists (60 s at most), so a
 * test can read the lock while the chain runs; `letGo()` makes the file.
 *
 * Returns the merge-base (`repo` is level with origin/main, so a test adds the
 * files whose plan it is after), the env a run needs (as `npm run review`, on
 * its shell, with the stand-in on the PATH), the stand-ins' folder, the hold
 * file, `letGo` and `calls()`, the stand-in's runs so far. `steps` is the
 * `review:steps` the other plans' chains copy from.
 */
function partialChain(repo, steps = RAN_MARKER_CHAIN) {
  const bin = makeTempDir('review-gate-bin-');
  const trace = path.join(bin, 'vitest-calls.txt');
  const hold = path.join(bin, 'go');
  write(bin, 'append.cjs', APPEND_LIMITS);
  write(
    bin,
    'hold.cjs',
    [
      "const fs = require('node:fs');",
      'const until = process.argv[2];',
      'const giveUp = setTimeout(() => process.exit(1), 60_000);',
      'const waiting = setInterval(() => {',
      '  if (!fs.existsSync(until)) return;',
      '  clearInterval(waiting);',
      '  clearTimeout(giveUp);',
      '}, 50);',
    ].join('\n'),
  );
  writeFileSync(
    path.join(bin, 'vitest'),
    [
      '#!/usr/bin/env bash',
      `echo "$VITEST_MAX_WORKERS|$@" >> "${forBash(trace)}"`,
      'if [ -n "$STANDIN_APPEND" ]; then',
      `  node "${forBash(path.join(bin, 'append.cjs'))}"`,
      'fi',
      'if [ -n "$STANDIN_HOLD" ]; then',
      "  echo 'stand-in vitest is holding'",
      `  exec node "${forBash(path.join(bin, 'hold.cjs'))}" "$STANDIN_HOLD"`,
      'fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const letGo = () => writeFileSync(hold, 'go');
  cleanups.push(letGo);
  write(
    repo,
    'scripts/review-gate.mjs',
    `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`,
  );
  writePackage(repo, steps);
  const mergeBase = levelWithOrigin(repo);
  const pathName =
    Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ??
    'PATH';
  return {
    mergeBase,
    env: {
      npm_config_script_shell: chainShell(),
      npm_lifecycle_event: 'review',
      [pathName]: `${bin}${path.delimiter}${process.env[pathName]}`,
    },
    bin,
    hold,
    letGo,
    calls: () =>
      existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [],
  };
}

/** A `review:steps` with every step an `app` or a `scripts` chain copies. */
const TOOL_STEPS = [
  'npm run type-check',
  'eslint',
  'prettier',
  'node scripts/check-tooling-syntax.mjs',
  'vite build',
  'node scripts/check-build-output.mjs',
  'vitest run --config vitest.scripts.config.ts',
].join(' && ');

/**
 * A bash stand-in of a tool a chain runs: it notes its name and arguments in
 * the file STUB_TRACE names, when there is one, does `extra`, and fails when
 * the env has CHAIN_FAILS.
 */
const toolStub = (tool, extra = []) =>
  [
    '#!/usr/bin/env bash',
    `if [ -n "$STUB_TRACE" ]; then echo "${tool} $*" >> "$STUB_TRACE"; fi`,
    ...extra,
    '[ -z "$CHAIN_FAILS" ]',
    '',
  ].join('\n');

/**
 * partialChain, plus what an `app` and a `scripts` chain run besides Vitest:
 * stand-ins for npm, eslint, prettier and vite on the PATH, and checkers that
 * check nothing under scripts/. The stand-ins fail when the env has
 * CHAIN_FAILS, and every one of them notes that it ran (toolStub).
 */
function toolChain(repo, steps = TOOL_STEPS) {
  for (const name of [
    'check-tooling-syntax',
    'check-build-output',
    'gate-select',
  ]) {
    write(
      repo,
      `scripts/${name}.mjs`,
      "import { appendFileSync } from 'node:fs';\n" +
        'const trace = process.env.STUB_TRACE;\n' +
        `if (trace) appendFileSync(trace, ['${name}', ...process.argv.slice(2)].join(' ') + '\\n');\n` +
        // What a test of an app gate has gate-select do (ACT_SCRIPT).
        (name === 'gate-select'
          ? 'if (process.env.STUB_ACT) await import(process.env.STUB_ACT);\n'
          : ''),
    );
  }
  const chain = partialChain(repo, steps);
  for (const tool of ['npm', 'eslint', 'prettier', 'vite']) {
    writeFileSync(path.join(chain.bin, tool), toolStub(tool), { mode: 0o755 });
  }
  return chain;
}

/**
 * A `review:steps` with every segment a branch chain copies, and `clear` and
 * `seal` around them, since a `--full` run takes it as it stands.
 */
const BRANCH_STEPS = [
  'node scripts/review-gate.mjs clear',
  TOOL_STEPS,
  'node scripts/review-gate.mjs seal',
].join(' && ');

/** What a branch chain runs, in order, as the stand-ins note it. */
const BRANCH_CHECKS = [
  'npm run type-check',
  'eslint',
  'prettier',
  'check-tooling-syntax',
  'vite build',
  'check-build-output',
  'gate-select vitest',
  'gate-select scripts-vitest',
];

/**
 * toolChain over BRANCH_STEPS, on a branch `topic` with one empty commit of its
 * own, so the checked-out commit is not origin/main and a path the test adds is
 * the only change. `ran()` is what the chain's tools noted. `npm` also says
 * whether an earlier gate's cache entry is there, and `vite` waits for
 * STANDIN_HOLD (letGo) and makes the file STUB_ADD names.
 */
function branchChain(repo) {
  const chain = toolChain(repo, BRANCH_STEPS);
  const trace = path.join(chain.bin, 'tools.txt');
  writeFileSync(
    path.join(chain.bin, 'npm'),
    toolStub('npm', [
      'if [ -e .cache/eslint/entry ]; then echo cache:yes; else echo cache:no; fi',
    ]),
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(chain.bin, 'vite'),
    toolStub('vite', [
      'if [ -n "$STUB_ADD" ]; then echo made-up > "$STUB_ADD"; fi',
      'if [ -n "$STANDIN_HOLD" ]; then',
      "  echo 'stand-in vite is holding'",
      `  exec node "${forBash(path.join(chain.bin, 'hold.cjs'))}" "$STANDIN_HOLD"`,
      'fi',
    ]),
    { mode: 0o755 },
  );
  git(repo, 'switch', '-q', '-c', 'topic');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'work on the branch');
  return {
    ...chain,
    env: { ...chain.env, STUB_TRACE: forBash(trace) },
    ran: () =>
      existsSync(trace)
        ? readFileSync(trace, 'utf8')
            .trim()
            .split('\n')
            .map((line) => line.trim())
        : [],
  };
}

/**
 * A `--require` preload for a gate child that makes each of its git calls whose
 * arguments start with those of PRELOAD_FAIL_GIT (a JSON list) exit 128, as git
 * does when it cannot answer; with PRELOAD_THROW_GIT set, those calls throw an
 * error that is not git's. With PRELOAD_TRACE_GIT set, it appends the arguments
 * of each git call to that file, one JSON list a line. It does not reach the
 * chain's children. Returns its path.
 */
function gitPreload() {
  const dir = makeTempDir('review-gate-git-preload-');
  write(
    dir,
    'preload.cjs',
    [
      "const childProcess = require('node:child_process');",
      "const { appendFileSync } = require('node:fs');",
      'const real = childProcess.spawnSync;',
      'childProcess.spawnSync = (command, args, options) => {',
      '  const trace = process.env.PRELOAD_TRACE_GIT;',
      "  if (command === 'git' && trace) appendFileSync(trace, JSON.stringify(args) + '\\n');",
      "  const want = JSON.parse(process.env.PRELOAD_FAIL_GIT ?? 'null');",
      "  if (command === 'git' && want && want.every((word, i) => args[i] === word)) {",
      '    if (process.env.PRELOAD_THROW_GIT) throw new Error("made-up crash");',
      "    return { status: 128, stdout: '', stderr: 'fatal: made up' };",
      '  }',
      '  return real(command, args, options);',
      '};',
      "require('node:module').syncBuiltinESMExports();",
    ].join('\n'),
  );
  return path.join(dir, 'preload.cjs');
}

/**
 * Resolve once `beats` has not grown for 2 s. Each process the stand-in
 * started writes to it every 200 ms while it runs, so by then they have all
 * ended, those the kill ended included: a killed process runs no exit handler
 * to say so. It asks nothing of their pids, which Windows hands to new
 * processes.
 */
async function allQuiet(beats) {
  const size = () => (existsSync(beats) ? statSync(beats).size : 0);
  let seen = -1;
  while (size() !== seen) {
    seen = size();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/**
 * toolChain for an app gate: what gate-select does in it is ACT_SCRIPT's, and
 * `ran()` is its note of each chain's run, `lane record=app coverage=false`
 * say.
 */
function appChain(repo) {
  const chain = toolChain(repo);
  write(chain.bin, 'act.mjs', ACT_SCRIPT);
  const trace = path.join(chain.bin, 'act.txt');
  return {
    ...chain,
    env: {
      ...chain.env,
      STUB_ACT: pathToFileURL(path.join(chain.bin, 'act.mjs')).href,
      ACT_TRACE: trace,
    },
    ran: () =>
      existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [],
  };
}

/**
 * Leave `repo`'s caches as a passing app chain leaves them: an install (a
 * package and npm's lock file), the lock file older than the stamp of a chain
 * that ran in `repo`.
 */
function warmCaches(repo) {
  appendFileSync(
    path.join(adminDir(repo), 'info', 'exclude'),
    'node_modules/\n',
  );
  write(repo, 'node_modules/made-up/package.json', '{}\n');
  write(repo, 'node_modules/.package-lock.json', '{}\n');
  const anHourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(
    path.join(repo, 'node_modules', '.package-lock.json'),
    anHourAgo,
    anHourAgo,
  );
  writeWarmStamp({ worktree: repo, cwd: repo });
}

/** A change whose plan is `app`, with the one spawn test the lane takes. */
const APP_CHANGE = ['src/made-up.ts', 'export const made = 1;\n'];

/** A change whose plan is small: `guarded [vitest]`, one app test. */
const SMALL_CHANGE = ['ml/src/pin_analysis.py', 'CHECKPOINTS = ()\n'];
/** The run its chain makes of the stand-in, worker cap aside. */
const SMALL_RUN = 'run api/__tests__/plot-analysis-prompts.test.ts';
/** A change whose plan names a spawn test, so it is never small. */
const SPAWN_CHANGE = ['nightly/src/constants.py', 'RUN_SECONDS = 1\n'];
/** The run its chain makes of the stand-in, worker cap aside. */
const SPAWN_RUN =
  'run --config vitest.scripts.config.ts scripts/_lib/nightly-push-window.test.mjs';

// No timeout of its own: these tests start children, so they take the file's
// FIXTURE_TIMEOUT, which sits above SLOW_CHILD_TIMEOUT (spawn-timeout.fixtures.mjs).
// The describe name is the one these tests had in review-gate.cli.test.mjs.
describe('review-gate run', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-run-'));
    writeChain(repo);
  });

  describe('the plan', () => {
    /** The env of a run that `npm run review` started, and of its waiters. */
    const asReview = () => ({
      npm_config_script_shell: chainShell(),
      npm_lifecycle_event: 'review',
    });

    /** The marker the last seal wrote: tree, head, sealedAt and plan. */
    const sealed = () => JSON.parse(readFileSync(markerFile(repo), 'utf8'));

    it('seals a plan with nothing to check without running the chain', () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'docs/x.md', 'a doc\n');

      const result = runCli(repo, { npm_lifecycle_event: 'review' });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`${planLine('docs', 1, mergeBase)}\n`);
      expect(result.stdout).toContain(`${NOTHING_TO_CHECK}\n`);
      expect(result.stdout).toMatch(
        /review-gate: sealed tree [0-9a-f]{40} \(HEAD [0-9a-f]{40}\)\n/,
      );
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(sealed().plan).toEqual({ full: false, areas: [] });
      // The seal covers the file it did not check.
      expect(
        git(repo, 'ls-tree', '-r', '--name-only', sealed().tree),
      ).toContain('docs/x.md');
      // It never queued, so the ledger has no line for it.
      expect(ledger(repo)).toEqual([]);
    });

    it('takes no lock for it: a gate that holds it does not hold this one up', async () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      write(repo, 'docs/x.md', 'a doc\n');
      await startHolder(repo, 'holder-wt');

      const gateRun = spawnCollected([CLI, 'run'], repo, asReview());
      const { code } = await soon(gateRun.exited, 'the run to seal');

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(NOTHING_TO_CHECK);
      expect(gateRun.out.stderr).not.toContain('waiting for the gate');
    });

    it('drops an older marker first, so a nothing-to-check run that fails to seal leaves none', () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      review(repo);
      expect(existsSync(markerFile(repo))).toBe(true);
      write(repo, 'docs/x.md', 'a doc\n');

      // Writing the marker is the last thing `seal` does, and here it fails.
      const result = run(
        repo,
        process.execPath,
        ['--require', gatePreload(), CLI, 'run'],
        { ...asReview(), PRELOAD_FAIL_WRITE: MARKER },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'review-gate run failed: EBUSY: resource busy or locked, open',
      );
      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it('runs the chain for --full on a scripts change, and names --full as the reason', () => {
      writePackage(repo, 'node chain.cjs');
      levelWithOrigin(repo);
      write(repo, 'scripts/x.mjs', 'export {};\n');

      const result = runCli(repo, {}, ['--full']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything\n',
      );
      expect(result.stdout).toContain(`chain ran in ${repo}`);
      expect(result.stdout).not.toContain(NOTHING_TO_CHECK);
    });

    it('runs the chain its plan builds, not review:steps, and the seal in it reads the plan the run recorded', () => {
      // A guarded plan's chain is `clear`, the scripts Vitest run on the tests
      // its rules name, behind the stage marker, and `seal` (partialChain).
      const { mergeBase, env, calls } = partialChain(repo);
      write(repo, ...SPAWN_CHANGE);

      const result = runCli(repo, env);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `${planLine('guarded', 1, mergeBase, ['scripts-vitest'])}\n`,
      );
      // The marker step ran the real CLI, ahead of the stand-in's run, which
      // the gate lock put under no worker cap.
      expect(result.stdout).toContain('review-gate: stage scripts-vitest\n');
      expect(calls()).toEqual([`|${SPAWN_RUN}`]);
      // review:steps never ran, and the chain's seal found the plan's record.
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(sealed().plan).toEqual({ full: false, areas: ['guarded'] });
    });

    it('deletes a leftover coverage folder before the chain starts', () => {
      writePackage(
        repo,
        "node -e \"console.log(require('fs').existsSync('coverage') ? 'coverage:yes' : 'coverage:no')\"",
      );
      write(repo, 'coverage/lcov.info', 'left by an earlier gate\n');

      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('coverage:no');
      expect(existsSync(path.join(repo, 'coverage'))).toBe(false);
    });

    it('deletes the coverage folder at the top of the work tree, from any directory below it', () => {
      writePackage(
        repo,
        "node -e \"console.log(require('fs').existsSync('../coverage') ? 'coverage:yes' : 'coverage:no')\"",
      );
      mkdirSync(path.join(repo, 'sub'));
      write(repo, 'coverage/lcov.info', 'left by an earlier gate\n');

      const result = runCli(path.join(repo, 'sub'), {
        npm_package_json: path.join(repo, 'package.json'),
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('coverage:no');
      expect(existsSync(path.join(repo, 'coverage'))).toBe(false);
    });

    it('plans after it has the lock: a file created while it waits is in the count', async () => {
      writePackage(repo, 'node chain.cjs');
      // Global files: the plan is full, whose chain this scratch repo can run
      // (an `app` plan's would run `gate-select` here).
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'vite.config.ts', 'export {};\n');
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected([CLI, 'run'], repo, asReview());
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );
      write(repo, 'eslint.config.ts', 'export {};\n');
      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      // One line, printed after the wait: two files, the late one included.
      expect(waiter.out.stdout.split('review-gate: plan ')).toHaveLength(2);
      expect(waiter.out.stdout).toContain(planLine('full', 2, mergeBase));
      expect(waiter.out.stdout).toContain(`chain ran in ${repo}`);
    });

    /**
     * A gate that needs the lock (a full one) runs to the end, though the
     * process that held it before is still up.
     */
    async function expectLockFree() {
      const next = spawnCollected([CLI, 'run', '--full'], repo, asReview());
      const { code } = await soon(next.exited, 'the next gate to run');

      expect(code).toBe(0);
      expect(next.out.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything',
      );
    }

    it('seals without the chain when the changes it waited behind leave nothing to check, and gives the lock back', async () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      write(repo, 'scripts/a.mjs', 'export {};\n');
      write(repo, 'docs/d.md', 'a doc\n');
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected(
        ['--require', lingering(), CLI, 'run'],
        repo,
        asReview(),
      );
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );
      // Another session lands the scripts change while this gate waits.
      git(repo, 'add', '--', 'scripts/a.mjs');
      git(
        repo,
        'commit',
        '-q',
        '-m',
        'the scripts change lands on origin/main',
      );
      git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      const landed = git(repo, 'rev-parse', 'HEAD');
      holder.child.kill();
      await soon(
        waiter.reaches('stdout', /review-gate: sealed tree/),
        'the waiter to seal',
      );

      expect(waiter.out.stdout).toContain(`${planLine('docs', 1, landed)}\n`);
      expect(waiter.out.stdout).not.toContain('plan scripts');
      expect(waiter.out.stdout).toContain(NOTHING_TO_CHECK);
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(sealed().plan).toEqual({ full: false, areas: [] });
      // The waiter's process is still up. The next gate that needs the lock
      // gets it all the same, because the waiter gave it back. That gate is
      // full, so it runs review:steps for real: RAN_MARKER_CHAIN now ends in
      // the scripts Vitest segment, which is no command of this scratch repo.
      writePackage(repo, 'node chain.cjs');
      await expectLockFree();
      expect(waiter.child.exitCode).toBeNull();
      // The waiter queued, so it has a line, with its one hold and the plan it
      // queued with, as it ran no chain. The full gate's line is the second.
      expect(ledger(repo)).toHaveLength(2);
      expect(ledger(repo)[0]).toMatchObject({
        holds: [held('main', 'main', NO_CHAIN)],
        full: false,
        areas: ['scripts', 'docs'],
        code: 0,
      });
    });

    it.each([
      [
        'the cache clear',
        { PRELOAD_FAIL_RM: '.cache' },
        'could not clear .cache: EBUSY: resource busy or locked',
      ],
      [
        'the coverage delete',
        { PRELOAD_FAIL_RM: 'coverage' },
        'EBUSY: resource busy or locked, rmdir',
      ],
      [
        'writing the plan record',
        { PRELOAD_FAIL_WRITE: PLAN_FILE },
        'EBUSY: resource busy or locked, open',
      ],
      // The temp index `workingTree` copies for a full plan's starting tree.
      [
        'taking the starting tree',
        { PRELOAD_FAIL_RM: '.tmp' },
        'EBUSY: resource busy or locked, rmdir',
      ],
    ])(
      'gives the lock back when %s fails, before the error ends the run',
      async (_label, env, message) => {
        writePackage(repo, 'node chain.cjs');

        const failing = spawnCollected(
          [
            '--require',
            gatePreload(),
            '--require',
            lingering(),
            CLI,
            'run',
            '--full',
          ],
          repo,
          { ...asReview(), ...env },
        );
        await soon(
          failing.reaches('stderr', /review-gate run failed: (.*)\n/),
          'the run to fail',
        );

        expect(failing.out.stderr).toContain(message);
        expect(failing.out.stdout).not.toContain('chain ran');
        // The failed run is still up, and the next gate gets the lock.
        await expectLockFree();
        expect(failing.child.exitCode).toBeNull();
      },
    );

    it('gives the lock back when the chain cannot be built, before the error ends the run', async () => {
      // A scripts change is a plan with a chain of its own, which copies the
      // ESLint and Prettier steps out of review:steps: this one has none.
      writePackage(repo, 'node chain.cjs');
      levelWithOrigin(repo);
      write(repo, 'scripts/x.mjs', 'export {};\n');

      const failing = spawnCollected(
        ['--require', lingering(), CLI, 'run'],
        repo,
        asReview(),
      );
      await soon(
        failing.reaches('stderr', /review-gate run failed: (.*)\n/),
        'the run to fail',
      );

      expect(failing.out.stderr).toContain(
        'review-gate run failed: review:steps has no eslint step',
      );
      // A gate that throws partway has its line all the same, and the lock it
      // held is on it as given back.
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('main', 'main', NO_CHAIN)],
          full: false,
          areas: ['scripts'],
          code: 1,
        }),
      ]);
      await expectLockFree();
      expect(failing.child.exitCode).toBeNull();
    });
  });

  describe('the record of full gates', () => {
    const recordFile = () => path.join(repo, '.git', 'gate-full-seals.jsonl');

    /** The lines of the record; none before the first. */
    const records = () =>
      existsSync(recordFile())
        ? readFileSync(recordFile(), 'utf8')
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [];

    /** A full chain that seals through the real CLI. */
    const SEALING_STEPS =
      'node scripts/review-gate.mjs clear && node scripts/review-gate.mjs seal';

    /**
     * A repo whose `review:steps` is `steps`, level with origin/main but for a
     * change to package.json. Returns the env a run needs.
     */
    function sealingRepo(steps = SEALING_STEPS) {
      const { env } = partialChain(repo, steps);
      write(
        repo,
        'package.json',
        JSON.stringify({
          name: 'scratch-changed',
          scripts: { 'review:steps': steps },
        }),
      );
      return env;
    }

    /** The plan record of the run that just ended. */
    const planRecord = () => JSON.parse(readFileSync(planFile(repo), 'utf8'));

    it('adds one line for a passing full gate, under the tree its marker holds', () => {
      const env = sealingRepo();

      const result = runCli(repo, env, ['--full']);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const { tree } = JSON.parse(readFileSync(markerFile(repo), 'utf8'));
      expect(records()).toEqual([
        expect.objectContaining({ v: 1, tree, paths: ['package.json'] }),
      ]);
      // The record's line follows the sealed line.
      expect(result.stdout).toMatch(
        new RegExp(
          `review-gate: sealed tree ${tree} \\(HEAD [0-9a-f]{40}\\)\\n` +
            `review-gate: full gate on record for the push \\(tree ${tree.slice(0, 9)}\\)\\n`,
        ),
      );
      // Nothing changed under the chain: the tree it started from is the same.
      expect(planRecord().startTree).toBe(tree);
    });

    it('takes the starting tree before the chain: a global file the chain writes leaves no line', () => {
      const env = sealingRepo(
        'node scripts/review-gate.mjs clear && ' +
          "node -e \"require('fs').appendFileSync('eslint.config.ts', 'x')\" && " +
          'node scripts/review-gate.mjs seal',
      );

      const result = runCli(repo, env, ['--full']);

      expect(result.status).toBe(0);
      expect(existsSync(markerFile(repo))).toBe(true);
      expect(result.stdout).toContain(
        'review-gate: this full gate is NOT on record for the push: eslint.config.ts changed while it ran.',
      );
      expect(records()).toEqual([]);
    });

    it('adds no line for a full chain that fails', () => {
      const env = sealingRepo(
        'node scripts/review-gate.mjs clear && node chain.cjs && node scripts/review-gate.mjs seal',
      );

      const result = runCli(repo, { ...env, CHAIN_EXIT: '1' }, ['--full']);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('chain ran in');
      expect(records()).toEqual([]);
    });

    it('adds no line, takes no starting tree and says nothing of either for a passing plan that is not full', () => {
      const { env } = partialChain(repo);
      write(repo, ...SPAWN_CHANGE);

      const result = runCli(repo, env);

      expect(result.status).toBe(0);
      // The sealed line is the last one: not even an empty line follows it.
      expect(result.stdout).toMatch(
        /review-gate: sealed tree [0-9a-f]{40} \(HEAD [0-9a-f]{40}\)\n$/,
      );
      expect(planRecord()).not.toHaveProperty('startTree');
      expect(records()).toEqual([]);
    });

    it('keeps the line to one line, naming the file, when the error it quotes has many', () => {
      const { env } = partialChain(
        repo,
        'node scripts/review-gate.mjs clear && ' +
          "node -e \"require('fs').writeFileSync('vite.config.ts', 'export default [];\\n')\" && " +
          'node scripts/review-gate.mjs seal',
      );
      // Prettier answers a file it cannot parse with a many-line code frame.
      write(repo, 'vite.config.ts', 'export default {;\n');

      const result = runCli(repo, env, ['--full']);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(
        /review-gate: this full gate is NOT on record for the push: vite\.config\.ts: [^\n]+\(1:\d+\)\. Run `npm run review -- --full` again before you push a file that needs one\.\n$/,
      );
      expect(records()).toEqual([]);
    });

    it('still passes and seals when the record cannot be written, and says so on stdout', () => {
      const env = sealingRepo();
      mkdirSync(recordFile());

      const result = runCli(repo, env, ['--full']);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(existsSync(markerFile(repo))).toBe(true);
      expect(result.stdout).toMatch(
        /^review-gate: this full gate is NOT on record for the push: EISDIR: [^\n]+\. Run `npm run review -- --full` again before you push a file that needs one\.$/m,
      );
    });

    it('says the starting tree is unknown, and adds no line, for a seal whose plan record has none', () => {
      recordPlan(repo, FULL_PLAN);

      const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: this full gate is NOT on record for the push: the tree it started from is unknown.',
      );
      expect(records()).toEqual([]);
    });
  });

  describe('the gate-runs ledger and the warm stamp', () => {
    /** The stamp `run` left in `repo`, or null when there is none. */
    const stamp = () => {
      const file = path.join(repo, CACHE_DIR, WARM_STAMP);
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    };

    /** A level repo where a global file changed, so the plan is full. */
    function fullPlanRepo(steps = 'node chain.cjs') {
      writePackage(repo, steps);
      levelWithOrigin(repo);
      write(repo, 'vite.config.ts', 'export {};\n');
    }

    it('writes one line for a gate that passes, with its hold and its times in order', () => {
      // The chain notes when it ran, between the lock and its release.
      write(
        repo,
        'chain.cjs',
        "require('node:fs').writeFileSync('ran.txt', String(Date.now()));\n",
      );
      fullPlanRepo();

      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(ledger(repo)).toEqual([
        {
          v: 1,
          worktree: git(repo, 'rev-parse', '--show-toplevel'),
          queuedAt: ISO,
          holds: [held('main', 'main')],
          end: ISO,
          full: true,
          areas: ['global'],
          // The commit checked out as the line is made. A plan that is no
          // branch gate has no `branch` key.
          head: git(repo, 'rev-parse', 'HEAD'),
          code: 0,
          // A full gate takes the gate lock and never moves.
          moved: null,
          mainHolder: null,
        },
      ]);
      const [{ queuedAt, holds, end }] = ledger(repo);
      const ran = Number(readFileSync(path.join(repo, 'ran.txt'), 'utf8'));
      const times = [
        Date.parse(queuedAt),
        Date.parse(holds[0].lockedAt),
        ran,
        Date.parse(holds[0].releasedAt),
        Date.parse(end),
      ];
      expect(times).toEqual(times.toSorted((a, b) => a - b));
    });

    it('records the plan of the chain it ran, and when it queued and got the lock', async () => {
      writePackage(repo, 'node chain.cjs');
      levelWithOrigin(repo);
      write(repo, 'scripts/x.mjs', 'export {};\n');
      const holder = await startHolder(repo, 'holder-wt');
      const waiter = spawnCollected([CLI, 'run'], repo, {
        npm_config_script_shell: chainShell(),
      });
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );
      // A global file lands while it waits: the chain it runs is the full one.
      write(repo, 'vite.config.ts', 'export {};\n');
      const freedAt = Date.now();
      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      const [run] = ledger(repo);
      expect(run).toMatchObject({ full: true, areas: ['global', 'scripts'] });
      expect(Date.parse(run.queuedAt)).toBeLessThan(freedAt);
      expect(Date.parse(run.holds[0].lockedAt)).toBeGreaterThanOrEqual(freedAt);
    });

    it('records the code of a failing chain', () => {
      writePackage(repo, 'node chain.cjs');

      const result = runCli(repo, { CHAIN_EXIT: '3' });

      expect(result.status).toBe(3);
      expect(ledger(repo)).toEqual([expect.objectContaining({ code: 3 })]);
    });

    it('records no cap, time limits or notes for a chain that could not be started', () => {
      writePackage(repo, 'node chain.cjs');

      const missing = path.join(repo, 'no-such-shell');

      // Both spellings: a vitest worker on Windows sees npm's own one
      // upper-cased, and that copy would shadow the lower-case one.
      const result = runCli(repo, {
        npm_config_script_shell: missing,
        NPM_CONFIG_SCRIPT_SHELL: missing,
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^review-gate run failed: .*ENOENT/m);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('main', 'main', NO_CHAIN)],
          code: 1,
        }),
      ]);
    });

    it.each([0, 3])(
      "keeps the chain's exit code %i and says so when the ledger cannot be written",
      (code) => {
        writePackage(repo, 'node chain.cjs');
        mkdirSync(path.join(repo, '.git', GATE_RUNS_FILE));

        const result = runCli(repo, { CHAIN_EXIT: String(code) });

        expect(result.status).toBe(code);
        expect(result.stdout).toContain('chain ran in');
        expect(result.stderr).toMatch(
          /^review-gate: could not write the gate-runs ledger: \S.*$/m,
        );
        expect(result.stderr).not.toContain('review-gate run failed');
      },
    );

    it('stamps the caches warm after a passing full chain, for the folder it ran in', () => {
      fullPlanRepo('node -e "console.log(\'ran\')"');
      const sub = path.join(repo, 'sub');
      mkdirSync(sub);
      const before = Date.now();

      const result = runCli(sub, {
        npm_package_json: path.join(repo, 'package.json'),
      });

      expect(result.status).toBe(0);
      // At the top of the work tree, naming the folder the chain ran under.
      expect(stamp()).toEqual({ cwd: sub, writtenAt: expect.any(Number) });
      expect(stamp().writtenAt).toBeGreaterThanOrEqual(before);
    });

    it.each([
      ['an app chain that passes', 'src/x.ts', {}, 0, true],
      ['an app chain that fails', 'src/x.ts', { CHAIN_FAILS: '1' }, 1, false],
      ['a scripts chain that passes', 'scripts/x.mjs', {}, 0, false],
    ])('after %s, stamps the caches warm only if it should', (...row) => {
      const [, file, extra, code, stamped] = row;
      const { env } = toolChain(repo);
      write(repo, file, 'export {};\n');

      const result = runCli(repo, { ...env, ...extra });

      expect(result.status).toBe(code);
      expect(ledger(repo)).toEqual([expect.objectContaining({ code })]);
      expect(stamp() !== null).toBe(stamped);
    });

    /** The time-limit and failures files of `repo`'s own worktree. */
    const limitsFile = () => path.join(repo, '.git', TIME_LIMITS_FILE);
    const failuresFile = () => path.join(repo, '.git', FAILURES_FILE);

    /** The holds of the one line `repo`'s ledger has. */
    const holds = () => ledger(repo)[0].holds;

    it.each([
      ['a terminal', {}, ['default']],
      ['a Claude Code shell', { CLAUDECODE: '1' }, ['agent']],
      [
        'a GitHub Actions runner',
        { GITHUB_ACTIONS: 'true' },
        ['default', 'github-actions'],
      ],
    ])(
      "hands its chain Vitest's own pick for %s and the reporter, and puts what it wrote on the hold",
      (_where, extra, own) => {
        const list = path.join(makeTempDir('review-gate-list-'), 'list.json');
        write(repo, 'chain.cjs', APPEND_LIMITS);
        fullPlanRepo();

        const result = runCli(repo, { ...extra, LIST_TO: list });

        expect(result.status).toBe(0);
        const names = JSON.parse(readFileSync(list, 'utf8'));
        expect(names).toEqual([
          ...own,
          [
            expect.stringMatching(/gate-time-limits-reporter\.mjs$/),
            { file: expect.any(String), failuresFile: expect.any(String) },
          ],
        ]);
        const [, options] = names.at(-1);
        expect(path.resolve(options.file)).toBe(path.resolve(limitsFile()));
        expect(path.resolve(options.failuresFile)).toBe(
          path.resolve(failuresFile()),
        );
        expect(holds()).toEqual([
          held('main', 'main', {
            timeLimits: [limitEntry(0)],
            timeLimitCount: 1,
          }),
        ]);
      },
    );

    it("puts the chain's failure notes on the hold, and counts them", () => {
      write(repo, 'chain.cjs', APPEND_LIMITS);
      fullPlanRepo();

      const result = runCli(repo, {
        LIMITS: '0',
        NOTES: JSON.stringify([noteEntry(0)]),
      });

      expect(result.status).toBe(0);
      expect(holds()).toEqual([
        held('main', 'main', { failures: [noteEntry(0)], failureCount: 1 }),
      ]);
    });

    it('keeps 20 of the notes on the hold, and counts them all', () => {
      write(repo, 'chain.cjs', APPEND_LIMITS);
      fullPlanRepo();
      const notes = Array.from({ length: 25 }, (_, n) => noteEntry(n));

      const result = runCli(repo, {
        LIMITS: '0',
        NOTES: JSON.stringify(notes),
      });

      expect(result.status).toBe(0);
      const [{ failures, failureCount }] = holds();
      expect(failures).toEqual(notes.slice(0, 20));
      expect(failureCount).toBe(25);
    });

    it('keeps the notes that are no assertion, then the stall-like ones, then the rest, each in the order seen', () => {
      write(repo, 'chain.cjs', APPEND_LIMITS);
      fullPlanRepo();
      const plain = Array.from({ length: 18 }, (_, n) => noteEntry(n));
      const killed = [18, 19].map((n) => noteEntry(n, { actual: 'null' }));
      const slow = [
        noteEntry(20, { message: 'expected 61000 to be less than 60000' }),
      ];
      const errors = [21, 22, 23, 24].map((n) =>
        noteEntry(n, {
          // An error with no name is no assertion either.
          name: n === 24 ? null : 'TypeError',
          message: 'x is not a function',
          expected: null,
          actual: null,
        }),
      );

      const result = runCli(repo, {
        LIMITS: '0',
        NOTES: JSON.stringify([...plain, ...killed, ...slow, ...errors]),
      });

      expect(result.status).toBe(0);
      const [{ failures, failureCount }] = holds();
      expect(failures).toEqual([
        ...errors,
        ...killed,
        ...slow,
        ...plain.slice(0, 13),
      ]);
      expect(failureCount).toBe(25);
    });

    it('keeps the first 50 entries on the hold, and counts them all', () => {
      write(repo, 'chain.cjs', APPEND_LIMITS);
      fullPlanRepo();

      const result = runCli(repo, { LIMITS: '53' });

      expect(result.status).toBe(0);
      const [{ timeLimits, timeLimitCount }] = holds();
      expect(timeLimits).toHaveLength(50);
      expect(timeLimits.at(-1)).toEqual(limitEntry(49));
      expect(timeLimitCount).toBe(53);
    });

    it("clears an earlier chain's files before the chain starts", () => {
      writePackage(repo, 'node chain.cjs');
      writeFileSync(limitsFile(), `${JSON.stringify(limitEntry(7))}\n`);
      writeFileSync(failuresFile(), `${JSON.stringify(noteEntry(7))}\n`);

      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(holds()).toEqual([held('main', 'main')]);
    });

    it.each([
      ['time limits', 'file', { timeLimits: null, timeLimitCount: null }],
      ['failures', 'failuresFile', { failures: null, failureCount: null }],
    ])(
      'records null for the %s, and keeps the exit code, when their file cannot be read',
      (what, option, nulls) => {
        // The chain leaves a folder where the file goes.
        write(
          repo,
          'chain.cjs',
          [
            'const [, options] = JSON.parse(',
            '  process.env.REVIEW_GATE_VITEST_REPORTERS,',
            ').at(-1);',
            `require('node:fs').mkdirSync(options.${option});`,
            'process.exit(3);',
          ].join('\n'),
        );
        fullPlanRepo();

        const result = runCli(repo);

        expect(result.status).toBe(3);
        expect(result.stderr).toMatch(
          new RegExp(`^review-gate: could not read the ${what}: .*EISDIR`, 'm'),
        );
        expect(holds()).toEqual([held('main', 'main', nulls)]);
      },
    );

    it.each([
      [
        'time limits',
        TIME_LIMITS_FILE,
        {
          timeLimits: null,
          timeLimitCount: null,
          failures: [noteEntry(0)],
          failureCount: 1,
        },
      ],
      [
        'failures',
        FAILURES_FILE,
        {
          timeLimits: [limitEntry(0)],
          timeLimitCount: 1,
          failures: null,
          failureCount: null,
        },
      ],
    ])(
      'records null for the %s, and keeps the chain running, when their file cannot be cleared',
      (what, fileName, chain) => {
        write(repo, 'chain.cjs', APPEND_LIMITS);
        fullPlanRepo();

        const result = run(
          repo,
          process.execPath,
          ['--require', gatePreload(), CLI, 'run'],
          {
            npm_config_script_shell: chainShell(),
            PRELOAD_FAIL_RM: fileName,
            NOTES: JSON.stringify([noteEntry(0)]),
          },
        );

        expect(result.status).toBe(0);
        expect(result.stderr).toMatch(
          new RegExp(`^review-gate: could not clear the ${what}: EBUSY`, 'm'),
        );
        // What the file holds may be an earlier chain's, so none of it is kept.
        expect(holds()).toEqual([held('main', 'main', chain)]);
      },
    );

    it('keeps a passing chain passing, and says so, when the stamp cannot be written', () => {
      // The chain leaves a folder where the stamp goes.
      write(
        repo,
        'chain.cjs',
        `require('node:fs').mkdirSync('${CACHE_DIR}/${WARM_STAMP}', { recursive: true });\n`,
      );
      fullPlanRepo();

      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(
        /^review-gate: could not write the warm stamp: \S.*$/m,
      );
      expect(ledger(repo)).toEqual([expect.objectContaining({ code: 0 })]);
    });
  });

  describe('the small lane', () => {
    /** The small lane's name in the scratch repo. */
    const lanePipe = () => lanePipeName('.git', repo);

    /** A waiting line `run` prints, whole, for the lock named `gate`. */
    const waitingLine = (gate, worktree, pid = '\\d+') =>
      new RegExp(
        `^review-gate: waiting for ${gate} in ${worktree} \\(pid ${pid}, running \\d+ min\\)(?:; place \\d+ of \\d+ in line)?\\n$`,
      );

    it('runs a small plan in the small lane while another gate holds the gate lock, with Vitest on one worker', async () => {
      const { mergeBase, env, hold, letGo, calls } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const holder = await startHolder(repo, 'holder-wt');

      const gateRun = spawnCollected([CLI, 'run'], repo, {
        ...env,
        STANDIN_HOLD: hold,
      });
      await soon(
        gateRun.reaches('stdout', /stand-in vitest is holding/),
        'the chain to reach Vitest',
      );

      // While the chain runs, the lane names this gate and the lane's cap,
      // and the gate lock is still the other gate's.
      expect(await soon(readHolderLine(lanePipe()), "the lane's line")).toEqual(
        {
          pid: gateRun.child.pid,
          worktree: git(repo, 'rev-parse', '--show-toplevel'),
          startedAt: expect.any(Number),
          queue: QUEUE_VERSION,
          holdCapMin: SMALL_HOLD_CAP_MS / 60_000,
          full: false,
        },
      );
      expect(
        await soon(
          readHolderLine(gatePipeName('.git', repo)),
          "the gate lock's line",
        ),
      ).toMatchObject({ pid: holder.child.pid, worktree: 'holder-wt' });
      letGo();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      // It never waited.
      expect(gateRun.out.stderr).toBe('');
      expect(gateRun.out.stdout).toContain(
        `${planLine('guarded', 1, mergeBase, ['vitest'])}\n${laneOf(lanePipe(), 'small').line}\n`,
      );
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
      expect(holder.child.exitCode).toBeNull();
    });

    it("kills a lane chain at the lane's hold cap, and the cap line says what a lane gate should take", async () => {
      const { env, hold } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);

      // The lane's cap (SMALL_HOLD_CAP_MS) is 20 s in the gate, and the
      // stand-in records one time-limit failure and then holds the chain past
      // it. Before that the chain starts a shell, `clear` and the stand-in,
      // which a loaded box can stretch past FAST_CAP_MS.
      const gateRun = spawnCollected(
        ['--require', fastCapPreload(SMALL_HOLD_CAP_MS, 0, 20_000), CLI, 'run'],
        repo,
        { ...env, STANDIN_APPEND: '1', STANDIN_HOLD: hold },
      );
      const { code } = await soon(gateRun.exited, 'the capped run to end');

      expect(code).toBe(1);
      // The cap caught the chain after the stand-in had written its entry.
      expect(gateRun.out.stdout).toContain('stand-in vitest is holding');
      const capLine = gateRun.out.stderr
        .split('\n')
        .find((line) => line.startsWith('review-gate: the chain hit the'));
      expect(capLine).toMatch(
        /^review-gate: the chain hit the 5 min hold cap and is being killed\. /,
      );
      expect(capLine?.endsWith(` ${laneOf(lanePipe(), 'small').capHint}`)).toBe(
        true,
      );
      // A small gate does not move, whatever the kill left.
      expect(gateRun.out.stdout).not.toContain('moving to the main lock');
      // The ledger says the cap was hit. Whether the kill was confirmed
      // depends on where the cap caught the chain (gate-runner.test.mjs holds
      // that still); either way it is not 'none'. What the chain had written
      // before the kill is kept.
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          code: 1,
          holds: [
            held('lane', 'small', {
              cap: expect.stringMatching(/^(?:un)?confirmed$/),
              timeLimits: [limitEntry(0)],
              timeLimitCount: 1,
            }),
          ],
        }),
      ]);
    });

    it('sends a guarded plan that names a spawn test to the gate lock, with the lane free', async () => {
      const { env, calls } = partialChain(repo);
      write(repo, ...SPAWN_CHANGE);
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected([CLI, 'run'], repo, env);
      const line = await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate .*\n/),
        'the waiting line',
      );

      expect(line[0]).toMatch(
        waitingLine('the gate', 'holder-wt', holder.child.pid),
      );
      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      expect(waiter.out.stderr).not.toContain('(small lane)');
      expect(waiter.out.stdout).not.toContain('running in the small lane');
      expect(calls()).toEqual([`|${SPAWN_RUN}`]);
    });

    it('waits for the lane behind another lane gate', async () => {
      const { env, calls } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

      const waiter = spawnCollected([CLI, 'run'], repo, env);
      const line = await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate .*\n/),
        'the waiting line',
      );

      expect(line[0]).toMatch(
        waitingLine(
          'the gate \\(small lane\\)',
          'holder-lane',
          laneHolder.child.pid,
        ),
      );
      expect(calls()).toEqual([]);
      laneHolder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
    });

    /**
     * A gate on SMALL_CHANGE that waits for the lane behind one child while
     * another child holds the gate lock; its plan grows past small
     * (SPAWN_CHANGE) while it waits, and then the lane's holder goes.
     * Resolves once the gate waits for the gate lock, with the gate, the
     * gate lock's holder and what partialChain gave. `nodeArgs` go on the
     * gate's own command line, before the CLI; `whileInLane` runs once the
     * gate waits for the lane, before its plan grows.
     *
     * @param {string[]} [nodeArgs]
     * @param {Record<string, string>} [extraEnv]
     * @param {() => unknown} [whileInLane]
     */
    async function startMove(
      nodeArgs = [],
      extraEnv = {},
      whileInLane = () => {},
    ) {
      const chain = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());
      const mainHolder = await startHolder(repo, 'holder-main');

      const gateRun = spawnCollected([...nodeArgs, CLI, 'run'], repo, {
        ...chain.env,
        ...extraEnv,
      });
      await soon(
        gateRun.reaches(
          'stderr',
          /review-gate: waiting for the gate \(small lane\) in holder-lane/,
        ),
        'the lane waiting line',
      );
      await whileInLane();
      write(repo, ...SPAWN_CHANGE);
      laneHolder.child.kill();
      await soon(
        gateRun.reaches(
          'stderr',
          /review-gate: waiting for the gate in holder-main/,
        ),
        'the gate lock waiting line',
      );
      return { ...chain, gateRun, mainHolder };
    }

    it("records a moved gate's two holds, the lane's and then the gate lock's", async () => {
      const { gateRun, mainHolder } = await startMove([], {
        STANDIN_APPEND: '1',
        NOTES: JSON.stringify([noteEntry(0)]),
      });
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          // No chain ran in the lane. The one under the gate lock ran both
          // Vitest runs, and each added its entries to the same files.
          holds: [
            held('lane', 'small', NO_CHAIN),
            held('main', 'main', {
              timeLimits: [limitEntry(0), limitEntry(0)],
              timeLimitCount: 2,
              failures: [noteEntry(0), noteEntry(0)],
              failureCount: 2,
            }),
          ],
          full: false,
          areas: ['guarded'],
          code: 0,
          moved: {
            reason: 'its plan no longer fits the small lane',
            at: ISO,
          },
          // A gate that queued as small never tried the gate lock.
          mainHolder: null,
        }),
      ]);
      const [{ queuedAt, holds, end }] = ledger(repo);
      // Queued once, at first: the lane's hold ends before the gate lock's
      // starts.
      const times = [
        queuedAt,
        ...holds.flatMap(({ lockedAt, releasedAt }) => [lockedAt, releasedAt]),
        end,
      ];
      expect(times).toEqual(times.toSorted());
    });

    it('keeps its arrival time when it moves: it is ahead of a gate that queued for the gate lock after it first queued', async () => {
      const { gateRun, mainHolder } = await startMove([], {}, async () => {
        const later = spawnLockChild(repo, 'waiter-later');
        await soon(
          later.reaches('stderr', /in holder-main .*; place 1 of 1 in line/),
          'the later gate to be in line',
        );
      });
      const told = await soon(
        gateRun.reaches(
          'stderr',
          /waiting for the gate in holder-main [^\n]*; (place \d+ of \d+) in line/,
        ),
        'the moved gate to be told its place',
      );

      expect(told[1]).toBe('place 1 of 2');
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');
      expect(code).toBe(0);
    });

    it('announces on the gate lock what its new plan is: a lane gate whose plan became full says so', async () => {
      const go = path.join(makeTempDir('review-gate-go-'), 'go');
      const letGo = () => writeFileSync(go, 'go');
      cleanups.push(letGo);
      // A global file lands while it waits for the lane: the plan it moves
      // with is the full one, whose chain the stand-in vitest holds.
      const { gateRun, mainHolder } = await startMove(
        [],
        { STANDIN_HOLD: go },
        () => write(repo, 'vite.config.ts', 'export {};\n'),
      );
      mainHolder.child.kill();
      await soon(
        gateRun.reaches('stdout', /stand-in vitest is holding/),
        'the chain to reach Vitest',
      );

      expect(
        await soon(
          readHolderLine(gatePipeName('.git', repo)),
          "the gate lock's line",
        ),
      ).toMatchObject({ pid: gateRun.child.pid, full: true });
      letGo();
      const { code } = await soon(gateRun.exited, 'the run to end');
      expect(code).toBe(0);
    });

    it('moves a lane gate whose plan grew while it waited to the gate lock, prints one plan line, and leaves the lane free while it waits there', async () => {
      const { mergeBase, calls, gateRun, mainHolder } = await startMove();
      // It gave the lane back before it queued for the gate lock, so another
      // lane gate takes the lane now. Holding the lane while it waited for
      // the gate lock is the deadlock order (spec, Design 3).
      const nextLane = await startHolder(repo, 'holder-lane-next', lanePipe());
      expect(gateRun.child.exitCode).toBeNull();
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      // One plan line, printed under the gate lock, for both files.
      expect(gateRun.out.stdout.split('review-gate: plan ')).toHaveLength(2);
      expect(gateRun.out.stdout).toContain(
        `${planLine('guarded', 2, mergeBase, ['vitest', 'scripts-vitest'])}\n`,
      );
      expect(gateRun.out.stdout).not.toContain('running in the small lane');
      expect(gateRun.out.stdout).toContain(
        'review-gate: moving to the main lock: its plan no longer fits the small lane\n',
      );
      expect(calls()).toEqual([`|${SMALL_RUN}`, `|${SPAWN_RUN}`]);
      expect(nextLane.child.exitCode).toBeNull();
    });

    it('deletes and ignores a request to leave that a small chain wrote', () => {
      const { env } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);

      const result = runCli(repo, {
        ...env,
        STANDIN_APPEND: '1',
        LEAVE: JSON.stringify({ stage: 'vitest', reason: 'made up' }),
      });

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('moving to the main lock');
      expect(existsSync(path.join(repo, '.git', LEAVE_LANE_FILE))).toBe(false);
    });

    it('plans again once it holds the gate lock after the move: a file created while it waits there is in the count', async () => {
      const { mergeBase, calls, gateRun, mainHolder } = await startMove();
      // Another file the same scripts test reads.
      write(repo, 'nightly/src/main.py', 'RUN_AT = "07:15"\n');
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      expect(gateRun.out.stdout.split('review-gate: plan ')).toHaveLength(2);
      expect(gateRun.out.stdout).toContain(
        `${planLine('guarded', 3, mergeBase, ['vitest', 'scripts-vitest'])}\n`,
      );
      expect(calls()).toEqual([`|${SMALL_RUN}`, `|${SPAWN_RUN}`]);
    });

    it('seals without a chain when nothing is left to check once it has moved', async () => {
      const { calls, gateRun, mainHolder } = await startMove();
      rmSync(path.join(repo, SMALL_CHANGE[0]));
      rmSync(path.join(repo, SPAWN_CHANGE[0]));
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(NOTHING_TO_CHECK);
      expect(calls()).toEqual([]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [
            held('lane', 'small', NO_CHAIN),
            held('main', 'main', NO_CHAIN),
          ],
          moved: {
            reason: 'its plan no longer fits the small lane',
            at: ISO,
          },
          code: 0,
        }),
      ]);
    });

    it('gives up on the gate lock after the move at the wait cap, exits 1, and has no lock left to release', async () => {
      // Only the second wait, for the gate lock the other child keeps, is
      // cut to FAST_CAP_MS (fastCapPreload with `skip` 1). The lane's wait
      // keeps its 120 min cap on purpose: it ends when startMove's lane
      // holder goes, and a cut cap could fire first on a busy machine (a
      // waiter that holds back waits HANDOVER_GRACE_MS, as long as the cut
      // cap), giving up on the lane instead.
      const { calls, gateRun, mainHolder } = await startMove([
        '--require',
        fastCapPreload(WAIT_CAP_MS, 1),
      ]);
      const { code } = await soon(gateRun.exited, 'the gate to give up');

      expect(code).toBe(1);
      expect(gateRun.out.stderr).toMatch(
        new RegExp(
          `^review-gate run failed: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate in holder-main \\(pid ${mainHolder.child.pid}, running \\d+ min\\)`,
          'm',
        ),
      );
      // The lane went back before the gate queued for the gate lock, and the
      // gate lock was never taken, so nothing is held when the run ends.
      expect(gateRun.out.stderr).not.toContain('could not release');
      expect(gateRun.out.stdout).not.toContain('review-gate: plan ');
      expect(calls()).toEqual([]);
      expect(mainHolder.child.exitCode).toBeNull();
      // One line, with the lane's hold only: the one hold it had.
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'small', NO_CHAIN)],
          code: 1,
        }),
      ]);
    });

    it('gives up on the lane at the wait cap, exits 1, runs no chain, records no hold, and frees its worktree', async () => {
      const { env, calls } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

      // The wait cap is FAST_CAP_MS (fastCapPreload), and the gate stays
      // up after its run, so only a release in code frees its worktree.
      const linger = lingerPreload(cleanups);
      const waiter = spawnCollected(
        [
          '--require',
          fastCapPreload(),
          '--require',
          linger.preload,
          CLI,
          'run',
        ],
        repo,
        env,
      );
      const failed = await soon(
        waiter.reaches('stderr', /review-gate run failed: .*\n/),
        'the gate to give up',
      );

      expect(failed[0]).toMatch(
        new RegExp(
          `^review-gate run failed: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate \\(small lane\\) in holder-lane \\(pid ${laneHolder.child.pid}, running \\d+ min\\)`,
        ),
      );
      expect(waiter.out.stdout).not.toContain('review-gate: plan ');
      expect(calls()).toEqual([]);
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [],
          full: false,
          areas: ['guarded'],
          code: 1,
        }),
      ]);
      // A second gate in this worktree is not refused, though the first is
      // still up: it runs the same plan in the lane once the lane is free.
      laneHolder.child.kill();
      const next = spawnCollected([CLI, 'run'], repo, env);
      const { code } = await soon(next.exited, 'the second gate to run');

      expect(code).toBe(0);
      expect(next.out.stderr).not.toContain('another gate holds this worktree');
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
      expect(waiter.child.exitCode).toBeNull();
      linger.release();
      const gaveUp = await soon(waiter.exited, 'the first gate to exit');
      expect(gaveUp.code).toBe(1);
    });
  });

  // An app gate takes the gate lock when it is free, and the small lane when a
  // full or branch gate holds it (spec, Designs 1 to 3, 7 and 8).
  describe('an app gate', () => {
    const lanePipe = () => lanePipeName('.git', repo);
    const mainPipe = () => gatePipeName('.git', repo);
    const requestFile = () => path.join(repo, '.git', LEAVE_LANE_FILE);
    /** A request to leave, as gate-select writes one. */
    const REQUEST = {
      stage: 'vitest',
      reason:
        'the selection holds the spawn test scripts/_lib/made-up.test.mjs',
    };
    /** What an app chain's gate-select notes, `record` being the plan record's lane. */
    const LANE_RUN = 'lane record=app coverage=false';
    const MAIN_RUN = 'main record=none coverage=false';
    const APP_LANE_LINE = () => laneOf(lanePipe(), 'app').line;
    const APP_LANE_HINT = () => laneOf(lanePipe(), 'app').capHint;
    const MOVE = 'review-gate: moving to the main lock: ';

    /** An app change in a warm repo, and what appChain gave. */
    function warmApp() {
      const chain = appChain(repo);
      write(repo, ...APP_CHANGE);
      warmCaches(repo);
      return chain;
    }

    /** A gate lock holder that says it is `told`. */
    const holdMain = (told) =>
      startHolder(repo, 'holder-main', undefined, told);

    const start = (env, extra = {}, nodeArgs = []) =>
      spawnCollected([...nodeArgs, CLI, 'run'], repo, { ...env, ...extra });

    /** The waiting line `gateRun` prints for the gate lock. */
    const waitsForMain = (gateRun) =>
      soon(
        gateRun.reaches(
          'stderr',
          /review-gate: waiting for the gate in holder-main/,
        ),
        'the gate lock waiting line',
      );

    /** The waiting line `gateRun` prints for the small lane. */
    const waitsForLane = (gateRun) =>
      soon(
        gateRun.reaches(
          'stderr',
          /review-gate: waiting for the gate \(small lane\) in holder-lane/,
        ),
        'the lane waiting line',
      );

    const holding = (gateRun) =>
      soon(
        gateRun.reaches('stdout', /stand-in gate-select is holding/),
        'the chain to reach gate-select',
      );

    const ends = (gateRun) => soon(gateRun.exited, 'the run to end');

    it('takes the gate lock when it is free, and runs there as a gate always has', async () => {
      const { env, hold, letGo, ran } = warmApp();

      const gateRun = start(env, { ACT_HOLD: hold });
      await holding(gateRun);
      const told = await soon(
        readHolderLine(mainPipe()),
        "the gate lock's line",
      );
      letGo();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(told).toMatchObject({
        pid: gateRun.child.pid,
        holdCapMin: HOLD_CAP_MS / 60_000,
        full: false,
      });
      expect(told).not.toHaveProperty('branch');
      expect(gateRun.out.stderr).toBe('');
      expect(gateRun.out.stdout).not.toContain('small lane');
      expect(ran()).toEqual([MAIN_RUN]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('main', 'main')],
          mainHolder: 'free',
          moved: null,
          code: 0,
        }),
      ]);
    });

    it.each([
      ['a full gate', { full: true }, 'full'],
      ['a gate whose line does not say what its plan is', {}, 'no-full-field'],
      ['a branch gate', { full: false, branch: true }, 'branch'],
    ])(
      'runs in the small lane beside %s that holds the gate lock, on one worker',
      async (_what, told, mainHolder) => {
        const { env, hold, letGo, ran } = warmApp();
        const holder = await holdMain(told);

        const gateRun = start(env, { ACT_HOLD: hold });
        await holding(gateRun);
        const lane = await soon(readHolderLine(lanePipe()), "the lane's line");
        letGo();
        const { code } = await ends(gateRun);

        expect(code).toBe(0);
        // The lane tells its waiters the app gate's cap.
        expect(lane).toMatchObject({
          pid: gateRun.child.pid,
          holdCapMin: APP_LANE_HOLD_CAP_MS / 60_000,
          full: false,
        });
        expect(gateRun.out.stderr).toBe('');
        expect(gateRun.out.stdout).toContain(`${APP_LANE_LINE()}\n`);
        expect(ran()).toEqual([LANE_RUN]);
        expect(holder.child.exitCode).toBeNull();
        expect(ledger(repo)).toEqual([
          expect.objectContaining({
            holds: [held('lane', 'app')],
            mainHolder,
            moved: null,
            code: 0,
          }),
        ]);
      },
    );

    it('runs in the small lane beside a holder that says nothing at all', async () => {
      const { env, ran } = warmApp();
      // A name that is held, by a server that takes connections and is silent.
      const sockets = new Set();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => {});
      });
      await new Promise((resolve) => server.listen(mainPipe(), resolve));
      cleanups.push(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      });

      const gateRun = start(env);
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(`${APP_LANE_LINE()}\n`);
      expect(ran()).toEqual([LANE_RUN]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'app')],
          mainHolder: 'unknown',
        }),
      ]);
    });

    it("waits in the gate lock's line behind a gate that is not full, and never takes the lane", async () => {
      const { env, ran } = warmApp();
      const holder = await holdMain({ full: false });

      const gateRun = start(env);
      await waitsForMain(gateRun);
      expect(ran()).toEqual([]);
      holder.child.kill();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stderr).not.toContain('(small lane)');
      expect(gateRun.out.stdout).not.toContain('small lane');
      expect(ran()).toEqual([MAIN_RUN]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('main', 'main')],
          mainHolder: 'not-full',
        }),
      ]);
    });

    it('waits for the gate lock, not the lane, when its caches are cold', async () => {
      const { env, ran } = appChain(repo);
      write(repo, ...APP_CHANGE);
      const holder = await holdMain({ full: true });

      const gateRun = start(env);
      await waitsForMain(gateRun);
      holder.child.kill();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stderr).not.toContain('(small lane)');
      expect(ran()).toEqual([MAIN_RUN]);
      // A gate that could not use the lane never tried the gate lock, and its
      // line says that its caches are why.
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('main', 'main')],
          mainHolder: 'cold',
        }),
      ]);
    });

    it('moves to the gate lock once when gate-select asks, keeping its arrival time: it is ahead of a gate that queued there later', async () => {
      const { env, hold, letGo, ran } = warmApp();
      const holder = await holdMain({ full: true });

      const gateRun = start(env, {
        ACT_HOLD: hold,
        ACT_LANE_REQUEST: JSON.stringify(REQUEST),
      });
      await holding(gateRun);
      const later = spawnLockChild(repo, 'waiter-later');
      await soon(
        later.reaches('stderr', /in holder-main .*; place 1 of 1 in line/),
        'the later gate to be in line',
      );
      letGo();
      const told = await soon(
        gateRun.reaches(
          'stderr',
          /waiting for the gate in holder-main [^\n]*; (place \d+ of \d+) in line/,
        ),
        'the moved gate to be told its place',
      );
      // Printed before it queued: it is here while the gate still waits.
      await soon(
        gateRun.reaches(
          'stdout',
          /^review-gate: moving to the main lock: .*\n/m,
        ),
        'the move line',
      );
      expect(told[1]).toBe('place 1 of 2');
      holder.child.kill();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(`\n${MOVE}${REQUEST.reason}\n`);
      expect(gateRun.out.stdout.split(MOVE)).toHaveLength(2);
      // The plan line again under the gate lock, with no lane line.
      expect(gateRun.out.stdout.split('review-gate: plan ')).toHaveLength(3);
      expect(gateRun.out.stdout.split(APP_LANE_LINE())).toHaveLength(2);
      expect(ran()).toEqual([LANE_RUN, MAIN_RUN]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'app'), held('main', 'main')],
          moved: { reason: REQUEST.reason, at: ISO },
          mainHolder: 'full',
          code: 0,
        }),
      ]);
      // A request the gate has read is not left for the next gate.
      expect(existsSync(requestFile())).toBe(false);
    });

    it.each([
      ['is not JSON', 'not json'],
      ['is a torn write', '{"stage":"vitest"'],
      ['lacks a reason', '{"stage":"vitest"}'],
    ])(
      'moves to the gate lock for a request to leave that %s',
      async (_what, request) => {
        const { env, ran } = warmApp();
        const holder = await holdMain({ full: true });

        const gateRun = start(env, { ACT_LANE_REQUEST: request });
        await waitsForMain(gateRun);
        holder.child.kill();
        const { code } = await ends(gateRun);

        expect(code).toBe(0);
        const reason =
          'gate-select asked to leave (its request was unreadable)';
        expect(gateRun.out.stdout).toContain(`${MOVE}${reason}\n`);
        expect(ran()).toEqual([LANE_RUN, MAIN_RUN]);
        expect(ledger(repo)).toEqual([
          expect.objectContaining({ moved: { reason, at: ISO }, code: 0 }),
        ]);
      },
    );

    it('moves to the gate lock when its hold cap stops it and the kill is confirmed', async () => {
      const { env, ran } = warmApp();
      const holder = await holdMain({ full: true });

      // The app gate's cap is 12 s here, and the stand-in holds the lane
      // chain past it. The run under the gate lock is not held.
      const gateRun = start(env, { ACT_LANE_HANG: '1' }, [
        '--require',
        fastCapPreload(APP_LANE_HOLD_CAP_MS, 0, 12_000),
      ]);
      await waitsForMain(gateRun);
      holder.child.kill();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      const capLine = gateRun.out.stderr
        .split('\n')
        .find((line) => line.startsWith('review-gate: the chain hit the'));
      expect(capLine).toMatch(
        /^review-gate: the chain hit the 8 min hold cap and is being killed\. /,
      );
      expect(capLine?.endsWith(` ${APP_LANE_HINT()}`)).toBe(true);
      const reason = 'the app gate hit the 8 min hold cap in the small lane';
      expect(gateRun.out.stdout).toContain(`${MOVE}${reason}\n`);
      expect(gateRun.out.stderr).not.toContain('the old chain may still be');
      expect(ran()).toEqual([LANE_RUN, MAIN_RUN]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [
            held('lane', 'app', { cap: 'confirmed' }),
            held('main', 'main'),
          ],
          full: false,
          areas: ['app'],
          moved: { reason, at: ISO },
          mainHolder: 'full',
          code: 0,
        }),
      ]);
      // The record the run under the gate lock was made from names no lane.
      expect(
        JSON.parse(readFileSync(planFile(repo), 'utf8')),
      ).not.toHaveProperty('lane');
    });

    it('exits 1 without moving when the kill cannot be confirmed, even with a request to leave', async () => {
      const { env, ran } = warmApp();
      const holder = await holdMain({ full: true });
      const spawned = makeTempDir('review-gate-spawned-');
      const stop = () => writeFileSync(path.join(spawned, 'stop'), 'stop');
      cleanups.push(stop);
      // The stand-in starts its many processes 2 s before the cap is due.
      const capMs = 12_000;

      const gateRun = start(
        env,
        { ACT_LANE_SPAWN: spawned, ACT_SPAWN_AFTER: String(capMs - 2_000) },
        ['--require', fastCapPreload(APP_LANE_HOLD_CAP_MS, 0, capMs)],
      );
      const { code } = await ends(gateRun);
      stop();
      const beats = path.join(spawned, 'beats');
      await soon(allQuiet(beats), 'every process the chain started to stop');
      const pids = readFileSync(path.join(spawned, 'pids'), 'utf8')
        .trim()
        .split('\n');

      expect(code).toBe(1);
      // One at once, and then the ones it was starting as the cap fired.
      expect(pids.length).toBeGreaterThan(1);
      // They did run: the quiet above is theirs.
      expect(statSync(beats).size).toBeGreaterThan(0);
      const lines = gateRun.out.stderr.split('\n');
      const capAt = lines.findIndex((line) =>
        line.startsWith('review-gate: the chain hit the 8 min hold cap'),
      );
      const oldChainAt = lines.indexOf(
        'review-gate: the old chain may still be running, so this gate will not start another in this worktree.',
      );
      expect(capAt).toBeGreaterThanOrEqual(0);
      expect(oldChainAt).toBeGreaterThan(capAt);
      expect(gateRun.out.stdout).not.toContain('moving to the main lock');
      expect(gateRun.out.stderr).not.toContain('waiting for the gate');
      expect(ran()).toEqual([LANE_RUN]);
      expect(holder.child.exitCode).toBeNull();
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'app', { cap: 'unconfirmed' })],
          moved: null,
          mainHolder: 'full',
          code: 1,
        }),
      ]);
    });

    it('deletes a stale request before the lane chain, so it does not move the gate', async () => {
      const { env, ran } = warmApp();
      await holdMain({ full: true });
      writeFileSync(requestFile(), JSON.stringify(REQUEST));

      const gateRun = start(env);
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stdout).not.toContain('moving to the main lock');
      expect(existsSync(requestFile())).toBe(false);
      expect(ran()).toEqual([LANE_RUN]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({ moved: null, code: 0 }),
      ]);
    });

    it('deletes and ignores a request to leave that a chain under the gate lock wrote', () => {
      const { env, ran } = warmApp();

      const result = runCli(repo, {
        ...env,
        ACT_MAIN_REQUEST: JSON.stringify(REQUEST),
      });

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('moving to the main lock');
      expect(ran()).toEqual([MAIN_RUN]);
      expect(existsSync(requestFile())).toBe(false);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({ moved: null, code: 0 }),
      ]);
    });

    // A chain that passed asked nothing, so a request that outlived the failed
    // clear is an old one: gate-select exits 1 after it writes one.
    it('says so, keeps the exit code and does not move for a stale request, when the request to leave cannot be cleared', async () => {
      const { env, ran } = warmApp();
      await holdMain({ full: true });
      writeFileSync(requestFile(), JSON.stringify(REQUEST));

      const gateRun = start(env, { PRELOAD_FAIL_RM: LEAVE_LANE_FILE }, [
        '--require',
        gatePreload(),
      ]);
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stderr).toMatch(
        /^review-gate: could not clear the leave request: EBUSY/m,
      );
      // The stale request outlived the clear, so the gate had it to read.
      expect(existsSync(requestFile())).toBe(true);
      expect(gateRun.out.stdout).not.toContain('moving to the main lock');
      expect(ran()).toEqual([LANE_RUN]);
      // The chain's seal is still there: no second chain cleared it.
      expect(existsSync(markerFile(repo))).toBe(true);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'app')],
          moved: null,
          code: 0,
        }),
      ]);
    });

    it('runs as app in the lane when its plan grew from small to app while it waited there', async () => {
      const { env, ran } = appChain(repo);
      write(repo, ...SMALL_CHANGE);
      warmCaches(repo);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

      const gateRun = start(env);
      await waitsForLane(gateRun);
      write(repo, ...APP_CHANGE);
      laneHolder.child.kill();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(`${APP_LANE_LINE()}\n`);
      expect(gateRun.out.stderr).not.toContain('waiting for the gate in');
      expect(ran()).toEqual([LANE_RUN]);
      // It never tried the gate lock, and is not one that could have moved.
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'app')],
          mainHolder: null,
          moved: null,
        }),
      ]);
    });

    it('runs as small in the lane when its plan shrank from app to small while it waited there', async () => {
      const { env, calls } = warmApp();
      await holdMain({ full: true });
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

      const gateRun = start(env);
      await waitsForLane(gateRun);
      rmSync(path.join(repo, APP_CHANGE[0]));
      write(repo, ...SMALL_CHANGE);
      laneHolder.child.kill();
      const { code } = await ends(gateRun);

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(
        `${laneOf(lanePipe(), 'small').line}\n`,
      );
      expect(gateRun.out.stderr).not.toContain('waiting for the gate in');
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          holds: [held('lane', 'small')],
          mainHolder: 'full',
          moved: null,
          code: 0,
        }),
      ]);
    });

    it.each([
      [
        'its caches went cold while it waited',
        () => rmSync(path.join(repo, CACHE_DIR, WARM_STAMP)),
        'its caches are cold',
      ],
      [
        'its plan grew past what the lane takes',
        () => write(repo, 'scripts/made-up.mjs', 'export {};\n'),
        'its plan no longer fits the small lane',
      ],
    ])(
      'moves to the gate lock, running no lane chain, when %s',
      async (_what, change, reason) => {
        const { env, ran } = warmApp();
        const holder = await holdMain({ full: true });
        const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

        const gateRun = start(env);
        await waitsForLane(gateRun);
        change();
        laneHolder.child.kill();
        await waitsForMain(gateRun);
        // The lane went back before the gate queued for the gate lock.
        const next = await startHolder(repo, 'holder-next', lanePipe());
        holder.child.kill();
        const { code } = await ends(gateRun);

        expect(code).toBe(0);
        expect(next.child.exitCode).toBeNull();
        expect(gateRun.out.stdout).toContain(`${MOVE}${reason}\n`);
        expect(ran()).toEqual([MAIN_RUN]);
        expect(ledger(repo)).toEqual([
          expect.objectContaining({
            holds: [held('lane', 'app', NO_CHAIN), held('main', 'main')],
            moved: { reason, at: ISO },
            mainHolder: 'full',
            code: 0,
          }),
        ]);
      },
    );
  });

  describe('a branch gate', () => {
    /** A changed `global` file, which no rule row names. */
    const GLOBAL_CHANGE = ['.gitattributes', '# made up\n'];
    /** What a branch gate says before it queues, and last. */
    const HINT =
      /^review-gate: this is a branch gate, not the full one\. .*stop it and run `npm run review -- --full` instead\.$/m;
    const REMINDER =
      /^review-gate: before the push, run `npm run review -- --full`, which \.gitattributes needs\. After a dependency or config change, /;
    /** The plan line of a branch gate over `count` files of the `label` areas. */
    const branchLine = (label, count, mergeBase) =>
      planLine(label, count, mergeBase, ['vitest', 'scripts-vitest']);

    /** The lines of the record of full gates; none before the first. */
    const records = () => {
      const file = path.join(repo, '.git', 'gate-full-seals.jsonl');
      return existsSync(file)
        ? readFileSync(file, 'utf8').trimEnd().split('\n')
        : [];
    };

    /** The warm stamp `run` left in `repo`, or null. */
    const warmStamp = () => {
      const file = path.join(repo, CACHE_DIR, WARM_STAMP);
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    };

    const sealedPlan = () =>
      JSON.parse(readFileSync(markerFile(repo), 'utf8')).plan;

    /** What a branch gate says last when a recorded full gate covers it. */
    const COVERED =
      "review-gate: a recorded full gate already covers this branch's gate and config files as they are now, so the push needs no other unless one of them changes.";

    /**
     * branchChain after a full gate passed over GLOBAL_CHANGE, which is then
     * committed: the record now covers the branch.
     */
    function gatedBranch() {
      const chain = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);
      git(repo, 'add', '--', '.gitattributes');
      expect(runCli(repo, chain.env, ['--full']).status).toBe(0);
      expect(claudeCommit(repo).status).toBe(0);
      expect(records()).toHaveLength(1);
      return chain;
    }

    /**
     * The full-gate push check over a push of HEAD to the remote's main: its
     * exit code. It is what the line a branch gate prints has to agree with.
     */
    function pushCheck() {
      const tip = git(repo, 'rev-parse', 'HEAD');
      const remote = git(repo, 'rev-parse', 'refs/remotes/origin/main');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        return fullGatePush({
          pushText: `refs/heads/topic ${tip} refs/heads/main ${remote}\n`,
          env: cleanEnv({
            GIT_DIR: path.join(repo, '.git'),
            GIT_WORK_TREE: repo,
          }),
        });
      } finally {
        errors.mockRestore();
      }
    }

    it('gives no hint, and says the push needs no other full gate, while a recorded one covers its gate files', () => {
      const { env } = gatedBranch();
      write(repo, 'api/made-up.ts', 'export const made = 1;\n');
      git(repo, 'add', '--', 'api/made-up.ts');

      const result = runCli(repo, env);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const lines = result.stdout.trimEnd().split('\n');
      expect(lines[0]).toMatch(/^review-gate: plan branch\+global\+app /);
      expect(result.stdout).not.toContain('stop it and run');
      expect(lines.at(-1)).toBe(COVERED);
      expect(claudeCommit(repo).status).toBe(0);
      expect(pushCheck()).toBe(0);
    });

    it('asks for the full gate again once a gate file is edited after the recorded one', () => {
      const { env } = gatedBranch();
      // Not committed while the gate runs: the hint reads the working tree and
      // the reminder the sealed one, and HEAD, which the record covers, is
      // neither.
      write(repo, '.gitattributes', '# made up, again\n');

      const result = runCli(repo, env);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const lines = result.stdout.trimEnd().split('\n');
      expect(lines[0]).toMatch(HINT);
      expect(lines.at(-1)).toMatch(REMINDER);
      git(repo, 'add', '--', '.gitattributes');
      expect(claudeCommit(repo).status).toBe(0);
      expect(pushCheck()).toBe(1);
    });

    it.each([
      [
        'the record cannot be read',
        () => {
          const file = path.join(repo, '.git', 'gate-full-seals.jsonl');
          rmSync(file);
          mkdirSync(file);
        },
        {},
      ],
      [
        'git cannot compare with the record',
        () => {},
        { PRELOAD_FAIL_GIT: '["--no-replace-objects","diff"]' },
      ],
    ])(
      'asks for the full gate, and keeps the exit code, when %s',
      (_why, breakIt, extraEnv) => {
        const { env } = gatedBranch();
        breakIt();

        const result = run(
          repo,
          process.execPath,
          ['--require', gitPreload(), CLI, 'run'],
          { ...env, ...extraEnv },
        );

        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        const lines = result.stdout.trimEnd().split('\n');
        expect(lines[0]).toMatch(HINT);
        expect(lines.at(-1)).toMatch(REMINDER);
      },
    );

    it.each([
      ['a branch plan', GLOBAL_CHANGE, true],
      ['an app plan', ['api/made-up.ts', 'export const made = 1;\n'], false],
    ])(
      'looks up the record of full gates only for a branch plan: %s',
      (_what, change, looksUp) => {
        const { env, bin } = branchChain(repo);
        write(repo, ...change);
        const trace = path.join(bin, 'git-calls.txt');

        const result = run(
          repo,
          process.execPath,
          ['--require', gitPreload(), CLI, 'run'],
          { ...env, PRELOAD_TRACE_GIT: trace },
        );

        expect(result.status).toBe(0);
        const calls = readFileSync(trace, 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line));
        // The snapshot of the working tree it would compare the record with.
        expect(calls.some((args) => args[0] === 'add')).toBe(looksUp);
      },
    );

    it('runs the whole app chain for a global file, and says after it that the full gate is still to come', () => {
      const { mergeBase, env, ran } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);
      git(repo, 'add', '--', '.gitattributes');
      const head = git(repo, 'rev-parse', 'HEAD');

      const result = runCli(repo, env);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const lines = result.stdout.trimEnd().split('\n');
      expect(lines[0]).toMatch(HINT);
      expect(lines[1]).toBe(branchLine('branch+global', 1, mergeBase));
      expect(lines.at(-1)).toMatch(REMINDER);
      // Every check of the app chain ran, then the seal.
      expect(ran()).toEqual(BRANCH_CHECKS);
      expect(result.stdout).toContain('review-gate: stage scripts-vitest');
      expect(sealedPlan()).toStrictEqual({
        full: false,
        branch: true,
        areas: ['global'],
      });
      // The chain type-checks src and api, so the caches are warm.
      expect(warmStamp()).toEqual({ cwd: repo, writtenAt: expect.any(Number) });
      expect(ledger(repo)).toEqual([
        expect.objectContaining({
          full: false,
          branch: true,
          areas: ['global'],
          head,
          code: 0,
        }),
      ]);
      // Only a full gate goes on the record the push is checked against.
      expect(records()).toEqual([]);

      const committed = claudeCommit(repo);

      expect(committed.stderr).toBe('');
      expect(committed.status).toBe(0);
    });

    it('says it is a branch gate before it queues, so that it can be stopped before the wait', async () => {
      const { env } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected([CLI, 'run'], repo, env);
      await soon(waiter.reaches('stdout', HINT), 'the hint');
      // It waits for the gate lock, never for the small lane, and the plan
      // line comes only once it holds the lock.
      await soon(
        waiter.reaches(
          'stderr',
          /review-gate: waiting for the gate in holder-wt/,
        ),
        'the waiting line',
      );
      expect(waiter.out.stdout).not.toContain('review-gate: plan ');

      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');
      expect(code).toBe(0);
    });

    it('announces itself as a branch gate, not a full one, while its chain runs', async () => {
      const { env, hold, letGo } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);

      const gateRun = spawnCollected([CLI, 'run'], repo, {
        ...env,
        STANDIN_HOLD: hold,
      });
      await soon(
        gateRun.reaches('stdout', /stand-in vite is holding/),
        'the chain to reach vite',
      );

      expect(
        await soon(
          readHolderLine(gatePipeName('.git', repo)),
          "the gate lock's line",
        ),
      ).toMatchObject({ pid: gateRun.child.pid, full: false, branch: true });
      letGo();
      expect((await soon(gateRun.exited, 'the run to end')).code).toBe(0);
    });

    it('announces the branch gate on the gate lock when a lane gate whose plan grew moves there', async () => {
      const { env, hold, letGo } = branchChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(
        repo,
        'holder-lane',
        lanePipeName('.git', repo),
      );
      const mainHolder = await startHolder(repo, 'holder-main');
      const gateRun = spawnCollected([CLI, 'run'], repo, {
        ...env,
        STANDIN_HOLD: hold,
      });
      await soon(
        gateRun.reaches('stderr', /waiting for the gate \(small lane\)/),
        'the lane waiting line',
      );
      // A global file lands while it waits for the lane.
      write(repo, ...GLOBAL_CHANGE);
      laneHolder.child.kill();
      await soon(
        gateRun.reaches('stderr', /waiting for the gate in holder-main/),
        'the gate lock waiting line',
      );
      mainHolder.child.kill();
      await soon(
        gateRun.reaches('stdout', /stand-in vite is holding/),
        'the chain to reach vite',
      );

      expect(
        await soon(
          readHolderLine(gatePipeName('.git', repo)),
          "the gate lock's line",
        ),
      ).toMatchObject({ pid: gateRun.child.pid, full: false, branch: true });
      letGo();
      expect((await soon(gateRun.exited, 'the run to end')).code).toBe(0);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({ full: false, branch: true }),
      ]);
    });

    it('runs the chain for a lone path in no area, and does not seal it as nothing to check', () => {
      const { mergeBase, env, ran } = branchChain(repo);
      write(repo, 'notes.txt', 'made up\n');

      const result = runCli(repo, env);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `${branchLine('branch', 1, mergeBase)}\n`,
      );
      expect(result.stdout).not.toContain(NOTHING_TO_CHECK);
      expect(ran()).toEqual(BRANCH_CHECKS);
      expect(sealedPlan()).toStrictEqual({
        full: false,
        branch: true,
        areas: [],
      });
    });

    it('gives no reminder, and no stamp, when the chain fails', () => {
      const { env } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);

      const result = runCli(repo, { ...env, CHAIN_FAILS: '1' });

      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(HINT);
      expect(result.stdout).not.toContain('before the push');
      expect(existsSync(markerFile(repo))).toBe(false);
      expect(warmStamp()).toBeNull();
    });

    it('refuses its own seal when a path in no area appears while it runs, with no area on record', () => {
      const { env } = branchChain(repo);
      write(repo, 'notes.txt', 'made up\n');

      const result = runCli(repo, { ...env, STUB_ADD: 'LICENSE' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'review-gate seal failed: files changed during the run: LICENSE',
      );
      expect(result.stdout).not.toContain('before the push');
      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it.each([
      ['on main', ['switch', '-q', 'main']],
      ['on a detached HEAD', ['switch', '-q', '--detach']],
    ])(
      'its seal does not let the commit of the file go through %s',
      (_where, args) => {
        const { env } = branchChain(repo);
        write(repo, ...GLOBAL_CHANGE);
        git(repo, 'add', '--', '.gitattributes');
        expect(runCli(repo, env).status).toBe(0);

        git(repo, ...args);
        const result = claudeCommit(repo);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'review-gate: commit blocked. .gitattributes is in the `global` area, so only a full review checks it',
        );
        expect(headSubject(repo)).not.toBe('claude');
      },
    );

    it.each([
      ['on main', ['switch', '-q', 'main']],
      ['on a detached HEAD', ['switch', '-q', '--detach']],
    ])(
      'is not made %s: the plan is full, with no hint and no reminder',
      (_where, args) => {
        const { mergeBase, env } = branchChain(repo);
        git(repo, ...args);
        write(repo, ...GLOBAL_CHANGE);

        const result = runCli(repo, env);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`${planLine('full', 1, mergeBase)}\n`);
        expect(result.stdout).not.toMatch(/branch gate|before the push/);
        expect(sealedPlan()).toStrictEqual({ full: true, areas: ['global'] });
        expect(ledger(repo)[0]).not.toHaveProperty('branch');
      },
    );

    it('gives a branch plan while a rebase of topic is stopped on a conflict, and the hook takes the commit', () => {
      const { env } = branchChain(repo);
      // topic and main each add .gitattributes in their own way.
      const commitAttributes = (text) => {
        write(repo, '.gitattributes', text);
        git(repo, 'add', '--', '.gitattributes');
        git(repo, 'commit', '-q', '-m', `attributes: ${text.trim()}`);
      };
      commitAttributes('# mine\n');
      git(repo, 'switch', '-q', 'main');
      commitAttributes('# theirs\n');
      git(repo, 'switch', '-q', 'topic');
      expect(run(repo, 'git', ['rebase', 'main']).status).not.toBe(0);
      expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
      write(repo, '.gitattributes', '# both\n');
      git(repo, 'add', '--', '.gitattributes');

      const result = runCli(repo, env);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan branch+global [vitest+scripts-vitest], ',
      );
      const committed = claudeCommit(repo);
      expect(committed.stderr).toBe('');
      expect(committed.status).toBe(0);
    });

    it('is not made for --full: a full plan, no hint, no reminder, and a line on record', () => {
      const { env } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);

      const result = runCli(repo, env, ['--full']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything',
      );
      expect(result.stdout).not.toMatch(/branch gate|before the push/);
      expect(records()).toHaveLength(1);
      expect(ledger(repo)[0]).not.toHaveProperty('branch');
    });

    it.each([
      ['starts without .cache/ for a changed package.json', 'no'],
      ['keeps .cache/ for a changed .gitattributes', 'yes'],
    ])('%s', (_label, cached) => {
      const { env } = branchChain(repo);
      write(repo, '.cache/eslint/entry', 'from an earlier gate\n');
      if (cached === 'no') {
        write(
          repo,
          'package.json',
          JSON.stringify({
            name: 'scratch-changed',
            scripts: { 'review:steps': BRANCH_STEPS },
          }),
        );
      } else {
        write(repo, ...GLOBAL_CHANGE);
      }

      const result = runCli(repo, env);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('review-gate: plan branch+global ');
      expect(result.stdout).toContain(`cache:${cached}`);
    });

    it('writes head as null, and keeps the exit code, when git cannot read HEAD for the ledger', () => {
      const { env } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);

      const result = run(
        repo,
        process.execPath,
        ['--require', gitPreload(), CLI, 'run'],
        { ...env, PRELOAD_FAIL_GIT: '["rev-parse","--verify","HEAD"]' },
      );

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(ledger(repo)).toEqual([
        expect.objectContaining({ head: null, code: 0 }),
      ]);
    });

    it('plans full when git cannot say which branch HEAD is on', () => {
      const { mergeBase, env } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);

      const result = run(
        repo,
        process.execPath,
        ['--require', gitPreload(), CLI, 'run'],
        { ...env, PRELOAD_FAIL_GIT: '["symbolic-ref"]' },
      );

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`${planLine('full', 1, mergeBase)}\n`);
      expect(result.stdout).not.toContain('branch gate');
    });

    it('fails, running no chain, for an error in that look that is not git failing', () => {
      const { env, ran } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);

      const result = run(
        repo,
        process.execPath,
        ['--require', gitPreload(), CLI, 'run'],
        {
          ...env,
          PRELOAD_FAIL_GIT: '["symbolic-ref"]',
          PRELOAD_THROW_GIT: '1',
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('review-gate run failed: made-up crash');
      expect(ran()).toEqual([]);
    });

    it('blocks a commit when git cannot say which branch HEAD is on', () => {
      const { env } = branchChain(repo);
      write(repo, ...GLOBAL_CHANGE);
      git(repo, 'add', '--', '.gitattributes');
      expect(runCli(repo, env).status).toBe(0);

      const result = run(
        repo,
        process.execPath,
        ['--require', gitPreload(), CLI, 'check'],
        { PRELOAD_FAIL_GIT: '["symbolic-ref"]' },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'review-gate: commit blocked, the check failed: git symbolic-ref --quiet HEAD: fatal: made up',
      );
    });
  });
});

describe('fastCapPreload', () => {
  /**
   * The delays a child's setTimeout calls reach the real one with, under
   * `preload`, for calls of 1 s, WAIT_CAP_MS, SMALL_HOLD_CAP_MS and
   * WAIT_CAP_MS, in that order. The 1 s call comes first so that a preload
   * which counted every timer, not just the ones of the cap's length, would
   * skip a different WAIT_CAP_MS call and show in the `skip` row. A recorder
   * loaded first stands in for the real setTimeout, so the preload wraps it.
   */
  function delaysUnder(preload) {
    const dir = makeTempDir('review-gate-delays-');
    write(
      dir,
      'record.cjs',
      [
        'const realSetTimeout = globalThis.setTimeout;',
        'globalThis.delays = [];',
        'globalThis.setTimeout = (fn, ms, ...rest) => {',
        '  globalThis.delays.push(ms);',
        '  return realSetTimeout(fn, ms, ...rest);',
        '};',
      ].join('\n'),
    );
    const script = [
      'globalThis.delays.length = 0;',
      `for (const ms of [1000, ${WAIT_CAP_MS}, ${SMALL_HOLD_CAP_MS}, ${WAIT_CAP_MS}])`,
      '  clearTimeout(setTimeout(() => {}, ms));',
      'console.log(JSON.stringify(globalThis.delays));',
    ].join('\n');
    const child = spawnSync(
      process.execPath,
      [
        '--require',
        path.join(dir, 'record.cjs'),
        '--require',
        preload,
        '-e',
        script,
      ],
      { encoding: 'utf8' },
    );
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout);
  }

  it.each([
    [
      'cuts every wait cap timer, given no cap',
      [],
      [1000, FAST_CAP_MS, SMALL_HOLD_CAP_MS, FAST_CAP_MS],
    ],
    [
      'cuts only the cap it is given',
      [SMALL_HOLD_CAP_MS],
      [1000, WAIT_CAP_MS, FAST_CAP_MS, WAIT_CAP_MS],
    ],
    [
      'leaves the first `skip` timers of that cap alone, and cuts the rest',
      [WAIT_CAP_MS, 1],
      [1000, WAIT_CAP_MS, SMALL_HOLD_CAP_MS, FAST_CAP_MS],
    ],
    [
      'cuts the cap to the delay it is given',
      [SMALL_HOLD_CAP_MS, 0, 20_000],
      [1000, WAIT_CAP_MS, 20_000, WAIT_CAP_MS],
    ],
  ])('%s', (_what, args, delays) => {
    expect(delaysUnder(fastCapPreload(...args))).toEqual(delays);
  });
});
