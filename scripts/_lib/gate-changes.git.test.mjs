// @vitest-environment node

/**
 * Tests for scripts/_lib/gate-changes.mjs: `changedPaths`, the git listing
 * that tells the gate which files changed since origin/main, and `onBranch`,
 * which says whether HEAD is on a branch other than main. Real git against
 * throwaway repos, with git config isolated from the developer's. The module
 * runs git in the current directory, so each test moves into its own repo.
 * Spec: docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 1, and
 * 2026-12-30-gate-reach-and-branch-gates-design.md, 2.1.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { changedPaths, onBranch } from './gate-changes.mjs';
import { GitError, LOCAL_ENV_VARS, git as moduleGit } from './git-run.mjs';
import { git, makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

// The real git runner, wrapped so that one test can make it throw.
vi.mock('./git-run.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, git: vi.fn(actual.git) };
});

setupScratchGit();

// A git hook exports GIT_DIR and GIT_INDEX_FILE, and changedPaths runs git
// with process.env, so they would aim it at the real repository.
beforeAll(() => {
  for (const name of LOCAL_ENV_VARS) vi.stubEnv(name, undefined);
});

const testsDir = process.cwd();

afterEach(() => {
  process.chdir(testsDir);
});

/** Write a file under `dir`, with the folders it needs. */
function put(dir, name, text) {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * A scratch repo whose one commit holds `files`, with refs/remotes/origin/main
 * on it unless `remote` is false, and the test's directory moved into it.
 */
function makeRepo(files, { remote = true } = {}) {
  const repo = makeTempDir('gate-changes-');
  git(repo, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) put(repo, name, text);
  git(repo, 'add', '--all');
  git(repo, 'commit', '-q', '-m', 'the origin/main commit');
  if (remote) git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  process.chdir(repo);
  return repo;
}

/** Commit one file, with a message of its own. */
function commitFile(repo, name, text, message) {
  put(repo, name, text);
  git(repo, 'add', '--', name);
  git(repo, 'commit', '-q', '-m', message);
}

/**
 * Run `check` in a temp folder that is in no repository: git must not find one
 * above it.
 */
function outsideRepository(check) {
  const dir = makeTempDir('gate-changes-no-repo-');
  process.chdir(dir);
  // Put back only this var: unstubAllEnvs would also drop the file's
  // GIT_CONFIG stubs.
  const before = process.env.GIT_CEILING_DIRECTORIES;
  vi.stubEnv('GIT_CEILING_DIRECTORIES', path.dirname(dir));
  try {
    check();
  } finally {
    vi.stubEnv('GIT_CEILING_DIRECTORIES', before);
  }
}

/**
 * Stop a rebase of the checked-out `branch` on a conflict in base.txt, which
 * leaves HEAD detached. `args` go to `git rebase`.
 */
function stopRebase(repo, branch, ...args) {
  commitFile(repo, 'base.txt', 'mine\n', 'a change of my own');
  git(repo, 'branch', 'other', 'HEAD~1');
  git(repo, 'switch', '-q', 'other');
  commitFile(repo, 'base.txt', 'theirs\n', 'a conflicting change');
  git(repo, 'switch', '-q', branch);
  expect(() => git(repo, 'rebase', '-q', ...args, 'other')).toThrow();
  expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
}

/** A linked worktree of `repo`, on a new branch `branch`. */
function addWorktree(repo, branch) {
  const linked = path.join(makeTempDir('gate-changes-worktree-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', branch, linked);
  return linked;
}

describe('changedPaths', () => {
  it('lists an unpushed commit, a staged file, an unstaged edit and an untracked file, sorted, and leaves out an ignored one', () => {
    const repo = makeRepo({
      '.gitignore': 'ignored.log\n',
      'tracked.txt': 'tracked\n',
    });
    const mergeBase = git(repo, 'rev-parse', 'HEAD');
    commitFile(repo, 'unpushed.txt', 'unpushed\n', 'an unpushed commit');
    put(repo, 'staged.txt', 'staged\n');
    git(repo, 'add', '--', 'staged.txt');
    put(repo, 'tracked.txt', 'edited\n');
    put(repo, 'Untracked.txt', 'untracked\n');
    put(repo, 'ignored.log', 'ignored\n');

    // Code-unit order, as gate-plan.mjs sorts: the capital comes first.
    expect(changedPaths()).toEqual({
      paths: ['Untracked.txt', 'staged.txt', 'tracked.txt', 'unpushed.txt'],
      mergeBase,
    });
  });

  it('gives no paths, with the merge-base, when nothing changed', () => {
    const repo = makeRepo({ 'tracked.txt': 'tracked\n' });

    expect(changedPaths()).toEqual({
      paths: [],
      mergeBase: git(repo, 'rev-parse', 'HEAD'),
    });
  });

  it('uses the merge-base, not origin/main itself, when origin/main has moved on', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    const mergeBase = git(repo, 'rev-parse', 'HEAD');
    commitFile(repo, 'mine.txt', 'mine\n', 'my unpushed commit');
    git(repo, 'switch', '-q', '-c', 'theirs', mergeBase);
    commitFile(repo, 'theirs.txt', 'theirs\n', 'a commit pushed meanwhile');
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(repo, 'switch', '-q', 'main');

    // diff against origin/main would list theirs.txt, which this branch lacks.
    expect(changedPaths()).toEqual({ paths: ['mine.txt'], mergeBase });
  });

  it.each([
    ['staged', true],
    ['not staged', false],
  ])(
    'lists a file put back to its origin/main content after an unpushed commit changed it, %s',
    (_label, stage) => {
      const repo = makeRepo({ 'restored.txt': 'original\n' });
      commitFile(repo, 'restored.txt', 'changed\n', 'change the file');
      put(repo, 'restored.txt', 'original\n');
      if (stage) git(repo, 'add', '--', 'restored.txt');

      // Against the merge-base the file is unchanged. Against HEAD it is not,
      // and the pre-commit hook sees it as staged.
      expect(changedPaths().paths).toEqual(['restored.txt']);
    },
  );

  it('lists a file that was staged and then put back in the work tree, which the hook still sees as staged', () => {
    const repo = makeRepo({ 'tracked.txt': 'tracked\n' });
    put(repo, 'tracked.txt', 'the staged copy\n');
    git(repo, 'add', '--', 'tracked.txt');
    put(repo, 'tracked.txt', 'tracked\n');

    expect(changedPaths().paths).toEqual(['tracked.txt']);
  });

  it('lists a deletion by its path, committed, staged or not staged', () => {
    const repo = makeRepo({
      'gone-committed.txt': 'one\n',
      'gone-staged.txt': 'two\n',
      'gone-unstaged.txt': 'three\n',
      'kept.txt': 'four\n',
    });
    git(repo, 'rm', '-q', '--', 'gone-committed.txt');
    git(repo, 'commit', '-q', '-m', 'delete one file');
    git(repo, 'rm', '-q', '--', 'gone-staged.txt');
    unlinkSync(path.join(repo, 'gone-unstaged.txt'));

    expect(changedPaths().paths).toEqual([
      'gone-committed.txt',
      'gone-staged.txt',
      'gone-unstaged.txt',
    ]);
  });

  it('lists both sides of a rename, committed or staged', () => {
    const repo = makeRepo({
      'committed-old.txt':
        'a file that is long enough for git to see it move\n',
      'staged-old.txt':
        'another file, long enough for git to see it move too\n',
    });
    git(repo, 'mv', 'committed-old.txt', 'committed-new.txt');
    git(repo, 'commit', '-q', '-m', 'rename one file');
    git(repo, 'mv', 'staged-old.txt', 'staged-new.txt');

    expect(changedPaths().paths).toEqual([
      'committed-new.txt',
      'committed-old.txt',
      'staged-new.txt',
      'staged-old.txt',
    ]);
  });

  it('returns a name with a space and non-ASCII letters as it is, never quoted', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    commitFile(repo, 'dir é/ü file.md', 'committed\n', 'an awkward name');
    put(repo, 'a b é.md', 'untracked\n');
    put(repo, 'staged é.md', 'staged\n');
    git(repo, 'add', '--', 'staged é.md');

    expect(changedPaths().paths).toEqual([
      'a b é.md',
      'dir é/ü file.md',
      'staged é.md',
    ]);
  });

  it.each([
    ['HEAD', () => 'HEAD'],
    ['the merge-base', (mergeBase) => mergeBase],
  ])('lists a file named like %s', (_label, nameFor) => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    const name = nameFor(git(repo, 'rev-parse', 'HEAD'));
    // Without a `--`, `git diff <rev>` stops at a file of the same name:
    // "ambiguous argument: both revision and filename".
    put(repo, name, 'not a revision\n');

    expect(changedPaths().paths).toEqual([name]);
  });

  it('measures from the base it is given', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' }, { remote: false });
    commitFile(repo, 'first.txt', 'first\n', 'the first commit');
    git(repo, 'branch', 'release');
    const mergeBase = git(repo, 'rev-parse', 'HEAD');
    commitFile(repo, 'second.txt', 'second\n', 'the second commit');

    expect(changedPaths({ base: 'release' })).toEqual({
      paths: ['second.txt'],
      mergeBase,
    });
  });

  it('lists every path in full, from the top of the work tree, when run from a subdirectory', () => {
    const repo = makeRepo({
      'other/kept.txt': 'kept\n',
      'sub/inside.txt': 'inside\n',
    });
    commitFile(repo, 'sibling/committed.txt', 'committed\n', 'a sibling file');
    put(repo, 'staged-top.txt', 'staged\n');
    git(repo, 'add', '--', 'staged-top.txt');
    put(repo, 'other/kept.txt', 'edited\n');
    put(repo, 'top-untracked.txt', 'untracked\n');
    put(repo, 'sibling/untracked.txt', 'untracked\n');
    put(repo, 'sub/untracked.txt', 'untracked\n');
    const fromTop = changedPaths();

    // `ls-files` lists below the directory it runs in, relative to it, unless
    // it is told otherwise; the diffs list from the top either way.
    process.chdir(path.join(repo, 'sub'));

    expect(changedPaths()).toEqual(fromTop);
    expect(fromTop.paths).toEqual([
      'other/kept.txt',
      'sibling/committed.txt',
      'sibling/untracked.txt',
      'staged-top.txt',
      'sub/untracked.txt',
      'top-untracked.txt',
    ]);
  });

  it('lists the same paths from a subdirectory when the user has set diff.relative', () => {
    const repo = makeRepo({
      'other/kept.txt': 'kept\n',
      'sub/inside.txt': 'inside\n',
    });
    // The user's own config, which `git diff --name-only` would obey: paths
    // relative to the directory it runs in, and only the ones below it.
    git(repo, 'config', 'diff.relative', 'true');
    commitFile(repo, 'sibling/committed.txt', 'committed\n', 'a sibling file');
    put(repo, 'staged-top.txt', 'staged\n');
    git(repo, 'add', '--', 'staged-top.txt');
    put(repo, 'other/kept.txt', 'edited\n');
    put(repo, 'sub/inside.txt', 'edited\n');
    put(repo, 'sub/untracked.txt', 'untracked\n');
    const fromTop = changedPaths();

    process.chdir(path.join(repo, 'sub'));

    expect(changedPaths()).toEqual(fromTop);
    expect(fromTop.paths).toEqual([
      'other/kept.txt',
      'sibling/committed.txt',
      'staged-top.txt',
      'sub/inside.txt',
      'sub/untracked.txt',
    ]);
  });

  it('still works on a detached HEAD, with the same answer as the branch', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    commitFile(repo, 'unpushed.txt', 'unpushed\n', 'an unpushed commit');
    put(repo, 'untracked.txt', 'untracked\n');
    const attached = changedPaths();

    git(repo, 'switch', '-q', '--detach', git(repo, 'rev-parse', 'HEAD'));

    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(changedPaths()).toEqual(attached);
    expect(attached.paths).toEqual(['unpushed.txt', 'untracked.txt']);
  });
});

