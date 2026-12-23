// Case table for main-ff-after-push.sh (the PostToolUse hook that fast-forwards
// the main folder after a `git push`, then starts the deps sync there).
// Every case runs against a throwaway fixture: a bare "origin", a "main
// folder" ($CLAUDE_PROJECT_DIR) and a linked worktree the hook is started from,
// as in a session. scripts/sync-deps.mjs in each is the stub in
// fixtures/sync-deps-stub.mjs: nothing here runs the real sync or npm, touches
// a real node_modules or fast-forwards the real main folder. The stub starts
// its detached copy through the REAL startDetached from the main folder's
// scripts/_lib/sync-spawn.mjs (the module the real sync uses; the test passes
// its path in SYNC_STUB_SPAWN), so a change to that spawn shows in these cases.
// SYNC_SPAWN_MODULE=<path> uses another copy of the module (a mutant, or an
// edit not yet pushed to the main folder).
//
// What it pins: the hook returns within a few seconds with the sync still
// running (it must not wait for a 4-minute `npm ci`, and a detached sync must
// not keep the hook's pipes open); it starts the sync only after a successful
// fast-forward; it starts the MAIN folder's copy and logs to the main folder's
// .claude/main-ff.log even when the hook runs in a worktree, whose own
// scripts/sync-deps.mjs exists and must not run; a missing script or a failed
// launch adds one log line and changes neither the exit code (always 0) nor
// the hook's existing lines.
//
// Clean-up never kills by PID: a child that has ended may have had its PID
// reused, and the new owner would take the signal. Every stub child ends on
// its own, on release (the test writes the release file) or after 30 s, and
// writes a done line to the log when it does; the clean-up waits for those.
//
// MAIN_FF_HOOK=<path> runs another copy of the hook (a mutant, or an edit not
// yet installed); the default is the one next to this folder.
// Run (Git Bash; from PowerShell `bash` resolves to WSL):
//   node --test .claude/hooks/tests/main-ff-after-push.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK =
  process.env.MAIN_FF_HOOK ?? join(here, '..', 'main-ff-after-push.sh');
const STUB = join(here, 'fixtures', 'sync-deps-stub.mjs');
// The main folder is three up from .claude/hooks/tests.
const SPAWN_MODULE =
  process.env.SYNC_SPAWN_MODULE ??
  join(here, '..', '..', '..', 'scripts', '_lib', 'sync-spawn.mjs');
assert.ok(
  existsSync(SPAWN_MODULE),
  `${SPAWN_MODULE} not found: the stub imports the real startDetached from it (SYNC_SPAWN_MODULE=<path> names another copy)`,
);
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'mffp-')));

/** A hook run may take this long (bash, git, node start) and no longer. */
const HOOK_BUDGET_MS = 8000;
/** The stub child's own expiry (MAX_LIFE_MS in the stub), when never released. */
const STUB_EXPIRY_MS = 30_000;
/** What the stub child writes to the log when it starts and when it ends. */
const STUB_RUNNING = 'sync-deps: stub child running';
const STUB_DONE = 'sync-deps: stub child done';
/** What the hook's stdin looks like for a push, and for anything else. */
const PUSH_INPUT = JSON.stringify({
  tool_name: 'Bash',
  tool_input: { command: 'cd wt && git push origin HEAD:main' },
});
const OTHER_INPUT = JSON.stringify({
  tool_name: 'Bash',
  tool_input: { command: 'ls -la' },
});

// No GIT_DIR, GIT_INDEX_FILE and the like from whoever started this test, and
// an identity for the fixture commits.
const BASE_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('GIT_') && name !== 'CLAUDE_PROJECT_DIR',
    ),
  ),
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

const fixtures = [];

after(async () => {
  // Release every detached stub child and wait for each to say it is done (on
  // release, or on its own expiry), then drop the folders. No kill: see the
  // header.
  for (const fx of fixtures) writeFileSync(fx.release, 'go\n');
  const deadline = Date.now() + STUB_EXPIRY_MS + 5000;
  while (fixtures.some((fx) => !allDone(fx)) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 100));
  }
  const unfinished = fixtures.filter((fx) => !allDone(fx));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  assert.equal(
    unfinished.length,
    0,
    `stub children that never wrote their done line: ${unfinished.map((fx) => fx.dir).join(', ')}`,
  );
});

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: BASE_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')} in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

