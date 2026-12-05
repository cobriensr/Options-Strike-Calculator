// @vitest-environment node

/**
 * The two ways deps-sync.mjs is reached: scripts/check-deps-sync.mjs, which the
 * npm pre-scripts run, and scripts/_lib/deps-sync-global-setup.mjs, the
 * Vitest globalSetup. Design: docs/superpowers/specs/deps-sync-2026-12-02.md
 * ("Phase 1b").
 *
 * Both run as real processes on fixture folders under the OS temp dir, never
 * the real node_modules or the repo's config:
 * - the CLI takes its root from its own path, so each case copies it and the
 *   modules it imports into the fixture, next to a fake install (a lock and
 *   node_modules/.package-lock.json, and a folder per package);
 * - the globalSetup runs in the repo's own Vitest, started on a fixture folder
 *   with a small config of its own. The fixture holds no packages, so its
 *   test files take `describe`, `it` and `expect` from `globals` instead of
 *   importing vitest, and its config imports nothing.
 *
 * The warn case needs git (a worktree whose lock is behind its owner's), so
 * it uses real git against throwaway repos, with git config isolated from the
 * developer's (see scratch-git.fixtures.mjs).
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import config from '../../vite.config.ts';
import scriptsConfig from '../../vitest.scripts.config.ts';
import { checkDepsSync } from './deps-sync.mjs';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { spawnChild } from './spawn-timeout.fixtures.mjs';

setupScratchGit();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const GLOBAL_SETUP = path.join(HERE, 'deps-sync-global-setup.mjs');
const VITEST_BIN = path.join(
  path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
  'vitest.mjs',
);

/** The nested Vitest's own limit, as in api/__tests__/no-database-guard.test.ts. */
const VITEST_TIMEOUT = 120_000;

const FAIL_PREFIX = 'deps-sync: ';
const WARN_PREFIX = 'deps-sync: warning: ';

const pkg = (version) => ({ version });

// Lock A is what the installs hold; lock B is a dependency bump.
const LOCK_A = { 'node_modules/x': pkg('1.0.0') };
const LOCK_B = { 'node_modules/x': pkg('2.0.0') };

function writeLock(dir, packages) {
  writeFileSync(
    path.join(dir, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { name: 'fixture' }, ...packages },
    }),
  );
}

/**
 * npm's hidden lockfile: what the install holds, with a folder per package (the
 * check takes a node_modules for the install only when it holds one).
 */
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

/** A checkout with its own lock and its own install. */
function ownCheckout(lock, installed) {
  const dir = makeTempDir('deps-sync-entry-own-');
  writeLock(dir, lock);
  if (installed) writeRecord(dir, installed);
  return dir;
}

let commits = 0;

/** Write the lock, commit it, with a message no other commit shares. */
function commitLock(dir, packages, what) {
  writeLock(dir, packages);
  git(dir, 'add', '--', 'package-lock.json');
  commits += 1;
  git(dir, 'commit', '-q', '-m', `${what} (${commits})`);
}

/**
 * The main folder (lock and install both at B, one commit past the base) and
 * a worktree below it whose branch and lock are still at A, with its
 * node_modules a junction to the main folder's. The worktree's own lock
 * differs from the shared install, but its owner has moved on: the `warn`
 * case.
 */
