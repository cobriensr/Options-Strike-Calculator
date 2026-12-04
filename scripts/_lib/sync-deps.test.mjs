// @vitest-environment node

/**
 * Tests for scripts/sync-deps.mjs: after a push fast-forwards the main folder,
 * bring its node_modules in step with package-lock.json under the machine-wide
 * gate lock. Design: docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 2:
 * sync the main folder after a push").
 *
 * The script takes its root from its own path, so each case copies it and the
 * modules it imports into a fixture checkout under the OS temp dir (a real
 * `git init`, so the lock name comes from the fixture's git directory and is
 * not the real gate's: the gate running this test holds that one). The
 * fixture's `npm` is a fake first on PATH (`npm.cmd` on Windows, `npm` on
 * Linux) that records how it was called, who held the gate lock at the time,
 * and either writes the install the lock asks for, fails with EPERM while a
 * named file is still in node_modules, or fails some other way.
 *
 * What a test box cannot do is hold a file open so that it cannot be
 * deleted: Node on Windows opens files so they can still be deleted, and
 * Linux deletes open files. So the end-to-end EPERM cases check "the fake npm
 * reports EPERM, the sweep runs, the retry succeeds"; the sweep's move of a
 * file that really cannot be deleted is tested in npm-sweep.test.mjs, with a
 * `node:fs` partial mock.
 *
 * One test at the end is unmocked: the spawn form the script uses for `npm
 * ci` runs the real `npm --version`.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDepsSync } from './deps-sync.mjs';
import { acquireGateLock, gatePipeName } from './gate-lock.mjs';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { npmEnv, runShell, startDetached } from './sync-spawn.mjs';

// Wraps the real spawn, so every test runs real processes. The tests at the
// end read the options sync-spawn.mjs passed to it. The test's own helpers
// use the unwrapped function below, so they leave no trace in its calls.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const { spawn: realSpawn } = await vi.importActual('node:child_process');
const { spawn } = await import('node:child_process');

setupScratchGit();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'sync-deps.mjs');

/** How long one run of the script may take before the test kills it. */
const RUN_TIMEOUT = 120_000;

const pkg = (version) => ({ version });

// What the install holds, and the lock after a dependency bump: x moves to 2,
// z is new, y stays. Two packages change.
const LOCK_A = {
  'node_modules/x': pkg('1.0.0'),
  'node_modules/y': pkg('1.0.0'),
};
const LOCK_B = {
  'node_modules/x': pkg('2.0.0'),
  'node_modules/y': pkg('1.0.0'),
  'node_modules/z': pkg('1.0.0'),
};

const HOLDER = (root) => `${root} (npm ci after a lockfile change)`;

function writeLock(dir, packages) {
  writeFileSync(
    path.join(dir, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { name: 'fixture' }, ...packages },
    }),
  );
}