let commits = 0;

/** Commit `file` with `body` in `cwd`. Messages differ: same-second commits can share a SHA. */
function commitFile(cwd, file, body) {
  writeFileSync(join(cwd, file), body);
  git(cwd, 'add', '--', file);
  commits += 1;
  git(cwd, 'commit', '-q', '-m', `commit ${commits}: ${file}`);
}

/**
 * A repo pair as a session sees it: `main` (the main folder, on branch main,
 * the hook's $CLAUDE_PROJECT_DIR), `wt` (a linked worktree of it, where the
 * session works and the hook runs), and a bare `origin` that both reach. main
 * and wt both hold scripts/sync-deps.mjs (the stub), so a hook that started the
 * worktree's copy would show.
 */
function makeFixture({ stub = true } = {}) {
  const dir = mkdtempSync(join(scratch, 'fx-'));
  const fx = {
    dir,
    origin: join(dir, 'origin.git'),
    main: join(dir, 'main'),
    wt: join(dir, 'wt'),
    marker: join(dir, 'launches.jsonl'),
    release: join(dir, 'release'),
  };
  git(dir, 'init', '-q', '--bare', '-b', 'main', fx.origin);
  git(dir, 'init', '-q', '-b', 'main', fx.main);
  // No hooks of the user's own in a fixture repo.
  git(fx.main, 'config', 'core.hooksPath', join(dir, 'no-hooks'));
  git(fx.main, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(fx.main, 'README.md'), 'fixture\n');
  git(fx.main, 'add', '--', 'README.md');
  if (stub) {
    mkdirSync(join(fx.main, 'scripts'));
    copyFileSync(STUB, join(fx.main, 'scripts', 'sync-deps.mjs'));
    git(fx.main, 'add', '--', 'scripts/sync-deps.mjs');
  }
  git(fx.main, 'commit', '-q', '-m', 'initial');
  git(fx.main, 'remote', 'add', 'origin', fx.origin);
  git(fx.main, 'push', '-q', 'origin', 'main');
  git(fx.main, 'worktree', 'add', '-q', '-b', 'work', fx.wt);
  // The folder the hook logs into (the real main folder has it).
  mkdirSync(join(fx.main, '.claude'));
  fixtures.push(fx);
  return fx;
}

/** What a session does: commit in the worktree and `git push origin HEAD:main`. */
function pushFromWorktree(fx, file = 'pushed.txt') {
  commitFile(fx.wt, file, `from the worktree: ${file}\n`);
  git(fx.wt, 'push', '-q', 'origin', 'HEAD:main');
}

function runHook(fx, { input = PUSH_INPUT, cwd = fx.wt, env = {} } = {}) {
  const started = Date.now();
  const r = spawnSync('bash', [HOOK], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 25000,
    env: {
      ...BASE_ENV,
      CLAUDE_PROJECT_DIR: fx.main,
      SYNC_STUB_MARKER: fx.marker,
      SYNC_STUB_RELEASE: fx.release,
      SYNC_STUB_SPAWN: SPAWN_MODULE,
      ...env,
    },
  });
  return {
    code: r.status,
    signal: r.signal,
    stdout: r.stdout,
    stderr: r.stderr,
    ms: Date.now() - started,
  };
}

const logPath = (fx) => join(fx.main, '.claude', 'main-ff.log');

/** The log's lines without their `YYYY-MM-DD HH:MM:SS ` timestamp. */
function logLines(fx) {
  if (!existsSync(logPath(fx))) return [];
  return readFileSync(logPath(fx), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.slice('YYYY-MM-DD HH:MM:SS '.length));
}

/** The hook's own lines: the stub child's `sync-deps: ` lines share the file. */
const hookLines = (fx) =>
  logLines(fx).filter((line) => !line.startsWith('sync-deps: '));

