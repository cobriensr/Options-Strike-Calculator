// @vitest-environment node

/**
 * Tests for scripts/sync-deps.mjs: after a push fast-forwards the main folder,
 * bring its node_modules in step with package-lock.json under both of the
 * machine-wide gate locks, the main lock and the small lane. Design:
 * docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 2: sync the main
 * folder after a push"); the small lane:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3.
 *
 * The script takes its root from its own path, so each case copies it and the
 * modules it imports into a fixture checkout under the OS temp dir (a real
 * `git init`, so the lock names come from the fixture's git directory and are
 * not the real gate's: the gate running this test holds one of those). The
 * fixture's `npm` is a fake first on PATH (`npm.cmd` on Windows, `npm` on
 * Linux) that records how it was called, who held the gate lock and the small
 * lane at the time, and either writes the install the lock asks for, fails
 * with EPERM while a named file is still in node_modules, or fails some other
 * way.
 *
 * What a test box cannot do is hold a file open so that it cannot be
 * deleted: Node on Windows opens files so they can still be deleted, and
 * Linux deletes open files. Most end-to-end EPERM cases therefore check "the
 * fake npm reports EPERM, the sweep runs, the retry succeeds". The cases that
 * need a file the sweep cannot delete (its move aside, a stuck file, an old
 * folder that is still held) preload a small module into the install step's
 * own process (`NODE_OPTIONS=--import=...`) that makes `unlinkSync` and
 * `rmSync` throw for named paths; the move itself is the real `renameSync`.
 * The sweep and the cleanup are also tested one by one in npm-sweep.test.mjs,
 * with a `node:fs` partial mock.
 *
 * One test at the end is unmocked: the spawn form the script uses for `npm
 * ci` runs the real `npm --version`.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDepsSync } from './deps-sync.mjs';
import {
  HOLD_CAP_MS,
  WAIT_CAP_MS,
  acquireGateLock,
  gatePipeName,
  lanePipeName,
} from './gate-lock.mjs';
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

/**
 * How long one run of the script may take before the test kills it: a run
 * takes a second or two, and a regression that hangs it would otherwise hold
 * the gate's spawn group for as long as this lasts, once per test.
 */
const RUN_TIMEOUT = 30_000;

/**
 * The same, for a test whose pass condition is that the run does NOT wait for
 * the gate lock the test holds: a run that waits is a failure, and 15 s says
 * so without the full RUN_TIMEOUT.
 */
const NO_WAIT_TIMEOUT = 15_000;

/**
 * What the wait cap is shortened to where a test makes the sync give up on the
 * small lane. The cap clock starts when the sync queues for the lane, and the
 * holder's line has to arrive and be read before it fires for the message to
 * name the holder; on a machine other sessions are loading that can take
 * seconds, so this is generous (as FAST_CAP_MS in review-gate.cli.test.mjs).
 */
const FAST_CAP_MS = 5_000;