/** npm's hidden lockfile, with a folder per package (the check wants one). */
function writeRecord(dir, packages) {
  for (const key of Object.keys(packages)) {
    mkdirSync(path.join(dir, key), { recursive: true });
  }
  mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  writeFileSync(
    path.join(dir, 'node_modules', '.package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages }),
  );
}

/** Write `text` to `rel` below `dir`, with its folders. */
function put(dir, rel, text = 'content') {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** Local imports of a source file: `from './x.mjs'`, `from '../y.mjs'`. */
const RELATIVE_IMPORT = /\bfrom\s+(['"])(\.{1,2}\/[^'"]+)\1/g;

/**
 * Copy `file` into the same place below `root`, and every module it imports,
 * transitively: what a checkout holds of the script. A module the script does
 * not import is not copied, so the run fails (ERR_MODULE_NOT_FOUND) if an
 * import is missing or the script grows one this copy would not follow.
 */
function copyWithImports(file, root, seen = new Set()) {
  // A specifier named in a comment is no file; a real import of a missing
  // file fails the script's own run.
  if (seen.has(file) || !existsSync(file)) return;
  seen.add(file);
  const destination = path.join(root, path.relative(REPO, file));
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(file, destination);
  const source = readFileSync(file, 'utf8');
  for (const [, , specifier] of source.matchAll(RELATIVE_IMPORT)) {
    copyWithImports(path.resolve(path.dirname(file), specifier), root, seen);
  }
}

// The fake npm. A source string, not a template literal, so that nothing in it
// is read as an interpolation. Behaviour comes from the config file named in
// FAKE_NPM_CONFIG:
//   pipe     the gate lock's name: the fake reads who holds it, as a waiting
//            gate would, and records it
//   waitFor  a file the fake waits for (up to 30 s) before it acts
//   fail     { code, text }: print text on stderr and exit with code
//   held     paths below node_modules that npm cannot delete while they exist
//   eperm    'always': fail with EPERM whatever is in node_modules
//   code     EPERM (default) or EBUSY, the code npm names
//   record   the packages map a successful `npm ci` installs
const FAKE_NPM_SOURCE = [
  "import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
  "import net from 'node:net';",
  "import path from 'node:path';",
  "const config = JSON.parse(readFileSync(process.env.FAKE_NPM_CONFIG, 'utf8'));",
  'const cwd = process.cwd();',
  "const modules = path.join(cwd, 'node_modules');",
  'function readHolder() {',
  '  return new Promise((resolve) => {',
  '    if (!config.pipe) { resolve(null); return; }',
  '    const socket = net.connect(config.pipe);',
  "    let text = '';",
  '    const finish = (value) => { clearTimeout(timer); socket.destroy(); resolve(value); };',
  '    const timer = setTimeout(() => finish(null), 5000);',
  "    socket.setEncoding('utf8');",
  "    socket.on('data', (chunk) => {",
  '      text += chunk;',
  "      if (text.includes('\\n')) finish(JSON.parse(text.split('\\n')[0]));",
  '    });',
  "    socket.on('error', () => finish(null));",
  '  });',
  '}',
  'const holder = await readHolder();',
  "appendFileSync(config.calls, JSON.stringify({ args: process.argv.slice(2), cwd, allowScripts: process.env.npm_config_allow_scripts ?? null, holder }) + '\\n');",
  'if (config.waitFor) {',
  '  const until = Date.now() + 30000;',
  '  while (!existsSync(config.waitFor) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));',
  '}',
  "process.stdout.write('fake npm ' + process.argv.slice(2).join(' ') + '\\n');",
  'if (config.fail) {',
  "  process.stderr.write(config.fail.text + '\\n');",
  '  process.exit(config.fail.code);',
  '}',
  'const heldNow = (config.held || []).map((rel) => path.join(modules, rel)).filter((file) => existsSync(file));',
  "if (config.eperm === 'always' || heldNow.length > 0) {",
  "  const named = heldNow[0] || path.join(modules, 'held.node');",
  '  // npm ci deletes the top-level entries in parallel and stops at the first',
  '  // error: what holds a held file stays, the rest goes.',
  '  if (existsSync(modules)) {',
  '    for (const entry of readdirSync(modules)) {',
  '      const full = path.join(modules, entry);',
  '      if (!heldNow.some((file) => file.startsWith(full + path.sep))) rmSync(full, { recursive: true, force: true });',
  '    }',
  '  }',
  "  const code = config.code || 'EPERM';",
  "  process.stderr.write(['npm error code ' + code, 'npm error syscall unlink', 'npm error path ' + named, 'npm error ' + code + ': operation not permitted, unlink ' + named, ''].join('\\n'));",
  '  process.exit(1);',
  '}',
  'rmSync(modules, { recursive: true, force: true });',
  'for (const key of Object.keys(config.record)) mkdirSync(path.join(cwd, key), { recursive: true });',
  'mkdirSync(modules, { recursive: true });',
  "writeFileSync(path.join(modules, '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: config.record }));",
].join('\n');

/**
 * The fake `npm` in a folder of its own, to go first on PATH. Returns the
 * folder, the env var that tells it its config, and readers for what it
 * recorded.
 */
function installFakeNpm(config) {
  const dir = makeTempDir('sync-deps-fake-npm-');
  const configFile = path.join(dir, 'config.json');
  const callsFile = path.join(dir, 'calls.jsonl');
  const releaseFile = path.join(dir, 'release');
  writeFileSync(path.join(dir, 'fake-npm.mjs'), FAKE_NPM_SOURCE);
  writeFileSync(
    configFile,
    JSON.stringify({
      ...config,
      calls: callsFile,
      waitFor: config.waitFor ? releaseFile : undefined,
    }),
  );
  if (process.platform === 'win32') {
    writeFileSync(
      path.join(dir, 'npm.cmd'),
      `@echo off\r\n"${process.execPath}" "%~dp0fake-npm.mjs" %*\r\n`,
    );
  } else {
    writeFileSync(
      path.join(dir, 'npm'),
      `#!/bin/sh\nexec '${process.execPath}' "$(dirname "$0")/fake-npm.mjs" "$@"\n`,
      { mode: 0o755 },
    );
  }
  return {
    binDir: dir,
    configFile,
    releaseFile,
    /** Every call the fake npm has seen, oldest first. */
    calls: () =>
      existsSync(callsFile)
        ? readFileSync(callsFile, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line))
        : [],
  };
}

/**
 * A checkout with its own lock, install and fake npm, and the script copied
 * in. `record` is what a successful fake `npm ci` installs (the lock's own
 * packages unless a case says otherwise); `fake` adds to the fake's config.
 */
function fixture({
  lock,
  installed = null,
  record = lock,
  fake = {},
  repo = true,
}) {
  const root = makeTempDir('sync-deps-');
  if (repo) git(root, 'init', '-q', '-b', 'main');
  writeLock(root, lock);
  if (installed) writeRecord(root, installed);
  copyWithImports(SCRIPT, root);
  const pipe = repo
    ? gatePipeName(git(root, 'rev-parse', '--git-common-dir'), root)
    : '';
  const npm = installFakeNpm({ pipe, record, ...fake });
  return { root, pipe, ...npm };
}

const pathKey =
  Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ??
  'PATH';

/**
 * Start the fixture's script in `cwd`. Resolves (`done`) with the exit code and
 * what it printed; `output()` is what it has printed so far. Killed, and
 * rejected, after RUN_TIMEOUT.
 */
function startSync(fx, args = [], { cwd = fx.root } = {}) {
  const child = realSpawn(
    process.execPath,
    [path.join(fx.root, 'scripts', 'sync-deps.mjs'), ...args],
    {
      cwd,
      env: cleanEnv({
        [pathKey]: `${fx.binDir}${path.delimiter}${process.env[pathKey]}`,
        FAKE_NPM_CONFIG: fx.configFile,
        // What `npm run` exports into its children: the sync must not hand it
        // to npm ci.
        npm_config_allow_scripts: 'true',
      }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (text) => {
    out += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text) => {
    err += text;
  });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(
          `sync-deps did not finish in ${RUN_TIMEOUT / 1000} s; output so far:\n${out}${err}`,
        ),
      );
    }, RUN_TIMEOUT);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });
  return { done, output: () => out + err };
}

