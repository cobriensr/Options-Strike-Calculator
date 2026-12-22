// @vitest-environment node

/**
 * The private-content step of .githooks/pre-commit, through real git: a scratch
 * repo wired to this repo's real hook by an absolute core.hooksPath, with
 * scripts/_lib/private-content.mjs and the git-run.mjs it imports copied in
 * (the step runs only where private-content.mjs exists, which is why no other
 * hook test is touched by it). The step also warns when the push scan is not
 * registered, so every repo here registers it, as scripts/README.md says.
 *
 * The push scan, through real git pushes: a scratch main folder, on main, holds
 * copies of the wrapper, the scanner and git-run.mjs, committed and pushed to a
 * bare remote, so that origin/main holds them as the wrapper's check needs. The
 * entry is registered with the setup lines of scripts/README.md, read from the
 * file. The pushes come from a linked worktree of that folder, as they do in
 * real use (the main folder has to stay on main), and from the main folder
 * itself where a case needs main. No case reaches an outside host.
 *
 * The child's home folder is a made-up one: both USERPROFILE (what
 * os.homedir() reads on Windows) and HOME (everywhere else) point at
 * `<temp>/<FAKE_USER>`, and its `.claude/projects` holds the one made-up
 * transcript. The child's os.userInfo() still reports the real user, which no
 * fixture here mentions. The pure parts are in private-content.test.mjs.
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NODE_OPTIONS } from './clock-preload.fixtures.mjs';
import { LOCAL_ENV_VARS } from './git-run.mjs';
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
const WRAPPER = 'private-content-push.sh';
/** The scan files as the scratch repos hold them, relative to the repo root. */
const SCAN_FILE_PATHS = [
  `.githooks/${WRAPPER}`,
  ...SCRIPTS.map((file) => `scripts/_lib/${file}`),
].sort();

const FAKE_USER = 'quill-tester';
const REAL_ID = '5b0e1c2a-7d3f-4a69-8c10-0a1b2c3d4e5f';
const MADE_UP_ID = '11111111-2222-4333-8444-555555555555';
/** One added line that holds the fake user's home folder. */
const LEAK = `const dir = '/home/${FAKE_USER}/proj';\n`;
/** The line the hook prints when node is missing. */
const SKIPPED_NODE =
  'pre-commit: node not found, private-content check skipped';
/** The line step 0b prints when the push scan is not registered. */
const LOST_SETUP =
  'pre-commit: the push scan is not registered in this clone, so pushes go out unscanned; see "Push scan setup" in scripts/README.md';
/** The line the wrapper prints when node is missing: the push is refused. */
const REFUSED_NODE =
  'pre-push: node not found, private-content push scan cannot run, push refused';
/**
 * The line the registered command prints when the main folder holds no
 * wrapper (it is on a branch from before the push scan): the push is refused.
 */
const MISSING_WRAPPER =
  'pre-push: the push scan (.githooks/private-content-push.sh) is missing from the main folder, push refused; put the main folder back on main';
/**
 * The registered command, as scripts/README.md gives it. Git appends "$@" (the
 * remote's name and URL) to the end, so it ends in a function call that takes
 * them.
 */
const SETUP_COMMAND = `f() { p="$(git rev-parse --path-format=absolute --git-common-dir)/../.githooks/private-content-push.sh"; if [ -f "$p" ]; then sh "$p" "$@"; else echo "${MISSING_WRAPPER}" >&2; exit 1; fi; }; f`;
/**
 * The lines the wrapper prints when the main folder is not what every push
 * trusts it to be (see "The main folder's copy must match origin/main" in the
 * spec): one line each, starting `pre-push:`, then exit 1.
 */
const offMain = (state) =>
  `pre-push: push refused: the main folder is on ${state}, not on main, and every push runs its copy of the push scan; put the main folder back on main (change the push scan only in a worktree)`;
const differs = (files) =>
  `pre-push: push refused: the push scan in the main folder differs from origin/main (${files.join(' ')}); put those files back as origin/main has them (change the push scan only in a worktree)`;
/**
 * The line for a main folder that holds no edit of its own, only an older copy
 * of the scan files: origin/main moved on after a push that changed them.
 */
const behind = (files) =>
  `pre-push: push refused: the main folder is behind origin/main on the push scan (${files.join(' ')}); fast-forward it (git merge --ff-only origin/main in the main folder; the after-push hook does this after a Claude push), then push again`;
const GIT_FAILED =
  'pre-push: push refused: git failed while the push scan compared the main folder with origin/main (its message is above); fix that in the main folder, then push again';
/** A time inside the nightly window (07:15 to 12:30 UTC). */
const INSIDE_WINDOW = new Date('2026-11-24T09:00:00Z');

let fakeHome;
/** Whether this git lists a registered config hook (it does from 2.54 on). */
let configHooks;

beforeAll(() => {
  fakeHome = path.join(makeTempDir('private-content-home-'), FAKE_USER);
  const slug = path.join(fakeHome, '.claude', 'projects', '-fake-slug');
  mkdirSync(slug, { recursive: true });
  writeFileSync(path.join(slug, `${REAL_ID}.jsonl`), '{}\n');

  const probe = path.join(makeTempDir('private-content-probe-'), 'repo');
  mkdirSync(probe);
  git(probe, 'init', '-q');
  registerPushScan(probe);
  configHooks = listedHooks(probe).includes('private-content-push');
  if (!configHooks) {
    console.warn(
      `private-content.hook.test: ${git(probe, '--version')} does not list a registered config hook ` +
        '(`git hook list pre-push`; it needs git 2.54): the push scan cases are skipped, ' +
        'and the pre-commit cases expect the lost-setup warning',
    );
  }
});

/** What a clean commit prints: nothing, or the lost-setup line on a git with no config hooks. */
const quietStderr = () => (configHooks ? '' : `${LOST_SETUP}\n`);

