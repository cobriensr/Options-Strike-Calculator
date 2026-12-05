// @vitest-environment node

/**
 * Commit-gate tests, second half: the hook's partial-commit and rename
 * cases, per-worktree markers, and the review-gate CLI. review-gate.test.mjs
 * has the first half and the overview; the two are split so vitest runs
 * them on separate workers. Shared helpers are in review-gate.fixtures.mjs.
 * Spec: docs/superpowers/specs/commit-gate-2026-10-28.md.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holderArgv } from './gate-lock.fixtures.mjs';
import { WAIT_CAP_MS, gatePipeName } from './gate-lock.mjs';
import { NOTHING_TO_CHECK } from './gate-plan.mjs';
import {
  CLI,
  DRIFTED,
  FULL_PLAN,
  MARKER,
  NO_MARKER,
  SEAL_REFUSED,
  claudeCommit,
  gate,
  gateEnv,
  git,
  headSubject,
  initRepo,
  markerFile,
  recordPlan,
  review,
  run,
  write,
} from './review-gate.fixtures.mjs';
import { PLAN_FILE } from './review-gate.mjs';
import {
  adminDir,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { CHILD_TIMEOUT } from './spawn-timeout.fixtures.mjs';

setupScratchGit();

// The same describe name and repo setup as in review-gate.test.mjs, so these
// tests keep their `pre-commit hook > …` path.
describe('pre-commit hook', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-'));
  });

  describe('a partial commit (`git commit -- <path>`)', () => {
    // a.txt is staged and sealed as reviewed, then edited again on disk.
    beforeEach(() => {
      write(repo, 'a.txt', 'a reviewed and staged\n');
      git(repo, 'add', '--', 'a.txt');
      review(repo);
      write(repo, 'a.txt', 'edited after the review, never staged\n');
    });

    it('checks the next-index git builds from the working tree, and blocks', () => {
      const result = claudeCommit(repo, '--', 'a.txt');

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  a.txt\n`);
      expect(headSubject(repo)).toBe('base');
    });

    it('while a plain commit of the staged, reviewed content is allowed', () => {
      const result = claudeCommit(repo);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(git(repo, 'show', 'HEAD:a.txt')).toBe('a reviewed and staged');
    });
  });

  // One test per diff: each fails if `--no-renames` is dropped from that
  // diff alone, because rename detection would hide the deleted path there.
  describe('--no-renames', () => {
    it('in stagedPaths: a reviewed copy staged with an unreviewed deletion blocks', () => {
      // With rename detection, staged would be [z.txt] and drifted [a.txt]:
      // no overlap, and the unreviewed deletion of a.txt would commit.
      write(repo, 'z.txt', readFileSync(path.join(repo, 'a.txt'), 'utf8'));
      review(repo);
      git(repo, 'rm', '-q', '--', 'a.txt');
      git(repo, 'add', '--', 'z.txt');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  a.txt\n`);
      expect(result.stderr).not.toContain('  z.txt');
      expect(headSubject(repo)).toBe('base');
    });

    it('in driftedPaths: an unreviewed deletion that reads as a rename from the sealed tree blocks', () => {
      // HEAD has identical x.txt and y.txt. Review saw y.txt deleted; the
      // commit deletes x.txt instead. Sealed tree [x] vs index [y] is a
      // rename x -> y, so with rename detection drifted would be [y.txt],
      // staged is [x.txt], and the unreviewed deletion would commit.
      write(repo, 'x.txt', 'same content\n');
      write(repo, 'y.txt', 'same content\n');
      git(repo, 'add', '--', 'x.txt', 'y.txt');
      git(repo, 'commit', '-q', '-m', 'twins');
      rmSync(path.join(repo, 'y.txt'));
      review(repo);
      git(repo, 'checkout', '--', 'y.txt');
      git(repo, 'rm', '-q', '--', 'x.txt');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  x.txt\n`);
      expect(result.stderr).not.toContain('  y.txt');
      expect(headSubject(repo)).toBe('twins');
    });
  });
});

describe('linked worktrees', () => {
  let repo = '';
  let linked = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-wt-'));
    linked = path.join(path.dirname(repo), 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'linked', linked, 'HEAD');
  });

  it('keeps a separate marker in each worktree admin dir', () => {
    const mainMarker = path.join(repo, '.git', MARKER);
    const linkedMarker = path.join(repo, '.git', 'worktrees', 'linked', MARKER);
    expect(markerFile(repo)).toBe(mainMarker);
    expect(markerFile(linked)).toBe(linkedMarker);

    review(repo);
    expect(existsSync(mainMarker)).toBe(true);
    expect(existsSync(linkedMarker)).toBe(false);

    write(linked, 'a.txt', 'edited in the linked worktree\n');
    git(linked, 'add', '--', 'a.txt');
    const blocked = claudeCommit(linked);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(NO_MARKER);

    const mainBody = readFileSync(mainMarker, 'utf8');
    review(linked);
    expect(existsSync(linkedMarker)).toBe(true);
    expect(readFileSync(mainMarker, 'utf8')).toBe(mainBody);

    const cleared = gate(linked, 'clear');
    expect(cleared.status).toBe(0);
    expect(existsSync(linkedMarker)).toBe(false);
    expect(readFileSync(mainMarker, 'utf8')).toBe(mainBody);
  });

  it('commits in a sealed linked worktree while the unsealed main stays blocked', () => {
    write(linked, 'a.txt', 'reviewed in the linked worktree\n');
    review(linked);
    git(linked, 'add', '--', 'a.txt');

    const result = claudeCommit(linked);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(headSubject(linked)).toBe('claude');

    write(repo, 'b.txt', 'edited in main\n');
    git(repo, 'add', '--', 'b.txt');
    const blocked = claudeCommit(repo);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(NO_MARKER);
  });
});

describe('review-gate CLI', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-cli-'));
  });

  function leftoverTempIndexes() {
    return readdirSync(adminDir(repo)).filter((name) =>
      name.startsWith('review-gate-index'),
    );
  }

  it('seal records the whole working tree, HEAD and the plan without touching the real index', () => {
    write(repo, 'a.txt', 'modified, unstaged\n');
    write(repo, 'c.txt', 'untracked\n');
    write(repo, 'ignored.txt', 'gitignored\n');
    recordPlan(repo, FULL_PLAN);
    const before = Date.now();

    const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const marker = JSON.parse(readFileSync(markerFile(repo), 'utf8'));
    expect(Object.keys(marker).sort()).toEqual([
      'head',
      'plan',
      'sealedAt',
      'tree',
    ]);
    expect(marker.plan).toEqual({ full: true, areas: [] });
    expect(marker.head).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'cat-file', '-t', marker.tree)).toBe('tree');
    expect(git(repo, 'ls-tree', '-r', '--name-only', marker.tree)).toBe(
      ['.gitignore', 'a.txt', 'b.txt', 'c.txt'].join('\n'),
    );
    expect(git(repo, 'show', `${marker.tree}:a.txt`)).toBe(
      'modified, unstaged',
    );
    const sealedAt = Date.parse(marker.sealedAt);
    expect(sealedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(sealedAt).toBeLessThanOrEqual(Date.now());
    expect(result.stdout).toContain(marker.tree);
    // The real index is untouched: nothing staged, c.txt still untracked.
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('');
    expect(git(repo, 'status', '--porcelain')).toBe('M a.txt\n?? c.txt');
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it.each([
    ['unset', undefined, 'npm_lifecycle_event is unset'],
    ['"test"', 'test', 'npm_lifecycle_event is "test"'],
    ['"review:fast"', 'review:fast', 'npm_lifecycle_event is "review:fast"'],
    [
      '"review:steps" (that script run directly, not through the runner)',
      'review:steps',
      'npm_lifecycle_event is "review:steps"',
    ],
  ])('seal refuses when npm_lifecycle_event is %s', (_label, event, detail) => {
    const result = gate(repo, 'seal', { npm_lifecycle_event: event });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(SEAL_REFUSED);
    expect(result.stderr).toContain(detail);
    expect(existsSync(markerFile(repo))).toBe(false);
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it('seal refuses without a plan on record, so it cannot seal outside a run of the gate', () => {
    const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'review-gate seal failed: no plan on record for this run; run npm run review',
    );
    expect(existsSync(markerFile(repo))).toBe(false);
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it('seal removes its temp index and writes no marker when git add fails', () => {
    // An embedded repo with no commit makes `git add -A` exit 128.
    const nested = path.join(repo, 'nested');
    mkdirSync(nested);
    git(nested, 'init', '-q');
    write(nested, 'n.txt', 'n\n');
    recordPlan(repo, FULL_PLAN);

    const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('review-gate seal failed: git add -A');
    expect(result.stderr).toContain("'nested/' does not have a commit");
    expect(existsSync(markerFile(repo))).toBe(false);
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it('clear removes the marker, and succeeds when there is none', () => {
    review(repo);
    expect(existsSync(markerFile(repo))).toBe(true);

    const first = gate(repo, 'clear');
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(existsSync(markerFile(repo))).toBe(false);

    const second = gate(repo, 'clear');
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
  });

  it('a cleared marker blocks the next commit', () => {
    write(repo, 'a.txt', 'reviewed\n');
    review(repo);
    gate(repo, 'clear');
    git(repo, 'add', '--', 'a.txt');

    const result = claudeCommit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NO_MARKER);
  });

  it.each([
    ['an unknown subcommand', ['bogus']],
    ['no subcommand', []],
    ['an extra argument', ['check', 'extra']],
    ['run with an unknown flag', ['run', '--bogus']],
    ['run with --full and a stray argument', ['run', '--full', 'extra']],
    ['--full on a subcommand that takes none', ['clear', '--full']],
    ['--full as the subcommand', ['--full']],
  ])('prints usage and exits 2 for %s', (_label, args) => {
    const result = run(repo, process.execPath, [CLI, ...args]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      'usage: node scripts/review-gate.mjs <clear|seal|check|run [--full]>',
    );
  });
});

/** Wait for `promise`, or fail naming `what` after `ms` of real time. */
function soon(promise, what, ms = CHILD_TIMEOUT) {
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

/** The shell npm runs `review:steps` under: Git Bash on Windows, as npm uses. */
function chainShell() {
  const fromNpm = process.env.npm_config_script_shell;
  if (fromNpm) return fromNpm;
  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  if (process.platform !== 'win32') return '/bin/bash';
  if (!existsSync(gitBash)) throw new Error(`no Git Bash at ${gitBash}`);
  return gitBash;
}

/** A path as a bash command line can take it. */
const forBash = (file) => file.replaceAll('\\', '/');

const LOCK_MODULE_URL = new URL('./gate-lock.mjs', import.meta.url).href;

/** A chain that leaves a file behind, so a test can tell whether it ran. */
const RAN_MARKER_CHAIN =
  "node -e \"require('fs').writeFileSync('ran.txt', 'x')\"";

/**
 * What the wait cap is shortened to in the fail-closed test. The cap clock
 * starts when the waiter calls acquire, and the holder's line has to arrive
 * and be read before it fires for the message to name the holder. A starved
 * waiter (the whole gate runs on a machine other sessions are loading) can
 * take seconds to read that line, so this is generous, and the test still
 * costs only this long.
 */
const FAST_CAP_MS = 5_000;

/** A scratch package.json whose `review:steps` is `steps`; its path. */
function writePackage(dir, steps) {
  const scripts = steps === undefined ? {} : { 'review:steps': steps };
  write(dir, 'package.json', JSON.stringify({ name: 'scratch', scripts }));
  return path.join(dir, 'package.json');
}

/** A chain script: says where it ran, then exits with $CHAIN_EXIT. */
function writeChain(dir) {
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
function runCli(cwd, extraEnv = {}, flags = []) {
  return run(cwd, process.execPath, [CLI, 'run', ...flags], {
    npm_config_script_shell: chainShell(),
    ...extraEnv,
  });
}

/**
 * A chain that prints `cache:yes` or `cache:no` by whether `.cache/` exists in
 * the working directory when it runs; writes the package.json, and puts a
 * `.cache/eslint/entry` file (a folder with something inside) in `dir`.
 */
function writeCacheProbe(dir) {
  writePackage(
    dir,
    "node -e \"console.log(require('fs').existsSync('.cache') ? 'cache:yes' : 'cache:no')\"",
  );
  write(dir, path.join('.cache', 'eslint', 'entry'), 'cached\n');
}

/**
 * Make `repo` level with origin/main, as a clone with nothing to push is: the
 * files a run needs (package.json, chain.cjs) are committed, what a run leaves
 * behind is ignored, and refs/remotes/origin/main is HEAD. A test then adds
 * the one file whose plan it is after. Returns the merge-base (HEAD).
 */
function levelWithOrigin(repo) {
  const exclude = path.join(adminDir(repo), 'info', 'exclude');
  mkdirSync(path.dirname(exclude), { recursive: true });
  appendFileSync(exclude, '.cache/\ncoverage/\nran.txt\n');
  git(repo, 'add', '--all');
  git(repo, 'commit', '-q', '-m', 'the files a run of the gate needs');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return git(repo, 'rev-parse', 'HEAD');
}

/** The plan line for `count` changed files, as a plan with no reason prints it. */
function planLine(label, count, mergeBase) {
  return (
    `review-gate: plan ${label}, ${count} changed files since origin/main ` +
    `(merge-base ${mergeBase.slice(0, 9)}); --full runs everything`
  );
}

/**
 * A `--require` preload for a gate child, kept outside the repo so it is not a
 * changed file of the plan under test. It makes the child fail the way a file
 * another process holds open does on Windows (EBUSY): a delete
 * (`PRELOAD_FAIL_RM`) or a write (`PRELOAD_FAIL_WRITE`) of a path that ends as
 * the variable says. And with `PRELOAD_LINGER_UNTIL` set to a file, the child
 * stays up after its run is over until that file exists, its own exit becoming
 * its exit code: so only giving the lock back (and not the process ending) can
 * free the lock for the next gate. `until` is that file, made on the test's way
 * out so the child always leaves.
 */
function gatePreload() {
  const dir = makeTempDir('review-gate-preload-');
  const until = path.join(dir, 'go');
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
      'const until = process.env.PRELOAD_LINGER_UNTIL;',
      'if (until) {',
      '  process.exit = (code) => {',
      '    process.exitCode = code;',
      '  };',
      '  const waiting = setInterval(() => {',
      '    if (fs.existsSync(until)) clearInterval(waiting);',
      '  }, 50);',
      '}',
    ].join('\n'),
  );
  cleanups.push(() => write(dir, 'go', 'go'));
  return { preload: path.join(dir, 'preload.cjs'), until };
}