/** Run the fixture's script to the end. */
const runSync = (fx, args, options) => startSync(fx, args, options).done;

/** Poll until `predicate()` holds. */
async function until(predicate, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The gate locks this file's tests hold, released after each test. */
const heldLocks = [];

afterEach(async () => {
  for (const lock of heldLocks.splice(0)) await lock.release();
  vi.mocked(spawn).mockClear();
});

/** Hold the fixture's gate lock from this process, as another gate would. */
async function holdLock(fx) {
  const lock = await acquireGateLock({
    pipeName: fx.pipe,
    holder: { worktree: 'the test' },
    onWait: () => {},
  });
  heldLocks.push(lock);
  return lock;
}

/** Fails unless the fixture's gate lock can be taken within a few seconds. */
async function expectLockFree(fx) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error('the gate lock was still held 10 s after the run')),
      10_000,
    );
  });
  const lock = await Promise.race([
    acquireGateLock({
      pipeName: fx.pipe,
      holder: { worktree: 'the probe' },
      onWait: () => {},
    }),
    timeout,
  ]).finally(() => clearTimeout(timer));
  await lock.release();
}

/** A line the script logged: timestamped and prefixed, as the hook's are. */
const logged = (message) =>
  new RegExp(
    `^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d sync-deps: ${message}`,
    'm',
  );

describe('when node_modules is in step with the lock', () => {
  it('logs "deps in sync" and exits 0 without taking the lock, even while another gate holds it', async () => {
    const fx = fixture({ lock: LOCK_A, installed: LOCK_A });
    await holdLock(fx);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toMatch(logged('deps in sync'));
    expect(stdout).not.toContain('waiting for the gate');
    expect(fx.calls()).toEqual([]);
  });
});