describe('onBranch', () => {
  it('is false on main', () => {
    makeRepo({ 'base.txt': 'base\n' });

    expect(onBranch()).toBe(false);
  });

  // `feature/main` ends as main does, and `mainline` starts as it does.
  it.each(['topic', 'feature/main', 'mainline'])('is true on %s', (branch) => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    git(repo, 'switch', '-q', '-c', branch);

    expect(onBranch()).toBe(true);
  });

  // On a file system that ignores case, `git switch Main` attaches HEAD to
  // refs/heads/Main and a commit there moves main, so it is main all the same.
  it.each(['Main', 'MAIN'])(
    'is false on %s: it is main under another spelling',
    (name) => {
      const repo = makeRepo({ 'base.txt': 'base\n' });
      git(repo, 'symbolic-ref', 'HEAD', `refs/heads/${name}`);

      expect(onBranch()).toBe(false);
    },
  );

  it('is false while a stopped rebase records main under another spelling', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    git(repo, 'switch', '-q', '-c', 'topic');
    stopRebase(repo, 'topic');
    writeFileSync(
      path.join(repo, '.git/rebase-merge/head-name'),
      'refs/heads/Main\n',
    );

    expect(onBranch()).toBe(false);
  });

  it('is false on a detached HEAD', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    git(repo, 'switch', '-q', '-c', 'topic');
    git(repo, 'switch', '-q', '--detach');

    expect(onBranch()).toBe(false);
  });

  it.each([
    ['with the default backend', [], 'rebase-merge'],
    ['with git rebase --apply', ['--apply'], 'rebase-apply'],
  ])(
    'is true while a rebase of topic is stopped on a conflict, %s',
    (_backend, args, folder) => {
      const repo = makeRepo({ 'base.txt': 'base\n' });
      git(repo, 'switch', '-q', '-c', 'topic');
      stopRebase(repo, 'topic', ...args);
      // the state folder this backend keeps the branch's name in
      expect(existsSync(path.join(repo, '.git', folder, 'head-name'))).toBe(
        true,
      );

      expect(onBranch()).toBe(true);
    },
  );

  it('is false while a rebase of main is stopped on a conflict', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    stopRebase(repo, 'main');

    expect(onBranch()).toBe(false);
  });

  it('is false while a rebase that began on a detached HEAD is stopped', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    commitFile(repo, 'base.txt', 'mine\n', 'a change of my own');
    git(repo, 'switch', '-q', '-c', 'other', 'HEAD~1');
    commitFile(repo, 'base.txt', 'theirs\n', 'a conflicting change');
    git(repo, 'switch', '-q', '--detach', 'main');
    expect(() => git(repo, 'rebase', '-q', 'other')).toThrow();
    // git names no branch here, in the same file a branch's name goes in
    expect(
      readFileSync(path.join(repo, '.git/rebase-merge/head-name'), 'utf8'),
    ).not.toMatch(/^refs\//);

    expect(onBranch()).toBe(false);
  });

  it('reads a stopped rebase from a subdirectory of the work tree', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    git(repo, 'switch', '-q', '-c', 'topic');
    stopRebase(repo, 'topic');
    mkdirSync(path.join(repo, 'sub'));
    process.chdir(path.join(repo, 'sub'));

    expect(onBranch()).toBe(true);
  });

  it('is true in a linked worktree on topic while the main checkout is on main', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    const linked = addWorktree(repo, 'topic');

    expect(onBranch()).toBe(false);
    process.chdir(linked);
    expect(onBranch()).toBe(true);
  });

  // The rebase state is in the worktree's own git dir, not in the shared one.
  it('reads a stopped rebase in a linked worktree', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' });
    const linked = addWorktree(repo, 'topic');
    process.chdir(linked);
    commitFile(linked, 'base.txt', 'mine\n', 'a change of my own');
    commitFile(repo, 'base.txt', 'theirs\n', 'a conflicting change on main');
    expect(() => git(linked, 'rebase', '-q', 'main')).toThrow();
    // the rebase did stop, so HEAD is detached and the state file is what says
    expect(git(linked, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');

    expect(onBranch()).toBe(true);
  });

  it('throws a GitError outside a repository', () => {
    outsideRepository(() => {
      expect(() => onBranch()).toThrow(GitError);
    });
  });
});