/** The main lock's hold cap in minutes: what sync-deps runs under on both pipes. */
const MAIN_CAP_MIN = HOLD_CAP_MS / 60_000;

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
//            gate would, and records it (`holder`)
//   lanePipe the small lane's name: the same (`laneHolder`)
//   waitFor  a file the fake waits for (up to 30 s) before it acts
//   fail     { code, text }: print text on stderr and exit with code
//   held     paths below node_modules that npm cannot delete while they exist
//   plant    [{ call, rel, text }]: on its call number `call` (1 is the first),
//            write `text` to `rel` below node_modules before it looks at `held`
//   eperm    'always': fail with EPERM whatever is in node_modules
//   code     EPERM (default), EBUSY or ENOTEMPTY, the code npm names
//   record   the packages map a successful `npm ci` installs
// It removes whole folders (what npm ci does to node_modules), so the first
// thing it does is refuse to run anywhere but below the OS temp dir (real
// paths compared): a fixture that ever pointed it at a real checkout would
// otherwise empty that checkout's install.
const FAKE_NPM_SOURCE = [
  "import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';",
  "import net from 'node:net';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  "const config = JSON.parse(readFileSync(process.env.FAKE_NPM_CONFIG, 'utf8'));",
  'const cwd = process.cwd();',
  'const belowTemp = path.relative(realpathSync.native(os.tmpdir()), realpathSync.native(cwd));',
  "if (belowTemp === '' || belowTemp === '..' || belowTemp.startsWith('..' + path.sep) || path.isAbsolute(belowTemp)) {",
  "  process.stderr.write('fake npm: refusing to run in ' + cwd + ', which is not below the temp dir\\n');",
  '  process.exit(99);',
  '}',
  "const modules = path.join(cwd, 'node_modules');",
  'function readHolder(pipe) {',
  '  return new Promise((resolve) => {',
  '    if (!pipe) { resolve(null); return; }',
  '    const socket = net.connect(pipe);',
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
  'const holder = await readHolder(config.pipe);',
  'const laneHolder = await readHolder(config.lanePipe);',
  "appendFileSync(config.calls, JSON.stringify({ args: process.argv.slice(2), cwd, allowScripts: process.env.npm_config_allow_scripts ?? null, holder, laneHolder }) + '\\n');",
  'if (config.waitFor) {',
  '  const until = Date.now() + 30000;',
  '  while (!existsSync(config.waitFor) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));',
  '}',
  "process.stdout.write('fake npm ' + process.argv.slice(2).join(' ') + '\\n');",
  'if (config.fail) {',
  "  process.stderr.write(config.fail.text + '\\n');",
  '  process.exit(config.fail.code);',
  '}',
  "const callNumber = readFileSync(config.calls, 'utf8').split('\\n').filter((line) => line !== '').length;",
  'for (const item of config.plant || []) {',
  '  if (item.call !== callNumber) continue;',
  '  const planted = path.join(modules, item.rel);',
  '  mkdirSync(path.dirname(planted), { recursive: true });',
  '  writeFileSync(planted, item.text);',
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
  "  const syscall = code === 'ENOTEMPTY' ? 'rmdir' : 'unlink';",
  "  const reason = code === 'ENOTEMPTY' ? 'directory not empty' : 'operation not permitted';",
  '  // As npm 11 does (lib/utils/display.js): with color on, every word of the',
  '  // failure line is wrapped in its own escape codes. A `--color=false` on the',
  '  // command line beats `npm_config_color=always` in the environment.',
  "  const colored = process.env.npm_config_color === 'always' && !process.argv.includes('--color=false');",
  "  const paint = (word, open, close) => (colored ? '\\u001b[' + open + 'm' + word + '\\u001b[' + close + 'm' : word);",
  "  const failureLine = [paint('npm', 1, 22), paint('error', 31, 39), paint('code', 94, 39), code].join(' ');",
  "  process.stderr.write([failureLine, 'npm error syscall ' + syscall, 'npm error path ' + named, 'npm error ' + code + ': ' + reason + ', ' + syscall + ' ' + named, ''].join('\\n'));",
  '  process.exit(1);',
  '}',
  'rmSync(modules, { recursive: true, force: true });',
  'for (const key of Object.keys(config.record)) mkdirSync(path.join(cwd, key), { recursive: true });',
  'mkdirSync(modules, { recursive: true });',
  "writeFileSync(path.join(modules, '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: config.record }));",
].join('\n');

// A module the install step preloads (`NODE_OPTIONS=--import=...`) to make a
// file undeletable, which a test box cannot do for real: Node on Windows opens
// files so that they can still be deleted, and Linux deletes open files. It
// patches `unlinkSync` and `rmSync` of the install step's own process only, so
// everything else the script does (the real `renameSync` that moves the file
// aside, the real folder removal) runs as in production. Rules come from the
// JSON in SYNC_TEST_FS_FAULTS:
//   unlink  [{ endsWith, code }]: unlinkSync of a path ending in `endsWith`
//           (with `/` for the separator) throws `code`
//   rm      the same for rmSync
//   readdir the same for readdirSync
const FS_FAULTS_SOURCE = [
  "import fs from 'node:fs';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "import path from 'node:path';",
  "if ((process.argv[1] ?? '').endsWith('sync-deps.mjs') && process.argv.includes('--install')) {",
  '  const faults = JSON.parse(process.env.SYNC_TEST_FS_FAULTS);',
  "  const codeFor = (rules, file) => (rules ?? []).find((rule) => String(file).split(path.sep).join('/').endsWith(rule.endsWith))?.code;",
  '  const patch = (name, rules) => {',
  '    const real = fs[name];',
  '    fs[name] = (file, ...rest) => {',
  '      const code = codeFor(rules, file);',
  "      if (code) throw Object.assign(new Error(code + ': simulated, ' + name + ' ' + file), { code });",
  '      return real(file, ...rest);',
  '    };',
  '  };',
  "  patch('unlinkSync', faults.unlink);",
  "  patch('rmSync', faults.rm);",
  "  patch('readdirSync', faults.readdir);",
  '  syncBuiltinESMExports();',
  '}',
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
  writeFileSync(path.join(dir, 'fs-faults.mjs'), FS_FAULTS_SOURCE);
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
    faultsUrl: pathToFileURL(path.join(dir, 'fs-faults.mjs')).href,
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
  const commonDir = repo ? git(root, 'rev-parse', '--git-common-dir') : '';
  const pipe = repo ? gatePipeName(commonDir, root) : '';
  const lanePipe = repo ? lanePipeName(commonDir, root) : '';
  const npm = installFakeNpm({ pipe, lanePipe, record, ...fake });
  return { root, pipe, lanePipe, ...npm };
}