describe('when node_modules is stale', () => {
  it('runs `npm ci --no-audit --no-fund` once, in its own root, and logs how many packages changed', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toMatch(logged('synced, 2 packages changed'));
    const calls = fx.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['ci', '--no-audit', '--no-fund']);
    expect(path.relative(calls[0].cwd, fx.root)).toBe('');
    // npm's own output is echoed into the log.
    expect(stdout).toContain('fake npm ci --no-audit --no-fund');
    // The check's lines say what was stale; its "Fix:" advice (run npm ci by
    // hand) would only confuse a log that shows the sync doing just that.
    expect(stdout).toContain(
      'x: installed 1.0.0, package-lock.json wants 2.0.0',
    );
    expect(stdout).toContain('z: not installed, package-lock.json wants 1.0.0');
    expect(stdout).not.toContain('Fix:');
    // And the install really is in step now.
    expect(checkDepsSync(fx.root)).toEqual({ level: 'ok', lines: [] });
    await expectLockFree(fx);
  });

  it('runs npm ci with the gate lock held, under the holder name waiting gates are shown, and without npm_config_allow_scripts', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });

    await runSync(fx);

    const [call] = fx.calls();
    expect(call.holder).toMatchObject({ worktree: HOLDER(fx.root) });
    expect(Number.isInteger(call.holder.pid)).toBe(true);
    // The test set it for the script; npm ci must not see it.
    expect(call.allowScripts).toBeNull();
  });

  it('says it is waiting for the gate while another gate holds the lock, then runs npm ci', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const other = await holdLock(fx);

    const run = startSync(fx);
    await until(
      () => run.output().includes('waiting for the gate in the test'),
      'the sync to say it is waiting',
    );
    expect(fx.calls()).toEqual([]);
    await other.release();
    const { code, stdout } = await run.done;

    expect(code).toBe(0);
    expect(stdout).toMatch(
      logged('review-gate: waiting for the gate in the test'),
    );
    expect(fx.calls()).toHaveLength(1);
  });

  it('finds the install in step when it gets the lock, if the sync that held it brought it in step, and runs no npm', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const other = await holdLock(fx);

    const run = startSync(fx);
    await until(
      () => run.output().includes('waiting for the gate'),
      'the sync to say it is waiting',
    );
    // What the sync that held the lock left behind.
    writeRecord(fx.root, LOCK_B);
    await other.release();
    const { code, stdout } = await run.done;

    expect(code).toBe(0);
    expect(stdout).toMatch(logged('deps in sync'));
    expect(fx.calls()).toEqual([]);
  });

  it('syncs the root its own file sits in, whatever folder it is started from', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const bystander = fixture({ lock: LOCK_B, installed: LOCK_A });

    const { code } = await runSync(fx, [], { cwd: bystander.root });

    expect(code).toBe(0);
    expect(path.relative(fx.calls()[0].cwd, fx.root)).toBe('');
    expect(checkDepsSync(fx.root).level).toBe('ok');
    // The folder it was started in is untouched.
    expect(bystander.calls()).toEqual([]);
    expect(checkDepsSync(bystander.root).level).toBe('fail');
  });

  it('installs when there is no node_modules, which npm ci creates', async () => {
    const fx = fixture({ lock: LOCK_B });
    expect(existsSync(path.join(fx.root, 'node_modules'))).toBe(false);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toMatch(logged('synced'));
    expect(fx.calls()).toHaveLength(1);
    expect(checkDepsSync(fx.root).level).toBe('ok');
  });

  it('installs, and does not refuse, when node_modules is a real folder of tool caches only', async () => {
    const fx = fixture({ lock: LOCK_B });
    put(fx.root, 'node_modules/.vite/vitest/results.json', '{}');

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).not.toContain('refused');
    expect(fx.calls()).toHaveLength(1);
    expect(checkDepsSync(fx.root).level).toBe('ok');
  });

  it('removes the folders earlier syncs moved files into, before its first attempt', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const old = put(
      fx.root,
      '.npm-ci-moved/2026-11-30T10-00-00.000Z/@esbuild/win32-x64/esbuild.exe',
    );

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(
      existsSync(
        path.join(fx.root, '.npm-ci-moved', '2026-11-30T10-00-00.000Z'),
      ),
    ).toBe(false);
    expect(stdout).toMatch(logged('removed 1 folder'));
  });
});

