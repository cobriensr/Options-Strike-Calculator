// @vitest-environment node

/**
 * Tests for scripts/_lib/npm-sweep.mjs: what scripts/sync-deps.mjs does to a
 * half-deleted node_modules after `npm ci` failed on a file Windows will not
 * delete (EPERM or EBUSY), and to the folders earlier syncs left behind.
 *
 * Everything runs on fixture folders under the OS temp dir. A test box has no
 * file that is truly held open, and Node on Windows opens files so that they
 * can still be deleted, so the held file is made by a `node:fs` partial mock:
 * `unlinkSync` (or `rmSync`) is real except for the one path a test names,
 * which throws the code Windows would. The move that follows is the real
 * `renameSync` on a real file, so each case checks where the file ends up and
 * that its content is intact.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOVED_DIR, removeOldMoved, sweepInstall } from './npm-sweep.mjs';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    readdirSync: vi.fn(actual.readdirSync),
    unlinkSync: vi.fn(actual.unlinkSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

const actualFs = await vi.importActual('node:fs');

const STAMP = '2026-12-03T18-00-00.000Z';

/**
 * What every refusal ends with: run the sync again the way the install check
 * says to, detached and in the main folder. A foreground run that a tool's
 * timeout cuts off mid-install leaves the shared install half-written. A
 * detached run returns at once, so the message also names the lines to wait
 * for in its log: a failed sync logs `failed`, not either success line.
 */
const DETACHED_RERUN =
  'then run `node scripts/sync-deps.mjs --detach --log .claude/main-ff.log` in the main folder again';
const RERUN_WAIT =
  'wait for `sync-deps: synced`, `sync-deps: deps in sync` or `sync-deps: failed` there';

/** Fixture checkouts made by this file, removed after each test. */
const roots = [];

function makeRoot() {
  const dir = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'npm-sweep-')),
  );
  roots.push(dir);
  return dir;
}

