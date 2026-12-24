// @vitest-environment node

/**
 * How scripts/_lib/ignored-adds.mjs fails: what it does with its temporary
 * folder when the file system or git fails, and that it refuses an answer from
 * git that it does not know instead of reading it as "nothing ignored". A
 * second file because it replaces `node:fs` and the `git` runner with wrappers
 * that can be made to fail, while ignored-adds.test.mjs runs every real case.
 * The scratch repo is the module's "real" repository through a `GIT_DIR` in the
 * env the caller passes, as there.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { git as runGit, GitError } from './git-run.mjs';
import { basePaths, EMPTY_TREE, ignoredPaths } from './ignored-adds.mjs';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: actual,
    mkdtempSync: vi.fn(actual.mkdtempSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

vi.mock('./git-run.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, git: vi.fn(actual.git) };
});

const { rmSync: realRmSync } = await vi.importActual('node:fs');
const { git: realRunGit } = await vi.importActual('./git-run.mjs');

setupScratchGit();

/** The retry policy of the module's rmSync, as vercel-build-file-set.mjs has it. */
const REMOVE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100,
};

/** A scratch repo whose one commit ignores `docs/tmp/`, and the env to read it. */
function makeRepo() {
  const repo = makeTempDir('ignored-adds-cleanup-');
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, '.gitignore'), 'docs/tmp/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'rules');
  return {
    sha: git(repo, 'rev-parse', 'HEAD'),
    env: cleanEnv({ GIT_DIR: path.join(repo, '.git') }),
  };
}

/** The one temporary folder the module made since the last mockClear. */
function madeFolder() {
  const made = vi.mocked(mkdtempSync).mock.results;
  expect(made).toHaveLength(1);
  return made[0].value;
}

/** Silence stderr, and keep what was written to it. */
function captureStderr() {
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return () => spy.mock.calls.map(([text]) => String(text)).join('');
}

/** An rmSync that fails once, the way Windows does for a file a scanner holds. */
function failRemovalOnce() {
  vi.mocked(rmSync).mockImplementationOnce(() => {
    throw new Error('EBUSY: resource busy or locked');
  });
}

/**
 * Make git's answer to the calls whose arguments include `word` be what
 * `answer` makes of the real answer; every other call runs for real.
 */
function answerCalls(word, answer) {
  vi.mocked(runGit).mockImplementation((args, env, options) => {
    const real = realRunGit(args, env, options);
    return args.includes(word) ? answer(real) : real;
  });
}

/** What `ignoredPaths` throws for `docs/tmp/a.md`, and the folder it made. */
function failure({ rev, env }) {
  vi.mocked(mkdtempSync).mockClear();
  let thrown;
  try {
    ignoredPaths(rev, ['docs/tmp/a.md'], env);
  } catch (error) {
    thrown = error;
  }
  return { thrown, dir: madeFolder() };
}

describe('basePaths', () => {
  it('answers the empty tree with no paths, without asking git', () => {
    vi.mocked(runGit).mockClear();

    expect(basePaths(EMPTY_TREE, {})).toEqual(new Set());
    expect(runGit).not.toHaveBeenCalled();
  });
});