/** Skips a case that needs config hooks, on a git that has none. */
const needsConfigHooks = ({ skip }) => {
  if (!configHooks) skip('this git has no config hooks (before 2.54)');
};

/**
 * The key and value of each setup line in scripts/README.md, read from the
 * file: `git config --local <key> <value>`, the value bare or in single quotes.
 * What the scratch repos register is what the README tells a developer to run.
 */
function setupConfig() {
  const lines = readFileSync(path.join(ROOT, 'scripts', 'README.md'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('git config --local hook.'));
  return lines.map((line) => {
    const match = /^git config --local (\S+) (?:'(.*)'|(\S+))$/.exec(line);
    if (match === null) throw new Error(`unreadable setup line: ${line}`);
    return [match[1], match[2] ?? match[3]];
  });
}

/** Register the push scan in `repo` with the README's setup lines. */
function registerPushScan(repo) {
  for (const [key, value] of setupConfig()) {
    git(repo, 'config', '--local', key, value);
  }
}

/** The lines `git hook list pre-push` prints for `repo`; none when it fails. */
function listedHooks(repo) {
  try {
    return git(repo, 'hook', 'list', 'pre-push').split(/\r?\n/);
  } catch {
    return [];
  }
}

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
 * A repo with the guard's scripts and a, b and c.txt committed, the push scan
 * registered, hooked to the real hook once that base commit is made.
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
  registerPushScan(repo);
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
    expect(result.stderr).toBe(quietStderr());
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
    expect(result.stderr).toBe(quietStderr());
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
    expect(result.stderr).toBe(quietStderr());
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
    expect(result.stderr).toBe(quietStderr());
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
    expect(passed.stderr).toBe(quietStderr());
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
    expect(result.stderr).toBe(quietStderr());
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

  it('checks the push scan inside the step, so a repo with no script never sees the warning', () => {
    const lines = readHook();
    const guard = lines.indexOf(
      'if [ -f scripts/_lib/private-content.mjs ]; then',
    );
    const check = lines.indexOf(
      '  if ! git hook list pre-push 2>/dev/null | grep -qx private-content-push; then',
    );
    const warning = lines.findIndex((line) =>
      line.includes(`echo '${LOST_SETUP}' >&2`),
    );
    const end = lines.indexOf('fi', guard);

    expect(guard).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(guard);
    expect(warning).toBe(check + 1);
    expect(end).toBeGreaterThan(warning);
  });
});