const children = [];

/** What a test registers to undo what it started, run after it, pass or fail. */
const cleanups = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

/** The first line a holder of the lock sends a client, parsed. */
function readHolderLine(pipeName) {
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
 * A node child run asynchronously, with its output collected. `reaches(key,
 * pattern)` resolves with the match when stdout or stderr shows the pattern.
 */
function spawnCollected(args, cwd, extraEnv = {}) {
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

/** A child that holds this repository's gate lock, as a gate in another session would. */
async function startHolder(repo, worktree) {
  // The lock name goes to the child URI-encoded: on Linux it starts with NUL,
  // which an argument cannot carry (holderArgv).
  const holder = spawnCollected(
    holderArgv(gatePipeName('.git', repo), worktree, LOCK_MODULE_URL),
    repo,
  );
  await soon(holder.reaches('stdout', /held/), 'the holder to take the lock');
  return holder;
}

// No timeout of its own: these tests start children, so they take the file's
// FIXTURE_TIMEOUT, which sits above SLOW_CHILD_TIMEOUT (spawn-timeout.fixtures.mjs).
describe('review-gate run', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-run-'));
    writeChain(repo);
  });

  it.each([0, 3, 127])(
    'runs review:steps in the working directory and exits with its code (%i)',
    (code) => {
      writePackage(repo, 'node chain.cjs');

      const result = runCli(repo, { CHAIN_EXIT: String(code) });

      expect(result.status).toBe(code);
      expect(result.stdout).toContain(`chain ran in ${repo}`);
      // Nobody held the lock: no waiting line.
      expect(result.stderr).not.toContain('waiting for the gate');
    },
  );

  it('lets the chain seal, because npm_lifecycle_event reaches it as it was', () => {
    writePackage(repo, `node "${forBash(CLI)}" seal`);

    const result = runCli(repo, { npm_lifecycle_event: 'review' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('review-gate: sealed tree');
    expect(existsSync(markerFile(repo))).toBe(true);
    // The run recorded its plan before the chain, and the chain's seal read it.
    expect(JSON.parse(readFileSync(markerFile(repo), 'utf8')).plan).toEqual({
      full: true,
      areas: [],
    });
  });

  it('does not let the chain seal when it is not run as `npm run review`', () => {
    writePackage(repo, `node "${forBash(CLI)}" seal`);

    const result = runCli(repo, { npm_lifecycle_event: 'review:steps' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(SEAL_REFUSED);
    expect(existsSync(markerFile(repo))).toBe(false);
  });

  it('reads review:steps from npm_package_json when it is set, else from package.json in the working directory', () => {
    writePackage(
      repo,
      'node -e "console.log(\'steps from the working directory\')"',
    );
    const elsewhere = path.join(repo, 'elsewhere');
    const named = writePackage(
      elsewhere,
      'node -e "console.log(\'steps from the named file\')"',
    );

    const withEnv = runCli(repo, { npm_package_json: named });
    const without = runCli(repo);

    expect(withEnv.status).toBe(0);
    expect(withEnv.stdout).toContain('steps from the named file');
    expect(withEnv.stdout).not.toContain('steps from the working directory');
    expect(without.status).toBe(0);
    expect(without.stdout).toContain('steps from the working directory');
  });

  it('runs under the default shell when npm names none', () => {
    writePackage(repo, 'node chain.cjs');

    const result = runCli(repo, { npm_config_script_shell: undefined });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`chain ran in ${repo}`);
  });

  it('runs under the shell npm names, not the default one', () => {
    // `[[ ]]` is bash: cmd.exe has no such command and dash (the Linux sh)
    // answers "not found", so only the named shell exits 0.
    writePackage(repo, '[[ -n $BASH_VERSION ]]');

    const result = runCli(repo);

    expect(result.status).toBe(0);
  });

  it('holds the lock for the whole chain, as the worktree it runs in', async () => {
    write(
      repo,
      'hold.cjs',
      [
        "const fs = require('node:fs');",
        "console.log('chain started');",
        'setTimeout(() => process.exit(0), 120000);',
        'setInterval(() => {',
        '  if (fs.existsSync(process.env.HOLD_TRIGGER)) process.exit(4);',
        '}, 50);',
      ].join('\n'),
    );
    writePackage(repo, 'node hold.cjs');
    const trigger = path.join(repo, 'trigger');
    // However the test ends, the chain is told to leave.
    cleanups.push(() => write(repo, 'trigger', 'go'));
    const gateRun = spawnCollected([CLI, 'run'], repo, {
      npm_config_script_shell: chainShell(),
      HOLD_TRIGGER: trigger,
    });
    await soon(
      gateRun.reaches('stdout', /chain started/),
      'the chain to start',
    );

    // Who a waiter would be told: this process, in this worktree.
    expect(
      await soon(readHolderLine(gatePipeName('.git', repo)), 'the line'),
    ).toEqual({
      pid: gateRun.child.pid,
      worktree: git(repo, 'rev-parse', '--show-toplevel'),
      startedAt: expect.any(Number),
    });

    write(repo, 'trigger', 'go');
    const { code } = await soon(gateRun.exited, 'the run to end');
    expect(code).toBe(4);
  });

  it.each([
    ['no scripts at all', '{"name":"scratch"}'],
    ['no review:steps', '{"scripts":{"test":"vitest"}}'],
    ['an empty review:steps', '{"scripts":{"review:steps":"  "}}'],
    ['a review:steps that is not a string', '{"scripts":{"review:steps":42}}'],
  ])('exits 2 and runs nothing when package.json has %s', (_what, body) => {
    write(repo, 'package.json', body);

    const result = runCli(repo);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no "review:steps" script in');
    expect(result.stderr).toContain(path.join(repo, 'package.json'));
    expect(result.stdout).not.toContain('chain ran');
  });

  it.each([
    ['is missing', undefined, 'cannot read'],
    ['is not JSON', '{ not json', 'not valid JSON'],
  ])('exits 1 and runs nothing when package.json %s', (_what, body, detail) => {
    if (body !== undefined) write(repo, 'package.json', body);

    const result = runCli(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(detail);
    expect(result.stdout).not.toContain('chain ran');
  });

  it('fails at once for a repository with no review:steps, even while the gate is busy', async () => {
    write(repo, 'package.json', '{"scripts":{}}');
    await startHolder(repo, 'holder-wt');

    const gateRun = spawnCollected([CLI, 'run'], repo, {
      npm_config_script_shell: chainShell(),
    });
    // Not queued behind the holder: a missing script is found before the lock.
    const { code } = await soon(gateRun.exited, 'the run to fail');

    expect(code).toBe(2);
    expect(gateRun.out.stderr).toContain('no "review:steps" script in');
    expect(gateRun.out.stderr).not.toContain('waiting for the gate');
  });

  it('exits 1 and runs nothing when git cannot name the repository (not a git repository)', () => {
    // No common dir to name the lock after: the run fails at `git rev-parse`,
    // before the lock is involved. The next test is the one for the lock.
    const outside = makeTempDir('review-gate-nogit-');
    writePackage(outside, RAN_MARKER_CHAIN);

    const result = runCli(outside, {
      // Keep git from finding a repository above the temp dir.
      GIT_CEILING_DIRECTORIES: path.dirname(outside),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('review-gate run failed:');
    expect(result.stderr).toContain('not a git repository');
    expect(existsSync(path.join(outside, 'ran.txt'))).toBe(false);
  });

  it('fails closed: a gate that waits out the wait cap exits 1 and never runs the chain', async () => {
    // Test only: the wait cap (WAIT_CAP_MS, 120 min) becomes FAST_CAP_MS in
    // the child. The preload changes nothing else, and only setTimeout calls
    // of exactly the cap's length.
    write(
      repo,
      'fast-wait-cap.cjs',
      [
        'const realSetTimeout = globalThis.setTimeout;',
        'globalThis.setTimeout = (fn, ms, ...rest) =>',
        `  realSetTimeout(fn, ms === ${WAIT_CAP_MS} ? ${FAST_CAP_MS} : ms, ...rest);`,
      ].join('\n'),
    );
    writePackage(repo, RAN_MARKER_CHAIN);
    await startHolder(repo, 'holder-wt');

    const waiter = spawnCollected(
      ['--require', path.join(repo, 'fast-wait-cap.cjs'), CLI, 'run'],
      repo,
      { npm_config_script_shell: chainShell() },
    );
    const { code } = await soon(waiter.exited, 'the capped wait to end');

    expect(code).toBe(1);
    // The lock's message, with the CLI's prefix and not the lock's own as well.
    expect(waiter.out.stderr).toMatch(
      new RegExp(
        `review-gate run failed: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate in holder-wt \\(pid \\d+, running \\d+ min\\)`,
      ),
    );
    expect(waiter.out.stderr).not.toContain('failed: review-gate:');
    expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
  });

  it('waits for a holder in another worktree of the same repository, names it, and runs when it is gone', async () => {
    const linked = path.join(path.dirname(repo), 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'linked', linked, 'HEAD');
    writeChain(linked);
    writePackage(linked, 'node chain.cjs');
    const holder = await startHolder(repo, 'holder-wt');

    // The waiter has the same lock from the other worktree. The handover when
    // the holder goes is the holder's socket closing, not a timer, so this
    // does not wait out the 15 s fallback.
    const waiter = spawnCollected([CLI, 'run'], linked, {
      npm_config_script_shell: chainShell(),
    });
    const line = await soon(
      waiter.reaches('stderr', /review-gate: waiting for the gate in (.*)\n/),
      'the waiting line',
    );

    // The holder's running time is whatever the machine's speed made it.
    expect(line[0]).toMatch(
      new RegExp(
        `^review-gate: waiting for the gate in holder-wt \\(pid ${holder.child.pid}, running \\d+ min\\)\\n$`,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(waiter.child.exitCode).toBeNull();
    expect(waiter.out.stdout).not.toContain('chain ran');

    holder.child.kill();
    const { code } = await soon(waiter.exited, 'the waiter to run and exit');

    expect(code).toBe(0);
    expect(waiter.out.stdout).toContain(`chain ran in ${linked}`);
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
      const { preload } = gatePreload();

      // Writing the marker is the last thing `seal` does, and here it fails.
      const result = run(
        repo,
        process.execPath,
        ['--require', preload, CLI, 'run'],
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
      // A guarded plan's chain is `clear`, vitest on the tests its rules name,
      // and `seal`. Here `scripts/review-gate.mjs` hands on to this repo's own
      // CLI, and `vitest` is a stand-in on the PATH that writes down what it
      // was asked to run.
      const bin = makeTempDir('review-gate-bin-');
      const trace = path.join(bin, 'vitest-args.txt');
      writeFileSync(
        path.join(bin, 'vitest'),
        `#!/usr/bin/env bash\necho "$@" > "${forBash(trace)}"\n`,
        { mode: 0o755 },
      );
      write(
        repo,
        'scripts/review-gate.mjs',
        `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`,
      );
      writePackage(repo, RAN_MARKER_CHAIN);
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'nightly/src/constants.py', 'RUN_SECONDS = 1\n');
      const pathName =
        Object.keys(process.env).find(
          (name) => name.toUpperCase() === 'PATH',
        ) ?? 'PATH';

      const result = runCli(repo, {
        npm_lifecycle_event: 'review',
        [pathName]: `${bin}${path.delimiter}${process.env[pathName]}`,
      });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`${planLine('guarded', 1, mergeBase)}\n`);
      expect(readFileSync(trace, 'utf8').trim()).toBe(
        'run scripts/_lib/nightly-push-window.test.mjs',
      );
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
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'api/x.ts', 'export {};\n');
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected([CLI, 'run'], repo, asReview());
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );
      write(repo, 'api/y.ts', 'export {};\n');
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
      const { preload, until } = gatePreload();

      const waiter = spawnCollected(['--require', preload, CLI, 'run'], repo, {
        ...asReview(),
        PRELOAD_LINGER_UNTIL: until,
      });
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
      // gets it all the same, because the waiter gave it back.
      await expectLockFree();
      expect(waiter.child.exitCode).toBeNull();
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
    ])(
      'gives the lock back when %s fails, before the error ends the run',
      async (_label, env, message) => {
        writePackage(repo, 'node chain.cjs');
        const { preload, until } = gatePreload();

        const failing = spawnCollected(
          ['--require', preload, CLI, 'run', '--full'],
          repo,
          { ...asReview(), ...env, PRELOAD_LINGER_UNTIL: until },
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
      const { preload, until } = gatePreload();

      const failing = spawnCollected(['--require', preload, CLI, 'run'], repo, {
        ...asReview(),
        PRELOAD_LINGER_UNTIL: until,
      });
      await soon(
        failing.reaches('stderr', /review-gate run failed: (.*)\n/),
        'the run to fail',
      );

      expect(failing.out.stderr).toContain(
        'review-gate run failed: review:steps has no eslint step',
      );
      await expectLockFree();
      expect(failing.child.exitCode).toBeNull();
    });
  });

  describe('--full and the cache clear', () => {
    const cacheEntry = () => path.join(repo, '.cache', 'eslint', 'entry');

    beforeEach(() => {
      writeCacheProbe(repo);
    });

    /**
     * The repo is level with origin/main and one api file changed: a plan that
     * is full for the app's sake (Phase 2), with no reason and nothing global.
     */
    function onlyAnApiFileChanged() {
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'api/x.ts', 'export {};\n');
      return mergeBase;
    }

    it('a plain run where git cannot list the changes is a full plan, which clears .cache', () => {
      // No origin/main in this repo: the plan is full, and git's failure is
      // the reason, so nothing is trusted from an earlier gate.
      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, git could not list the changes; --full runs everything',
      );
      expect(result.stdout).toContain('cache:no');
      expect(existsSync(path.join(repo, '.cache'))).toBe(false);
    });

    it('an api/x.ts change is a full plan that keeps .cache for the chain', () => {
      const mergeBase = onlyAnApiFileChanged();

      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(planLine('full', 1, mergeBase));
      expect(result.stdout).toContain('cache:yes');
      expect(existsSync(cacheEntry())).toBe(true);
    });

    it('run --full deletes .cache, entries and all, before the chain runs, and nothing else', () => {
      const result = runCli(repo, {}, ['--full']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything',
      );
      expect(result.stdout).toContain('cache:no');
      expect(existsSync(path.join(repo, '.cache'))).toBe(false);
      // The sibling files are still there: only .cache went.
      expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
      expect(existsSync(path.join(repo, 'package.json'))).toBe(true);
    });

    it('run --full works when there is no .cache yet, as on a fresh clone', () => {
      rmSync(path.join(repo, '.cache'), { recursive: true });

      const result = runCli(repo, {}, ['--full']);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('cache:no');
    });

    it.each([
      ['CI=true', { CI: 'true' }, 'cache:no', false, 'CI'],
      ['CI=false', { CI: 'false' }, 'cache:yes', true, null],
      ['CI=1', { CI: '1' }, 'cache:yes', true, null],
      // `npm run review --full`, without the `--`, reaches the script as this
      // variable and not as an argument (npm 11 reads --full as its own config).
      [
        'npm_config_full=true, as `npm run review --full` sets it',
        { npm_config_full: 'true' },
        'cache:no',
        false,
        '--full',
      ],
      [
        'npm_config_full empty, as `--full=false` sets it',
        { npm_config_full: '' },
        'cache:yes',
        true,
        null,
      ],
    ])(
      'with %s in the environment the chain sees %s',
      (_label, env, seen, cacheKept, reason) => {
        const mergeBase = onlyAnApiFileChanged();

        const result = runCli(repo, env);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(seen);
        expect(existsSync(cacheEntry())).toBe(cacheKept);
        // The plan names the one cause, in place of the count when it has one.
        expect(result.stdout).toContain(
          reason === null
            ? planLine('full', 1, mergeBase)
            : `review-gate: plan full, ${reason}; --full runs everything`,
        );
      },
    );

    describe('the environment the tests hand a gate child', () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('leaves out an inherited CI and npm_config_full, so a CI runner or `npm run review --full` does not turn every spawned gate into a full run', () => {
        vi.stubEnv('CI', 'true');
        vi.stubEnv('npm_config_full', 'true');

        const names = Object.keys(gateEnv()).map((name) => name.toUpperCase());

        expect(names).not.toContain('CI');
        expect(names).not.toContain('NPM_CONFIG_FULL');
      });

      it('still passes a CI the test sets itself', () => {
        expect(gateEnv({ CI: 'true' }).CI).toBe('true');
      });
    });

    it('clears only after it has the lock: a --full run waiting its turn leaves .cache to the gate ahead of it', async () => {
      const holder = await startHolder(repo, 'holder-wt');
      const waiter = spawnCollected([CLI, 'run', '--full'], repo, {
        npm_config_script_shell: chainShell(),
      });
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );

      // The holder's chain is using these caches right now.
      expect(existsSync(cacheEntry())).toBe(true);
      expect(waiter.out.stdout).not.toContain('cache:');

      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      expect(waiter.out.stdout).toContain('cache:no');
      expect(existsSync(path.join(repo, '.cache'))).toBe(false);
    });

    it('fails closed: a clear that fails exits 1, names the error and never runs the chain', () => {
      // Test only: in the child, deleting .cache fails the way a file another
      // process holds open does on Windows (EBUSY). Nothing else changes.
      write(
        repo,
        'failing-clear.cjs',
        [
          "const fs = require('node:fs');",
          'const realRmSync = fs.rmSync;',
          'fs.rmSync = (target, ...rest) => {',
          "  if (String(target).endsWith('.cache')) {",
          "    const message = 'EBUSY: resource busy or locked, rmdir ' + target;",
          "    throw Object.assign(new Error(message), { code: 'EBUSY' });",
          '  }',
          '  return realRmSync(target, ...rest);',
          '};',
          "require('node:module').syncBuiltinESMExports();",
        ].join('\n'),
      );
      writePackage(repo, RAN_MARKER_CHAIN);

      const result = run(
        repo,
        process.execPath,
        [
          '--require',
          path.join(repo, 'failing-clear.cjs'),
          CLI,
          'run',
          '--full',
        ],
        { npm_config_script_shell: chainShell() },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'review-gate run failed: could not clear .cache: EBUSY: resource busy or locked',
      );
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
    });
  });
});
