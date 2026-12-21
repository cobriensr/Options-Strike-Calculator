// @vitest-environment node

/**
 * The private-content step of .githooks/pre-commit, through real git: a scratch
 * repo wired to this repo's real hook by an absolute core.hooksPath, with
 * scripts/_lib/private-content.mjs and the git-run.mjs it imports copied in
 * (the step runs only where private-content.mjs exists, which is why no other
 * hook test is touched by it).
 *
 * The child's home folder is a made-up one: both USERPROFILE (what
 * os.homedir() reads on Windows) and HOME (everywhere else) point at
 * `<temp>/<FAKE_USER>`, and its `.claude/projects` holds the one made-up
 * transcript. The child's os.userInfo() still reports the real user, which no
 * fixture here mentions. The pure parts are in private-content.test.mjs.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { SLOW_CHILD_TIMEOUT, spawnChild } from './spawn-timeout.fixtures.mjs';

setupScratchGit();

// vitest runs from the repo root (same convention as review-gate.fixtures.mjs).
const ROOT = process.cwd();
// Forward slashes: the hook finds its scripts with `dirname "$0"`, and sh's
// dirname splits on `/` only.
const HOOKS_DIR = path.join(ROOT, '.githooks').replaceAll('\\', '/');
const SCRIPTS = ['private-content.mjs', 'git-run.mjs'];

const FAKE_USER = 'quill-tester';
const REAL_ID = '5b0e1c2a-7d3f-4a69-8c10-0a1b2c3d4e5f';
const MADE_UP_ID = '11111111-2222-4333-8444-555555555555';
/** One added line that holds the fake user's home folder. */
const LEAK = `const dir = '/home/${FAKE_USER}/proj';\n`;
/** The line the hook prints when node is missing. */
const SKIPPED_NODE =
  'pre-commit: node not found, private-content check skipped';

let fakeHome;

beforeAll(() => {
  fakeHome = path.join(makeTempDir('private-content-home-'), FAKE_USER);
  const slug = path.join(fakeHome, '.claude', 'projects', '-fake-slug');
  mkdirSync(slug, { recursive: true });
  writeFileSync(path.join(slug, `${REAL_ID}.jsonl`), '{}\n');
});

/** The hook's environment: a made-up home, and no CLAUDECODE (the gates after this step). */
function hookEnv(extra = {}) {
  return cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome, ...extra }, [
    'CLAUDECODE',
  ]);
}

function run(cwd, command, args, extra = {}) {
  // Test-only: `git` from PATH, as the hook and the fixtures run it.
  return spawnChild(command, args, {
    cwd,
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: SLOW_CHILD_TIMEOUT,
    windowsHide: true,
  });
}

const commit = (repo, ...args) =>
  run(repo, 'git', ['commit', '-q', '-m', 'the commit', ...args]);

function write(repo, file, body) {
  const full = path.join(repo, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, body);
}

function stage(repo, file, body) {
  write(repo, file, body);
  git(repo, '--literal-pathspecs', 'add', '--', file);
}

const headSubject = (repo) => git(repo, 'log', '-1', '--format=%s');

/**
 * A repo with the guard's scripts and a, b and c.txt committed, hooked to the
 * real hook once that base commit is made.
 */