describe('the lost-setup warning of the pre-commit step', () => {
  it('prints one line and lets a clean commit through when the push scan is not registered', () => {
    const repo = makeRepo();
    git(
      repo,
      'config',
      '--local',
      '--remove-section',
      'hook.private-content-push',
    );
    stage(repo, 'src/ok.txt', 'nothing private here\n');

    const result = commit(repo);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe(`${LOST_SETUP}\n`);
    expect(headSubject(repo)).toBe('the commit');
  });

  it('still blocks a leak, with no warning, when the push scan is not registered', () => {
    const repo = makeRepo();
    git(
      repo,
      'config',
      '--local',
      '--remove-section',
      'hook.private-content-push',
    );
    stage(repo, 'src/leak.txt', LEAK);

    const result = commit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('private-content: commit blocked');
    expect(result.stderr).not.toContain(LOST_SETUP);
  });

  describe('with config hooks', () => {
    beforeEach(needsConfigHooks);

    it('prints nothing for a clean commit when the entry is registered', () => {
      const repo = makeRepo();
      expect(listedHooks(repo)).toContain('private-content-push');
      stage(repo, 'src/ok.txt', 'nothing private here\n');

      const result = commit(repo);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('warns when the entry is registered but disabled', () => {
      const repo = makeRepo();
      git(
        repo,
        'config',
        '--local',
        'hook.private-content-push.enabled',
        'false',
      );
      stage(repo, 'src/ok.txt', 'nothing private here\n');

      const result = commit(repo);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe(`${LOST_SETUP}\n`);
    });

    it('warns when only another hook is registered for the event', () => {
      const repo = makeRepo();
      git(
        repo,
        'config',
        '--local',
        '--remove-section',
        'hook.private-content-push',
      );
      git(repo, 'config', '--local', 'hook.other-scan.event', 'pre-push');
      git(repo, 'config', '--local', 'hook.other-scan.command', 'true');
      stage(repo, 'src/ok.txt', 'nothing private here\n');

      const result = commit(repo);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe(`${LOST_SETUP}\n`);
    });
  });
});

describe('.githooks/private-content-push.sh in this repo', () => {
  const FILE = path.join(ROOT, '.githooks', WRAPPER);

  it('is a sh script with LF line ends that refuses without node, then execs the scanner with git stdin passed through', () => {
    const text = readFileSync(FILE, 'utf8');
    const lines = text.split('\n');
    const guard = lines.findIndex((line) =>
      line.includes(`echo '${REFUSED_NODE}' >&2; exit 1; }`),
    );
    const exec = lines.indexOf(
      'exec node "$(dirname "$0")/../scripts/_lib/private-content.mjs" --push "$1"',
    );

    expect(lines[0]).toBe('#!/bin/sh');
    expect(text).not.toContain('\r');
    expect(guard).toBeGreaterThan(0);
    expect(lines[guard]).toMatch(/^command -v node >\/dev\/null 2>&1 \|\| /);
    expect(exec).toBeGreaterThan(guard);
  });

  it('lists the scan files once, and every local module the scanner imports, directly or through another, is on the list', () => {
    const needed = [
      `.githooks/${WRAPPER}`,
      'scripts/_lib/private-content.mjs',
      ...localImportClosure('scripts/_lib/private-content.mjs'),
    ].sort();
    // A second assignment would win in sh, whichever one this test reads.
    const assignments = readWrapper()
      .split('\n')
      .filter((line) => line.trimStart().startsWith('SCAN_FILES='));

    expect(assignments).toHaveLength(1);
    expect(wrapperScanFiles()).toEqual(needed);
    // What the scratch repos commit is what the wrapper lists.
    expect(SCAN_FILE_PATHS).toEqual(needed);
  });

  it('compares the scan files with origin/main in the working tree, with no diff driver, and exits non-zero on a difference', () => {
    // With --name-only no driver is consulted on this git, so a spawn case
    // cannot tell the flags from their absence: the lines are pinned here.
    const text = readWrapper();

    expect(text).toContain(
      'main_git diff --no-ext-diff --no-textconv --exit-code --name-only refs/remotes/origin/main -- $SCAN_FILES)',
    );
    expect(text).toContain(
      'main_git diff --no-ext-diff --no-textconv --quiet HEAD -- $SCAN_FILES',
    );
  });

  it('runs every git call of the check without fsmonitor, from the main folder, with standard input closed', () => {
    // fsmonitor off is covered by a spawn case; /dev/null has no known vector
    // left once that is off, so its line is pinned here.
    expect(readWrapper()).toContain(
      'exec git -c core.fsmonitor=false -C "$(dirname "$0")/.." "$@" </dev/null',
    );
  });

  it('reads every kind of import the scan-list test follows, and not a comment or a string that looks like one', () => {
    const source = [
      "import a from './a.mjs';",
      "import './b.mjs';",
      "export { c } from './c.mjs';",
      "export * from './d.mjs';",
      "const e = await import('./e.mjs');",
      "const f = require('./f.cjs');",
      "// import g from './g.mjs';",
      "/* import h from './h.mjs'; */",
      // A string that opens a block comment, and one that closes it, with an
      // import between: a regex that strips comments would take the import too.
      "const open = '/*';",
      "import i from './i.mjs';",
      "const close = '*/';",
      "const text = `from './j.mjs'`;",
    ].join('\n');

    expect(importSpecifiers('x.mjs', source)).toEqual([
      './a.mjs',
      './b.mjs',
      './c.mjs',
      './d.mjs',
      './e.mjs',
      './f.cjs',
      './i.mjs',
    ]);
  });

  it.each([
    ['a computed import()', 'const m = await import(name);'],
    ['a computed require()', 'const m = require(name);'],
    ['an import() with no argument', 'const m = import();'],
    ['createRequire', "const r = createRequire(import.meta.url)('./x.mjs');"],
  ])(
    'fails closed on %s, which no list of files could follow',
    (_label, source) => {
      expect(() => importSpecifiers('x.mjs', source)).toThrow('x.mjs');
    },
  );

  it('clears for its git calls the same variables as gitEnv() in git-run.mjs, which git lists as tying a command to one repository', () => {
    expect(wrapperClearedVars()).toEqual([...LOCAL_ENV_VARS].sort());
  });

  it('is executable in the index, and named after no git hook', () => {
    // Windows ignores the mode (core.fileMode=false); a 100644 hook-folder
    // file would be skipped on Linux and macOS, so the mode is pinned here.
    const entry = git(
      ROOT,
      'ls-files',
      '--stage',
      '--',
      `.githooks/${WRAPPER}`,
    );

    expect(entry).toMatch(
      new RegExp(String.raw`^100755 [0-9a-f]+ 0\t\.githooks/${WRAPPER}$`),
    );
    expect(WRAPPER).not.toMatch(
      /^(pre-|post-|prepare-|commit-msg|applypatch|update|fsmonitor|push-to-checkout|reference-transaction|proc-receive)/,
    );
  });
});

describe('the push scan setup in scripts/README.md', () => {
  it('has the two config lines and the check, so that what the tests register is what the README says', () => {
    const readme = readFileSync(
      path.join(ROOT, 'scripts', 'README.md'),
      'utf8',
    );

    expect(setupConfig()).toEqual([
      ['hook.private-content-push.event', 'pre-push'],
      ['hook.private-content-push.command', SETUP_COMMAND],
    ]);
    expect(readme).toContain('git hook list pre-push');
    expect(readme).toContain('Push scan setup');
  });
});

describe('git push through the push scan', () => {
  beforeEach(needsConfigHooks);

  const commitFile = (repo, file, body, message = 'the commit') => {
    write(repo, file, body);
    git(repo, '--literal-pathspecs', 'add', '--', file);
    git(repo, 'commit', '-q', '-m', message);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const push = (repo, refs, extra = {}) =>
    run(repo, 'git', ['push', '-q', ...refs], extra);
  const remoteHas = (repo, ref) => git(repo, 'ls-remote', 'origin', ref) !== '';
  /** A branch at the commit the remote's main holds, checked out. */
  const branch = (repo, name, from) =>
    git(repo, 'checkout', '-q', '-b', name, from);
  const short = (id) => id.slice(0, 10);

  /**
   * The scratch main folder, `main`: a, b.txt, a leak that is already public (a
   * commit from before the guard) and, as the last commit, the wrapper, the
   * scanner and git-run.mjs, pushed to a bare remote and fetched, so that
   * origin/main holds the scan files the wrapper compares with. `base` has no
   * scan files, as a branch cut before the scan landed. The scan is registered.
   * `repo` is the folder the cases push from: a linked worktree of `main`,
   * detached at `published` (the remote's main), as in real use, where the
   * main folder stays on main. A case that needs the main branch uses `main`.
   */
  function makePushRepo() {
    const parent = makeTempDir('private-content-push-');
    const main = path.join(parent, 'work');
    const repo = path.join(parent, 'push');
    const remote = path.join(parent, 'remote.git');
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'commit.gpgsign', 'false');
    git(main, 'config', 'core.autocrlf', 'false');
    git(main, 'config', 'user.name', 'test');
    git(main, 'config', 'user.email', 'test@example.invalid');
    const base = commitFile(main, 'a.txt', 'a.txt\n', 'base');
    // From before the guard: a file named after a real id, then a leak in a file.
    commitFile(main, `history-${REAL_ID}.md`, 'clean\n', 'history name');
    commitFile(main, 'history-leak.txt', LEAK, 'history');
    mkdirSync(path.join(main, 'scripts', '_lib'), { recursive: true });
    mkdirSync(path.join(main, '.githooks'));
    for (const file of SCAN_FILE_PATHS) {
      copyFileSync(path.join(ROOT, file), path.join(main, file));
    }
    git(main, '--literal-pathspecs', 'add', '--', ...SCAN_FILE_PATHS);
    git(main, 'commit', '-q', '-m', 'the scan files');
    const published = git(main, 'rev-parse', 'HEAD');
    git(parent, 'init', '--bare', '-q', '-b', 'main', 'remote.git');
    git(main, 'remote', 'add', 'origin', remote);
    // No config hook yet, so this goes through and leaves origin/main fetched.
    git(main, 'push', '-q', 'origin', 'main');
    registerPushScan(main);
    git(main, 'worktree', 'add', '-q', '--detach', repo, published);
    return { parent, repo, main, remote, base, published };
  }
  /** The `pre-push:` lines of a hook's stderr: the wrapper's refusal is one. */
  const prePushLines = (result) =>
    result.stderr.split(/\r?\n/).filter((line) => line.startsWith('pre-push:'));
  /** What the remote's main holds. */
  const remoteMain = (repo) =>
    git(repo, 'ls-remote', 'origin', 'refs/heads/main');

  it('lets a clean push through, prints nothing, and the remote gets the commit', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const tip = commitFile(repo, 'src/ok.txt', 'nothing private here\n');

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(git(repo, 'ls-remote', 'origin', 'refs/heads/topic')).toContain(tip);
  });

  it('blocks a pushed commit with a home path in a file, naming commit, file, line and rule, and sends nothing', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const tip = commitFile(repo, 'src/leak.txt', `first\n${LEAK}`);

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('private-content: push blocked');
    expect(result.stderr).toContain(`${short(tip)} src/leak.txt:2  rule A`);
    expect(result.stderr).toContain('git commit --amend');
    // topic is the checked-out branch, so the advice needs no check-out step.
    expect(result.stderr).not.toContain('git switch');
    expect(result.stderr).not.toContain(FAKE_USER);
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('blocks a leak added in one commit and removed in the next, pushed together', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const added = commitFile(repo, 'src/leak.txt', LEAK, 'add');
    commitFile(repo, 'src/leak.txt', 'cleaned\n', 'remove');

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${short(added)} src/leak.txt:1  rule A`);
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('blocks a leak that is only in a commit message, a line at a time', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const tip = commitFile(
      repo,
      'src/ok.txt',
      'clean\n',
      `subject\n\nwrote it in /home/${FAKE_USER}/proj`,
    );

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${short(tip)} (message):3  rule A`);
    expect(result.stderr).not.toContain(FAKE_USER);
  });

  it.each([
    [
      'an empty file',
      (repo) => commitFile(repo, `${REAL_ID}-empty.txt`, '', 'empty'),
    ],
    [
      'a binary file',
      (repo) =>
        commitFile(repo, `${REAL_ID}.bin`, Buffer.from('a\0b'), 'binary'),
    ],
    [
      'a pure rename',
      (repo) => {
        const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join(
          '',
        );
        commitFile(repo, 'orig.txt', body, 'add');
        git(repo, 'mv', 'orig.txt', `${REAL_ID}.txt`);
        git(repo, 'commit', '-q', '-m', 'rename');
        return git(repo, 'rev-parse', 'HEAD');
      },
    ],
  ])('blocks %s whose name holds a real id', (_label, makeCommit) => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const tip = makeCommit(repo);

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(short(tip));
    expect(result.stderr).toContain('rule B');
    expect(result.stderr).toContain('in the file name');
    expect(result.stderr).not.toContain(REAL_ID);
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('blocks a conflicted merge whose resolution adds a leak, naming the merge', () => {
    // On the main branch, so in the main folder.
    const { main: repo, published } = makePushRepo();
    branch(repo, 'side', published);
    commitFile(repo, 'a.txt', 'side\n', 'side change');
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'a.txt', 'main\n', 'main change');
    expect(run(repo, 'git', ['merge', '--no-edit', 'side']).status).toBe(1);
    write(repo, 'a.txt', LEAK);
    git(repo, 'add', '--', 'a.txt');
    git(repo, 'commit', '-q', '--no-edit');
    const merge = git(repo, 'rev-parse', 'HEAD');

    const result = push(repo, ['origin', 'main']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${short(merge)} a.txt:1  rule A`);
  });

  it('blocks a merge that adds a new file, made during the merge, whose name holds a real id', () => {
    const { main: repo, published } = makePushRepo();
    branch(repo, 'side', published);
    commitFile(repo, 'side.txt', 'side\n', 'side change');
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'main.txt', 'main\n', 'main change');
    expect(
      run(repo, 'git', ['merge', '--no-commit', '--no-ff', 'side']).status,
    ).toBe(0);
    write(repo, `docs/${REAL_ID}.md`, 'clean\n');
    git(repo, 'add', '--', `docs/${REAL_ID}.md`);
    git(repo, 'commit', '-q', '--no-edit');
    const merge = git(repo, 'rev-parse', 'HEAD');

    const result = push(repo, ['origin', 'main']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${short(merge)} docs/5b0e….md`);
    expect(result.stderr).toContain('in the file name');
  });

  it('lets a clean merge through that brings in a leak the remote already has', () => {
    const { repo, base } = makePushRepo();
    branch(repo, 'topic', base);
    commitFile(repo, 'topic.txt', 'topic\n', 'topic change');
    git(repo, 'merge', '-q', '--no-edit', 'main');

    const result = push(repo, ['origin', 'topic']);

    expect(
      git(repo, 'show', '--format=%P', '--no-patch', 'HEAD').split(' '),
    ).toHaveLength(2);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('scans only the commits of a new branch that the remote lacks', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it("lets a branch rebased onto a newer main be force-pushed without scanning main's commits", () => {
    const { repo, base } = makePushRepo();
    branch(repo, 'topic', base);
    commitFile(repo, 'topic.txt', 'topic\n', 'topic change');
    expect(push(repo, ['origin', 'topic']).status).toBe(0);
    expect(run(repo, 'git', ['rebase', '-q', 'main']).status).toBe(0);

    const result = push(repo, ['--force', 'origin', 'topic']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(git(repo, 'ls-remote', 'origin', 'refs/heads/topic')).toContain(
      git(repo, 'rev-parse', 'topic'),
    );
  });

  it('blocks a push of several refs when one of them leaks, naming only that ref, and sends none', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'clean', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');
    branch(repo, 'leaky', published);
    commitFile(repo, 'src/leak.txt', LEAK);

    const result = push(repo, ['origin', 'clean', 'leaky']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('sends to refs/heads/leaky');
    expect(result.stderr).not.toContain('refs/heads/clean');
    expect(remoteHas(repo, 'refs/heads/clean')).toBe(false);
  });

  it('blocks an annotated tag on a commit with a leak that is not on the remote yet', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const tip = commitFile(repo, 'src/leak.txt', LEAK);
    git(repo, 'tag', '-a', 'v1', '-m', 'release', tip);

    const result = push(repo, ['origin', 'v1']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('sends to refs/tags/v1');
    expect(result.stderr).toContain(`${short(tip)} src/leak.txt:1  rule A`);
    expect(remoteHas(repo, 'refs/tags/v1')).toBe(false);
  });

  it('blocks a push to the remote given as a URL, and says to push through a configured remote', () => {
    const { repo, remote, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');

    const result = push(repo, [remote, 'topic:refs/heads/other']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('private-content: push blocked');
    expect(result.stderr).toContain('not a configured remote');
    expect(result.stderr).toContain('Push through a configured remote');
    expect(remoteHas(repo, 'refs/heads/other')).toBe(false);
  });

  it('blocks a push to a configured remote that was never fetched, and says to fetch it', () => {
    const { parent, repo, published } = makePushRepo();
    const second = path.join(parent, 'second.git');
    git(parent, 'init', '--bare', '-q', '-b', 'main', 'second.git');
    git(repo, 'remote', 'add', 'second', second);
    branch(repo, 'topic', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');

    const result = push(repo, ['second', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('private-content: push blocked');
    expect(result.stderr).toContain('git fetch second');
    expect(git(parent, '-C', second, 'branch', '--list')).toBe('');
  });

  it('lets the deletion of a remote branch through', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'scratch', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');
    expect(push(repo, ['origin', 'scratch']).status).toBe(0);

    const result = push(repo, ['origin', ':refs/heads/scratch']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(remoteHas(repo, 'refs/heads/scratch')).toBe(false);
  });

  it('blocks an octopus merge, which the remerge diff cannot show', () => {
    const { repo, published } = makePushRepo();
    for (const name of ['o1', 'o2', 'o3']) {
      branch(repo, name, published);
      commitFile(repo, `${name}.txt`, `${name}\n`, name);
    }
    branch(repo, 'topic', published);
    expect(
      run(repo, 'git', ['merge', '-q', '-m', 'octopus', 'o1', 'o2', 'o3'])
        .status,
    ).toBe(0);

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('octopus');
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('prints the id of the commit the push starts from for an older leaking commit, and no ref name', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/leak.txt', LEAK, 'leak');
    commitFile(repo, 'src/ok.txt', 'clean\n', 'clean');

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`git reset --soft ${published}`);
    expect(result.stderr).not.toContain('origin/main');
    expect(result.stderr).not.toContain('git commit --amend');
  });

  it('says to check the pushed branch out first when the push is of a branch that is not checked out', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/leak.txt', LEAK, 'leak');
    // Another branch is checked out; main is the main folder's.
    branch(repo, 'elsewhere', published);

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'These commits are on topic, not on the checked-out branch: run git switch topic first. Only the last commit is affected: amend it (git commit --amend)',
    );
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('says to put a branch on the commits first when the push names them by an expression, with the commit id', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const leaking = commitFile(repo, 'src/leak.txt', LEAK, 'leak');
    commitFile(repo, 'src/ok.txt', 'clean\n', 'clean');

    const result = push(repo, ['origin', 'HEAD~1:refs/heads/fix']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      `These commits are HEAD~1, not a checked-out branch: put a branch on them first (git switch -c <new-branch> ${leaking}).`,
    );
    expect(remoteHas(repo, 'refs/heads/fix')).toBe(false);
  });

  it('gives no check-out step when the push is of HEAD', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/leak.txt', LEAK, 'leak');

    const result = push(repo, ['origin', 'HEAD']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('git commit --amend');
    expect(result.stderr).not.toContain('git switch');
  });

  it('blocks a tag on a blob that holds a leak, which rev-list would list nothing for and the push would pass unread', () => {
    const { parent, repo } = makePushRepo();
    write(parent, 'blob.txt', LEAK);
    const blob = git(repo, 'hash-object', '-w', path.join(parent, 'blob.txt'));
    git(repo, 'tag', 'leaky', blob);

    const result = push(repo, ['origin', 'leaky']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'refs/tags/leaky would send an object that is not a commit',
    );
    expect(result.stderr).toContain('Push a commit, or a tag on a commit.');
    expect(result.stderr).not.toContain(FAKE_USER);
    expect(remoteHas(repo, 'refs/tags/leaky')).toBe(false);
  });

  it('still blocks that tag when a replace ref makes the blob read as a commit', () => {
    const { parent, repo, published } = makePushRepo();
    write(parent, 'blob.txt', LEAK);
    const blob = git(repo, 'hash-object', '-w', path.join(parent, 'blob.txt'));
    git(repo, 'replace', '-f', blob, published);
    git(repo, 'tag', 'leaky', blob);

    const result = push(repo, ['origin', 'leaky']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'refs/tags/leaky would send an object that is not a commit',
    );
    expect(remoteHas(repo, 'refs/tags/leaky')).toBe(false);
  });

  it('reads the pushed commits as they are, not through a replace ref that shows clean ones', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'alt', published);
    const clean = commitFile(repo, 'src/ok.txt', 'clean\n', 'clean twin');
    branch(repo, 'topic', published);
    const leaking = commitFile(repo, 'src/leak.txt', LEAK, 'leak');
    git(repo, 'replace', leaking, clean);

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${short(leaking)} src/leak.txt:1  rule A`);
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('blocks a file with a NUL past its first 8000 bytes, says how to get out, and passes once the file is marked binary', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    const body = Buffer.concat([
      Buffer.from(`${'a'.repeat(9000)}\n`),
      Buffer.from([0]),
      Buffer.from('tail\n'),
    ]);
    commitFile(repo, 'src/late-nul.txt', body, 'nul');

    const blocked = push(repo, ['origin', 'topic']);

    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain('push blocked, the check failed');
    expect(blocked.stderr).toContain(
      'mark it `binary` (or `-diff`) in .gitattributes, then push again.',
    );
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);

    commitFile(repo, '.gitattributes', 'src/late-nul.txt binary\n', 'mark it');
    const passed = push(repo, ['origin', 'topic']);

    expect(passed.status).toBe(0);
    expect(passed.stderr).toBe('');
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(true);
  });

  it('scans a push from a linked worktree whose branch has no scanner, no wrapper and no hooks folder, and a leak blocks it', () => {
    const { parent, repo, base } = makePushRepo();
    const worktree = path.join(parent, 'wt');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'old', base);
    expect(existsSync(path.join(worktree, 'scripts'))).toBe(false);
    expect(existsSync(path.join(worktree, '.githooks'))).toBe(false);
    const tip = commitFile(worktree, 'src/leak.txt', `first\n${LEAK}`);

    const result = push(worktree, ['origin', 'old']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${short(tip)} src/leak.txt:2  rule A`);
    expect(remoteHas(repo, 'refs/heads/old')).toBe(false);
  });

  it('refuses the push with one line naming the push scan and the fix when the main folder holds no wrapper to run', () => {
    const { repo, main, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');
    unlinkSync(path.join(main, '.githooks', WRAPPER));

    const result = push(repo, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(MISSING_WRAPPER);
    expect(result.stderr).not.toContain('No such file');
    expect(
      result.stderr
        .split(/\r?\n/)
        .filter((line) => line.startsWith('pre-push:')),
    ).toEqual([MISSING_WRAPPER]);
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  it('refuses it the same way from the main folder itself when it holds no wrapper', () => {
    const { main, published } = makePushRepo();
    branch(main, 'topic', published);
    commitFile(main, 'src/ok.txt', 'clean\n');
    unlinkSync(path.join(main, '.githooks', WRAPPER));

    const result = push(main, ['origin', 'topic']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(MISSING_WRAPPER);
    expect(remoteHas(main, 'refs/heads/topic')).toBe(false);
  });

  it('still gives the ref lines to the hooks folder pre-push, which refuses a nightly path inside the window', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'nightly/src/new_step.py', 'x\n');

    const result = run(
      repo,
      'git',
      [
        '-c',
        `core.hooksPath=${HOOKS_DIR}`,
        'push',
        '-q',
        'origin',
        'topic:main',
      ],
      {
        NODE_OPTIONS,
        FIXED_NOW_MS: String(INSIDE_WINDOW.getTime()),
        NIGHTLY_PUSH_WINDOW_OK: undefined,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('nightly/src/new_step.py');
    expect(result.stderr).not.toContain('private-content:');
    expect(git(repo, 'ls-remote', 'origin', 'refs/heads/main')).toContain(
      published,
    );
  });

  it('refuses the push, saying so on stderr, when node is not on the PATH', () => {
    const { repo, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'src/ok.txt', 'clean\n');

    // git by its full path (found while node is still on the PATH), and a PATH
    // without any directory that holds node, so the wrapper cannot find it.
    const result = run(
      repo,
      findOnPath('git'),
      ['push', '-q', 'origin', 'topic'],
      { [PATH_NAME]: pathWithoutNode() },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(REFUSED_NODE);
    expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
  });

  // Every push runs the main folder's wrapper and scanner as they sit on disk,
  // so the wrapper refuses while the folder is off main or those files differ
  // from origin/main. Each case pushes a clean commit: only the check can
  // refuse it. A refusal is one `pre-push:` line and no push.
  describe("the main folder's copy of the push scan", () => {
    const SCANNER = 'scripts/_lib/private-content.mjs';
    const IMPORTED = 'scripts/_lib/git-run.mjs';
    const WRAPPER_PATH = `.githooks/${WRAPPER}`;
    /** Adds one comment line, as a hand edit would; the file stays valid. */
    const edit = (main, file) =>
      appendFileSync(
        path.join(main, file),
        `\n${file.endsWith('.sh') ? '#' : '//'} edited in the main folder\n`,
      );
    /** A clean commit on a new topic branch of the pushing worktree. */
    const cleanTopic = ({ repo, published }) => {
      branch(repo, 'topic', published);
      return commitFile(repo, 'src/ok.txt', 'clean\n');
    };
    /**
     * What a push shows, from the folder it came from: the exit status, the
     * `pre-push:` lines, whether the scan itself started, whether the topic
     * branch reached the remote, and what the remote's main holds.
     */
    const outcome = (result, repo) => ({
      status: result.status,
      prePush: prePushLines(result),
      scanStarted: result.stderr.includes('private-content:'),
      topicSent: remoteHas(repo, 'refs/heads/topic'),
      remoteMain: remoteMain(repo),
    });
    /**
     * The outcome of a refusal by the check: exit 1, the one line, the scan
     * never started, nothing sent, the remote's main still at `published`.
     */
    const refused = (line, published) => ({
      status: 1,
      prePush: [line],
      scanStarted: false,
      topicSent: false,
      remoteMain: expect.stringContaining(published),
    });

    it('refuses a push from a linked worktree while the main folder is on another branch', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      git(setup.main, 'checkout', '-q', '-b', 'elsewhere');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(offMain('elsewhere'), setup.published),
      );
    });

    it('refuses a push from the main folder itself while it is on a topic branch', () => {
      const { main, published } = makePushRepo();
      branch(main, 'topic', published);
      commitFile(main, 'src/ok.txt', 'clean\n');

      const result = push(main, ['origin', 'topic']);

      expect(outcome(result, main)).toEqual(
        refused(offMain('topic'), published),
      );
    });

    it('refuses while the main folder has a detached HEAD', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      git(setup.main, 'checkout', '-q', '--detach');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(offMain('a detached HEAD'), setup.published),
      );
    });

    it.each([
      ['the scanner', SCANNER],
      ['a module the scanner imports', IMPORTED],
      ['the wrapper itself', WRAPPER_PATH],
    ])(
      'refuses an uncommitted edit to %s in the main folder, naming the file',
      (_label, file) => {
        const setup = makePushRepo();
        cleanTopic(setup);
        edit(setup.main, file);

        const result = push(setup.repo, ['origin', 'topic']);

        expect(outcome(result, setup.repo)).toEqual(
          refused(differs([file]), setup.published),
        );
      },
    );

    it('refuses the same edit once it is staged', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      edit(setup.main, SCANNER);
      git(setup.main, 'add', '--', SCANNER);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([SCANNER]), setup.published),
      );
    });

    it("refuses a local commit on the main folder's main that changes a scan file and is not pushed", () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      edit(setup.main, IMPORTED);
      git(setup.main, 'commit', '-q', '-a', '-m', 'a local change');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([IMPORTED]), setup.published),
      );
    });

    it('refuses a scan file that is deleted from the main folder', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      unlinkSync(path.join(setup.main, IMPORTED));

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([IMPORTED]), setup.published),
      );
    });

    it('names every file that differs, in order, on the one line', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      edit(setup.main, SCANNER);
      edit(setup.main, IMPORTED);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([IMPORTED, SCANNER]), setup.published),
      );
    });

    it('refuses a push from the main folder itself while its scanner is edited', () => {
      const { main, published } = makePushRepo();
      commitFile(main, 'src/ok.txt', 'clean\n');
      edit(main, SCANNER);

      const result = push(main, ['origin', 'main']);

      expect(result.status).toBe(1);
      expect(prePushLines(result)).toEqual([differs([SCANNER])]);
      expect(remoteMain(main)).toContain(published);
    });

    it('refuses, saying git failed, when the main folder has no origin/main to compare with', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      git(setup.main, 'update-ref', '-d', 'refs/remotes/origin/main');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(GIT_FAILED, setup.published),
      );
      expect(result.stderr).toContain('refs/remotes/origin/main');
    });

    it("refuses, saying git failed, when the main folder's HEAD cannot be read", () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      // The linked worktree has a HEAD of its own, so it still pushes.
      writeFileSync(
        path.join(setup.main, '.git', 'HEAD'),
        'ref: refs/heads/a..b\n',
      );

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(GIT_FAILED, setup.published),
      );
      expect(result.stderr).toContain('fatal:');
    });

    /**
     * Lands a change to a scan file on origin/main from the pushing worktree,
     * as a developer does. The main folder holds the old copy, which equals
     * origin/main at pre-push time, so the push passes; afterwards origin/main
     * is ahead of the main folder, until the main folder is fast-forwarded.
     * Returns the push and the landed commit.
     */
    const landScanChange = ({ repo }) => {
      edit(repo, IMPORTED);
      git(repo, 'add', '--', IMPORTED);
      git(repo, 'commit', '-q', '-m', 'a change to a scan file');
      const landing = push(repo, ['origin', 'HEAD:main']);
      return { landing, tip: git(repo, 'rev-parse', 'HEAD') };
    };
    /** A clean commit on a new topic branch, from where the worktree is. */
    const topicHere = (repo) => {
      git(repo, 'checkout', '-q', '-b', 'topic');
      return commitFile(repo, 'src/ok.txt', 'clean\n');
    };

    it('lets a change to a scan file land, then refuses a push as behind, and passes once the main folder is fast-forwarded', () => {
      const setup = makePushRepo();
      const { landing, tip } = landScanChange(setup);
      topicHere(setup.repo);

      const behindOutcome = outcome(
        push(setup.repo, ['origin', 'topic']),
        setup.repo,
      );
      git(setup.main, 'merge', '-q', '--ff-only', 'origin/main');
      const afterFastForward = push(setup.repo, ['origin', 'topic']);

      expect(landing.status).toBe(0);
      expect(landing.stderr).toBe('');
      expect(behindOutcome).toEqual(refused(behind([IMPORTED]), tip));
      expect(afterFastForward.status).toBe(0);
      expect(afterFastForward.stderr).toBe('');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('calls it a difference, not "behind", when the main folder is behind and also has an edit', () => {
      const setup = makePushRepo();
      const { tip } = landScanChange(setup);
      topicHere(setup.repo);
      edit(setup.main, SCANNER);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([IMPORTED, SCANNER]), tip),
      );
    });

    it('calls it a difference, not "behind", when the main folder is behind and also has a local commit', () => {
      const setup = makePushRepo();
      const { tip } = landScanChange(setup);
      topicHere(setup.repo);
      edit(setup.main, SCANNER);
      git(setup.main, 'commit', '-q', '-a', '-m', 'a local change');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([IMPORTED, SCANNER]), tip),
      );
    });

    it('lets the push through while a scan file in the main folder only has a new modification time', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const later = new Date(Date.now() + 60_000);
      utimesSync(path.join(setup.main, SCANNER), later, later);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('lets the push through while files outside the scan are edited or untracked in the main folder', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      appendFileSync(path.join(setup.main, 'a.txt'), 'edited\n');
      write(setup.main, 'notes-untracked.txt', 'untracked\n');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('is not fooled by a diff driver in the main folder: an edit is still found, a clean copy still passes', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      git(setup.main, 'config', 'diff.external', 'true');
      git(setup.main, 'config', 'diff.hide.textconv', 'echo clean');
      writeFileSync(
        path.join(setup.main, '.git', 'info', 'attributes'),
        '*.mjs diff=hide\n*.sh diff=hide\n',
      );
      const clean = push(setup.repo, ['origin', 'topic:clean']);
      edit(setup.main, IMPORTED);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(clean.status).toBe(0);
      expect(clean.stderr).toBe('');
      expect(outcome(result, setup.repo)).toEqual(
        refused(differs([IMPORTED]), setup.published),
      );
    });

    it('does not run a core.fsmonitor command of the main folder, which could hang, vouch for an edit or take the ref lines from the scan', () => {
      const { parent, repo, main, published } = makePushRepo();
      branch(repo, 'topic', published);
      commitFile(repo, 'src/leak.txt', LEAK);
      // Run for a git call in the main folder, this would note that it ran,
      // and read the hook's standard input, which leaves the scan with no refs
      // to read, and a pass.
      const forward = (file) => path.join(parent, file).replaceAll('\\', '/');
      const eater = forward('eat-stdin.sh');
      const marker = forward('fsmonitor-ran');
      writeFileSync(
        eater,
        `#!/bin/sh\nprintf x > "${marker}"\ncat >/dev/null\nexit 0\n`,
      );
      git(main, 'config', 'core.fsmonitor', `sh ${eater}`);

      const result = push(repo, ['origin', 'topic']);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('private-content: push blocked');
      expect(remoteHas(repo, 'refs/heads/topic')).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    it('is not aimed at the pushing worktree by an index file the hook inherits', () => {
      const setup = makePushRepo();
      cleanTopic(setup);

      const result = push(setup.repo, ['origin', 'topic'], {
        GIT_INDEX_FILE: path.join(setup.parent, 'no-such-index'),
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });
  });
});

/** This repo's wrapper, as text. */
const readWrapper = () =>
  readFileSync(path.join(ROOT, '.githooks', WRAPPER), 'utf8');

/**
 * The scan files the wrapper compares with origin/main: its one
 * `SCAN_FILES='<space-separated paths>'` line, sorted.
 */
function wrapperScanFiles() {
  const match = /^SCAN_FILES='([^']+)'$/m.exec(readWrapper());
  if (match === null) throw new Error(`${WRAPPER} has no SCAN_FILES line`);
  return match[1].split(' ').sort();
}

