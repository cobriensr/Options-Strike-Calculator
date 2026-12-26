// @vitest-environment node

/**
 * Tests for scripts/_lib/deps-sync.mjs: does the installed node_modules match
 * the checkout's package-lock.json, and if not, whose fault is it.
 *
 * compareInstall is a table over plain objects. checkDepsSync runs on fixture
 * folders under the OS temp dir, never the real node_modules: a checkout that
 * holds its own install, then a "main folder" repo whose install a worktree
 * reaches through a junction (`fs.symlinkSync(..., 'junction')`, an ordinary
 * symlink on Linux) or by Node's walk up the parent folders. The steps that
 * need git run real git against throwaway repos, with git config isolated
 * from the developer's (see scratch-git.fixtures.mjs). Every fixture commit
 * gets its own message: the fixtures pin one commit date, so same-parent,
 * same-tree commits with equal messages would share a SHA.
 */

import {
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDepsSync, compareInstall } from './deps-sync.mjs';
import { runGit } from './git-run.mjs';
import { git, makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

// Wraps the real runGit, so every test runs real git. A test queues one
// failing call (mockImplementationOnce) for what real git won't produce on
// demand: a throw that is not a GitError.
vi.mock('./git-run.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runGit: vi.fn(actual.runGit) };
});

// Wraps the real readdirSync and realpathSync.native, so every test lists and
// resolves real folders. A test makes one throw for one folder (listingFails,
// resolveFails), for what a test box won't produce on demand: an EPERM or EBUSY
// on a folder that exists. The module calls `realpathSync.native`, so the
// wrapper carries one.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  const realpathSync = Object.assign(vi.fn(actual.realpathSync), {
    native: vi.fn(actual.realpathSync.native),
  });
  return { ...actual, readdirSync: vi.fn(actual.readdirSync), realpathSync };
});

const { readdirSync: realReaddirSync, realpathSync: realRealpathSync } =
  await vi.importActual('node:fs');

setupScratchGit();

afterEach(() => {
  // Back to the wrapped real functions, whatever a failed test left queued.
  vi.mocked(runGit).mockReset();
  vi.mocked(readdirSync).mockReset();
  vi.mocked(realpathSync.native).mockReset();
});

/** One `packages` entry. */
const pkg = (version, flags = {}) => ({ version, ...flags });

/** The lock's `packages` map (it also holds the root project as ''). */
const lockText = (packages) =>
  JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'fixture' }, ...packages },
  });

/** npm's hidden lockfile: the same map, with no root entry. */
const recordText = (packages) =>
  JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    requires: true,
    packages,
  });

function writeLock(dir, packages) {
  writeFileSync(path.join(dir, 'package-lock.json'), lockText(packages));
}

function writeRecord(dir, packages) {
  // A real install holds a folder per package, and the check only takes a
  // node_modules for the install when it holds one.
  for (const key of Object.keys(packages)) {
    mkdirSync(path.join(dir, key), { recursive: true });
  }
  mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  writeFileSync(
    path.join(dir, 'node_modules', '.package-lock.json'),
    recordText(packages),
  );
}

/** A folder with its own lock and its own install. */
function ownCheckout(lock, installed) {
  const dir = makeTempDir('deps-sync-own-');
  writeLock(dir, lock);
  writeRecord(dir, installed);
  return dir;
}

/** The result's lines as one string, for `toContain`. */
const text = (result) => result.lines.join('\n');

/**
 * The fix for an install that is stale for the folder that holds it: the sync
 * script, which queues on both gate locks (the main lock and the small lane),
 * not `npm ci` run by hand, and started detached: a foreground run that a
 * tool's timeout cuts off mid-install leaves the shared install half-written.
 * The wait names the failure line too: a failed sync logs `sync-deps: failed:
 * ...` and neither success line, so a reader that waited only for those would
 * wait forever.
 */
const syncFix = (owner) =>
  `run \`node scripts/sync-deps.mjs --detach --log .claude/main-ff.log\` in ${owner} (it queues on both gate locks, the main lock and the small lane, so it waits for a running gate or sync instead of racing it, returns at once, and logs to that file: wait for \`sync-deps: synced\` or \`sync-deps: deps in sync\` there, or \`sync-deps: failed\` and the lines after it)`;

/**
 * Lockfile bodies whose `packages` map holds a value that is not an object.
 * Every row's bad entry is `node_modules/a`, which readPackages must name; the
 * last row has a good entry before it. The label completes "the lockfile ...".
 */
const MALFORMED_ENTRY_ROWS = [
  ['has a null entry', '{"packages":{"node_modules/a":null}}'],
  ['has a string entry', '{"packages":{"node_modules/a":"1.0.0"}}'],
  ['has an array entry', '{"packages":{"node_modules/a":[]}}'],
  [
    'has a bad entry after a good one',
    '{"packages":{"node_modules/x":{"version":"1.0.0"},"node_modules/a":null}}',
  ],
];
const MALFORMED_ENTRY = 'has a malformed entry "node_modules/a"';

let commits = 0;

/** Write the lock, commit it, with a message no other commit shares. */
function commitLock(dir, packages, what) {
  writeLock(dir, packages);
  git(dir, 'add', '--', 'package-lock.json');
  commits += 1;
  git(dir, 'commit', '-q', '-m', `${what} (${commits})`);
}