describe('when npm ci fails on files that are held open', () => {
  const NATIVE = '@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node';
  const EXE = '@esbuild/win32-x64/esbuild.exe';

  it('sweeps node_modules after EPERM on a .node and an .exe, retries once, and syncs', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { held: [NATIVE, EXE] },
    });
    put(fx.root, `node_modules/${NATIVE}`);
    put(fx.root, `node_modules/${EXE}`);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    // The fake npm fails for as long as a held file is in node_modules and
    // names only the first, so the second call succeeding means the sweep
    // dealt with both, not just the one it named.
    expect(fx.calls()).toHaveLength(2);
    expect(stdout).toContain('npm error code EPERM');
    expect(stdout).toMatch(logged('npm ci, attempt 1 of 3'));
    expect(stdout).toMatch(logged('npm ci, attempt 2 of 3'));
    expect(stdout).toMatch(logged('npm ci hit EPERM or EBUSY'));
    expect(stdout).toMatch(logged('swept node_modules: deleted 2 files'));
    expect(stdout).toMatch(logged('synced'));
    expect(checkDepsSync(fx.root).level).toBe('ok');
    await expectLockFree(fx);
  });

  it('treats EBUSY the same way', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { held: [NATIVE], code: 'EBUSY' },
    });
    put(fx.root, `node_modules/${NATIVE}`);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toContain('npm error code EBUSY');
    expect(fx.calls()).toHaveLength(2);
  });

  it('gives up after 3 attempts when EPERM comes back every time, logs it, exits 1 and frees the lock', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { eperm: 'always' },
    });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(fx.calls()).toHaveLength(3);
    expect(stdout).toMatch(logged('npm ci, attempt 3 of 3'));
    expect(stdout).not.toContain('attempt 4');
    expect(stdout).toMatch(
      logged('failed: npm ci hit EPERM or EBUSY on all 3 attempts'),
    );
    expect(stdout).toMatch(
      logged('failed: the install step exited with code 1'),
    );
    // Still out of step: the next run says so.
    expect(checkDepsSync(fx.root).level).toBe('fail');
    await expectLockFree(fx);
  });
});

describe('when the sync cannot finish', () => {
  it('stops at once, without a retry, when npm ci fails for another reason, and shows npm output', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { fail: { code: 1, text: 'npm error code E404' } },
    });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(fx.calls()).toHaveLength(1);
    expect(stdout).toContain('npm error code E404');
    expect(stdout).toMatch(logged('failed: npm ci exited with code 1'));
    expect(stdout).toMatch(
      logged('failed: the install step exited with code 1'),
    );
    await expectLockFree(fx);
  });

  it("fails, with the check's own lines, when npm ci exits 0 but node_modules is still out of step", async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      // The install the fake writes lags the lock.
      record: LOCK_A,
    });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(stdout).toMatch(
      logged('failed: npm ci finished, but node_modules is still out of step'),
    );
    expect(stdout).toContain(
      'x: installed 1.0.0, package-lock.json wants 2.0.0',
    );
    expect(stdout).not.toMatch(logged('synced'));
  });

  it('exits 1 and says why when the gate lock cannot be named (no git repository)', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A, repo: false });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(stdout).toMatch(logged('failed: git .*rev-parse'));
    expect(fx.calls()).toEqual([]);
  });
});

describe('a node_modules that is a link', () => {
  function linkedFixture() {
    const fx = fixture({ lock: LOCK_B });
    const shared = makeTempDir('sync-deps-shared-');
    const kept = put(shared, 'x/index.js', 'shared install');
    symlinkSync(shared, path.join(fx.root, 'node_modules'), 'junction');
    return { fx, shared, kept };
  }

  it('is refused before the lock is taken and before npm runs, and the folder behind it is untouched', async () => {
    const { fx, shared, kept } = linkedFixture();
    // Held by another gate: a refusal that tried the lock first would wait.
    await holdLock(fx);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(stdout).toMatch(logged('refused: .*node_modules is a link to'));
    expect(stdout).toContain(shared);
    expect(stdout).not.toContain('waiting for the gate');
    expect(fx.calls()).toEqual([]);
    expect(readFileSync(kept, 'utf8')).toBe('shared install');
  });

  it('is refused too when the link points nowhere any more, with the advice to remove it', async () => {
    const fx = fixture({ lock: LOCK_B });
    const gone = makeTempDir('sync-deps-gone-');
    symlinkSync(gone, path.join(fx.root, 'node_modules'), 'junction');
    rmdirSync(gone);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(stdout).toMatch(
      logged('refused: .*node_modules is a link whose target is gone'),
    );
    expect(stdout).toContain('unlink node_modules');
    expect(fx.calls()).toEqual([]);
  });

  it('is refused in --install mode too, so a direct run cannot run npm ci through it', async () => {
    const { fx, kept } = linkedFixture();

    const { code, stdout } = await runSync(fx, ['--install']);

    expect(code).toBe(1);
    expect(stdout).toMatch(logged('refused: '));
    expect(fx.calls()).toEqual([]);
    expect(readFileSync(kept, 'utf8')).toBe('shared install');
  });
});