afterEach(() => {
  // Back to the wrapped real functions, whatever a test left queued.
  vi.mocked(lstatSync).mockReset();
  vi.mocked(readdirSync).mockReset();
  vi.mocked(unlinkSync).mockReset();
  vi.mocked(renameSync).mockReset();
  vi.mocked(rmSync).mockReset();
  for (const dir of roots.splice(0)) {
    actualFs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** Write `text` to `rel` below `root`, with its folders. */
function put(root, rel, text = 'content') {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const errorWith = (code) =>
  Object.assign(new Error(`${code}: simulated`), { code });

/** `unlinkSync` fails with `code` for each of `files`, and is real otherwise. */
function holdFiles(files, code = 'EPERM') {
  vi.mocked(unlinkSync).mockImplementation((file, ...rest) => {
    if (files.includes(file)) throw errorWith(code);
    return actualFs.unlinkSync(file, ...rest);
  });
}

describe('sweepInstall', () => {
  it('deletes every file and the folders it empties, and counts them', () => {
    const root = makeRoot();
    put(root, 'node_modules/a/index.js');
    put(root, 'node_modules/a/lib/deep/x.js');
    put(root, 'node_modules/@scope/b/package.json');
    put(root, 'node_modules/.package-lock.json');

    const result = sweepInstall(root, STAMP);

    expect(result).toEqual({
      deleted: 4,
      moved: [],
      movedTo: null,
      stuck: [],
    });
    expect(existsSync(path.join(root, 'node_modules'))).toBe(true);
    expect(actualFs.readdirSync(path.join(root, 'node_modules'))).toEqual([]);
    expect(existsSync(path.join(root, MOVED_DIR))).toBe(false);
  });

  it('moves a file that cannot be deleted (EPERM) below .npm-ci-moved, keeping its path under node_modules', () => {
    const root = makeRoot();
    const native = put(
      root,
      'node_modules/@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node',
      'native bytes',
    );
    put(root, 'node_modules/@rollup/rollup-win32-x64-msvc/package.json');
    put(root, 'node_modules/other/index.js');
    holdFiles([native]);

    const result = sweepInstall(root, STAMP);

    const target = path.join(root, MOVED_DIR, STAMP);
    const rel = path.join(
      '@rollup',
      'rollup-win32-x64-msvc',
      'rollup.win32-x64-msvc.node',
    );
    expect(result).toEqual({
      deleted: 2,
      moved: [rel],
      movedTo: target,
      stuck: [],
    });
    expect(readFileSync(path.join(target, rel), 'utf8')).toBe('native bytes');
    // What could be deleted is gone, and so are the folders that are empty now.
    expect(existsSync(native)).toBe(false);
    expect(actualFs.readdirSync(path.join(root, 'node_modules'))).toEqual([]);
  });

  it('moves a .node file held with EPERM and an .exe held with EBUSY, both in one sweep', () => {
    const root = makeRoot();
    const node = put(root, 'node_modules/lightningcss/native.node', 'n');
    const exe = put(root, 'node_modules/@esbuild/win32-x64/esbuild.exe', 'e');
    put(root, 'node_modules/@esbuild/win32-x64/package.json');
    vi.mocked(unlinkSync).mockImplementation((file, ...rest) => {
      if (file === node) throw errorWith('EPERM');
      if (file === exe) throw errorWith('EBUSY');
      return actualFs.unlinkSync(file, ...rest);
    });

    const result = sweepInstall(root, STAMP);

    const target = path.join(root, MOVED_DIR, STAMP);
    expect(result.moved.sort()).toEqual(
      [
        path.join('@esbuild', 'win32-x64', 'esbuild.exe'),
        path.join('lightningcss', 'native.node'),
      ].sort(),
    );
    expect(result.deleted).toBe(1);
    expect(result.stuck).toEqual([]);
    expect(
      readFileSync(
        path.join(target, '@esbuild', 'win32-x64', 'esbuild.exe'),
        'utf8',
      ),
    ).toBe('e');
    expect(
      readFileSync(path.join(target, 'lightningcss', 'native.node'), 'utf8'),
    ).toBe('n');
  });

  it('reports a file whose deletion fails with another code as stuck, and goes on', () => {
    const root = makeRoot();
    const locked = put(root, 'node_modules/a/locked.js');
    put(root, 'node_modules/a/free.js');
    put(root, 'node_modules/b/free.js');
    holdFiles([locked], 'EACCES');

    const result = sweepInstall(root, STAMP);

    expect(result.deleted).toBe(2);
    expect(result.moved).toEqual([]);
    expect(result.stuck).toEqual([{ file: locked, code: 'EACCES' }]);
    // Not moved: EACCES is no held file, and the next npm ci names it.
    expect(existsSync(path.join(root, MOVED_DIR))).toBe(false);
    expect(existsSync(locked)).toBe(true);
  });

  it('reports a held file that cannot be moved either as stuck, and goes on', () => {
    const root = makeRoot();
    const held = put(root, 'node_modules/a/held.node');
    put(root, 'node_modules/b/free.js');
    holdFiles([held]);
    vi.mocked(renameSync).mockImplementation(() => {
      throw errorWith('EXDEV');
    });

    const result = sweepInstall(root, STAMP);

    expect(result.deleted).toBe(1);
    expect(result.moved).toEqual([]);
    expect(result.stuck).toEqual([{ file: held, code: 'EXDEV' }]);
    expect(existsSync(held)).toBe(true);
  });

  it('ignores a file that vanished since it was listed', () => {
    const root = makeRoot();
    const gone = put(root, 'node_modules/a/gone.js');
    put(root, 'node_modules/a/kept.js');
    holdFiles([gone], 'ENOENT');

    const result = sweepInstall(root, STAMP);

    expect(result.stuck).toEqual([]);
    expect(result.moved).toEqual([]);
    expect(result.deleted).toBe(1);
  });

  it('removes a link inside node_modules without following it', () => {
    const root = makeRoot();
    const outside = makeRoot();
    const precious = put(outside, 'precious.txt', 'keep me');
    mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    symlinkSync(outside, path.join(root, 'node_modules', 'linked'), 'junction');

    const result = sweepInstall(root, STAMP);

    expect(result.deleted).toBe(1);
    expect(existsSync(path.join(root, 'node_modules', 'linked'))).toBe(false);
    expect(readFileSync(precious, 'utf8')).toBe('keep me');
  });

  it('refuses a node_modules that is itself a link, and touches nothing behind it', () => {
    const root = makeRoot();
    const shared = makeRoot();
    const file = put(shared, 'pkg/index.js', 'shared');
    symlinkSync(shared, path.join(root, 'node_modules'), 'junction');

    expect(() => sweepInstall(root, STAMP)).toThrow(/is a link/);
    expect(readFileSync(file, 'utf8')).toBe('shared');
    expect(vi.mocked(unlinkSync)).not.toHaveBeenCalled();
  });

  it('refuses a .npm-ci-moved that is a link before clearing anything, and leaves the folder behind it alone', () => {
    const root = makeRoot();
    const victim = makeRoot();
    const keep = put(victim, 'sub/keep.txt', 'victim data');
    const held = put(root, 'node_modules/a/held.node');
    const plain = put(root, 'node_modules/b/index.js');
    symlinkSync(victim, path.join(root, MOVED_DIR), 'junction');
    holdFiles([held]);

    expect(() => sweepInstall(root, STAMP)).toThrow(/\.npm-ci-moved is a link/);
    // The error names the way out: unlink it (never `rm -r`, which would
    // follow the link), then run the sync again, detached.
    expect(() => sweepInstall(root, STAMP)).toThrow(
      `\`unlink .npm-ci-moved\` in Git Bash, never \`rm -r\`), ${DETACHED_RERUN} (it returns at once and logs to that file: ${RERUN_WAIT}).`,
    );

    expect(readFileSync(keep, 'utf8')).toBe('victim data');
    expect(actualFs.readdirSync(victim)).toEqual(['sub']);
    // Nothing was cleared, so nothing in node_modules is gone either.
    expect(existsSync(held)).toBe(true);
    expect(existsSync(plain)).toBe(true);
    expect(vi.mocked(unlinkSync)).not.toHaveBeenCalled();
    expect(vi.mocked(renameSync)).not.toHaveBeenCalled();
    expect(vi.mocked(rmSync)).not.toHaveBeenCalled();
  });

  it('refuses a .npm-ci-moved that is a file, before clearing anything', () => {
    const root = makeRoot();
    const plain = put(root, 'node_modules/b/index.js');
    const stray = put(root, MOVED_DIR, 'not a folder');

    expect(() => sweepInstall(root, STAMP)).toThrow(/is not a folder/);
    expect(() => sweepInstall(root, STAMP)).toThrow(
      `Delete it, ${DETACHED_RERUN} (it returns at once and logs to that file: ${RERUN_WAIT}).`,
    );

    expect(existsSync(plain)).toBe(true);
    expect(readFileSync(stray, 'utf8')).toBe('not a folder');
    expect(vi.mocked(unlinkSync)).not.toHaveBeenCalled();
  });

  it('refuses, naming the code, a .npm-ci-moved it cannot inspect, before clearing anything', () => {
    const root = makeRoot();
    const plain = put(root, 'node_modules/b/index.js');
    const base = path.join(root, MOVED_DIR);
    vi.mocked(lstatSync).mockImplementation((file, ...rest) => {
      if (file === base) throw errorWith('EPERM');
      return actualFs.lstatSync(file, ...rest);
    });

    expect(() => sweepInstall(root, STAMP)).toThrow(/EPERM/);
    // Nothing says to delete what could not even be looked at.
    expect(() => sweepInstall(root, STAMP)).toThrow(
      `Find out why, ${DETACHED_RERUN} (it returns at once and logs to that file: ${RERUN_WAIT}).`,
    );

    expect(existsSync(plain)).toBe(true);
    expect(vi.mocked(unlinkSync)).not.toHaveBeenCalled();
  });

  it('does nothing when there is no node_modules', () => {
    const root = makeRoot();

    expect(sweepInstall(root, STAMP)).toEqual({
      deleted: 0,
      moved: [],
      movedTo: null,
      stuck: [],
    });
  });

  it('reports a folder it cannot list as stuck, and goes on with its siblings', () => {
    const root = makeRoot();
    const unlistable = path.join(root, 'node_modules', 'a');
    put(root, 'node_modules/a/inside.js');
    put(root, 'node_modules/b/free.js');
    vi.mocked(readdirSync).mockImplementation((dir, ...rest) => {
      if (dir === unlistable) throw errorWith('EPERM');
      return actualFs.readdirSync(dir, ...rest);
    });

    const result = sweepInstall(root, STAMP);

    expect(result.deleted).toBe(1);
    expect(result.stuck).toEqual([{ file: unlistable, code: 'EPERM' }]);
    expect(existsSync(path.join(unlistable, 'inside.js'))).toBe(true);
  });

  it('keeps the top-level node_modules in place, empty', () => {
    const root = makeRoot();
    put(root, 'node_modules/a/index.js');

    sweepInstall(root, STAMP);

    expect(existsSync(path.join(root, 'node_modules'))).toBe(true);
  });
});

describe('removeOldMoved', () => {
  it('removes every folder an earlier sync left, and says how many', () => {
    const root = makeRoot();
    put(root, `${MOVED_DIR}/2026-12-01T10-00-00.000Z/a/old.node`);
    put(root, `${MOVED_DIR}/2026-12-02T10-00-00.000Z/b/old.exe`);

    expect(removeOldMoved(root)).toEqual({
      removed: 2,
      kept: [],
      refused: null,
    });
    expect(actualFs.readdirSync(path.join(root, MOVED_DIR))).toEqual([]);
  });

  it('keeps a folder that is still held, names it, removes the rest and does not throw', () => {
    const root = makeRoot();
    put(root, `${MOVED_DIR}/2026-12-01T10-00-00.000Z/a/old.node`);
    const stuck = path.join(root, MOVED_DIR, '2026-12-02T10-00-00.000Z');
    put(root, `${MOVED_DIR}/2026-12-02T10-00-00.000Z/b/held.node`);
    vi.mocked(rmSync).mockImplementation((target, ...rest) => {
      if (target === stuck) throw errorWith('EBUSY');
      return actualFs.rmSync(target, ...rest);
    });

    const result = removeOldMoved(root);

    expect(result).toEqual({
      removed: 1,
      kept: ['2026-12-02T10-00-00.000Z'],
      refused: null,
    });
    expect(existsSync(stuck)).toBe(true);
    expect(
      existsSync(path.join(root, MOVED_DIR, '2026-12-01T10-00-00.000Z')),
    ).toBe(false);
  });

  it('does nothing when no sync has moved anything yet', () => {
    const root = makeRoot();

    expect(removeOldMoved(root)).toEqual({
      removed: 0,
      kept: [],
      refused: null,
    });
    expect(existsSync(path.join(root, MOVED_DIR))).toBe(false);
  });

  it('reports a .npm-ci-moved it cannot list as unreadable, naming the code, not as a held entry, and does not throw', () => {
    const root = makeRoot();
    const base = path.join(root, MOVED_DIR);
    put(root, `${MOVED_DIR}/2026-12-01T10-00-00.000Z/a.node`);
    vi.mocked(readdirSync).mockImplementation((dir, ...rest) => {
      if (dir === base) throw errorWith('EPERM');
      return actualFs.readdirSync(dir, ...rest);
    });

    // Nothing is "kept": no folder in it was tried and found held.
    expect(removeOldMoved(root)).toEqual({
      removed: 0,
      kept: [],
      refused: `${base} cannot be read (EPERM)`,
    });
    expect(vi.mocked(rmSync)).not.toHaveBeenCalled();
  });

  it('leaves a stray file next to the folders alone', () => {
    const root = makeRoot();
    const stray = put(root, `${MOVED_DIR}/notes.txt`);
    put(root, `${MOVED_DIR}/2026-12-01T10-00-00.000Z/a.node`);

    expect(removeOldMoved(root)).toEqual({
      removed: 1,
      kept: [],
      refused: null,
    });
    expect(existsSync(stray)).toBe(true);
  });

  it('touches nothing in a .npm-ci-moved that is a link, and reports it as refused', () => {
    const root = makeRoot();
    const victim = makeRoot();
    const keep = put(victim, 'sub/keep.txt', 'victim data');
    symlinkSync(victim, path.join(root, MOVED_DIR), 'junction');

    const result = removeOldMoved(root);

    expect(result).toEqual({
      removed: 0,
      kept: [],
      refused: expect.stringMatching(/\.npm-ci-moved is a link/),
    });
    // The folder it points at, and what is in it, is as it was.
    expect(readFileSync(keep, 'utf8')).toBe('victim data');
    expect(actualFs.readdirSync(victim)).toEqual(['sub']);
    expect(vi.mocked(rmSync)).not.toHaveBeenCalled();
  });

  it('touches nothing in a .npm-ci-moved that is a file, and reports it as refused', () => {
    const root = makeRoot();
    const stray = put(root, MOVED_DIR, 'not a folder');

    const result = removeOldMoved(root);

    expect(result).toEqual({
      removed: 0,
      kept: [],
      refused: expect.stringMatching(/is not a folder/),
    });
    expect(readFileSync(stray, 'utf8')).toBe('not a folder');
    expect(vi.mocked(rmSync)).not.toHaveBeenCalled();
  });

  it('reports a .npm-ci-moved it cannot inspect as refused, naming the code, and does not throw', () => {
    const root = makeRoot();
    const base = path.join(root, MOVED_DIR);
    put(root, `${MOVED_DIR}/2026-12-01T10-00-00.000Z/a.node`);
    vi.mocked(lstatSync).mockImplementation((file, ...rest) => {
      if (file === base) throw errorWith('EPERM');
      return actualFs.lstatSync(file, ...rest);
    });

    expect(removeOldMoved(root)).toEqual({
      removed: 0,
      kept: [],
      refused: expect.stringMatching(/EPERM/),
    });
    expect(vi.mocked(rmSync)).not.toHaveBeenCalled();
  });
});