// Lock A is what the shared install holds; lock B is a dependency bump.
const LOCK_A = {
  'node_modules/x': pkg('1.0.0'),
  'node_modules/y': pkg('1.0.0'),
};
const LOCK_B = {
  'node_modules/x': pkg('2.0.0'),
  'node_modules/y': pkg('1.0.0'),
};
/** Installed for a lock: every entry except the other platforms' builds. */
const INSTALLED_A = { ...LOCK_A };
const INSTALLED_B = { ...LOCK_B };

/**
 * The main folder, a git repo holding lock A and an install that matches it,
 * with origin/main at that commit and a worktree `wt` on branch `feature`
 * below it (the layout the real repo has). `link` puts a junction to the main
 * folder's node_modules in the worktree; without it the worktree has none and
 * Node's walk up the parents finds the main folder's.
 */
function makeRepoFixture({ link, prefix = 'deps-sync-main-' }) {
  const main = makeTempDir(prefix);
  git(main, 'init', '-q', '-b', 'main');
  writeRecord(main, INSTALLED_A);
  commitLock(main, LOCK_A, 'base lock');
  git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const wt = path.join(main, '.worktrees', 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', wt);
  if (link) {
    symlinkSync(
      path.join(main, 'node_modules'),
      path.join(wt, 'node_modules'),
      'junction',
    );
  }
  return { main, wt };
}

/**
 * The same, with no git: an owner folder holding `ownerLock` and an install
 * for `installed`, and a separate folder `root` with its own lock, linked to
 * that install. git here would fail, so a result that needs none proves it
 * asked for none.
 */
function makePlainShared({ ownerLock, installed, rootLock }) {
  const owner = makeTempDir('deps-sync-owner-');
  if (ownerLock) writeLock(owner, ownerLock);
  writeRecord(owner, installed);
  const root = makeTempDir('deps-sync-root-');
  writeLock(root, rootLock);
  symlinkSync(
    path.join(owner, 'node_modules'),
    path.join(root, 'node_modules'),
    'junction',
  );
  return { owner, root };
}

/** Run `fn` with PATH replaced, then put the old value back. */
function withPath(value, fn) {
  const before = process.env.PATH;
  vi.stubEnv('PATH', value);
  try {
    return fn();
  } finally {
    vi.stubEnv('PATH', before);
  }
}

describe('compareInstall', () => {
  it('finds nothing when the install matches the lock', () => {
    const lock = { '': { name: 'fixture' }, ...LOCK_A };
    expect(compareInstall(lock, INSTALLED_A)).toEqual({
      stale: [],
      skipped: 0,
    });
  });

  it('names an installed version that differs from the lock', () => {
    const result = compareInstall(
      { 'node_modules/a': pkg('1.12.3') },
      { 'node_modules/a': pkg('0.102.0') },
    );
    expect(result).toEqual({
      stale: [{ name: 'a', installed: '0.102.0', wanted: '1.12.3' }],
      skipped: 0,
    });
  });

  it('names a lock entry that is not installed and not optional', () => {
    const result = compareInstall({ 'node_modules/b': pkg('2.0.0') }, {});
    expect(result.stale).toEqual([
      { name: 'b', installed: null, wanted: '2.0.0' },
    ]);
  });

  it('still names a missing dev dependency: only optional flags excuse an absence', () => {
    const result = compareInstall(
      { 'node_modules/d': pkg('2.0.0', { dev: true }) },
      {},
    );
    expect(result.stale).toEqual([
      { name: 'd', installed: null, wanted: '2.0.0' },
    ]);
  });

  it.each(['optional', 'devOptional'])(
    'skips a missing entry flagged %s, and counts it',
    (flag) => {
      const result = compareInstall(
        {
          'node_modules/other-os': pkg('1.0.0', {
            [flag]: true,
            os: ['sunos'],
          }),
          'node_modules/wasm-fallback': pkg('1.0.0', { [flag]: true }),
        },
        {},
      );
      expect(result).toEqual({ stale: [], skipped: 2 });
    },
  );

  it('names an optional entry that is installed at another version', () => {
    const result = compareInstall(
      { 'node_modules/o': pkg('2.0.0', { optional: true }) },
      { 'node_modules/o': pkg('1.0.0') },
    );
    expect(result).toEqual({
      stale: [{ name: 'o', installed: '1.0.0', wanted: '2.0.0' }],
      skipped: 0,
    });
  });

  it('names an installed entry that the lock does not have', () => {
    const result = compareInstall({}, { 'node_modules/c': pkg('1.0.0') });
    expect(result.stale).toEqual([
      { name: 'c', installed: '1.0.0', wanted: null },
    ]);
  });

  it('does not count the lock root entry as a missing package', () => {
    expect(compareInstall({ '': { name: 'fixture' } }, {})).toEqual({
      stale: [],
      skipped: 0,
    });
  });

  it('compares nested paths by their whole key and names them without the leading node_modules/', () => {
    const result = compareInstall(
      {
        'node_modules/a': pkg('1.0.0'),
        'node_modules/a/node_modules/b': pkg('2.0.0'),
        'node_modules/a/node_modules/gone': pkg('1.0.0'),
        'node_modules/a/node_modules/skipped': pkg('1.0.0', { optional: true }),
      },
      {
        'node_modules/a': pkg('1.0.0'),
        // The top-level b is a different package from a's nested b.
        'node_modules/b': pkg('2.0.0'),
        'node_modules/a/node_modules/b': pkg('1.0.0'),
      },
    );
    expect(result).toEqual({
      stale: [
        { name: 'a/node_modules/b', installed: '1.0.0', wanted: '2.0.0' },
        { name: 'a/node_modules/gone', installed: null, wanted: '1.0.0' },
        { name: 'b', installed: '2.0.0', wanted: null },
      ],
      skipped: 1,
    });
  });

  it('lists the lock entries in lock order, then the installed extras', () => {
    const result = compareInstall(
      {
        'node_modules/m': pkg('1.0.0'),
        'node_modules/n': pkg('1.0.0'),
      },
      {
        'node_modules/z-extra': pkg('1.0.0'),
        'node_modules/m': pkg('9.0.0'),
      },
    );
    expect(result.stale.map((entry) => entry.name)).toEqual([
      'm',
      'n',
      'z-extra',
    ]);
  });
});

describe('checkDepsSync: a checkout that holds its own install', () => {
  it('fails when there is no node_modules at or above the root', () => {
    const root = makeTempDir('deps-sync-bare-');
    writeLock(root, LOCK_A);
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(
      `No installed packages in a node_modules at or above ${root}.`,
    );
    expect(text(result)).toContain(`run \`npm ci\` in ${root}`);
  });

  it('fails with the "No installed packages" message when the only node_modules holds nothing but dot entries (tool caches)', () => {
    const root = makeTempDir('deps-sync-dots-');
    writeLock(root, LOCK_A);
    // What Vite and Vitest write into a checkout that has no install of its
    // own. Package names can't start with ".", so Node never resolves from here.
    mkdirSync(path.join(root, 'node_modules', '.vite', 'vitest'), {
      recursive: true,
    });
    mkdirSync(path.join(root, 'node_modules', '.vite-temp'));
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(
      `No installed packages in a node_modules at or above ${root}.`,
    );
    expect(text(result)).toContain(`run \`npm ci\` in ${root}`);
    expect(text(result)).not.toContain('.package-lock.json');
  });

  it.each([
    ['is missing (an install being replaced)', undefined, 'is missing'],
    ['is not JSON', 'not json at all', "can't be parsed"],
    ['has no packages map', '{"lockfileVersion":3}', 'has no packages map'],
    ['has a null packages map', '{"packages":null}', 'has no packages map'],
    ['has an array for packages', '{"packages":[]}', 'has no packages map'],
    ...MALFORMED_ENTRY_ROWS.map(([label, body]) => [
      label,
      body,
      MALFORMED_ENTRY,
    ]),
  ])(
    'fails when the hidden lockfile %s, and says a sync may be replacing the install',
    (_label, body, reason) => {
      const root = makeTempDir('deps-sync-norecord-');
      writeLock(root, LOCK_A);
      // A main folder (its .git is a folder): the hook's sync logs here.
      mkdirSync(path.join(root, '.git'));
      // A package folder and no usable hidden lockfile: a half-deleted install.
      mkdirSync(path.join(root, 'node_modules', 'some-package'), {
        recursive: true,
      });
      if (body !== undefined) {
        writeFileSync(
          path.join(root, 'node_modules', '.package-lock.json'),
          body,
        );
      }
      const result = checkDepsSync(root);
      expect(result.level).toBe('fail');
      expect(text(result)).toContain('.package-lock.json');
      expect(text(result)).toContain(reason);
      expect(text(result)).toContain(
        `a sync is replacing it right now (its log is .claude/main-ff.log in ${root})`,
      );
      expect(text(result)).toContain(`Fix: ${syncFix(root)}.`);
      // The sync queues behind a running one: no "wait until it is done" caveat.
      expect(text(result)).not.toContain('if no sync is running');
      expect(text(result)).not.toContain('npm ci');
    },
  );

  // The hook syncs the main folder only, so only a main folder (its .git is a
  // folder) has a .claude/main-ff.log that a sync writes. A linked worktree's
  // .git is a file; a folder with none is no checkout of ours.
  it.each([
    ['a folder with no .git', () => ownCheckout(LOCK_A, INSTALLED_A)],
    [
      'a linked worktree that has its own install (its .git is a file)',
      () => {
        const { wt } = makeRepoFixture({ link: false });
        writeRecord(wt, INSTALLED_A);
        return wt;
      },
    ],
  ])(
    'names no sync log when the owner is not a main folder: %s',
    (_label, makeRoot) => {
      const root = makeRoot();
      unlinkSync(path.join(root, 'node_modules', '.package-lock.json'));

      const result = checkDepsSync(root);

      expect(result.level).toBe('fail');
      expect(result.lines[0]).toBe(
        `${path.join(root, 'node_modules', '.package-lock.json')} is missing. The install is incomplete, or a sync is replacing it right now.`,
      );
      expect(text(result)).toContain(`Fix: ${syncFix(root)}.`);
    },
  );

  it("fails when the root's lock is missing, naming the file", () => {
    const root = makeTempDir('deps-sync-nolock-');
    writeRecord(root, INSTALLED_A);
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(path.join(root, 'package-lock.json'));
    expect(text(result)).toContain('is missing');
  });

  it.each(MALFORMED_ENTRY_ROWS)(
    "fails, naming the file and the entry, instead of throwing, when the root's lock %s",
    (_label, body) => {
      const root = makeTempDir('deps-sync-badentry-');
      writeRecord(root, INSTALLED_A);
      writeFileSync(path.join(root, 'package-lock.json'), body);
      const result = checkDepsSync(root);
      expect(result.level).toBe('fail');
      expect(text(result)).toContain(
        `${path.join(root, 'package-lock.json')} ${MALFORMED_ENTRY}`,
      );
    },
  );

  it("fails when the root's lock cannot be read, naming the file", () => {
    const root = makeTempDir('deps-sync-lockdir-');
    writeRecord(root, INSTALLED_A);
    // A folder where the file should be: EISDIR, not ENOENT.
    mkdirSync(path.join(root, 'package-lock.json'));
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(path.join(root, 'package-lock.json'));
    expect(text(result)).toContain("can't be read");
  });

  it("fails when the root's lock has conflict markers, naming the file and the parse error", () => {
    const root = makeTempDir('deps-sync-conflict-');
    writeRecord(root, INSTALLED_A);
    const conflicted = `<<<<<<< HEAD\n${lockText(LOCK_A)}\n=======\n${lockText(LOCK_B)}\n>>>>>>> feature\n`;
    writeFileSync(path.join(root, 'package-lock.json'), conflicted);
    let parseError = '';
    try {
      JSON.parse(conflicted);
    } catch (err) {
      parseError = err.message;
    }
    expect(parseError).not.toBe('');
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(path.join(root, 'package-lock.json'));
    expect(text(result)).toContain(`can't be parsed: ${parseError}`);
  });

  it('passes, with no lines, when the install matches the lock; optional entries that are not installed do not count', () => {
    const lock = {
      ...LOCK_A,
      'node_modules/@native/other-os': pkg('1.0.0', {
        optional: true,
        os: ['sunos'],
      }),
    };
    const root = ownCheckout(lock, INSTALLED_A);
    expect(checkDepsSync(root)).toEqual({ level: 'ok', lines: [] });
  });

  it('fails on a stale install, naming root, owner, the package and the fix', () => {
    const root = ownCheckout(
      { 'node_modules/@anthropic-ai/sdk': pkg('1.12.3') },
      { 'node_modules/@anthropic-ai/sdk': pkg('0.102.0') },
    );
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(`root:  ${root}`);
    expect(text(result)).toContain(`owner: ${root}`);
    expect(text(result)).toContain(
      '@anthropic-ai/sdk: installed 0.102.0, package-lock.json wants 1.12.3',
    );
    expect(text(result)).toContain(`Fix: ${syncFix(root)}.`);
    expect(text(result)).not.toContain('npm ci');
  });

  // sync-deps.mjs logs `failed: ...` (then the check's lines) when the install
  // step fails, and `synced` or `deps in sync` only on success.
  it('tells the reader to wait for the failure line as well as the two success lines', () => {
    const root = ownCheckout(LOCK_B, LOCK_A);

    const fix = checkDepsSync(root).lines.find((line) =>
      line.startsWith('Fix:'),
    );

    expect(fix).toContain('wait for `sync-deps: synced`');
    expect(fix).toContain('`sync-deps: deps in sync`');
    expect(fix).toContain('`sync-deps: failed` and the lines after it');
  });

  it('names a missing package and an extra one as well as a version that differs', () => {
    const root = ownCheckout(
      { 'node_modules/a': pkg('2.0.0'), 'node_modules/b': pkg('1.0.0') },
      { 'node_modules/a': pkg('1.0.0'), 'node_modules/c': pkg('3.0.0') },
    );
    const result = checkDepsSync(root);
    expect(text(result)).toContain(
      'a: installed 1.0.0, package-lock.json wants 2.0.0',
    );
    expect(text(result)).toContain(
      'b: not installed, package-lock.json wants 1.0.0',
    );
    expect(text(result)).toContain(
      'c: installed 3.0.0, not in package-lock.json',
    );
  });

  it.each([
    [10, 10, false],
    [11, 10, '... and 1 more'],
    [12, 10, '... and 2 more'],
  ])(
    'with %i stale packages, names %i and says what is left',
    (stale, named, more) => {
      const lock = {};
      const installed = {};
      for (let i = 0; i < stale; i += 1) {
        const name = `node_modules/p${String(i).padStart(2, '0')}`;
        lock[name] = pkg('2.0.0');
        installed[name] = pkg('1.0.0');
      }
      const result = checkDepsSync(ownCheckout(lock, installed));
      const namedLines = result.lines.filter((line) =>
        line.includes('installed 1.0.0, package-lock.json wants 2.0.0'),
      );
      expect(namedLines).toHaveLength(named);
      if (more) expect(text(result)).toContain(more);
      else expect(text(result)).not.toContain('... and');
    },
  );

  it('is still its own owner when the root is spelled with forward slashes and another drive-letter case', () => {
    const root = ownCheckout(
      { 'node_modules/a': pkg('2.0.0') },
      { 'node_modules/a': pkg('1.0.0') },
    );
    // On Linux there is no drive letter: a path with a `.` step instead.
    const spelled =
      process.platform === 'win32'
        ? `${root[0] === root[0].toUpperCase() ? root[0].toLowerCase() : root[0].toUpperCase()}${root.slice(1)}`.replaceAll(
            '\\',
            '/',
          )
        : `${root}/./`;
    expect(spelled).not.toBe(root);
    const result = checkDepsSync(spelled);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain('holds its own install');
    expect(text(result)).not.toContain('shared');
    expect(text(result)).toContain(`root:  ${root}`);
  });
});

describe('checkDepsSync: a shared install, no git needed', () => {
  it("passes when the shared install matches the root's lock, and the root is not even a git repo", () => {
    const { root } = makePlainShared({
      ownerLock: LOCK_A,
      installed: INSTALLED_A,
      rootLock: LOCK_A,
    });
    expect(checkDepsSync(root)).toEqual({ level: 'ok', lines: [] });
  });

  it("passes when the shared install matches the root's lock although the owner's own lock has moved on", () => {
    const { root } = makePlainShared({
      ownerLock: LOCK_B,
      installed: INSTALLED_A,
      rootLock: LOCK_A,
    });
    expect(checkDepsSync(root)).toEqual({ level: 'ok', lines: [] });
  });

  it("fails when the shared install is stale for its owner, listing its differences from the owner's lock", () => {
    const { owner, root } = makePlainShared({
      ownerLock: { 'node_modules/x': pkg('2.0.0') },
      installed: { 'node_modules/x': pkg('1.0.0') },
      rootLock: { 'node_modules/x': pkg('3.0.0') },
    });
    const result = checkDepsSync(root);
    expect(result.level).toBe('fail');
    expect(text(result)).toContain(`shared node_modules in ${owner}`);
    expect(text(result)).toContain(`root:  ${root}`);
    expect(text(result)).toContain(`owner: ${owner}`);
    expect(text(result)).toContain(
      'x: installed 1.0.0, package-lock.json wants 2.0.0',
    );
    expect(text(result)).not.toContain('wants 3.0.0');
    expect(text(result)).toContain(`Fix: ${syncFix(owner)}.`);
    expect(text(result)).not.toContain('npm ci');
  });

  it("names the owner's hidden lockfile, log and fix, not the root's, when the shared install has no record", () => {
    const { owner, root } = makePlainShared({
      ownerLock: LOCK_A,
      installed: INSTALLED_A,
      rootLock: LOCK_A,
    });
    // The owner is a main folder; its install keeps a package folder and loses
    // the record: a sync is replacing it. The root reaches it through the link.
    mkdirSync(path.join(owner, '.git'));
    unlinkSync(path.join(owner, 'node_modules', '.package-lock.json'));

    const result = checkDepsSync(root);

    expect(result.level).toBe('fail');
    expect(result.lines[0]).toBe(
      `${path.join(owner, 'node_modules', '.package-lock.json')} is missing. The install is incomplete, or a sync is replacing it right now (its log is .claude/main-ff.log in ${owner}).`,
    );
    expect(text(result)).toContain(`root:  ${root}`);
    expect(text(result)).toContain(`owner: ${owner}`);
    const fix = result.lines.find((line) => line.startsWith('Fix:'));
    expect(fix).toBe(`Fix: ${syncFix(owner)}.`);
    // The root appears on its own line only, never in the line or the fix.
    expect(result.lines[0]).not.toContain(root);
    expect(fix).not.toContain(root);
  });

  it.each([
    ['is missing', undefined, 'is missing'],
    ['cannot be parsed', '{ nope', "can't be parsed"],
    ...MALFORMED_ENTRY_ROWS.map(([label, body]) => [
      label,
      body,
      MALFORMED_ENTRY,
    ]),
  ])(
    'fails, naming the file, when the owner lock %s',
    (_label, body, reason) => {
      const { owner, root } = makePlainShared({
        installed: INSTALLED_A,
        rootLock: LOCK_B,
      });
      if (body !== undefined) {
        writeFileSync(path.join(owner, 'package-lock.json'), body);
      }
      const result = checkDepsSync(root);
      expect(result.level).toBe('fail');
      expect(text(result)).toContain(path.join(owner, 'package-lock.json'));
      expect(text(result)).toContain(reason);
    },
  );
});

describe('checkDepsSync: a shared install, which side is newer', () => {
  it('warns and runs when the owner has moved on past the root (the tests ran on the newer packages)', () => {
    const { main, wt } = makeRepoFixture({ link: true });
    commitLock(main, LOCK_B, 'owner moves on');
    writeRecord(main, INSTALLED_B);

    const result = checkDepsSync(wt);

    expect(result.level).toBe('warn');
    expect(text(result)).toContain(`root:  ${wt}`);
    expect(text(result)).toContain(`owner: ${main}`);
    expect(text(result)).toContain(
      'x: installed 2.0.0, package-lock.json wants 1.0.0',
    );
    expect(text(result)).toContain('newer packages');
  });

  it.each(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])(
    'asks git about the folders it was given, not the repository a hook points %s at',
    (name) => {
      const { main, wt } = makeRepoFixture({ link: true });
      commitLock(main, LOCK_B, 'owner moves on');
      writeRecord(main, INSTALLED_B);
      const decoy = makeTempDir('deps-sync-decoy-');
      git(decoy, 'init', '-q');
      const decoyValue =
        name === 'GIT_INDEX_FILE'
          ? path.join(decoy, '.git', 'no-such-index')
          : name === 'GIT_DIR'
            ? path.join(decoy, '.git')
            : decoy;
      const before = process.env[name];
      vi.stubEnv(name, decoyValue);
      try {
        expect(checkDepsSync(wt).level).toBe('warn');
      } finally {
        vi.stubEnv(name, before);
      }
    },
  );

  it('fails with the "behind origin/main" message when the root is rebased past an owner that lags', () => {
    const { main, wt } = makeRepoFixture({ link: true });
    commitLock(wt, LOCK_B, 'bump on origin/main');
    git(wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    const result = checkDepsSync(wt);

    expect(result.level).toBe('fail');
    expect(text(result)).toContain(`${main}'s checkout is behind origin/main`);
    expect(text(result)).toContain(`root:  ${wt}`);
    expect(text(result)).toContain(`owner: ${main}`);
    expect(text(result)).toContain(
      'x: installed 1.0.0, package-lock.json wants 2.0.0',
    );
    expect(text(result)).toContain(
      `The next push from any session catches ${main} up and syncs its node_modules.`,
    );
    expect(text(result)).toContain('skip:');
    expect(text(result)).toContain('.claude/main-ff.log');
    expect(text(result)).toContain(
      `Fix: once ${main} has caught up with origin/main, ${syncFix(main)}.`,
    );
    expect(text(result)).toContain('own install');
    expect(text(result)).not.toContain('normally catches up');
    // Only the worktree's own install, further down, still names npm ci.
    expect(result.lines.filter((line) => line.includes('npm ci'))).toEqual([
      `Then run \`npm ci\` in ${wt}.`,
    ]);
    // The junction is there: its removal comes first, and `Then` says so.
    expect(result.lines.at(-1)).toBe(`Then run \`npm ci\` in ${wt}.`);
  });

  it.each([
    ['committed', (wt) => commitLock(wt, LOCK_B, 'branch bumps x')],
    ['uncommitted', (wt) => writeLock(wt, LOCK_B)],
  ])(
    'fails with the "own install" message when this branch changes the lock (%s), with the junction removal first',
    (_label, change) => {
      const { main, wt } = makeRepoFixture({ link: true });
      change(wt);

      const result = checkDepsSync(wt);

      expect(result.level).toBe('fail');
      expect(text(result)).toContain('This branch changes dependencies');
      expect(text(result)).not.toContain(`${main}'s checkout is behind`);
      // The worktree's own install is `npm ci` there, not the owner's sync.
      expect(text(result)).not.toContain('sync-deps');
      expect(text(result)).toContain(`root:  ${wt}`);
      expect(text(result)).toContain(`owner: ${main}`);
      expect(text(result)).toContain('unlink node_modules');
      expect(text(result)).toContain(
        `[System.IO.Directory]::Delete('${path.join(wt, 'node_modules')}', $false)`,
      );
      expect(text(result)).toContain('Never `rm -r` or `rmdir`');
      // The removal line first, then the install step that follows it.
      expect(result.lines.at(-2)).toContain('unlink node_modules');
      expect(result.lines.at(-1)).toBe(`Then run \`npm ci\` in ${wt}.`);
    },
  );

  it("doubles an apostrophe in the PowerShell command, so a folder named o'brien stays one string", () => {
    const { wt } = makeRepoFixture({ link: true, prefix: "deps-sync-o'b-" });
    commitLock(wt, LOCK_B, 'branch bumps x');

    const result = checkDepsSync(wt);

    const doubled = path.join(wt, 'node_modules').replaceAll("'", "''");
    expect(doubled).toContain("o''b");
    expect(text(result)).toContain(
      `[System.IO.Directory]::Delete('${doubled}', $false)`,
    );
  });

  it('finds a shared install by walking up from a worktree with no node_modules, and passes when the lock matches', () => {
    const { wt } = makeRepoFixture({ link: false });
    expect(checkDepsSync(wt)).toEqual({ level: 'ok', lines: [] });
  });

  /**
   * What Vite and Vitest write into a worktree that has no install of its own:
   * a node_modules that holds only tool caches. Node resolves packages by
   * walking up past it (a package name can't start with ".").
   */
  function addToolCaches(wt) {
    mkdirSync(path.join(wt, 'node_modules', '.vite', 'vitest'), {
      recursive: true,
    });
    mkdirSync(path.join(wt, 'node_modules', '.vite-temp'));
  }

  it('walks up past a worktree node_modules that holds only tool caches, and passes when the lock matches', () => {
    const { wt } = makeRepoFixture({ link: false });
    addToolCaches(wt);
    expect(checkDepsSync(wt)).toEqual({ level: 'ok', lines: [] });
  });

  it('walks up past tool caches to the shared install, and warns when the worktree lock is behind it', () => {
    const { main, wt } = makeRepoFixture({ link: false });
    commitLock(main, LOCK_B, 'owner moves on');
    writeRecord(main, INSTALLED_B);
    addToolCaches(wt);

    const result = checkDepsSync(wt);

    expect(result.level).toBe('warn');
    expect(text(result)).toContain(`root:  ${wt}`);
    expect(text(result)).toContain(`owner: ${main}`);
    expect(text(result)).toContain(
      'x: installed 2.0.0, package-lock.json wants 1.0.0',
    );
  });

  it('skips a node_modules link whose target is gone and walks up to the shared install', () => {
    const { wt } = makeRepoFixture({ link: false });
    const gone = makeTempDir('deps-sync-gone-');
    symlinkSync(gone, path.join(wt, 'node_modules'), 'junction');
    rmdirSync(gone);
    expect(checkDepsSync(wt)).toEqual({ level: 'ok', lines: [] });
  });

  it('walks up too when the branch changes the lock, and leaves the junction removal out of the message', () => {
    const { main, wt } = makeRepoFixture({ link: false });
    commitLock(wt, LOCK_B, 'branch bumps x');

    const result = checkDepsSync(wt);

    expect(result.level).toBe('fail');
    expect(text(result)).toContain(`owner: ${main}`);
    expect(text(result)).toContain('This branch changes dependencies');
    expect(text(result)).not.toContain('unlink');
    expect(text(result)).not.toContain('Directory]::Delete');
    // Nothing printed before it to follow: a plain instruction, not "Then".
    expect(result.lines.at(-1)).toBe(`Run \`npm ci\` in ${wt}.`);
    expect(text(result)).not.toContain('Then run');
  });

  it.each([
    [
      'this branch changes the lock',
      'This branch changes dependencies',
      (wt) => commitLock(wt, LOCK_B, 'branch bumps x'),
    ],
    [
      'the owner lags origin/main',
      'is behind origin/main',
      (wt) => {
        commitLock(wt, LOCK_B, 'bump on origin/main');
        git(wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      },
    ],
  ])(
    'gives no removal step for a node_modules of tool caches, a real folder and not a link (%s): npm ci clears it',
    (_label, message, change) => {
      const { wt } = makeRepoFixture({ link: false });
      addToolCaches(wt);
      change(wt);

      const result = checkDepsSync(wt);

      expect(result.level).toBe('fail');
      expect(text(result)).toContain(message);
      // `unlink` and Directory.Delete both fail on a folder that holds files.
      expect(text(result)).not.toContain('unlink');
      expect(text(result)).not.toContain('Directory]::Delete');
      expect(text(result)).not.toContain('Then run');
      expect(result.lines.at(-1)).toBe(`Run \`npm ci\` in ${wt}.`);
    },
  );

  it('keeps the removal step for a link whose target is gone: a dangling junction is still a link', () => {
    const { wt } = makeRepoFixture({ link: false });
    const gone = makeTempDir('deps-sync-gone-');
    symlinkSync(gone, path.join(wt, 'node_modules'), 'junction');
    rmdirSync(gone);
    commitLock(wt, LOCK_B, 'branch bumps x');

    const result = checkDepsSync(wt);

    expect(result.level).toBe('fail');
    expect(result.lines.at(-2)).toContain('unlink node_modules');
    expect(result.lines.at(-1)).toBe(`Then run \`npm ci\` in ${wt}.`);
  });

  it("fails with git's error when the owner is not a git repository", () => {
    const { owner, root } = makePlainShared({
      ownerLock: LOCK_A,
      installed: INSTALLED_A,
      rootLock: LOCK_B,
    });
    // Without a ceiling, git looks above the temp dir for a repository.
    const before = process.env.GIT_CEILING_DIRECTORIES;
    vi.stubEnv('GIT_CEILING_DIRECTORIES', path.dirname(owner));
    try {
      const result = checkDepsSync(root);
      expect(result.level).toBe('fail');
      expect(text(result)).toContain('could not say which side is newer');
      expect(text(result)).toContain(`git -C ${owner} rev-parse HEAD`);
      expect(text(result)).toContain('not a git repository');
    } finally {
      vi.stubEnv('GIT_CEILING_DIRECTORIES', before);
    }
  });

  it("fails with git's error when the owner's commit is not in the root's repository", () => {
    const { main } = makeRepoFixture({ link: true });
    // A separate repo that shares main's install: main's HEAD is an unknown
    // object to it, so merge-base cannot run.
    const lone = makeTempDir('deps-sync-lone-');
    git(lone, 'init', '-q', '-b', 'main');
    commitLock(lone, LOCK_B, 'unrelated history');
    symlinkSync(
      path.join(main, 'node_modules'),
      path.join(lone, 'node_modules'),
      'junction',
    );

    const result = checkDepsSync(lone);

    expect(result.level).toBe('fail');
    expect(text(result)).toContain('could not say which side is newer');
    expect(text(result)).toContain(`git -C ${lone} merge-base HEAD`);
    expect(text(result)).toContain(`root:  ${lone}`);
    expect(text(result)).toContain(`owner: ${main}`);
  });

  it('fails when git cannot be started', () => {
    const { main, wt } = makeRepoFixture({ link: true });
    commitLock(main, LOCK_B, 'owner moves on');
    writeRecord(main, INSTALLED_B);
    const noGit = makeTempDir('deps-sync-no-git-');

    const result = withPath(noGit, () => checkDepsSync(wt));

    expect(result.level).toBe('fail');
    expect(text(result)).toContain('could not say which side is newer');
    expect(text(result)).toContain('ENOENT');
  });

  it('rethrows an error that is not a GitError, instead of reporting it as a git failure', () => {
    const { main, wt } = makeRepoFixture({ link: true });
    commitLock(main, LOCK_B, 'owner moves on');
    writeRecord(main, INSTALLED_B);
    // A bug in the code that asks git, not a failure of git: report it loudly.
    vi.mocked(runGit).mockImplementationOnce(() => {
      throw new TypeError('unexpected bug');
    });

    expect(() => checkDepsSync(wt)).toThrow(new TypeError('unexpected bug'));
  });

  it("fails with git's error when origin/main cannot be read", () => {
    const { wt } = makeRepoFixture({ link: true });
    commitLock(wt, LOCK_B, 'branch bumps x');
    git(wt, 'update-ref', '-d', 'refs/remotes/origin/main');

    const result = checkDepsSync(wt);

    expect(result.level).toBe('fail');
    expect(text(result)).toContain('could not say which side is newer');
    expect(text(result)).toContain('diff --quiet origin/main');
  });
});

describe('checkDepsSync: a node_modules that cannot be listed', () => {
  /** readdirSync fails with `code` for `folder`; every other folder lists for real. */
  function listingFails(folder, code) {
    vi.mocked(readdirSync).mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) !== folder) {
        return realReaddirSync(target, ...rest);
      }
      throw Object.assign(new Error(`${code}: scandir '${folder}'`), { code });
    });
  }

  /** A worktree under a main folder with a good install, and its own empty node_modules. */
  function worktreeWithEmptyFolder() {
    const { wt } = makeRepoFixture({ link: false });
    const folder = path.join(wt, 'node_modules');
    mkdirSync(folder);
    return { wt, folder };
  }

  it.each(['EPERM', 'EACCES', 'EBUSY', 'EMFILE'])(
    'counts a folder that fails with %s as the install, so the check judges the one Node uses and does not walk up past it',
    (code) => {
      const { wt, folder } = worktreeWithEmptyFolder();
      listingFails(folder, code);

      const result = checkDepsSync(wt);

      // Walking up would find the main folder's good install and pass.
      expect(result.level).toBe('fail');
      expect(text(result)).toContain(path.join(folder, '.package-lock.json'));
      expect(text(result)).toContain(`root:  ${wt}`);
      expect(text(result)).toContain(`owner: ${wt}`);
    },
  );

  it.each(['ENOENT', 'ENOTDIR'])(
    'skips a folder that fails with %s (nothing there, or not a folder) and walks up to the shared install',
    (code) => {
      const { wt, folder } = worktreeWithEmptyFolder();
      listingFails(folder, code);

      expect(checkDepsSync(wt)).toEqual({ level: 'ok', lines: [] });
    },
  );

  it('skips a node_modules that is a file, and walks up to the shared install', () => {
    const { wt } = makeRepoFixture({ link: false });
    writeFileSync(path.join(wt, 'node_modules'), 'not a folder');

    expect(checkDepsSync(wt)).toEqual({ level: 'ok', lines: [] });
  });

  /** realpathSync.native fails with `code` for `folder`; every other path resolves for real. */
  function resolveFails(folder, code) {
    vi.mocked(realpathSync.native).mockImplementation((target, ...rest) => {
      if (path.resolve(String(target)) !== folder) {
        return realRealpathSync.native(target, ...rest);
      }
      throw Object.assign(new Error(`${code}: realpath '${folder}'`), { code });
    });
  }

  it.each(['EPERM', 'EACCES', 'EBUSY'])(
    'fails naming the read error, instead of throwing, when the install kept for a %s listing cannot be resolved',
    (code) => {
      const { wt, folder } = worktreeWithEmptyFolder();
      listingFails(folder, code);
      resolveFails(folder, code);

      const result = checkDepsSync(wt);

      expect(result.level).toBe('fail');
      expect(result.lines[0]).toBe(
        `${folder} can't be read: ${code}: realpath '${folder}'`,
      );
      expect(text(result)).toContain(`root:  ${wt}`);
      expect(result.lines.at(-1)).toMatch(/^Fix: make .* readable/);
    },
  );

  // A race, not a permissions problem: `npm ci` deletes the folder between the
  // listing that kept it and the resolve that follows.
  it('tells the reader to run again, not to fix permissions, when the folder is gone by the time it is resolved (ENOENT)', () => {
    const { wt, folder } = worktreeWithEmptyFolder();
    listingFails(folder, 'EPERM');
    resolveFails(folder, 'ENOENT');

    const result = checkDepsSync(wt);

    expect(result.level).toBe('fail');
    expect(result.lines[0]).toBe(
      `${folder} can't be read: ENOENT: realpath '${folder}'`,
    );
    expect(text(result)).toContain(`root:  ${wt}`);
    expect(result.lines.at(-1)).toBe(
      'Fix: run again (a sync may be replacing it).',
    );
    expect(text(result)).not.toContain('readable');
  });
});