describe('--detach --log', () => {
  it('returns while its child still runs, and the child appends to the log', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { waitFor: true },
    });
    const logFile = path.join(fx.root, '.claude', 'main-ff.log');
    mkdirSync(path.dirname(logFile), { recursive: true });
    writeFileSync(
      logFile,
      '2026-12-03 09:00:00 updated main aaaaaaaa..bbbbbbbb\n',
    );

    const { code } = await runSync(fx, ['--detach', '--log', logFile]);

    // The script has ended; its child is blocked in the fake npm, which waits
    // for the release file.
    expect(code).toBe(0);
    await until(
      () => fx.calls().length === 1,
      'the detached sync to reach npm',
    );
    expect(readFileSync(logFile, 'utf8')).not.toContain('synced');

    writeFileSync(fx.releaseFile, '');
    await until(
      () => readFileSync(logFile, 'utf8').includes('synced'),
      'the detached sync to finish',
    );

    const text = readFileSync(logFile, 'utf8');
    expect(
      text.startsWith('2026-12-03 09:00:00 updated main aaaaaaaa..bbbbbbbb\n'),
    ).toBe(true);
    expect(text).toMatch(logged('synced, 2 packages changed'));
    expect(fx.calls()).toHaveLength(1);
    expect(checkDepsSync(fx.root).level).toBe('ok');
  });

  it.each([
    ['an unknown option', ['--bogus']],
    ['--detach without --log', ['--detach']],
    ['--log without --detach', ['--log', 'x.log']],
    ['--log with no file', ['--detach', '--log']],
    ['--install with --detach', ['--install', '--detach', '--log', 'x.log']],
  ])(
    'refuses %s with the usage line and exit 2, and runs nothing',
    async (_label, args) => {
      const fx = fixture({ lock: LOCK_B, installed: LOCK_A });

      const { code, stdout } = await runSync(fx, args);

      expect(code).toBe(2);
      expect(stdout).toContain('usage: node scripts/sync-deps.mjs');
      expect(fx.calls()).toEqual([]);
    },
  );
});