/** Every launch the stub recorded. */
function launches(fx) {
  if (!existsSync(fx.marker)) return [];
  return readFileSync(fx.marker, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

/** Has every child the stub launched in `fx` written its done line? */
function allDone(fx) {
  const done = logLines(fx).filter((line) => line === STUB_DONE).length;
  return done >= launches(fx).length;
}

/** Same file, whatever the slash style and (on Windows) the case. */
function samePath(a, b) {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === 'win32'
    ? x.toLowerCase() === y.toLowerCase()
    : x === y;
}

async function until(check, what, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

const UPDATED = /^updated main [0-9a-f]{8}\.\.[0-9a-f]{8} \(1 commits\)$/;

describe('after a successful fast-forward', () => {
  for (const [from, where] of [
    ['a worktree', (fx) => fx.wt],
    ['the main folder itself', (fx) => fx.main],
  ]) {
    test(`starts the main folder's sync once, detached, with the main folder's log (run from ${from})`, async () => {
      const fx = makeFixture();
      pushFromWorktree(fx);

      const run = runHook(fx, { cwd: where(fx) });

      assert.equal(run.code, 0);
      assert.equal(hookLines(fx).length, 1, logLines(fx).join('\n'));
      assert.match(hookLines(fx)[0], UPDATED);
      assert.equal(
        git(fx.main, 'rev-parse', 'main'),
        git(fx.main, 'rev-parse', 'origin/main'),
        'the main folder was fast-forwarded',
      );
      const [launch, ...more] = launches(fx);
      assert.equal(more.length, 0, 'the sync starts once');
      assert.ok(
        samePath(launch.script, join(fx.main, 'scripts', 'sync-deps.mjs')),
        `started ${launch.script}, not the main folder's copy`,
      );
      assert.ok(
        !samePath(launch.script, join(fx.wt, 'scripts', 'sync-deps.mjs')),
      );
      assert.equal(launch.args.length, 3);
      assert.deepEqual(launch.args.slice(0, 2), ['--detach', '--log']);
      assert.ok(
        samePath(launch.args[2], logPath(fx)),
        `--log ${launch.args[2]} is not the main folder's .claude/main-ff.log`,
      );
      // The detached sync appends to that same file, after the hook's line.
      await until(
        () => logLines(fx).includes(STUB_RUNNING),
        'the detached sync to write to the log',
      );
    });
  }

  test('returns within a few seconds with the sync still running', async () => {
    const fx = makeFixture();
    pushFromWorktree(fx);

    const run = runHook(fx);

    assert.equal(run.signal, null);
    assert.equal(run.code, 0);
    assert.ok(
      run.ms < HOOK_BUDGET_MS,
      `the hook took ${run.ms} ms: it waited for the sync, or the sync held its pipes open`,
    );
    assert.equal(run.stdout, '');
    // The sync is running, not gone: it has written its running line and, with
    // nothing released yet, not its done line. (It may still be starting up when
    // the hook returns, hence the wait for the first.)
    await until(
      () => logLines(fx).includes(STUB_RUNNING),
      'the detached sync to write to the log',
    );
    assert.ok(
      !logLines(fx).includes(STUB_DONE),
      'the sync was already done: the hook waited for it',
    );
  });

  test('starts the detached copy through the real startDetached: a module whose startDetached fails is what the hook reports', () => {
    // Not a copy of the spawn in the stub: the stub imports the module at
    // SYNC_STUB_SPAWN, so a failing one there is a sync that cannot start.
    const broken = join(scratch, 'broken-sync-spawn.mjs');
    writeFileSync(
      broken,
      "export async function startDetached() { throw new Error('startDetached broke'); }\n",
    );
    const fx = makeFixture();
    pushFromWorktree(fx);

    const run = runHook(fx, { env: { SYNC_STUB_SPAWN: broken } });

    assert.equal(run.code, 0);
    const lines = hookLines(fx);
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], UPDATED);
    assert.match(lines[1], /^sync not started: .*startDetached broke/);
    assert.deepEqual(launches(fx), []);
  });

  test('prints nothing of its own: the line `--detach` prints stays out of the hook output', () => {
    // (The check above also covers a sync that inherits the hook's pipes:
    // spawnSync returns only once every pipe it made has closed, so such a sync
    // would hold the hook for its whole 30 s.)
    const fx = makeFixture();
    pushFromWorktree(fx);

    const run = runHook(fx);

    assert.equal(run.stdout, '');
    assert.equal(run.stderr, '');
  });
});

describe('a launch that cannot happen', () => {
  test('a missing sync script adds one line and nothing else', () => {
    const fx = makeFixture({ stub: false });
    pushFromWorktree(fx);

    const run = runHook(fx);

    assert.equal(run.code, 0);
    const lines = hookLines(fx);
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], UPDATED);
    assert.match(lines[1], /^sync not started: .*sync-deps\.mjs.* not found$/);
    assert.equal(
      git(fx.main, 'rev-parse', 'main'),
      git(fx.main, 'rev-parse', 'origin/main'),
      'the fast-forward still happened',
    );
    assert.deepEqual(launches(fx), []);
  });

  test('a launch that fails adds one line holding its output, and exits 0', () => {
    const fx = makeFixture();
    pushFromWorktree(fx);

    const run = runHook(fx, { env: { SYNC_STUB_MODE: 'fail' } });

    assert.equal(run.code, 0);
    const lines = hookLines(fx);
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], UPDATED);
    assert.match(lines[1], /^sync not started: .*boom/);
    assert.deepEqual(launches(fx), []);
  });
});

