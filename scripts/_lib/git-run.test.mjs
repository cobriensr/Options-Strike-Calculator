// @vitest-environment node

/**
 * Tests for scripts/_lib/git-run.mjs, the git runner several scripts share,
 * and `gitEnv`, the env that prune-worktrees, session-status and deps-sync
 * pass (process.env without the vars that tie git to one repository). Real
 * git against a throwaway repo, with git config isolated from the developer's.
 * The spawn failure is real too: a PATH with no git on it, not a mock.
 */

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GIT_TIMEOUT_MS,
  GitError,
  LOCAL_ENV_VARS,
  git,
  gitEnv,
  hasCommit,
  runGit,
} from './git-run.mjs';
import {
  FIXTURE_TIMEOUT,
  cleanEnv,
  makeTempDir,
  git as scratchGit,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const { spawnSync: realSpawnSync } =
  await vi.importActual('node:child_process');

setupScratchGit();

afterEach(() => {
  vi.mocked(spawnSync).mockReset();
});

/** spawnSync's own maxBuffer when none is passed. */
const SPAWN_SYNC_DEFAULT_BUFFER = 1024 * 1024;

/** What `fn` threw; fails the test when it returns instead. */
function thrownBy(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a throw, but it returned');
}

/** `err` is the GitError for `args`, carrying `detail`. */
function expectGitError(err, args, detail) {
  expect(err).toBeInstanceOf(GitError);
  expect(err.name).toBe('GitError');
  expect(err.detail).toBe(detail);
  expect(err.message).toBe(`git ${args.join(' ')}: ${detail}`);
}

/** `err` is runGit's refusal of a missing env for `git --version`. */
function expectMissingEnv(err) {
  expect(err).toBeInstanceOf(TypeError);
  expect(err.message).toBe('runGit: env is required (git --version)');
}

/**
 * Run `fn` with `vars` stubbed into process.env, then put back only those
 * vars (stubbing undefined deletes one). unstubAllEnvs would also drop the
 * file's GIT_CONFIG stubs.
 */
function withEnv(vars, fn) {
  const before = Object.keys(vars).map((name) => [name, process.env[name]]);
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  try {
    return fn();
  } finally {
    for (const [name, value] of before) vi.stubEnv(name, value);
  }
}

let repo = '';

beforeAll(() => {
  repo = makeTempDir('git-run-');
  scratchGit(repo, 'init', '-q');
});

/** Store `body` as a blob in the scratch repo; returns its object id. */
function writeBlob(name, body) {
  const file = path.join(repo, name);
  writeFileSync(file, body);
  return scratchGit(repo, 'hash-object', '-w', file);
}

/** Args for a ref lookup that fails: exit 128 with stderr, or exit 1 silently. */
function missingRef(...flags) {
  return ['-C', repo, 'rev-parse', '--verify', ...flags, 'no-such-ref'];
}

/** An env whose PATH is an empty directory, so git can't be found. */
function envWithoutGit() {
  return { PATH: makeTempDir('git-run-empty-path-') };
}

describe('git', () => {
  it("returns git's stdout, untrimmed, on exit 0", () => {
    const id = writeBlob('small.txt', 'hello\n');
    expect(git(['-C', repo, 'cat-file', 'blob', id], cleanEnv())).toBe(
      'hello\n',
    );
  });

  it("returns output larger than spawnSync's 1 MB default buffer, whole", () => {
    const body = 'x'.repeat(2 * SPAWN_SYNC_DEFAULT_BUFFER);
    const id = writeBlob('large.txt', body);
    const out = git(['-C', repo, 'cat-file', 'blob', id], cleanEnv());
    // Length only: a failed toBe would print 2 MB.
    expect(out).toHaveLength(body.length);
  });

  it('runs git with the env it is given', () => {
    const env = cleanEnv({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'gitrun.probe',
      GIT_CONFIG_VALUE_0: 'from-env',
    });
    expect(git(['-C', repo, 'config', '--get', 'gitrun.probe'], env)).toBe(
      'from-env\n',
    );
  });

  it("throws a GitError with git's stderr when git exits non-zero", () => {
    const args = missingRef();
    expectGitError(
      thrownBy(() => git(args, cleanEnv())),
      args,
      'fatal: Needed a single revision',
    );
  });

  it('throws a GitError naming the exit code when git fails silently', () => {
    const args = missingRef('--quiet');
    expectGitError(
      thrownBy(() => git(args, cleanEnv())),
      args,
      'exit code 1',
    );
  });

  it('returns the stdout of an exit listed in okStatuses, and still throws on one that is not', () => {
    // `config --get` exits 1 when the key is unset: an answer, not a failure.
    const unset = ['-C', repo, 'config', '--get', 'gitrun.unset'];
    expect(git(unset, cleanEnv(), { okStatuses: [0, 1] })).toBe('');
    const args = missingRef();
    expectGitError(
      thrownBy(() => git(args, cleanEnv(), { okStatuses: [0, 1] })),
      args,
      'fatal: Needed a single revision',
    );
  });

  it("writes the input option to git's stdin", () => {
    const body = 'a\0b\n';
    const expected = writeBlob('git-stdin.txt', body);
    const args = ['-C', repo, 'hash-object', '--stdin'];
    expect(git(args, cleanEnv(), { input: body })).toBe(`${expected}\n`);
  });

  it('throws a GitError when git cannot be spawned', () => {
    const args = ['--version'];
    expectGitError(
      thrownBy(() => git(args, envWithoutGit())),
      args,
      'spawnSync git ENOENT',
    );
  });

  it('throws a TypeError when env is missing, instead of using process.env', () => {
    expectMissingEnv(thrownBy(() => git(['--version'], undefined)));
  });
});

describe('runGit', () => {
  it('returns a non-zero exit as { status, stdout, stderr } without throwing', () => {
    expect(runGit(missingRef('--quiet'), cleanEnv())).toMatchObject({
      status: 1,
      stdout: '',
      stderr: '',
    });
  });

  it('returns a failure with stderr (exit 128) without throwing', () => {
    const result = runGit(missingRef(), cleanEnv());
    expect(result).toMatchObject({ status: 128, stdout: '' });
    expect(result.stderr).toContain('fatal: Needed a single revision');
  });

  it('runs git with the env it is given in place of process.env, not merged into it', () => {
    const leaked = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'gitrun.probe',
      GIT_CONFIG_VALUE_0: 'leaked',
    };
    const result = withEnv(leaked, () =>
      runGit(['-C', repo, 'config', '--get', 'gitrun.probe'], cleanEnv()),
    );
    // `config --get` exits 1 when the key is unset.
    expect(result).toMatchObject({ status: 1, stdout: '' });
  });

  it("writes the input option to git's stdin, NUL bytes included", () => {
    // `hash-object --stdin` prints the id of the blob it was fed.
    const body = 'a\0b\n';
    const expected = writeBlob('stdin.txt', body);
    const result = runGit(['-C', repo, 'hash-object', '--stdin'], cleanEnv(), {
      input: body,
    });
    expect(result).toMatchObject({ status: 0, stdout: `${expected}\n` });
  });

  it('gives git an empty stdin when there is no input option', () => {
    const emptyBlob = writeBlob('empty.txt', '');
    const result = runGit(['-C', repo, 'hash-object', '--stdin'], cleanEnv());
    expect(result).toMatchObject({ status: 0, stdout: `${emptyBlob}\n` });
  });

  it('throws a GitError when git cannot be spawned', () => {
    const args = ['--version'];
    expectGitError(
      thrownBy(() => runGit(args, envWithoutGit())),
      args,
      'spawnSync git ENOENT',
    );
  });

  it('throws a TypeError when env is missing, instead of using process.env', () => {
    expectMissingEnv(thrownBy(() => runGit(['--version'], undefined)));
  });
});