describe('the spawn forms', () => {
  it('runs the real npm --version through the form the script uses for npm ci, and exits 0', async () => {
    let output = '';
    const cwd = makeTempDir('sync-deps-probe-');

    const result = await runShell('npm --version', {
      cwd,
      env: npmEnv(),
      onOutput: (text) => {
        output += text;
      },
    });

    expect(result).toEqual({ code: 0, signal: null, held: false });
    expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/);
    // One command string, the shell, no console window, output piped for the
    // echo and the scan.
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith('npm --version', {
      cwd,
      env: expect.any(Object),
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  });

  it('flags output that names EPERM or EBUSY, even when the code is split across two pieces', async () => {
    const cwd = makeTempDir('sync-deps-held-');
    const script = put(
      cwd,
      'say.mjs',
      "process.stderr.write('npm error code EP'); setTimeout(() => process.stderr.write('ERM\\n'), 150);",
    );

    const result = await runShell(`"${process.execPath}" "${script}"`, {
      cwd,
      env: npmEnv(),
      onOutput: () => {},
    });

    expect(result).toMatchObject({ code: 0, held: true });
  });

  it('rejects, naming the cause, when the shell cannot be started (no such folder)', async () => {
    const missing = path.join(makeTempDir('sync-deps-nowhere-'), 'gone');

    await expect(
      runShell('npm --version', {
        cwd: missing,
        env: npmEnv(),
        onOutput: () => {},
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it("passes the command's exit code through", async () => {
    const cwd = makeTempDir('sync-deps-exit-');
    const script = put(cwd, 'exit.mjs', 'process.exit(7);');

    const result = await runShell(`"${process.execPath}" "${script}"`, {
      cwd,
      env: npmEnv(),
      onOutput: () => {},
    });

    expect(result).toMatchObject({ code: 7, held: false });
  });

  it('does not flag words that merely contain a code', async () => {
    const cwd = makeTempDir('sync-deps-not-held-');
    const script = put(
      cwd,
      'say.mjs',
      "console.log('SUPERPERMANENT EBUSYNESS');",
    );

    const result = await runShell(`"${process.execPath}" "${script}"`, {
      cwd,
      env: npmEnv(),
      onOutput: () => {},
    });

    expect(result.held).toBe(false);
  });

  it('npmEnv drops npm_config_allow_scripts in any case and spelling, and keeps the rest', () => {
    // Set by hand and put back by hand: vi.unstubAllEnvs would also undo the
    // git config isolation setupScratchGit stubs for the whole file.
    const names = [
      'npm_config_allow_scripts',
      'NPM_CONFIG_ALLOW-SCRIPTS',
      'SYNC_DEPS_KEEP_ME',
    ];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = 'yes';
    try {
      const env = npmEnv();

      expect(
        Object.keys(env).filter(
          (name) =>
            name.toUpperCase().replaceAll('-', '_') ===
            'NPM_CONFIG_ALLOW_SCRIPTS',
        ),
      ).toEqual([]);
      expect(env.SYNC_DEPS_KEEP_ME).toBe('yes');
    } finally {
      names.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
    }
  });

  it('starts the detached child in its own session, with no console window and the log as stdout and stderr', async () => {
    const cwd = makeTempDir('sync-deps-detach-');
    const script = put(
      cwd,
      'child.mjs',
      "console.log('hello from the detached child');",
    );
    const logFile = path.join(cwd, 'logs', 'nested', 'sync.log');

    const pid = await startDetached(script, logFile, cwd);

    expect(Number.isInteger(pid)).toBe(true);
    const [file, args, options] = vi.mocked(spawn).mock.calls[0];
    expect(file).toBe(process.execPath);
    expect(args).toEqual([script]);
    expect(options).toMatchObject({ cwd, detached: true, windowsHide: true });
    expect(options.stdio[0]).toBe('ignore');
    expect(Number.isInteger(options.stdio[1])).toBe(true);
    expect(options.stdio[2]).toBe(options.stdio[1]);
    await until(
      () =>
        existsSync(logFile) &&
        readFileSync(logFile, 'utf8').includes('hello from the detached child'),
      'the detached child to write to the log',
    );
  });

  it('rejects, and leaves no log behind it open, when the child cannot be started (no such folder)', async () => {
    const dir = makeTempDir('sync-deps-nostart-');
    const logFile = path.join(dir, 'sync.log');

    await expect(
      startDetached(
        path.join(dir, 'child.mjs'),
        logFile,
        path.join(dir, 'gone'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    // The log was opened for the child: it exists, empty, and is closed (it can
    // be removed at once, which an open handle would stop on Windows).
    expect(readFileSync(logFile, 'utf8')).toBe('');
    rmSync(logFile);
    expect(existsSync(logFile)).toBe(false);
  });

  it('lets a caller that does not end the process itself end while the detached child still runs', async () => {
    // The sync ends its process with process.exit, which hides a missing
    // unref(); this caller does not, so it ends only when nothing keeps its
    // event loop alive.
    const dir = makeTempDir('sync-deps-unref-');
    const release = path.join(dir, 'release');
    const logFile = path.join(dir, 'child.log');
    const child = put(
      dir,
      'child.mjs',
      [
        "import { existsSync } from 'node:fs';",
        // Bounded, so a regression fails in seconds, not on the test timeout.
        'const until = Date.now() + 8000;',
        `while (!existsSync(${JSON.stringify(release)}) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));`,
        "console.log('child done');",
      ].join('\n'),
    );
    const caller = put(
      dir,
      'caller.mjs',
      [
        `import { startDetached } from ${JSON.stringify(pathToFileURL(path.join(HERE, 'sync-spawn.mjs')).href)};`,
        `await startDetached(${JSON.stringify(child)}, ${JSON.stringify(logFile)}, ${JSON.stringify(dir)});`,
      ].join('\n'),
    );

    const run = realSpawn(process.execPath, [caller], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const ended = await new Promise((resolve, reject) => {
      run.once('error', reject);
      run.once('exit', (code) => resolve(code));
    });

    expect(ended).toBe(0);
    expect(readFileSync(logFile, 'utf8')).not.toContain('child done');
    writeFileSync(release, '');
    await until(
      () => readFileSync(logFile, 'utf8').includes('child done'),
      'the detached child to finish',
    );
  });
});