const pathKey =
  Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ??
  'PATH';

/**
 * Start the fixture's script in `cwd`. Resolves (`done`) with the exit code and
 * what it printed; `output()` is what it has printed so far, and `child` is the
 * script's process. Killed, and rejected, after `timeoutMs`. `faults` ({
 * unlink, rm, readdir }, see FS_FAULTS_SOURCE) makes the install step's
 * `unlinkSync`, `rmSync` and `readdirSync` fail for the paths named. `env` is
 * added to the script's environment, and so to the fake npm's. `nodeArgs` (a
 * `--require` preload) go before the script on its own command line, so the
 * `--install` child it starts does not get them, as it would through
 * NODE_OPTIONS.
 */
function startSync(
  fx,
  args = [],
  {
    cwd = fx.root,
    timeoutMs = RUN_TIMEOUT,
    faults = null,
    env = {},
    nodeArgs = [],
  } = {},
) {
  const child = realSpawn(
    process.execPath,
    [...nodeArgs, path.join(fx.root, 'scripts', 'sync-deps.mjs'), ...args],
    {
      cwd,
      env: cleanEnv({
        [pathKey]: `${fx.binDir}${path.delimiter}${process.env[pathKey]}`,
        FAKE_NPM_CONFIG: fx.configFile,
        // What `npm run` exports into its children: the sync must not hand it
        // to npm ci.
        npm_config_allow_scripts: 'true',
        ...env,
        ...(faults === null
          ? {}
          : {
              NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${fx.faultsUrl}`,
              SYNC_TEST_FS_FAULTS: JSON.stringify(faults),
            }),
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
          `sync-deps did not finish in ${timeoutMs / 1000} s; output so far:\n${out}${err}`,
        ),
      );
    }, timeoutMs);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });
  return { child, done, output: () => out + err };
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

/**
 * What lets a lingering sync (`lingerPreload`) leave, run after each test
 * whether it passed or failed, so no sync outlives its test.
 */
const lingerReleases = [];

afterEach(async () => {
  for (const release of lingerReleases.splice(0)) release();
  for (const lock of heldLocks.splice(0)) await lock.release();
  vi.mocked(spawn).mockClear();
});

/**
 * Hold one of the fixture's locks from this process, as another gate would:
 * the gate lock, or the small lane when `pipeName` is `fx.lanePipe`.
 */
async function holdLock(fx, pipeName = fx.pipe) {
  const lock = await acquireGateLock({
    pipeName,
    holder: { worktree: 'the test' },
    onWait: () => {},
  });
  heldLocks.push(lock);
  return lock;
}

/**
 * Fails unless one of the fixture's locks (the gate lock unless `pipeName`
 * says otherwise) can be taken within a few seconds.
 */
async function expectLockFree(fx, pipeName = fx.pipe) {
  const what = pipeName === fx.lanePipe ? 'the small lane' : 'the gate lock';
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} was still held 10 s after the run`)),
      10_000,
    );
  });
  const lock = await Promise.race([
    acquireGateLock({
      pipeName,
      holder: { worktree: 'the probe' },
      onWait: () => {},
    }),
    timeout,
  ]).finally(() => clearTimeout(timer));
  await lock.release();
}

/**
 * The holder line of the lock named `pipeName`, parsed, as a waiting gate
 * reads it; null when nobody answers within a few seconds.
 */
function readHolderLine(pipeName) {
  return new Promise((resolve) => {
    const socket = net.connect(pipeName);
    let text = '';
    const finish = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 5_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end !== -1) finish(JSON.parse(text.slice(0, end)));
    });
    socket.on('error', () => finish(null));
  });
}

/**
 * A `--require` preload for the sync's own command line that keeps its process
 * up after its work is done, until `release()` (or the end of the test): it
 * turns `process.exit` into setting the exit code, and an interval holds the
 * event loop open. So while it lingers, a lock it still holds is one its code
 * never gave back; the OS would free it only at the exit. The same idea as
 * `gatePreload`'s PRELOAD_LINGER_UNTIL in review-gate.plan.cli.test.mjs.
 */
function lingerPreload() {
  const dir = makeTempDir('sync-deps-linger-');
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
  lingerReleases.push(release);
  return { preload, release };
}

/**
 * A `--require` preload for the sync's own command line that cuts the lock
 * wait cap (WAIT_CAP_MS, 120 min) to FAST_CAP_MS, as the fail-closed test in
 * review-gate.cli.test.mjs does. It changes nothing else, and only setTimeout
 * calls of exactly the cap's length.
 */