describe('hasCommit', () => {
  /** A made-up id that no repository holds. */
  const ABSENT = '0123456789abcdef0123456789abcdef01234567';

  /**
   * A scratch repository with one commit; returns its env (GIT_DIR aims git at
   * it) and the commit's id. Fixture commits share one date, so two repos with
   * the same message would share the commit's id too.
   */
  function repoWithCommit(message = 'one') {
    const dir = makeTempDir('git-run-commit-');
    scratchGit(dir, 'init', '-q');
    scratchGit(dir, 'commit', '--allow-empty', '-q', '-m', message);
    return {
      env: cleanEnv({ GIT_DIR: path.join(dir, '.git') }),
      id: scratchGit(dir, 'rev-parse', 'HEAD'),
      dir,
    };
  }

  it('is true for a commit the repository holds', () => {
    const { env, id } = repoWithCommit();

    expect(hasCommit(id, env)).toBe(true);
  });

  it('is false for an id the repository lacks, and for an object that is not a commit', () => {
    const { env, dir } = repoWithCommit();
    const blob = scratchGit(dir, 'hash-object', '-w', '--stdin');

    expect(hasCommit(ABSENT, env)).toBe(false);
    expect(hasCommit(blob, env)).toBe(false);
  });

  it('reads the object as it is, not through a replace ref that turns a blob into a commit', () => {
    // pack-objects sends the blob, so the answer must be that it is no commit.
    const { env, id, dir } = repoWithCommit();
    const blob = scratchGit(dir, 'hash-object', '-w', '--stdin');
    scratchGit(dir, 'replace', '-f', blob, id);

    expect(hasCommit(blob, env)).toBe(false);
  });

  it('asks the repository of the env it is given, not process.env', () => {
    const { env, id } = repoWithCommit();
    const other = repoWithCommit('two');

    // The id is in `env`'s repository only; another repository's env says no.
    expect(hasCommit(id, env)).toBe(true);
    expect(hasCommit(id, other.env)).toBe(false);
  });

  it('throws a GitError, and does not answer false, when there is no repository to ask', () => {
    const env = cleanEnv({ GIT_DIR: makeTempDir('git-run-no-repo-') });

    expect(thrownBy(() => hasCommit(ABSENT, env))).toBeInstanceOf(GitError);
  });
});