function makeRepo() {
  const repo = path.join(makeTempDir('private-content-hook-'), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  // The commits the tests make themselves need an identity: the git fixture
  // sets one only for its own calls.
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  mkdirSync(path.join(repo, 'scripts', '_lib'), { recursive: true });
  for (const file of SCRIPTS) {
    copyFileSync(
      path.join(ROOT, 'scripts', '_lib', file),
      path.join(repo, 'scripts', '_lib', file),
    );
  }
  for (const file of ['a.txt', 'b.txt', 'c.txt'])
    write(repo, file, `${file}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'config', 'core.hooksPath', HOOKS_DIR);
  return repo;
}

describe('a commit through the hook', () => {
  it('blocks a plain commit that adds the home path, naming file, line and rule', () => {
    const repo = makeRepo();
    stage(repo, 'src/leak.txt', `first\n${LEAK}`);

    const result = commit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('private-content: commit blocked');
    expect(result.stderr).toContain('src/leak.txt:2');
    expect(result.stderr).toContain('rule A');
    expect(result.stderr).not.toContain(FAKE_USER);
    expect(headSubject(repo)).toBe('base');
  });

  it('blocks a commit from a Claude Code shell too, before the review gate asks for a seal', () => {
    const repo = makeRepo();
    stage(repo, 'src/leak.txt', `first\n${LEAK}`);

    const result = run(repo, 'git', ['commit', '-q', '-m', 'the commit'], {
      CLAUDECODE: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('private-content: commit blocked');
    expect(result.stderr).not.toContain('review-gate');
  });

  it('skips the step in a repo that holds no private-content script', () => {
    const repo = makeRepo();
    git(repo, 'rm', '-q', '--', 'scripts/_lib/private-content.mjs');
    git(repo, 'config', 'core.hooksPath', makeTempDir('no-hooks-'));
    git(repo, 'commit', '-q', '-m', 'drop the script');
    git(repo, 'config', 'core.hooksPath', HOOKS_DIR);
    stage(repo, 'src/leak.txt', `first\n${LEAK}`);

    const result = commit(repo);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(headSubject(repo)).toBe('the commit');
  });

  it('blocks git commit -a, which stages the change itself', () => {
    const repo = makeRepo();
    write(repo, 'a.txt', `a.txt\n${LEAK}`);

    const result = commit(repo, '-a');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('a.txt:2');
    expect(headSubject(repo)).toBe('base');
  });

  it('blocks git commit -- <path>, which commits through a temporary index', () => {
    const repo = makeRepo();
    write(repo, 'b.txt', `b.txt\n${LEAK}`);

    const result = commit(repo, '--', 'b.txt');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('b.txt:2');
    expect(headSubject(repo)).toBe('base');
  });

  it('reads the temporary index of git commit -- <path>, not the staged one', () => {
    const repo = makeRepo();
    stage(repo, 'staged-leak.txt', LEAK);
    write(repo, 'c.txt', 'c.txt\nclean change\n');

    const result = commit(repo, '--', 'c.txt');

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(headSubject(repo)).toBe('the commit');
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe(
      'staged-leak.txt',
    );
  });

  it('passes a clean commit and prints nothing', () => {
    const repo = makeRepo();
    stage(repo, 'src/ok.txt', 'nothing private here\n');

    const result = commit(repo);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
    expect(headSubject(repo)).toBe('the commit');
  });

  it('lets a commit through that removes the home path', () => {
    const repo = makeRepo();
    stage(repo, 'old.txt', LEAK);
    git(repo, 'config', 'core.hooksPath', makeTempDir('no-hooks-'));
    git(repo, 'commit', '-q', '-m', 'the leak is already in history');
    git(repo, 'config', 'core.hooksPath', HOOKS_DIR);
    stage(repo, 'old.txt', 'cleaned\n');

    const result = commit(repo);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('skips the step while a conflicted merge is finished with git commit', () => {
    const repo = makeRepo();
    const noHooks = makeTempDir('no-hooks-');
    const quiet = (...args) =>
      git(repo, '-c', `core.hooksPath=${noHooks}`, ...args);
    // The leak is in history already: on side, past the hook.
    quiet('checkout', '-q', '-b', 'side');
    write(repo, 'a.txt', `side\n${LEAK}`);
    quiet('commit', '-q', '-am', 'side adds the leak');
    quiet('checkout', '-q', 'main');
    write(repo, 'a.txt', 'main\n');
    quiet('commit', '-q', '-am', 'main changes the same line');
    const merge = run(repo, 'git', ['merge', '--no-edit', 'side']);
    expect(merge.status).toBe(1);
    // Resolved by taking side's file: the merge commit adds the leak lines
    // to main's tree, and finishing it is a replay.
    write(repo, 'a.txt', `side\n${LEAK}`);
    git(repo, 'add', '--', 'a.txt');
    expect(
      run(repo, 'git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status,
    ).toBe(0);

    const result = run(repo, 'git', ['commit', '-q', '--no-edit']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(headSubject(repo)).toMatch(/^Merge branch 'side'/);
  });

  it('blocks a real transcript id and passes a made-up one', () => {
    const repo = makeRepo();
    stage(repo, 'notes.md', `session ${REAL_ID}\n`);

    const blocked = commit(repo);

    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('notes.md:1');
    expect(blocked.stderr).toContain('rule B');
    expect(blocked.stderr).not.toContain(REAL_ID);

    stage(repo, 'notes.md', `session ${MADE_UP_ID}\n`);
    const passed = commit(repo);

    expect(passed.status).toBe(0);
    expect(passed.stderr).toBe('');
  });

  it('blocks an added file named after a real id, and one that holds the home path in its name', () => {
    const repo = makeRepo();
    stage(repo, `docs/${REAL_ID}.md`, 'clean\n');
    stage(repo, `docs/C--Users-${FAKE_USER}-x.md`, 'clean\n');

    const result = commit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('docs/5b0e….md');
    expect(result.stderr).toContain('docs/C--Users-q***-x.md');
    expect(result.stderr).toContain('in the file name');
    expect(result.stderr).not.toContain(FAKE_USER);
  });

  it('blocks the name of a file renamed to a real id', () => {
    const repo = makeRepo();
    git(repo, 'mv', 'b.txt', `${REAL_ID}.txt`);

    const result = commit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rule B');
    expect(result.stderr).toContain('in the file name');
  });

  it('skips the contents of a binary file', () => {
    const repo = makeRepo();
    stage(repo, 'blob.bin', Buffer.from(`\0 ${LEAK} ${REAL_ID} \0`));

    const result = commit(repo);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it.each([
    ['diff.noprefix', 'true', 'b/leak.txt'],
    ['diff.mnemonicPrefix', 'true', 'src/leak.txt'],
    ['diff.external', 'echo hidden', 'src/leak.txt'],
  ])('is not fooled by %s=%s in the repo config', (key, value, file) => {
    const repo = makeRepo();
    git(repo, 'config', key, value);
    stage(repo, file, `first\n${LEAK}`);

    const result = commit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${file}:2`);
  });

  it('is not fooled by a textconv driver that rewrites the file', () => {
    const repo = makeRepo();
    git(repo, 'config', 'diff.hide.textconv', 'echo clean');
    mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(
      path.join(repo, '.git', 'info', 'attributes'),
      '*.txt diff=hide\n',
    );
    stage(repo, 'src/leak.txt', `first\n${LEAK}`);

    const result = commit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/leak.txt:2');
  });

  it('reads the diff when GIT_DIFF_OPTS gives it context, and leaves the context unscanned', () => {
    const repo = makeRepo();
    const lines = Array.from(
      { length: 10 },
      (_, index) => `line ${index + 1}\n`,
    );
    lines[3] = LEAK;
    stage(repo, 'ctx.txt', lines.join(''));
    git(repo, 'config', 'core.hooksPath', makeTempDir('no-hooks-'));
    git(repo, 'commit', '-q', '-m', 'a leak already in history');
    git(repo, 'config', 'core.hooksPath', HOOKS_DIR);
    // The old leak is context of this change; the new one is the added line.
    lines[5] = LEAK.replace('proj', 'second');
    stage(repo, 'ctx.txt', lines.join(''));

    const result = commit(repo);
    const withContext = run(repo, 'git', ['commit', '-q', '-m', 'ctx'], {
      GIT_DIFF_OPTS: '--unified=3',
    });

    expect(result.status).toBe(1);
    expect(withContext.status).toBe(1);
    for (const outcome of [result, withContext]) {
      expect(outcome.stderr).toContain('ctx.txt:6');
      expect(outcome.stderr).not.toContain('ctx.txt:4');
    }
  });

  it('skips itself, saying so on stderr, when node is not on the PATH', () => {
    const repo = makeRepo();
    stage(repo, 'src/leak.txt', LEAK);
    // git by its full path (found while node is still on the PATH), and a PATH
    // without any directory that holds node, so the hook cannot find it.
    const result = run(
      repo,
      findOnPath('git'),
      ['commit', '-q', '-m', 'the commit'],
      { [PATH_NAME]: pathWithoutNode() },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(SKIPPED_NODE);
    expect(headSubject(repo)).toBe('the commit');
  });
});