function fastWaitCapPreload() {
  const preload = path.join(
    makeTempDir('sync-deps-fast-cap-'),
    'fast-wait-cap.cjs',
  );
  writeFileSync(
    preload,
    [
      'const realSetTimeout = globalThis.setTimeout;',
      'globalThis.setTimeout = (fn, ms, ...rest) =>',
      `  realSetTimeout(fn, ms === ${WAIT_CAP_MS} ? ${FAST_CAP_MS} : ms, ...rest);`,
    ].join('\n'),
  );
  return preload;
}

/** A line the script logged: timestamped and prefixed, as the hook's are. */
const logged = (message) =>
  new RegExp(
    `^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d sync-deps: ${message}`,
    'm',
  );

/**
 * Fails unless the log says `failure` and then, before anything else, the
 * install check's lines: at least one line of what is wrong, and its "Fix:"
 * advice. Before the install the sync leaves "Fix:" out (it is doing it), so
 * one anywhere ahead of the failure line is a failure too. Returns what the
 * check logged after the failure line, for the case's own assertions.
 */
function expectCheckAfter(stdout, failure) {
  const at = stdout.search(logged(failure));
  expect(at).toBeGreaterThan(-1);
  expect(stdout.slice(0, at)).not.toContain('Fix:');
  const after = stdout.slice(at);
  expect(after).toMatch(/^.* sync-deps: {3}(?!Fix:)\S/m);
  expect(after).toMatch(/^.* sync-deps: {3}Fix: /m);
  return after;
}

describe('when node_modules is in step with the lock', () => {
  it('logs "deps in sync" and exits 0 without taking the lock, even while another gate holds it', async () => {
    const fx = fixture({ lock: LOCK_A, installed: LOCK_A });
    await holdLock(fx);

    const { code, stdout } = await runSync(fx, [], {
      timeoutMs: NO_WAIT_TIMEOUT,
    });

    expect(code).toBe(0);
    expect(stdout).toMatch(logged('deps in sync'));
    expect(stdout).not.toContain('waiting for the gate');
    expect(fx.calls()).toEqual([]);
  });
});

describe('when node_modules is stale', () => {
  it('runs `npm ci --no-audit --no-fund --include=dev --color=false` once, in its own root, and logs how many packages changed', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toMatch(logged('synced, 2 packages changed'));
    const calls = fx.calls();
    expect(calls).toHaveLength(1);
    // --include=dev: the install is shared by every worktree's gate, which
    // needs vitest, eslint and tsc whatever NODE_ENV or `omit` the process
    // that started the sync had set. --color=false: npm colors every word of
    // its failure line when `color=always` is in an npmrc or the environment,
    // and the scan for `npm error code EPERM` would miss it.
    expect(calls[0].args).toEqual([
      'ci',
      '--no-audit',
      '--no-fund',
      '--include=dev',
      '--color=false',
    ]);
    expect(path.relative(calls[0].cwd, fx.root)).toBe('');
    // npm's own output is echoed into the log.
    expect(stdout).toContain(
      'fake npm ci --no-audit --no-fund --include=dev --color=false',
    );
    // The check's lines say what was stale; its "Fix:" advice (run the sync by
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

  it('keeps an earlier folder it cannot remove because a file in it is still held, says so, and installs', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const heldName = '2026-11-30T10-00-00.000Z';
    const held = put(fx.root, `.npm-ci-moved/${heldName}/pkg/held.node`);
    const free = put(
      fx.root,
      '.npm-ci-moved/2026-11-29T10-00-00.000Z/pkg/free.node',
    );

    const { code, stdout } = await runSync(fx, [], {
      faults: {
        rm: [{ endsWith: `.npm-ci-moved/${heldName}`, code: 'EBUSY' }],
      },
    });

    expect(code).toBe(0);
    expect(stdout).toMatch(
      logged(`kept \\.npm-ci-moved/${heldName}: still held`),
    );
    expect(stdout).toMatch(logged('removed 1 folder'));
    expect(existsSync(held)).toBe(true);
    expect(existsSync(free)).toBe(false);
    expect(fx.calls()).toHaveLength(1);
    expect(stdout).toMatch(logged('synced'));
  });

  it('says plainly, with the code, that it cannot read .npm-ci-moved, and does not call it a held folder, then installs', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const old = put(fx.root, '.npm-ci-moved/2026-11-30T10-00-00.000Z/a.node');

    const { code, stdout } = await runSync(fx, [], {
      faults: { readdir: [{ endsWith: '.npm-ci-moved', code: 'EACCES' }] },
    });

    expect(code).toBe(0);
    expect(stdout).toMatch(
      logged(
        'left \\.npm-ci-moved alone: .*\\.npm-ci-moved cannot be read \\(EACCES\\)',
      ),
    );
    expect(stdout).not.toContain('still held');
    expect(stdout).not.toContain('.npm-ci-moved/.npm-ci-moved');
    // Nothing in it was touched.
    expect(existsSync(old)).toBe(true);
    expect(fx.calls()).toHaveLength(1);
    expect(stdout).toMatch(logged('synced'));
  });

  it('leaves a .npm-ci-moved that is a link alone, says so, and still installs', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const victim = makeTempDir('sync-deps-victim-');
    const keep = put(victim, 'sub/keep.txt', 'victim data');
    symlinkSync(victim, path.join(fx.root, '.npm-ci-moved'), 'junction');

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toMatch(
      logged('left \\.npm-ci-moved alone: .*\\.npm-ci-moved is a link'),
    );
    expect(stdout).not.toMatch(logged('removed '));
    // What the link points at is as it was.
    expect(readFileSync(keep, 'utf8')).toBe('victim data');
    expect(fx.calls()).toHaveLength(1);
    expect(stdout).toMatch(logged('synced'));
  });
});