describe('gitEnv', () => {
  /** The same name as an env may spell it: upper, lower and mixed case. */
  const spellings = (name) => [
    name,
    name.toLowerCase(),
    `${name[0]}${name.slice(1).toLowerCase()}`,
  ];

  /** The keys of `env` that spell `name`, in any letter case. */
  const spelled = (env, name) =>
    Object.keys(env).filter((key) => key.toUpperCase() === name);

  it('lists every variable that git itself says is local to one repository', () => {
    const printed = git(
      ['-C', repo, 'rev-parse', '--local-env-vars'],
      cleanEnv(),
    )
      .split(/\r?\n/)
      .filter((line) => line !== '');
    expect(printed.length).toBeGreaterThan(0);
    // A newer git may list more; ours must hold every one it prints.
    expect(LOCAL_ENV_VARS).toEqual(expect.arrayContaining(printed));
  });

  it.each(LOCAL_ENV_VARS)('removes %s, whatever its letter case', (name) => {
    // One spelling at a time: Windows folds the three into one variable, and
    // with the upper-case one set first, a lower-case key would never show up.
    for (const spelling of spellings(name)) {
      const env = withEnv({ [spelling]: '/decoy' }, () => {
        // The stub took: the removal below is not a vacuous pass.
        expect(spelled(process.env, name), spelling).not.toEqual([]);
        return gitEnv();
      });
      expect(spelled(env, name), spelling).toEqual([]);
    }
  });

  it('keeps every other variable with its value, a GIT_ one and a near miss of a listed name included', () => {
    const vars = {
      GIT_CONFIG_GLOBAL: '/probe/gitconfig',
      GIT_CEILING_DIRECTORIES: '/probe',
      GIT_DIR_PROBE: 'near miss',
      GITRUN_KEEP_PROBE: 'kept',
    };
    const env = withEnv(vars, () => gitEnv());
    for (const [name, value] of Object.entries(vars)) {
      expect(env[name], name).toBe(value);
    }
  });

  it('builds a copy and leaves process.env as it was', () => {
    withEnv({ GIT_DIR: '/decoy/.git' }, () => {
      const env = gitEnv();
      expect(spelled(env, 'GIT_DIR')).toEqual([]);
      expect(process.env.GIT_DIR).toBe('/decoy/.git');
      expect(env).not.toBe(process.env);
    });
  });
});

describe('the time limit on every git call', () => {
  /** An alias that runs a child for 3 s: git has nothing to answer until then. */
  const STALL = ['-c', 'alias.stall=!node -e "setTimeout(() => {}, 3000)"'];

  /**
   * Run the next spawn for real and keep the limit the module asked for. With
   * `cutTo`, run it with that limit instead, so a stall does not take the
   * real one to show. A call that must finish gets no `cutTo`: under load even
   * `git --version` can take longer than a fraction of a second.
   */
  function watchNextSpawn({ cutTo } = {}) {
    const seen = { limit: undefined };
    vi.mocked(spawnSync).mockImplementationOnce((command, args, options) => {
      seen.limit = options.timeout;
      const own =
        cutTo === undefined ? options : { ...options, timeout: cutTo };
      return realSpawnSync(command, args, own);
    });
    return seen;
  }

  it('is set, far above a healthy call and under the fixture timeout, so a stall in a hook names itself', () => {
    expect(GIT_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    expect(GIT_TIMEOUT_MS).toBeLessThan(FIXTURE_TIMEOUT);
  });

  it.each([
    ['git', git],
    ['runGit', runGit],
  ])('is passed to spawnSync by %s', (_name, run) => {
    const seen = watchNextSpawn();

    run(['--version'], cleanEnv());

    expect(seen.limit).toBeGreaterThan(0);
    expect(seen.limit).toBe(GIT_TIMEOUT_MS);
  });

  it.each([
    ['git', git],
    ['runGit', runGit],
  ])(
    'makes %s throw a GitError that says it timed out and after how long, and names the command',
    (_name, run) => {
      watchNextSpawn({ cutTo: 500 });
      const args = [...STALL, 'stall'];

      const err = thrownBy(() => run(args, cleanEnv()));

      expectGitError(err, args, `timed out after ${GIT_TIMEOUT_MS / 1000} s`);
      // A caller tells a timeout from any other failure by this, not by the
      // wording of the detail.
      expect(err.timedOut).toBe(true);
    },
  );

  it('leaves a git that ran and failed as it was, not as a timeout', () => {
    const err = thrownBy(() => git(missingRef(), cleanEnv()));

    expect(err.detail).toBe('fatal: Needed a single revision');
    expect(err.detail).not.toContain('timed out');
    expect(err.timedOut).toBe(false);
  });

  it('does not take a git that cannot be spawned for a timeout either', () => {
    const err = thrownBy(() => git(['--version'], envWithoutGit()));

    expect(err.detail).toBe('spawnSync git ENOENT');
    expect(err.timedOut).toBe(false);
  });
});