/**
 * The git variables the wrapper unsets before its own git calls: the names on
 * its `unset` command (a backslash-newline continues the line), sorted.
 */
function wrapperClearedVars() {
  const line = readWrapper()
    .replaceAll('\\\n', ' ')
    .split('\n')
    .map((text) => text.trim())
    .find((text) => text.startsWith('unset '));
  if (line === undefined) throw new Error(`${WRAPPER} has no unset line`);
  return line.split(/\s+/).slice(1).sort();
}

/** True for `import(...)` and `require(...)`. */
const isModuleCall = (node) =>
  node.expression.kind === ts.SyntaxKind.ImportKeyword ||
  (ts.isIdentifier(node.expression) && node.expression.text === 'require');

/**
 * The module specifiers a source names, in source order, read with the
 * TypeScript parser (so a comment or a string that looks like an import is
 * not one, and a `/*` inside a string hides nothing): static imports and
 * re-exports, side-effect imports, `import('<x>')` and `require('<x>')`. It
 * fails closed: a computed argument, or `createRequire` (whose `require` this
 * cannot tell from any other call), throws, because no list of files could
 * follow it.
 */
function importSpecifiers(file, source) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && isModuleCall(node)) {
      const [argument] = node.arguments;
      if (argument === undefined || !ts.isStringLiteralLike(argument)) {
        throw new Error(
          `${file} names a module by a computed name, which no list of files could follow`,
        );
      }
      specifiers.push(argument.text);
    } else if (ts.isIdentifier(node) && node.text === 'createRequire') {
      throw new Error(
        `${file} uses createRequire, whose requires no list of files could follow`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

/**
 * Every local file that `entry` (a repo-relative path) imports, directly or
 * through another module, as repo-relative paths with forward slashes. It
 * fails closed: a specifier that is neither a `node:` builtin nor a relative
 * path (a package, which a worktree with no node_modules lacks), and a
 * relative one that names no file, throw: the scan could not run there, or the
 * list could not be checked, and no file on the list would show it.
 */
function localImportClosure(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    for (const specifier of importSpecifiers(file, source)) {
      if (specifier.startsWith('node:')) continue;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        throw new Error(
          `${file} imports ${specifier}: neither a node: builtin nor a local file`,
        );
      }
      const target = path.posix.join(path.posix.dirname(file), specifier);
      if (!existsSync(path.join(ROOT, target))) {
        throw new Error(`${file} imports ${specifier}: no file ${target}`);
      }
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen];
}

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