// Spec: docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3.
// A gate in the small lane loads Vitest from the same shared install, so the
// sync holds the lane too: the main lock first, then the lane.
describe('the small lane', () => {
  it('runs npm ci with both the gate lock and the small lane held, under the same holder name', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toMatch(
      logged(
        'node_modules is out of step with package-lock.json; waiting for the gate lock and the small lane, then running npm ci',
      ),
    );
    const [call] = fx.calls();
    // One holder for both, under the main lock's 75 min cap: a gate waiting
    // on either is told who it is and the cap that bounds its wait.
    const holder = { worktree: HOLDER(fx.root), holdCapMin: MAIN_CAP_MIN };
    expect(call.holder).toMatchObject(holder);
    expect(call.laneHolder).toMatchObject(holder);
    expect(Number.isInteger(call.holder.pid)).toBe(true);
    expect(call.laneHolder.pid).toBe(call.holder.pid);
  });

  it('waits while another gate holds the small lane, saying so, and runs npm ci once it is released', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    const other = await holdLock(fx, fx.lanePipe);

    const run = startSync(fx);
    await until(
      () =>
        run
          .output()
          .includes(
            'review-gate: waiting for the gate (small lane) in the test',
          ),
      'the sync to say it is waiting for the small lane',
    );
    expect(fx.calls()).toEqual([]);
    // It took the gate lock first and keeps it while it waits: a full gate
    // that queues now waits behind the sync, not behind the lane's holder.
    expect(await readHolderLine(fx.pipe)).toMatchObject({
      worktree: HOLDER(fx.root),
      holdCapMin: MAIN_CAP_MIN,
    });
    await other.release();
    const { code, stdout } = await run.done;

    expect(code).toBe(0);
    expect(stdout).toMatch(
      logged('review-gate: waiting for the gate \\(small lane\\) in the test'),
    );
    expect(fx.calls()).toHaveLength(1);
  });

  it('gives up on the small lane after the wait cap, exits 1 and runs no npm', async () => {
    const fx = fixture({ lock: LOCK_B, installed: LOCK_A });
    await holdLock(fx, fx.lanePipe);
    const linger = lingerPreload();

    const run = startSync(fx, [], {
      nodeArgs: [
        '--require',
        fastWaitCapPreload(),
        '--require',
        linger.preload,
      ],
    });
    // Read below; caught here too, so a failure before that line leaves no
    // unhandled rejection when the run times out still lingering.
    run.done.catch(() => {});
    await until(
      () => run.output().includes('failed: review-gate: gave up after waiting'),
      'the sync to give up on the small lane',
    );

    expect(run.output()).toMatch(
      logged(
        `failed: review-gate: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate \\(small lane\\) in the test`,
      ),
    );
    // The gate lock it took first went back in code when the lane gave up:
    // the sync is still up, so the OS has not freed it.
    await expectLockFree(fx);
    expect(run.child.exitCode).toBeNull();
    linger.release();
    const { code } = await run.done;

    expect(code).toBe(1);
    expect(fx.calls()).toEqual([]);
  });

  it.each([
    ['passes', {}, 0, 'synced, 2 packages changed'],
    [
      'fails',
      { fail: { code: 1, text: 'npm error code E404' } },
      1,
      'failed: the install step exited with code 1',
    ],
  ])(
    'gives back both the gate lock and the small lane when the install %s, while its process is still up',
    async (_what, fake, expected, last) => {
      const fx = fixture({ lock: LOCK_B, installed: LOCK_A, fake });
      const linger = lingerPreload();

      const run = startSync(fx, [], {
        nodeArgs: ['--require', linger.preload],
      });
      // Read below; caught here too, as in the wait-cap case above.
      run.done.catch(() => {});
      await until(() => logged(last).test(run.output()), 'the install to end');

      // Both were held while npm ran, and both are free now, while the sync
      // lingers: only a release in code does that.
      expect(fx.calls()).toHaveLength(1);
      expect(fx.calls()[0].laneHolder).toMatchObject({
        worktree: HOLDER(fx.root),
      });
      await expectLockFree(fx);
      await expectLockFree(fx, fx.lanePipe);
      expect(run.child.exitCode).toBeNull();
      linger.release();
      const { code } = await run.done;

      expect(code).toBe(expected);
    },
  );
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
    expect(stdout).toMatch(logged('npm ci hit EPERM, EBUSY or ENOTEMPTY'));
    expect(stdout).toMatch(logged('swept node_modules: deleted 2 files'));
    expect(stdout).toMatch(logged('synced'));
    expect(checkDepsSync(fx.root).level).toBe('ok');
    await expectLockFree(fx);
  });

  // ENOTEMPTY: npm's delete is `fs.promises.rm` with no retries, and a folder
  // that something writes into while it is deleted (an unlocked Vite or Vitest
  // cache) fails with it. EACCES is not on the list.
  it.each(['EBUSY', 'ENOTEMPTY'])('treats %s the same way', async (name) => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { held: [NATIVE], code: name },
    });
    put(fx.root, `node_modules/${NATIVE}`);

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(0);
    expect(stdout).toContain(`npm error code ${name}`);
    expect(fx.calls()).toHaveLength(2);
    expect(stdout).toMatch(logged('swept node_modules'));
  });

  it("still sweeps and retries when npm_config_color=always is in the environment, which would color npm's failure line", async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { held: [NATIVE] },
    });
    put(fx.root, `node_modules/${NATIVE}`);

    const { code, stdout } = await runSync(fx, [], {
      env: { npm_config_color: 'always' },
    });

    expect(code).toBe(0);
    expect(fx.calls()).toHaveLength(2);
    // `--color=false` made npm print the plain line the scan looks for.
    expect(stdout).toContain('npm error code EPERM');
    expect(stdout).not.toContain('\u001b[');
    expect(stdout).toMatch(logged('swept node_modules'));
    expect(stdout).toMatch(logged('synced'));
  });

  it('does not sweep, or retry, when npm only warns about EPERM and then fails for another reason', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: {
        fail: {
          code: 1,
          text: [
            "npm warn cleanup Failed to remove some directories [ [ 'x', [Error: EPERM: operation not permitted, rmdir 'x'] ] ]",
            'npm error code EUSAGE',
          ].join('\n'),
        },
      },
    });
    const kept = put(fx.root, 'node_modules/x/index.js');

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(fx.calls()).toHaveLength(1);
    expect(stdout).not.toContain('swept node_modules');
    expect(stdout).toMatch(logged('failed: npm ci exited with code 1'));
    // An intact install stays intact.
    expect(existsSync(kept)).toBe(true);
  });

  // A held file keeps its place in node_modules, the way a real one does,
  // until the sweep renames it: the real renameSync, on a real file.
  describe('with a file that cannot be deleted (unlink is made to fail)', () => {
    it('moves it below .npm-ci-moved/<stamp>-1 with its path and bytes, then retries and syncs', async () => {
      const fx = fixture({
        lock: LOCK_B,
        installed: LOCK_A,
        fake: { held: [NATIVE] },
      });
      put(fx.root, `node_modules/${NATIVE}`, 'native bytes');

      const { code, stdout } = await runSync(fx, [], {
        faults: {
          unlink: [{ endsWith: `node_modules/${NATIVE}`, code: 'EPERM' }],
        },
      });

      expect(code).toBe(0);
      expect(fx.calls()).toHaveLength(2);
      const [folder] = readdirSync(path.join(fx.root, '.npm-ci-moved'));
      expect(folder).toMatch(/Z-1$/);
      expect(
        readFileSync(
          path.join(fx.root, '.npm-ci-moved', folder, ...NATIVE.split('/')),
          'utf8',
        ),
      ).toBe('native bytes');
      expect(stdout).toMatch(
        logged('swept node_modules: deleted 0 files, moved 1 aside to '),
      );
      expect(stdout).toContain(path.join(fx.root, '.npm-ci-moved', folder));
      expect(stdout).toMatch(logged('  moved @rollup[\\\\/]rollup-win32'));
      expect(stdout).toMatch(logged('synced'));
    });

    it('gives each sweep a folder of its own, so a second held file at the same path is not renamed over the first', async () => {
      const fx = fixture({
        lock: LOCK_B,
        installed: LOCK_A,
        fake: {
          held: [EXE],
          // Held again on the second attempt, at the same path.
          plant: [{ call: 2, rel: EXE, text: 'second' }],
        },
      });
      put(fx.root, `node_modules/${EXE}`, 'first');

      const { code } = await runSync(fx, [], {
        faults: {
          unlink: [{ endsWith: `node_modules/${EXE}`, code: 'EBUSY' }],
        },
      });

      expect(code).toBe(0);
      expect(fx.calls()).toHaveLength(3);
      const folders = readdirSync(path.join(fx.root, '.npm-ci-moved')).sort();
      expect(folders).toHaveLength(2);
      expect(folders[0]).toMatch(/Z-1$/);
      expect(folders[1]).toMatch(/Z-2$/);
      // One stamp for the whole sync, one suffix per sweep.
      expect(folders[0].replace(/-1$/, '')).toBe(folders[1].replace(/-2$/, ''));
      const read = (folder) =>
        readFileSync(
          path.join(fx.root, '.npm-ci-moved', folder, ...EXE.split('/')),
          'utf8',
        );
      expect(read(folders[0])).toBe('first');
      expect(read(folders[1])).toBe('second');
    });

    it('names a file it can neither delete nor move for another reason, and goes on', async () => {
      const LOCKED = '@rollup/rollup-win32-x64-msvc/locked.js';
      const fx = fixture({
        lock: LOCK_B,
        installed: LOCK_A,
        // Same top-level folder as the held file, so the fake npm leaves both.
        fake: { held: [NATIVE] },
      });
      put(fx.root, `node_modules/${NATIVE}`);
      put(fx.root, `node_modules/${LOCKED}`);

      const { code, stdout } = await runSync(fx, [], {
        faults: {
          unlink: [
            { endsWith: `node_modules/${NATIVE}`, code: 'EPERM' },
            { endsWith: `node_modules/${LOCKED}`, code: 'EACCES' },
          ],
        },
      });

      expect(code).toBe(0);
      expect(stdout).toMatch(logged('  could not clear .*locked\\.js: EACCES'));
      expect(stdout).toMatch(
        logged('swept node_modules: deleted 0 files, moved 1 aside'),
      );
      expect(fx.calls()).toHaveLength(2);
    });

    it('lists the first 10 files it moved and says how many more', async () => {
      const files = Array.from(
        { length: 12 },
        (_, index) => `pkg/f${String(index + 1).padStart(2, '0')}.node`,
      );
      const fx = fixture({
        lock: LOCK_B,
        installed: LOCK_A,
        fake: { held: files },
      });
      for (const file of files) put(fx.root, `node_modules/${file}`);

      const { code, stdout } = await runSync(fx, [], {
        faults: { unlink: [{ endsWith: '.node', code: 'EPERM' }] },
      });

      expect(code).toBe(0);
      expect(stdout).toMatch(
        logged('swept node_modules: deleted 0 files, moved 12 aside'),
      );
      expect(stdout.match(/sync-deps: {3}moved /g)).toHaveLength(10);
      expect(stdout).toMatch(logged('  \\.\\.\\. and 2 more'));
    });
  });

  it('exits 1 before moving anything when .npm-ci-moved is a link, and leaves the folder behind it alone', async () => {
    const fx = fixture({
      lock: LOCK_B,
      installed: LOCK_A,
      fake: { held: [NATIVE] },
    });
    const held = put(fx.root, `node_modules/${NATIVE}`, 'native bytes');
    const victim = makeTempDir('sync-deps-victim-');
    const keep = put(victim, 'sub/keep.txt', 'victim data');
    symlinkSync(victim, path.join(fx.root, '.npm-ci-moved'), 'junction');

    const { code, stdout } = await runSync(fx);

    expect(code).toBe(1);
    expect(stdout).toMatch(
      logged('failed: .*\\.npm-ci-moved is a link: not moving files into it'),
    );
    // The way out: remove the link without following it, then run the sync
    // again, detached and in the main folder, and wait for the log's last
    // line (a failed sync logs `failed`, not either success line).
    expect(stdout).toContain('unlink .npm-ci-moved');
    expect(stdout).toContain('never `rm -r`');
    expect(stdout).toContain(
      'then run `node scripts/sync-deps.mjs --detach --log .claude/main-ff.log` in the main folder again',
    );
    expect(stdout).toContain(
      'wait for `sync-deps: synced`, `sync-deps: deps in sync` or `sync-deps: failed` there',
    );
    // What is left of node_modules, and what to do about it, as for any other
    // failure that leaves the install out of step: the sweep threw here.
    const after = expectCheckAfter(
      stdout,
      'failed: .*\\.npm-ci-moved is a link',
    );
    expect(after).toContain('.package-lock.json is missing');
    expect(fx.calls()).toHaveLength(1);
    expect(readFileSync(held, 'utf8')).toBe('native bytes');
    expect(readFileSync(keep, 'utf8')).toBe('victim data');
    expect(readdirSync(victim)).toEqual(['sub']);
    await expectLockFree(fx);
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
      logged('failed: npm ci hit EPERM, EBUSY or ENOTEMPTY on all 3 attempts'),
    );
    expect(stdout).toMatch(
      logged('failed: the install step exited with code 1'),
    );
    // What the check says of the install the failed attempts left, and its
    // "Fix:" advice, come right after the failure line.
    expectCheckAfter(stdout, 'failed: npm ci hit EPERM, EBUSY or ENOTEMPTY on');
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
    // npm touched nothing, so the check names what is still stale, with its
    // "Fix:" advice, right after the failure line.
    const after = expectCheckAfter(stdout, 'failed: npm ci exited with code 1');
    expect(after).toContain(
      'x: installed 1.0.0, package-lock.json wants 2.0.0',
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
    // The "Fix:" advice is dropped from the log before the install (the sync
    // is doing it) and kept in the failure log, where it is what is left to do.
    const failedAt = stdout.search(logged('failed: npm ci finished'));
    expect(failedAt).toBeGreaterThan(0);
    expect(stdout.slice(0, failedAt)).not.toContain('Fix:');
    expect(stdout.slice(failedAt)).toMatch(/^.* sync-deps: {3}Fix: /m);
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

    const { code, stdout } = await runSync(fx, [], {
      timeoutMs: NO_WAIT_TIMEOUT,
    });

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
      // --install is runGate's step, which assumes the caller holds the gate
      // lock; the usage line does not offer it to a person.
      expect(stdout).not.toContain('--install');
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

  /**
   * What runShell makes of a command that writes each of `pieces` to stderr,
   * `gapMs` apart so that the reader gets them as separate chunks (chunks that
   * arrive together only make a split test weaker, never fail it).
   */
  async function scanPieces(pieces, gapMs = 150) {
    const cwd = makeTempDir('sync-deps-held-');
    const script = put(
      cwd,
      'say.mjs',
      [
        `const pieces = ${JSON.stringify(pieces)};`,
        'for (const piece of pieces) {',
        '  process.stderr.write(piece);',
        `  await new Promise((resolve) => setTimeout(resolve, ${gapMs}));`,
        '}',
      ].join('\n'),
    );
    return runShell(`"${process.execPath}" "${script}"`, {
      cwd,
      env: npmEnv(),
      onOutput: () => {},
    });
  }

  // EBUSY and ENOTEMPTY are flagged too: the end-to-end cases that retry after
  // them ("treats %s the same way") fail unless they are.
  it.each([
    ['EPERM', 'npm error code EPERM\n'],
    ["EPERM in an older npm's spelling", 'npm ERR! code EPERM\n'],
  ])('flags npm failing with %s', async (_label, text) => {
    const result = await scanPieces([text]);

    expect(result).toMatchObject({ code: 0, held: true });
  });

  it('does not flag an EPERM that npm only warns about before it fails for another reason', async () => {
    // npm 11 deletes node_modules only after it has read the lock and built
    // the tree: an early failure that also carries a warning about a held file
    // has deleted nothing, and a sweep would empty an intact install.
    const result = await scanPieces([
      "npm warn cleanup Failed to remove some directories [ [ 'x', [Error: EPERM: operation not permitted, rmdir 'x'] ] ]\n",
      'npm error code EUSAGE\n',
    ]);

    expect(result).toMatchObject({ code: 0, held: false });
  });

  it.each([
    ['inside the code', ['npm error code EP', 'ERM\n'], 150],
    ['inside the first word', ['np', 'm error code EBUSY\n'], 150],
    [
      'with a middle piece shorter than the overlap',
      ['npm error co', 'de EP', 'ERM\n'],
      150,
    ],
    [
      'into pieces of three characters',
      'npm error code ENOTEMPTY\n'.match(/[\s\S]{1,3}/g),
      40,
    ],
  ])(
    'flags the failure line split across chunks %s',
    async (_label, pieces, gapMs) => {
      const result = await scanPieces(pieces, gapMs);

      expect(result.held).toBe(true);
    },
  );

  it('does not flag a failure line that continues a word from the chunk before it', async () => {
    // "xnpm error code EPERM" is no failure line: the character before `npm`
    // has to survive the chunk boundary for the word boundary to see it.
    const result = await scanPieces(['x', 'npm error code EPERM\n']);

    expect(result.held).toBe(false);
  });

  it('scans each stream on its own, so the end of one chunk is never joined to the start of the other stream', async () => {
    // Both halves are written on different streams: joined, they would read as
    // the failure line.
    const cwd = makeTempDir('sync-deps-streams-');
    const script = put(
      cwd,
      'say.mjs',
      [
        "process.stdout.write('npm error code EP');",
        'await new Promise((resolve) => setTimeout(resolve, 150));',
        "process.stderr.write('ERM\\n');",
      ].join('\n'),
    );

    const result = await runShell(`"${process.execPath}" "${script}"`, {
      cwd,
      env: npmEnv(),
      onOutput: () => {},
    });

    expect(result.held).toBe(false);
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