describe('the --files command line', () => {
  it('scans whole files, naming the line, and exits 1', () => {
    const repo = makeRepo();
    write(repo, 'notes.txt', `first\n${LEAK}`);
    write(repo, 'fine.txt', 'fine\n');

    const result = run(repo, process.execPath, [
      path.join('scripts', '_lib', 'private-content.mjs'),
      '--files',
      'fine.txt',
      'notes.txt',
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('notes.txt:2');
    expect(result.stderr).not.toContain('fine.txt');
    expect(result.stderr).not.toContain(FAKE_USER);
  });

  it('exits 0 and prints nothing for clean files', () => {
    const repo = makeRepo();

    const result = run(repo, process.execPath, [
      path.join('scripts', '_lib', 'private-content.mjs'),
      '--files',
      'a.txt',
    ]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });
});

describe('.githooks/pre-commit', () => {
  it('runs the step after step 0 and before the CLAUDECODE check, and only where the script exists', () => {
    const lines = readHook();
    const step0 = lines.findIndex((line) =>
      line.startsWith('if [ -f scripts/format-staged.mjs ]'),
    );
    const guard = lines.indexOf(
      'if [ -f scripts/_lib/private-content.mjs ]; then',
    );
    const claudecode = lines.findIndex((line) =>
      line.startsWith('[ "$CLAUDECODE" = "1" ]'),
    );

    expect(step0).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(step0);
    expect(guard).toBeLessThan(claudecode);
    expect(lines).toContain(
      '    node scripts/_lib/private-content.mjs || exit 1',
    );
  });
});

/** The lines of this repo's hook. */
function readHook() {
  return readFileSync(path.join(ROOT, '.githooks', 'pre-commit'), 'utf8').split(
    /\r?\n/,
  );
}

/** This process's PATH variable under the name it has here (Path on Windows). */
const PATH_NAME =
  Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ??
  'PATH';

/** This process's PATH, as a list of directories. */
function pathDirs() {
  return (process.env[PATH_NAME] ?? '')
    .split(path.delimiter)
    .filter((dir) => dir !== '');
}

/** True when the directory holds a node executable. */
function holdsNode(dir) {
  return ['node', 'node.exe'].some((name) => existsSync(path.join(dir, name)));
}

/** The full path of an executable on this process's PATH. */
function findOnPath(name) {
  for (const dir of pathDirs()) {
    for (const candidate of [name, `${name}.exe`]) {
      const full = path.join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  throw new Error(`${name} is not on the PATH`);
}

/**
 * This process's PATH minus every directory that holds node. Not an empty
 * PATH: on Windows git.exe needs its own directories on it to start.
 */
function pathWithoutNode() {
  return pathDirs()
    .filter((dir) => !holdsNode(dir))
    .join(path.delimiter);
}