describe('ignoredPaths failures', () => {
  afterEach(() => {
    vi.mocked(mkdtempSync).mockReset();
    vi.mocked(rmSync).mockReset();
    vi.mocked(runGit).mockReset();
    vi.restoreAllMocks();
  });

  it('removes the folder after a result, with the retry policy', () => {
    const { sha, env } = makeRepo();
    vi.mocked(mkdtempSync).mockClear();

    expect(ignoredPaths(sha, ['docs/tmp/a.md'], env)).toHaveLength(1);

    const dir = madeFolder();
    expect(path.dirname(dir)).toBe(tmpdir());
    expect(rmSync).toHaveBeenCalledWith(dir, REMOVE_OPTIONS);
    expect(existsSync(dir)).toBe(false);
  });

  it('removes the folder when git fails', () => {
    const { env } = makeRepo();
    vi.mocked(mkdtempSync).mockClear();

    expect(() => ignoredPaths('0'.repeat(40), ['docs/tmp/a.md'], env)).toThrow(
      GitError,
    );

    expect(existsSync(madeFolder())).toBe(false);
  });

  it('throws an error that names the temp folder parent when it cannot make the folder', () => {
    const { sha, env } = makeRepo();
    vi.mocked(mkdtempSync).mockImplementationOnce(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    let thrown;
    try {
      ignoredPaths(sha, ['docs/tmp/a.md'], env);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toContain(tmpdir());
    expect(thrown.message).toContain('ENOSPC');
    expect(rmSync).not.toHaveBeenCalled();
  });

  it('returns the result, and warns with the folder, when the removal fails after a good result', () => {
    const { sha, env } = makeRepo();
    vi.mocked(mkdtempSync).mockClear();
    failRemovalOnce();
    const written = captureStderr();

    const result = ignoredPaths(sha, ['docs/tmp/a.md'], env);

    const dir = madeFolder();
    try {
      expect(result).toEqual([
        {
          path: 'docs/tmp/a.md',
          pattern: 'docs/tmp/',
          source: '.gitignore',
          folderRule: true,
        },
      ]);
      expect(written()).toContain(dir);
      expect(written()).toContain('EBUSY');
    } finally {
      realRmSync(dir, REMOVE_OPTIONS);
    }
  });

  it('throws the git error, not the removal error, when both fail', () => {
    const { env } = makeRepo();
    vi.mocked(mkdtempSync).mockClear();
    failRemovalOnce();
    captureStderr();

    let thrown;
    try {
      ignoredPaths('0'.repeat(40), ['docs/tmp/a.md'], env);
    } catch (error) {
      thrown = error;
    }

    const dir = madeFolder();
    try {
      expect(thrown).toBeInstanceOf(GitError);
      expect(thrown.message).toContain('ls-tree');
      expect(thrown.message).not.toContain('EBUSY');
      expect(rmSync).toHaveBeenCalledWith(dir, REMOVE_OPTIONS);
    } finally {
      realRmSync(dir, REMOVE_OPTIONS);
    }
  });

  it('throws the GitError of a failing check-ignore, and removes the folder', () => {
    const { sha, env } = makeRepo();
    vi.mocked(runGit).mockImplementation((args, callEnv, options) => {
      if (args.includes('check-ignore')) {
        throw new GitError(args, 'fatal: pathspec magic not supported');
      }
      return realRunGit(args, callEnv, options);
    });

    const { thrown, dir } = failure({ rev: sha, env });

    expect(thrown).toBeInstanceOf(GitError);
    expect(thrown.message).toContain('pathspec magic not supported');
    expect(existsSync(dir)).toBe(false);
  });

  it.each([
    ['too few fields', () => '\0', 'unexpected check-ignore output'],
    [
      'no final NUL',
      (real) => real.slice(0, -1),
      'unexpected check-ignore output',
    ],
    [
      'an empty field where the last NUL should be',
      (real) => real.replace(/\0([^\0]*)\0$/, '\0\0$1'),
      'unexpected check-ignore output',
    ],
    [
      'the name of another path',
      (real) => real.replace('docs/tmp/a.md', 'docs/tmp/b.md'),
      'was not the next path asked about',
    ],
  ])(
    'refuses a check-ignore answer with %s, and removes the folder',
    (_label, answer, message) => {
      const { sha, env } = makeRepo();
      answerCalls('check-ignore', answer);

      const { thrown, dir } = failure({ rev: sha, env });

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(GitError);
      expect(thrown.message).toContain(message);
      expect(existsSync(dir)).toBe(false);
    },
  );

  it('refuses an ls-tree record it does not know, instead of reading fewer rules', () => {
    const { sha, env } = makeRepo();
    answerCalls('ls-tree', () => 'not a record\0');

    const { thrown, dir } = failure({ rev: sha, env });

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toContain('unrecognized ls-tree record');
    expect(existsSync(dir)).toBe(false);
  });
});