describe('no sync unless the main folder was fast-forwarded', () => {
  /** Run the hook after a push; the sync must not start. Returns the hook's lines. */
  function expectNoSync(fx, options) {
    const run = runHook(fx, options);
    assert.equal(run.code, 0);
    assert.equal(run.stdout, '');
    assert.deepEqual(launches(fx), [], 'the sync started');
    assert.ok(run.ms < HOOK_BUDGET_MS, `the hook took ${run.ms} ms`);
    return hookLines(fx);
  }

  test('skips a main folder with uncommitted changes to a tracked file', () => {
    const fx = makeFixture();
    writeFileSync(join(fx.main, 'README.md'), 'edited by someone\n');
    pushFromWorktree(fx);

    assert.deepEqual(expectNoSync(fx), [
      'skip: main folder has uncommitted changes to tracked files',
    ]);
  });

  test('skips a main folder on another branch', () => {
    const fx = makeFixture();
    git(fx.main, 'checkout', '-q', '-b', 'other');
    pushFromWorktree(fx);

    assert.deepEqual(expectNoSync(fx), [
      'skip: main folder is on other, not main',
    ]);
  });

  test('skips a main folder with a detached HEAD', () => {
    const fx = makeFixture();
    git(fx.main, 'checkout', '-q', '--detach');
    pushFromWorktree(fx);

    assert.deepEqual(expectNoSync(fx), ['skip: main folder HEAD is detached']);
  });

  test('skips a main folder in the middle of a merge', () => {
    const fx = makeFixture();
    git(fx.main, 'checkout', '-q', '-b', 'side');
    commitFile(fx.main, 'side.txt', 'side\n');
    git(fx.main, 'checkout', '-q', 'main');
    git(fx.main, 'merge', '-q', '--no-commit', '--no-ff', 'side');
    assert.ok(
      existsSync(join(fx.main, '.git', 'MERGE_HEAD')),
      'the fixture has a merge in progress',
    );
    pushFromWorktree(fx);

    assert.deepEqual(expectNoSync(fx), [
      'skip: a merge is in progress in the main folder',
    ]);
  });

  test('skips a main folder that has diverged from origin/main', () => {
    const fx = makeFixture();
    commitFile(fx.main, 'local-only.txt', 'a commit nobody pushed\n');
    pushFromWorktree(fx);

    const lines = expectNoSync(fx);

    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(
      lines[0],
      /^skip: main \([0-9a-f]{8}\) is not an ancestor of origin\/main \([0-9a-f]{8}\)$/,
    );
  });

  test('skips when git refuses the fast-forward (an untracked file in the way)', () => {
    const fx = makeFixture();
    writeFileSync(join(fx.main, 'pushed.txt'), 'untracked, same name\n');
    pushFromWorktree(fx, 'pushed.txt');

    const lines = expectNoSync(fx);

    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /^skip: fast-forward failed: /);
  });

  test('does nothing, and logs nothing, when main is already up to date', () => {
    const fx = makeFixture();

    assert.deepEqual(expectNoSync(fx), []);
  });

  test('does nothing for a command that is not a git push', () => {
    const fx = makeFixture();
    pushFromWorktree(fx);
    const before = git(fx.main, 'rev-parse', 'main');

    assert.deepEqual(expectNoSync(fx, { input: OTHER_INPUT }), []);
    assert.equal(
      git(fx.main, 'rev-parse', 'main'),
      before,
      'main did not move',
    );
  });
});