function ownerAheadOfWorktree() {
  const main = makeTempDir('deps-sync-entry-main-');
  git(main, 'init', '-q', '-b', 'main');
  writeRecord(main, LOCK_A);
  commitLock(main, LOCK_A, 'base lock');
  git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const wt = path.join(main, '.worktrees', 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', wt);
  symlinkSync(
    path.join(main, 'node_modules'),
    path.join(wt, 'node_modules'),
    'junction',
  );
  commitLock(main, LOCK_B, 'owner moves on');
  writeRecord(main, LOCK_B);
  return { main, wt };
}

/** The CLI and the modules it imports, copied under `root`. */
function installCheck(root) {
  const scripts = path.join(root, 'scripts');
  mkdirSync(path.join(scripts, '_lib'), { recursive: true });
  copyFileSync(
    path.join(REPO, 'scripts', 'check-deps-sync.mjs'),
    path.join(scripts, 'check-deps-sync.mjs'),
  );
  for (const name of ['deps-sync.mjs', 'git-run.mjs']) {
    copyFileSync(path.join(HERE, name), path.join(scripts, '_lib', name));
  }
}

/**
 * The fixture's CLI, started in `cwd` (the real repo unless told otherwise).
 * `event` is the `npm_lifecycle_event` the CLI sees, unset by default: the
 * inherited one (`review` inside the gate) must not decide a case.
 */
function runCli(root, cwd = REPO, event = undefined) {
  const { status, stdout, stderr } = spawnChild(
    process.execPath,
    [path.join(root, 'scripts', 'check-deps-sync.mjs')],
    {
      cwd,
      env: cleanEnv({ npm_lifecycle_event: event }, ['npm_lifecycle_event']),
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  return { status, stdout, stderr };
}

/** The non-empty lines of a stream, however the platform ends them. */
const linesOf = (text) => text.split(/\r?\n/).filter((line) => line !== '');

/** What the CLI and the globalSetup print for a result's lines. */
const prefixed = (prefix, lines) => lines.map((line) => `${prefix}${line}`);

// The CLI writes to stdout, not stderr. The gate is started from Windows
// PowerShell 5.1, which turns the stderr of a native command into error
// records: it prefixes the first line with `<command> : ` (`npm : ` under npm)
// and wraps every line at the console width onto continuation lines that carry
// no `deps-sync:` prefix, so the review summary would drop them. Stdout passes
// through unwrapped.
describe('check-deps-sync CLI', () => {
  it('prints the failing lines on stdout with the prefix, nothing on stderr, and exits 1', () => {
    const root = ownCheckout(LOCK_B, LOCK_A);
    installCheck(root);

    const { status, stdout, stderr } = runCli(root);

    expect(status).toBe(1);
    expect(stderr).toBe('');
    const expected = prefixed(FAIL_PREFIX, checkDepsSync(root).lines);
    expect(linesOf(stdout)).toEqual(expected);
    expect(stdout).toContain(
      'x: installed 1.0.0, package-lock.json wants 2.0.0',
    );
    expect(stdout).toContain(
      `run \`node scripts/sync-deps.mjs --detach --log .claude/main-ff.log\` in ${root}`,
    );
    // A failed sync logs `sync-deps: failed` and neither success line.
    expect(stdout).toContain(
      'wait for `sync-deps: synced` or `sync-deps: deps in sync` there, or `sync-deps: failed` and the lines after it)',
    );
  });

  it('is silent and exits 0 when the install matches the lock', () => {
    const root = ownCheckout(LOCK_A, LOCK_A);
    installCheck(root);

    expect(runCli(root)).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  // The owner has moved on past this worktree: a warning, the run goes on. Who
  // prints it depends on the npm script that started the CLI. Only the three
  // `pretest*` scripts leave it out: each starts a Vitest run, whose
  // globalSetup prints it. Every other start prints it from the CLI: `prelint`
  // (lint stops at ESLint), `prereview` (the gate's own Vitest keeps quiet), a
  // hand run, and any pre-script added later. Otherwise a worktree behind the
  // shared install shows only type errors from the newer packages.
  describe('on a warning: the owner has moved on past this worktree', () => {
    it.each([
      ['under prelint', 'prelint'],
      ['under prereview', 'prereview'],
      ['by hand, with no npm event', undefined],
    ])(
      'prints the warning lines on stdout, nothing on stderr, and exits 0, %s',
      (_label, event) => {
        const { wt } = ownerAheadOfWorktree();
        installCheck(wt);
        const { level, lines } = checkDepsSync(wt);
        // The case really is a warning, not an `ok`.
        expect(level).toBe('warn');

        const { status, stdout, stderr } = runCli(wt, REPO, event);

        expect(status).toBe(0);
        expect(stderr).toBe('');
        expect(linesOf(stdout)).toEqual(prefixed(WARN_PREFIX, lines));
        expect(stdout).toContain('is ahead of this branch');
      },
    );

    it.each(['pretest', 'pretest:run', 'pretest:coverage', 'pretest:scripts'])(
      'is silent under %s: the Vitest globalSetup prints it, once',
      (event) => {
        const { wt } = ownerAheadOfWorktree();
        installCheck(wt);
        expect(checkDepsSync(wt).level).toBe('warn');

        expect(runCli(wt, REPO, event)).toEqual({
          status: 0,
          stdout: '',
          stderr: '',
        });
      },
    );
  });

  it('fails on a half-deleted install with no hidden lockfile, and says the install is incomplete', () => {
    const root = ownCheckout(LOCK_A);
    // What npm ci leaves part way through: node_modules without the record.
    mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
    installCheck(root);

    const { status, stdout, stderr } = runCli(root);

    expect(status).toBe(1);
    expect(stderr).toBe('');
    expect(stdout).toContain(
      `${FAIL_PREFIX}${path.join(root, 'node_modules', '.package-lock.json')} is missing. The install is incomplete`,
    );
  });

  it('checks the folder its own file sits in, not the working folder', () => {
    const stale = ownCheckout(LOCK_B, LOCK_A);
    installCheck(stale);
    const inSync = ownCheckout(LOCK_A, LOCK_A);

    const { status, stdout } = runCli(stale, inSync);

    expect(status).toBe(1);
    expect(stdout).toContain(`root:  ${stale}`);
  });
});

/**
 * Write a Vitest project into `root`: a config that imports nothing, with the
 * repo's globalSetup by absolute path, and one test file per project. The
 * fixture's test files use `globals`.
 */
function writeVitestProject(root, { names, coverage = false }) {
  for (const name of names) {
    writeFileSync(
      path.join(root, `${name}.test.mjs`),
      `it('${name} runs', () => {});\n`,
    );
  }
  const test = {
    globals: true,
    environment: 'node',
    globalSetup: [GLOBAL_SETUP.replaceAll('\\', '/')],
    reporters: ['default'],
  };
  if (names.length > 1) {
    // The repo's shape: projects that extend the root config, so the root
    // globalSetup runs for each of them and once more for the root.
    test.projects = names.map((name) => ({
      extends: true,
      test: { name, include: [`${name}.test.mjs`] },
    }));
  } else {
    test.include = [`${names[0]}.test.mjs`];
  }
  if (coverage) {
    test.coverage = {
      provider: 'v8',
      reporter: ['text'],
      include: ['*.test.mjs'],
    };
  }
  writeFileSync(
    path.join(root, 'vitest.config.mjs'),
    `export default ${JSON.stringify({ test })};\n`,
  );
}

/**
 * The repo's Vitest on a fixture project, as the gate runs it (`run`, plus
 * whatever `args` add). The env drops VITEST* and NODE_OPTIONS, so the nested
 * run does not think it is a worker of this one, and colour. `event` is the
 * `npm_lifecycle_event` the run sees, unset by default (inside the gate the
 * inherited one is `review`, which the globalSetup treats as the gate's own
 * run). The run's cwd is the repo root, with the project passed by absolute
 * path: a process that outlives spawnSync would otherwise hold the fixture as
 * its cwd, and Windows refuses to delete it.
 */
function runVitest(root, args = [], event = undefined) {
  const inherited = Object.keys(process.env).filter((name) =>
    name.toUpperCase().startsWith('VITEST'),
  );
  const { status, stdout, stderr } = spawnChild(
    process.execPath,
    [
      VITEST_BIN,
      'run',
      '--root',
      root,
      '--config',
      path.join(root, 'vitest.config.mjs'),
      ...args,
    ],
    {
      cwd: REPO,
      env: cleanEnv(
        { NO_COLOR: '1', FORCE_COLOR: undefined, npm_lifecycle_event: event },
        [...inherited, 'NODE_OPTIONS', 'npm_lifecycle_event'],
      ),
      encoding: 'utf8',
      timeout: VITEST_TIMEOUT,
      windowsHide: true,
    },
  );
  return {
    status,
    stdout: stripVTControlCharacters(stdout),
    stderr: stripVTControlCharacters(stderr),
    output: stripVTControlCharacters(`${stdout}\n${stderr}`),
  };
}

describe('the Vitest globalSetup, in a spawned run', () => {
  it('stops a stale install before any test file starts: only the lines, exit 1, even under --coverage', () => {
    const root = ownCheckout(LOCK_B, LOCK_A);
    writeVitestProject(root, { names: ['one'], coverage: true });

    const { status, stderr, output } = runVitest(root, ['--coverage']);

    expect(status, output).toBe(1);
    expect(linesOf(stderr).filter((l) => l.startsWith(FAIL_PREFIX))).toEqual(
      prefixed(FAIL_PREFIX, checkDepsSync(root).lines),
    );
    // A globalSetup that threw instead would print these first (the spec's
    // Facts): the include lists, a 0% table, the threshold errors.
    expect(output).not.toContain('No test files found');
    expect(output).not.toContain('% Stmts');
    expect(output).not.toContain('Test Files');
  });

  // `pretest:run` leaves the warning to this run, so it prints it under that
  // event as it does with none (`npx vitest run <file>`).
  it.each([
    ['with no npm event (a direct `npx vitest run`)', undefined],
    ['under `test:run`, whose `pretest:run` stays silent', 'test:run'],
  ])(
    'prints the warning once for two projects, and runs their tests, %s',
    (_label, event) => {
      const { wt } = ownerAheadOfWorktree();
      writeVitestProject(wt, { names: ['one', 'two'] });
      const { lines, level } = checkDepsSync(wt);
      expect(level).toBe('warn');

      const { status, stdout, stderr, output } = runVitest(wt, [], event);

      expect(status, output).toBe(0);
      // Once: the whole list, in order, and not a second copy of it.
      expect(linesOf(stderr).filter((l) => l.startsWith('deps-sync:'))).toEqual(
        prefixed(WARN_PREFIX, lines),
      );
      expect(stdout).toMatch(/Test Files\s+2 passed/);
    },
  );

  it("is silent about the warning inside the gate (`npm run review`'s own Vitest), where `prereview` printed it, and runs the tests", () => {
    const { wt } = ownerAheadOfWorktree();
    writeVitestProject(wt, { names: ['one', 'two'] });
    expect(checkDepsSync(wt).level).toBe('warn');

    // The chain is spawned by gate-runner.mjs from the `review` script, so its
    // Vitest inherits `review`.
    const { status, stdout, output } = runVitest(wt, [], 'review');

    expect(status, output).toBe(0);
    expect(output).not.toContain('deps-sync:');
    expect(stdout).toMatch(/Test Files\s+2 passed/);
  });

  it('still stops a stale install inside the gate: only the warning is left to `prereview`', () => {
    const root = ownCheckout(LOCK_B, LOCK_A);
    writeVitestProject(root, { names: ['one'] });

    const { status, stderr, output } = runVitest(root, [], 'review');

    expect(status, output).toBe(1);
    expect(linesOf(stderr).filter((l) => l.startsWith(FAIL_PREFIX))).toEqual(
      prefixed(FAIL_PREFIX, checkDepsSync(root).lines),
    );
  });

  it('prints nothing when the install matches the lock, and runs the tests', () => {
    const root = ownCheckout(LOCK_A, LOCK_A);
    writeVitestProject(root, { names: ['one', 'two'] });

    const { status, stdout, output } = runVitest(root);

    expect(status, output).toBe(0);
    // The fixture's own folder name holds "deps-sync", so look for a line.
    expect(output).not.toContain('deps-sync:');
    expect(stdout).toMatch(/Test Files\s+2 passed/);
  });
});

describe('the wiring', () => {
  const { scripts } = JSON.parse(
    readFileSync(path.join(REPO, 'package.json'), 'utf8'),
  );

  it.each([
    'prereview',
    'prelint',
    'pretest',
    'pretest:run',
    'pretest:coverage',
    'pretest:scripts',
  ])('%s runs the check, ahead of a script that exists', (name) => {
    expect(scripts[name]).toBe('node scripts/check-deps-sync.mjs');
    expect(scripts[name.slice('pre'.length)]).toEqual(expect.any(String));
  });

  it.each(['prebuild', 'predev'])(
    'has no %s: Vercel runs `npm run build`, and a false alarm there would block deploys',
    (name) => {
      expect(scripts[name]).toBeUndefined();
    },
  );

  it('registers the globalSetup in vite.config.ts as a bare path, which exists', () => {
    // Bare, not `./scripts/...`: vercel-build-file-set.test.mjs and
    // spawn-test-group.test.mjs read `./` literals in vite.config.ts.
    expect(config.test?.globalSetup).toEqual([
      'scripts/_lib/deps-sync-global-setup.mjs',
    ]);
    expect(
      existsSync(path.join(REPO, 'scripts/_lib/deps-sync-global-setup.mjs')),
    ).toBe(true);
  });

  it('gives the scripts config the same globalSetup', () => {
    expect(scriptsConfig.test?.globalSetup).toEqual([
      'scripts/_lib/deps-sync-global-setup.mjs',
    ]);
  });
});