describe('changedPaths when git cannot say', () => {
  it('gives null when there is no origin/main', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' }, { remote: false });
    put(repo, 'untracked.txt', 'untracked\n');

    expect(changedPaths()).toBeNull();
  });

  it('gives null when the base it is given does not exist', () => {
    makeRepo({ 'base.txt': 'base\n' });

    expect(changedPaths({ base: 'origin/no-such-branch' })).toBeNull();
  });

  it('gives null outside a repository', () => {
    outsideRepository(() => {
      expect(changedPaths()).toBeNull();
    });
  });

  it('gives null, not the paths found so far, when a listing after the merge-base fails', () => {
    const repo = makeRepo({ 'tracked.txt': 'tracked\n' });
    put(repo, 'tracked.txt', 'edited\n');
    // The merge-base reads no index, so it succeeds and a later diff fails.
    writeFileSync(path.join(repo, '.git', 'index'), 'not an index');

    expect(changedPaths()).toBeNull();
  });

  it('gives null when git cannot be started', () => {
    makeRepo({ 'base.txt': 'base\n' });
    const realPath = process.env.PATH;
    vi.stubEnv('PATH', makeTempDir('gate-changes-empty-path-'));
    try {
      expect(changedPaths()).toBeNull();
    } finally {
      vi.stubEnv('PATH', realPath);
    }
  });

  it('does not hide an error that is not a git failure', () => {
    makeRepo({ 'base.txt': 'base\n' });
    vi.mocked(moduleGit).mockImplementationOnce(() => {
      throw new TypeError('a bug in the caller');
    });

    expect(() => changedPaths()).toThrow(new TypeError('a bug in the caller'));
  });
});
