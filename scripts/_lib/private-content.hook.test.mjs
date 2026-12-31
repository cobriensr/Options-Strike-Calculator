// @vitest-environment node

/**
 * The private-content step of .githooks/pre-commit, through real git: a scratch
 * repo wired to this repo's real hook by an absolute core.hooksPath, with
 * scripts/_lib/private-content.mjs and the git-run.mjs and ignored-adds.mjs it
 * imports copied in (the step runs only where private-content.mjs exists,
 * which is why no other hook test is touched by it). The step also warns when
 * the push scan is not registered, or is registered with another command or
 * with no local `enabled = true`, so every repo here registers it as
 * scripts/README.md says and has an origin/main that holds that README, where
 * the step reads the expected command (the repo's HEAD, until a case moves
 * origin/main).
 *
 * The push scan, through real git pushes: a scratch main folder, on main, holds
 * copies of the wrapper, the scanner and the two modules it imports, committed
 * and pushed to a bare remote, so that origin/main holds them: the registered
 * command and the wrapper read them from there. The entry is registered with
 * the setup lines of scripts/README.md, read from the file, and core.hooksPath
 * names the folder's `.githooks`, as the wrapper requires. The pushes come from
 * a linked worktree of that folder, as they do in real use, and from the main
 * folder itself where a case needs it. No case reaches an outside host.
 *
 * The child's home folder is a made-up one: both USERPROFILE (what
 * os.homedir() reads on Windows) and HOME (everywhere else) point at
 * `<temp>/<FAKE_USER>`, and its `.claude/projects` holds the one made-up
 * transcript. The child's os.userInfo() still reports the real user, which no
 * fixture here mentions. The pure parts are in private-content.test.mjs.
 */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
/** A native path with forward slashes, the form sh and git take on every platform. */
const slashed = (folder) => folder.replaceAll('\\', '/');
const SCRIPTS = ['private-content.mjs', 'git-run.mjs', 'ignored-adds.mjs'];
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
/**
 * The lines step 0b prints when the push scan is listed but set up wrongly. The
 * commit goes ahead after each. They end in the same pointer as LOST_SETUP.
 */
const SETUP_POINTER = 'see "Push scan setup" in scripts/README.md';
const COMMAND_DIFFERS = `pre-commit: the command registered for the push scan differs from the setup line in scripts/README.md, so pushes may go out unscanned; ${SETUP_POINTER}`;
const COMMAND_UNCHECKED = `pre-commit: could not check the command registered for the push scan, because scripts/README.md on origin/main could not be read or has no setup line for it; ${SETUP_POINTER}`;
const NOT_ENABLED = `pre-commit: hook.private-content-push.enabled is not true in the local config of this clone, so a global or system setting can turn the push scan off; ${SETUP_POINTER}`;
/** The line the wrapper prints when node is missing: the push is refused. */
const REFUSED_NODE =
  'pre-push: node not found, private-content push scan cannot run, push refused';
/**
 * The line the registered command prints when it cannot read the wrapper from
 * origin/main (no such ref, no wrapper in that commit, mktemp or git failing):
 * the push is refused.
 */
const UNREADABLE =
  'pre-push: the push scan could not be read from origin/main, push refused; run git fetch origin, then push again';
/**
 * The registered command, as scripts/README.md gives it: it resolves
 * refs/remotes/origin/main once, runs that commit's wrapper from a temp folder
 * and hands it the commit. Git appends "$@" (the remote's name and URL) to the
 * end, so it ends in a function call that takes them.
 */
const SETUP_COMMAND = `f() { m="${UNREADABLE}"; c="$(git --no-replace-objects rev-parse --verify --quiet "refs/remotes/origin/main^{commit}" </dev/null)" && d="$(mktemp -d)" || { echo "$m" >&2; exit 1; }; if git --no-replace-objects cat-file blob "$c:.githooks/private-content-push.sh" </dev/null >"$d/private-content-push.sh"; then sh "$d/private-content-push.sh" --scan-commit "$c" "$@"; s=$?; else echo "$m" >&2; s=1; fi; rm "$d/private-content-push.sh"; rmdir "$d"; exit "$s"; }; f`;
/**
 * The command registered from 2026-12-21 until this one replaced it: it runs
 * the main folder's wrapper from disk. A clone that has not re-run the setup
 * line still runs it (see "Transition" in the spec).
 */
const OLD_SETUP_COMMAND =
  'f() { p="$(git rev-parse --path-format=absolute --git-common-dir)/../.githooks/private-content-push.sh"; if [ -f "$p" ]; then sh "$p" "$@"; else echo "pre-push: the push scan (.githooks/private-content-push.sh) is missing from the main folder, push refused; put the main folder back on main" >&2; exit 1; fi; }; f';
/**
 * The line the wrapper prints when it cannot read a scan file from the commit
 * (a missing or bad --scan-commit value, a file not in the commit, git or
 * mktemp failing): one line, starting `pre-push:`, then exit 1.
 */
const READ_FAILED =
  'pre-push: push refused: the push scan could not be read from origin/main (any message from git is above); run git fetch origin, then push again';
/**
 * The lines the wrapper prints when core.hooksPath is not the hooks folder of
 * the pushing worktree or of the main folder (see "Setup drift" in the spec):
 * git then runs none of the hooks in .githooks, and nothing else would say so.
 */
const HOOKS_OFF =
  'git runs none of the hooks in .githooks (the commit gate, the private-content commit check, the nightly and uw-stream push windows, the full-gate push check)';
const HOOKS_FIX =
  'run git config core.hooksPath .githooks in the main folder; commits made while it was off skipped those hooks, so check them before pushing again';
const HOOKS_UNSET = `pre-push: push refused: core.hooksPath is not set, so ${HOOKS_OFF}; ${HOOKS_FIX}`;
const hooksElsewhere = (value) =>
  `pre-push: push refused: core.hooksPath is '${value}', not the .githooks folder of this worktree or of the main folder, so ${HOOKS_OFF}; ${HOOKS_FIX}`;
const HOOKS_GIT_FAILED =
  'pre-push: push refused: git failed while the push scan read core.hooksPath (its message is above); fix that, then push again';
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

/** This repo's scripts/README.md, as text. */
const readReadme = () =>
  readFileSync(path.join(ROOT, 'scripts', 'README.md'), 'utf8');

/** The README line that gives the registered command (the one `git config` line for it). */
const COMMAND_LINE_START =
  'git config --local hook.private-content-push.command ';

/** `text` with the README's command line swapped for `replacement`, or dropped when it is null. */
function withCommandLine(text, replacement) {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith(COMMAND_LINE_START));
  if (at === -1) throw new Error('the README has no command line');
  if (replacement === null) lines.splice(at, 1);
  else lines[at] = `${COMMAND_LINE_START}${replacement}`;
  return lines.join('\n');
}

/**
 * Points origin/main of `repo` at a commit of its own that holds `text` as
 * scripts/README.md, or no README when `text` is null. The commit is made on a
 * side branch and the repo goes back to main, so its working copy and HEAD are
 * as they were.
 */
function setOriginReadme(repo, text) {
  const noHooks = makeTempDir('no-hooks-');
  const quiet = (...args) =>
    git(repo, '-c', `core.hooksPath=${noHooks}`, ...args);
  quiet('checkout', '-q', '-b', 'readme-variant');
  if (text === null) {
    quiet('rm', '-q', '--', 'scripts/README.md');
  } else {
    write(repo, 'scripts/README.md', text);
    quiet('add', '--', 'scripts/README.md');
  }
  quiet('commit', '-q', '-m', 'the README on origin/main');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  quiet('checkout', '-q', 'main');
}

/**
 * A repo with the guard's scripts, scripts/README.md and a, b and c.txt
 * committed, the push scan registered, hooked to the real hook once that base
 * commit is made. Its origin/main is that base commit, so step 0b finds the
 * README's setup line where it reads it (no remote is needed for that ref).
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
  copyFileSync(
    path.join(ROOT, 'scripts', 'README.md'),
    path.join(repo, 'scripts', 'README.md'),
  );
  for (const file of ['a.txt', 'b.txt', 'c.txt'])
    write(repo, file, `${file}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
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
      '  if git hook list pre-push 2>/dev/null | grep -qx private-content-push; then',
    );
    const otherwise = lines.indexOf('  else', check);
    const warning = lines.findIndex((line) =>
      line.includes(`echo '${LOST_SETUP}' >&2`),
    );
    const end = lines.indexOf('fi', guard);

    expect(guard).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(guard);
    // Only a listed hook is checked further; the existing line is the else.
    expect(otherwise).toBeGreaterThan(check);
    expect(warning).toBe(otherwise + 1);
    expect(end).toBeGreaterThan(warning);
  });

  it('reads the expected command from origin/main, not from the working copy, and compares it with the effective value', () => {
    const text = readHook().join('\n');

    expect(text).toContain(
      'git show refs/remotes/origin/main:scripts/README.md',
    );
    expect(text).toContain(
      'git config --get hook.private-content-push.command',
    );
    expect(text).toContain(
      'git config --local --get hook.private-content-push.enabled',
    );
    expect(text).not.toContain(
      '--local --get hook.private-content-push.command',
    );
  });

  it('warns once per problem, each line ending in the pointer to the setup section, and never exits non-zero for them', () => {
    const lines = readHook();
    const start = lines.indexOf(
      '  if git hook list pre-push 2>/dev/null | grep -qx private-content-push; then',
    );
    const stop = lines.indexOf('  else', start);
    const echoes = lines
      .slice(start, stop)
      .filter((line) => line.includes('echo '));

    expect(echoes).toHaveLength(3);
    for (const [index, expected] of [
      COMMAND_UNCHECKED,
      COMMAND_DIFFERS,
      NOT_ENABLED,
    ].entries()) {
      expect(echoes[index]).toContain(`echo '${expected}' >&2`);
    }
    expect(lines.slice(start, stop).join('\n')).not.toMatch(/\bexit\b/);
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

  // The hook is listed, so only the command and the enabled line can be wrong.
  // Each case stages a clean file: the commit goes ahead every time.
  describe('with the hook listed', () => {
    beforeEach(needsConfigHooks);

    /** Stages a clean file, commits, and returns what the commit showed. */
    const commitClean = (repo) => {
      stage(repo, 'src/ok.txt', 'nothing private here\n');
      const result = commit(repo);
      return {
        status: result.status,
        stderr: result.stderr,
        subject: headSubject(repo),
      };
    };
    /** What a clean commit shows when it goes ahead and prints exactly `lines`. */
    const wentAhead = (...lines) => ({
      status: 0,
      stderr: lines.map((line) => `${line}\n`).join(''),
      subject: 'the commit',
    });
    const setCommand = (repo, value) =>
      git(
        repo,
        'config',
        '--local',
        'hook.private-content-push.command',
        value,
      );

    it('prints nothing when the command is the README line and enabled is true', () => {
      const repo = makeRepo();
      expect(listedHooks(repo)).toContain('private-content-push');
      expect(
        git(
          repo,
          'config',
          '--local',
          '--get',
          'hook.private-content-push.enabled',
        ),
      ).toBe('true');

      expect(commitClean(repo)).toEqual(wentAhead());
    });

    it('warns that the command differs when it is rewritten to a do-nothing one', () => {
      const repo = makeRepo();
      setCommand(repo, 'true');
      // A rewritten command is still listed by name: only its text gives it away.
      expect(listedHooks(repo)).toContain('private-content-push');

      expect(commitClean(repo)).toEqual(wentAhead(COMMAND_DIFFERS));
    });

    it('warns when only a character of the command differs', () => {
      const repo = makeRepo();
      setCommand(repo, `${SETUP_COMMAND} `);

      expect(commitClean(repo)).toEqual(wentAhead(COMMAND_DIFFERS));
    });

    it('compares the README as origin/main holds it: a changed working copy does not warn', () => {
      const repo = makeRepo();
      write(
        repo,
        'scripts/README.md',
        withCommandLine(readReadme(), "'something else entirely'"),
      );

      expect(commitClean(repo)).toEqual(wentAhead());
    });

    it('warns when the command differs from the README line on origin/main, whatever the working copy says', () => {
      const repo = makeRepo();
      setOriginReadme(repo, withCommandLine(readReadme(), "'echo moved on'"));

      expect(commitClean(repo)).toEqual(wentAhead(COMMAND_DIFFERS));
    });

    it('reads the command git will run, so a value in the worktree config counts', () => {
      const repo = makeRepo();
      git(repo, 'config', '--local', 'extensions.worktreeConfig', 'true');
      const linked = path.join(makeTempDir('private-content-linked-'), 'wt');
      git(repo, 'worktree', 'add', '-q', '--detach', linked);
      git(
        linked,
        'config',
        '--worktree',
        'hook.private-content-push.command',
        'true',
      );
      stage(linked, 'src/ok.txt', 'nothing private here\n');

      const result = commit(linked);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe(`${COMMAND_DIFFERS}\n`);
      // The shared config is untouched: the main repo is quiet.
      expect(commitClean(repo)).toEqual(wentAhead());
    });

    it.each([
      [
        'has no origin/main',
        (repo) => git(repo, 'update-ref', '-d', 'refs/remotes/origin/main'),
      ],
      ['holds no scripts/README.md', (repo) => setOriginReadme(repo, null)],
      [
        'has no command line in it',
        (repo) => setOriginReadme(repo, withCommandLine(readReadme(), null)),
      ],
      [
        'has the command line with nothing between the quotes',
        (repo) => setOriginReadme(repo, withCommandLine(readReadme(), "''")),
      ],
    ])(
      'says it could not check the command, and not that it differs, when origin/main %s',
      (_label, breakOrigin) => {
        const repo = makeRepo();
        breakOrigin(repo);

        expect(commitClean(repo)).toEqual(wentAhead(COMMAND_UNCHECKED));
      },
    );

    it('warns that enabled is not true when the local line is missing', () => {
      const repo = makeRepo();
      git(
        repo,
        'config',
        '--local',
        '--unset',
        'hook.private-content-push.enabled',
      );
      expect(listedHooks(repo)).toContain('private-content-push');

      expect(commitClean(repo)).toEqual(wentAhead(NOT_ENABLED));
    });

    it('wants the local value to be exactly true, though git reads yes as true too', () => {
      const repo = makeRepo();
      git(
        repo,
        'config',
        '--local',
        'hook.private-content-push.enabled',
        'yes',
      );
      expect(listedHooks(repo)).toContain('private-content-push');

      expect(commitClean(repo)).toEqual(wentAhead(NOT_ENABLED));
    });

    it('prints the command line first, then the enabled line, when both are wrong', () => {
      const repo = makeRepo();
      setCommand(repo, 'true');
      git(
        repo,
        'config',
        '--local',
        '--unset',
        'hook.private-content-push.enabled',
      );

      expect(commitClean(repo)).toEqual(
        wentAhead(COMMAND_DIFFERS, NOT_ENABLED),
      );
    });

    it('prints only the existing line, not the new ones, when the hook is disabled and its command is also rewritten', () => {
      const repo = makeRepo();
      setCommand(repo, 'true');
      git(
        repo,
        'config',
        '--local',
        'hook.private-content-push.enabled',
        'false',
      );
      expect(listedHooks(repo)).not.toContain('private-content-push');

      expect(commitClean(repo)).toEqual(wentAhead(LOST_SETUP));
    });

    it('still blocks a leak, whatever the setup warnings say', () => {
      const repo = makeRepo();
      setCommand(repo, 'true');
      stage(repo, 'src/leak.txt', LEAK);

      const result = commit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('private-content: commit blocked');
      expect(headSubject(repo)).toBe('base');
    });
  });
});

describe('.githooks/private-content-push.sh in this repo', () => {
  const FILE = path.join(ROOT, '.githooks', WRAPPER);

  it('is a sh script with LF line ends that refuses without node, then runs the scanner from its temp folder as a child, under traps set before the folder is made', () => {
    // Not exec: the shell must outlive node for its trap to remove the folder.
    // The spawn cases see the folder go after a pass, a block and a refusal;
    // an interrupt cannot be sent to a hook from here, so the INT and TERM
    // lines, and the traps' place ahead of mktemp (an interrupt just after it
    // would otherwise leave the folder), are pinned.
    const text = readFileSync(FILE, 'utf8');
    const lines = text.split('\n');
    const guard = lines.findIndex((line) =>
      line.includes(`echo '${REFUSED_NODE}' >&2; exit 1; }`),
    );
    const cleared = lines.indexOf('scan_dir=');
    const traps = [
      `trap '[ -z "$scan_dir" ] || rm -rf -- "$scan_dir"' EXIT`,
      `trap 'exit 130' INT`,
      `trap 'exit 143' TERM`,
    ].map((trap) => lines.indexOf(trap));
    const made = lines.indexOf(
      'if ! scan_dir="$(mktemp -d)" || [ -z "$scan_dir" ]; then',
    );
    const node = lines.indexOf(
      'node "$scan_dir/scripts/_lib/private-content.mjs" --push "$1"',
    );

    expect(lines[0]).toBe('#!/bin/sh');
    expect(text).not.toContain('\r');
    expect(guard).toBeGreaterThan(0);
    expect(lines[guard]).toMatch(/^command -v node >\/dev\/null 2>&1 \|\| /);
    expect(cleared).toBeGreaterThan(guard);
    for (const trap of traps) {
      expect(trap).toBeGreaterThan(cleared);
      expect(trap).toBeLessThan(made);
    }
    expect(made).toBeLessThan(node);
    expect(lines[node + 1]).toBe('exit "$?"');
    expect(lines.some((line) => /^\s*exec node/.test(line))).toBe(false);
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

  it('runs its git calls for the scan without fsmonitor, in the main folder found from the common dir, with standard input closed, and reads the objects as they are', () => {
    // The reads are cat-file and rev-parse, which consult neither fsmonitor nor
    // the index, so no spawn case can tell these flags from their absence
    // (the replace-ref cases cover --no-replace-objects): the lines are pinned.
    const lines = readWrapper().split('\n');
    const commonDir = lines.indexOf(
      'common_dir="$(git rev-parse --path-format=absolute --git-common-dir </dev/null)" ||',
    );
    // The common dir's parent: the path up to its last slash.
    const mainDir = lines.indexOf('main_dir="${common_dir%/*}"');
    const code = lines
      .map((line) => line.trim())
      .filter((line) => !line.startsWith('#'));

    expect(commonDir).toBeGreaterThan(-1);
    expect(mainDir).toBeGreaterThan(commonDir);
    expect(lines).toContain(
      '  exec git -c core.fsmonitor=false -C "$main_dir" "$@" </dev/null',
    );
    expect(code.filter((line) => line.includes('main_git '))).toEqual([
      'scan_commit="$(main_git --no-replace-objects rev-parse --verify --quiet "$scan_rev")" ||',
      'main_git --no-replace-objects cat-file blob "$scan_commit:$file" >"$scan_dir/$file" ||',
    ]);
    expect(lines.some((line) => line.includes('dirname "$0"'))).toBe(false);
  });

  it('reads core.hooksPath with plain git, in the pushing repository and with standard input closed, after the scan-file reads and before node starts', () => {
    // Plain git sees a one-command override and the pushing worktree; main_git
    // would not. /dev/null has no known vector left, so its line is pinned here.
    const lines = readWrapper().split('\n');
    const reads = lines.findIndex((line) =>
      line.includes('main_git --no-replace-objects cat-file blob'),
    );
    // --type=path: git expands a leading ~/ in this value, so the check must
    // too, or it refuses a folder git finds hooks in.
    const read = lines.indexOf(
      'hooks_path="$(git config --type=path --get core.hooksPath </dev/null)"',
    );
    const node = lines.findIndex((line) => line.startsWith('node '));

    expect(reads).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(reads);
    expect(read).toBeLessThan(node);
    expect(lines.some((line) => /main_git .*core\.hooksPath/.test(line))).toBe(
      false,
    );
  });

  it('refuses a value in the shell form of a path on Git for Windows before it resolves any folder, and compares the folders lowercased there', () => {
    // git.exe reads /f/dev/x as a folder at the root of the current drive, and
    // the shell's cd reads it as F:\dev\x: only a refusal ahead of the
    // canonical-path step keeps the check from vouching for hooks git never
    // finds. The spawn cases that run it are for win32 only; these pins hold
    // everywhere.
    const lines = readWrapper().split('\n');
    const platform = lines.findIndex((line) =>
      line.startsWith('case "$(uname -s)" in'),
    );
    const shellForm = lines.findIndex((line) =>
      line.trimStart().startsWith('/*)'),
    );
    const resolve = lines.findIndex((line) =>
      line.startsWith('hooks_dir="$(physical_dir'),
    );
    const compare = lines.findIndex((line) =>
      line.includes('"$worktree_top/.githooks"'),
    );
    const lower = lines.findIndex((line) => line.includes("tr '[:upper:]'"));

    expect(platform).toBeGreaterThan(-1);
    expect(lines[platform]).toContain('MINGW*');
    expect(lines[platform]).toContain('MSYS*');
    expect(shellForm).toBeGreaterThan(platform);
    expect(shellForm).toBeLessThan(resolve);
    expect(lower).toBeGreaterThan(resolve);
    expect(lower).toBeLessThan(compare);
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
  it('has the three config lines and the check, so that what the tests register is what the README says', () => {
    const readme = readReadme();

    expect(setupConfig()).toEqual([
      ['hook.private-content-push.event', 'pre-push'],
      ['hook.private-content-push.command', SETUP_COMMAND],
      ['hook.private-content-push.enabled', 'true'],
    ]);
    expect(readme).toContain('git hook list pre-push');
    expect(readme).toContain('Push scan setup');
  });

  it('gives the command in a line step 0b can read: between single quotes, with none inside', () => {
    const lines = readReadme()
      .split('\n')
      .filter((line) => line.startsWith(COMMAND_LINE_START));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(`${COMMAND_LINE_START}'${SETUP_COMMAND}'`);
    expect(SETUP_COMMAND).not.toContain("'");
  });

  it("says in its bullets what step 0b's two new warnings and the hooks-folder refusal mean", () => {
    const section = readReadme()
      .split('### Push scan setup')[1]
      .split('\n## ')[0];

    expect(section).toContain('enabled');
    expect(section).toContain('differs from the setup line');
    expect(section).toContain('could not be checked');
    expect(section).toContain('refuses a push while `core.hooksPath` is unset');
    expect(section).toContain(
      '`git config core.hooksPath .githooks` in the main folder',
    );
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
   * origin/main holds the scan files every push runs. `base` has no
   * scan files, as a branch cut before the scan landed. The scan is registered,
   * and core.hooksPath is the absolute path of the main folder's `.githooks`,
   * which the wrapper accepts from the main folder and from every linked
   * worktree, whether or not that worktree's own checkout has a `.githooks`
   * (the case of a branch cut before the hooks folder). The real clone's
   * relative `.githooks` resolves per worktree, and the hooks-folder cases set
   * it themselves.
   * `repo` is the folder the cases push from: a linked worktree of `main`,
   * detached at `published` (the remote's main), as in real use. A case that
   * pushes from the main folder itself uses `main`.
   * `mainName` is the main folder's name, for the case that needs a letter
   * whose case is known: the temp folder's random suffix may have none.
   * `seed(main)` makes more commits in the main folder after the scan files'
   * commit, before the push that publishes them: they are origin's history,
   * which no scan reads (rule C's cases seed a file that was force-added
   * before its rule, and the rule).
   */
  function makePushRepo({ mainName = 'work', seed } = {}) {
    const parent = makeTempDir('private-content-push-');
    const main = path.join(parent, mainName);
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
    seed?.(main);
    const published = git(main, 'rev-parse', 'HEAD');
    git(parent, 'init', '--bare', '-q', '-b', 'main', 'remote.git');
    git(main, 'remote', 'add', 'origin', remote);
    // No config hook yet, so this goes through and leaves origin/main fetched.
    git(main, 'push', '-q', 'origin', 'main');
    registerPushScan(main);
    git(main, 'config', 'core.hooksPath', `${slashed(main)}/.githooks`);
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

  it('still gives the ref lines to the hooks folder pre-push, which refuses a nightly path inside the window', () => {
    const { repo, main, published } = makePushRepo();
    branch(repo, 'topic', published);
    commitFile(repo, 'nightly/src/new_step.py', 'x\n');
    // The fixture's core.hooksPath is the main folder's `.githooks`, which the
    // wrapper accepts. Its pre-push runs this repo's real one (which finds the
    // pre-push entry next to its own folder), with the ref lines on stdin.
    writeFileSync(
      path.join(main, '.githooks', 'pre-push'),
      `#!/bin/sh\nexec sh "${HOOKS_DIR}/pre-push" "$@"\n`,
      { mode: 0o755 },
    );

    const result = run(repo, 'git', ['push', '-q', 'origin', 'topic:main'], {
      NODE_OPTIONS,
      FIXED_NOW_MS: String(INSIDE_WINDOW.getTime()),
      NIGHTLY_PUSH_WINDOW_OK: undefined,
      UW_STREAM_PUSH_WINDOW_OK: undefined,
    });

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
   * The outcome of a refusal before the scan starts, by the registered command
   * or the wrapper: exit 1, the one line, the scan never started, nothing
   * sent, the remote's main still at `published`.
   */
  const refused = (line, published) => ({
    status: 1,
    prePush: [line],
    scanStarted: false,
    topicSent: false,
    remoteMain: expect.stringContaining(published),
  });

  /** The wrapper as the scratch main folder holds it on disk. */
  const wrapperOnDisk = ({ main }) => `${slashed(main)}/.githooks/${WRAPPER}`;
  /** Registers `command` as the push scan's command in the scratch clone. */
  const register = (main, command) =>
    git(
      main,
      'config',
      '--local',
      'hook.private-content-push.command',
      command,
    );
  /**
   * A new folder with a `git` in it, for the front of a PATH, and the marker
   * file that `git` writes each time it fails: it prints a line and exits 128
   * when one of its arguments is `flag`, and is the real git otherwise.
   */
  const gitFailingOn = (flag) => {
    const dir = makeTempDir('private-content-git-shim-');
    const marker = path.join(dir, 'failed');
    writeFileSync(
      path.join(dir, 'git'),
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        `  if [ "$arg" = '${flag}' ]; then echo "$arg" >> "${slashed(marker)}"; echo "fatal: the test's git fails on $arg" >&2; exit 128; fi`,
        'done',
        `exec "${slashed(findOnPath('git'))}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return { dir, marker };
  };
  /**
   * A command to register that runs the main folder's wrapper with `args`
   * (sh words, "$@" for git's), with the folder `shim` first on its PATH. Git
   * puts its own exec-path, which holds a git, first on the PATH of every hook
   * it starts, so a git shim on the PATH of `git push` never reaches the hook:
   * the command puts it back in front, for the wrapper alone. `cd` and `pwd`
   * give the folder in the shell's own form, which a colon-separated PATH
   * needs on Windows (a drive letter holds a colon).
   */
  const shimmedCommand = (setup, shim, args) =>
    `f() { PATH="$(cd '${slashed(shim)}' && pwd):$PATH" sh '${wrapperOnDisk(setup)}' ${args}; }; f`;
  /**
   * A commit with `changes` (path -> body, or null to delete the file) on top
   * of the tree of `published`, with `parentId` as its parent (`published`
   * unless given), on no branch; returns its id. Made in a worktree of its
   * own, so the main folder and the pushing worktree stay as they are.
   */
  const sideCommit = ({ main, published }, changes, parentId = published) => {
    const side = path.join(makeTempDir('private-content-side-'), 'wt');
    git(main, 'worktree', 'add', '-q', '--detach', side, published);
    for (const [file, body] of Object.entries(changes)) {
      if (body === null) git(side, 'rm', '-q', '--', file);
      else write(side, file, body);
    }
    git(side, 'add', '-A');
    const tree = git(side, 'write-tree');
    return git(
      side,
      'commit-tree',
      tree,
      '-p',
      parentId,
      '-m',
      'a side commit',
    );
  };
  /**
   * Points refs/remotes/origin/main at a side commit with `changes`, as a
   * fetch would; the remote itself stays at `published`.
   */
  const moveOriginMain = (setup, changes) =>
    git(
      setup.main,
      'update-ref',
      'refs/remotes/origin/main',
      sideCommit(setup, changes),
    );

  // Every push runs the scan files as refs/remotes/origin/main holds them,
  // read from git's objects: the registered command resolves the ref once,
  // runs that commit's wrapper from a temp folder and hands it the commit
  // (--scan-commit), and the wrapper reads the scanner and git-run.mjs from
  // the same commit into a temp folder of its own. The main folder's branch,
  // its edits and its local commits change nothing.
  describe('the push scan as origin/main holds it', () => {
    const SCANNER = 'scripts/_lib/private-content.mjs';
    const IMPORTED = 'scripts/_lib/git-run.mjs';
    const WRAPPER_PATH = `.githooks/${WRAPPER}`;
    /** A wrapper and a scanner that let every push through. */
    const PASS_ALL = {
      [WRAPPER_PATH]: '#!/bin/sh\nexit 0\n',
      [SCANNER]: 'process.exit(0);\n',
    };
    /** What the scanner prints once the change that landScanChange makes is in. */
    const NEW_SCAN = 'scan marker: the new scan ran';

    /** A commit with a leak on a new branch `leaky`, from `published`, checked out. */
    const leakyBranch = ({ repo, published }) => {
      branch(repo, 'leaky', published);
      return commitFile(repo, 'src/leak.txt', `first\n${LEAK}`);
    };
    /**
     * What a push of the branch `ref` shows: the exit status, whether stderr
     * is empty, whether the scan blocked it, the `pre-push:` lines, and
     * whether the remote got the branch.
     */
    const pushed = (result, repo, ref) => ({
      status: result.status,
      quiet: result.stderr === '',
      blocked: result.stderr.includes('private-content: push blocked'),
      prePush: prePushLines(result),
      sent: remoteHas(repo, `refs/heads/${ref}`),
    });
    const PASSED = {
      status: 0,
      quiet: true,
      blocked: false,
      prePush: [],
      sent: true,
    };
    const BLOCKED = {
      status: 1,
      quiet: false,
      blocked: true,
      prePush: [],
      sent: false,
    };
    /** True when `ancestor` is an ancestor of `of`. */
    const isAncestor = (repo, ancestor, of) =>
      run(repo, 'git', ['merge-base', '--is-ancestor', ancestor, of]).status ===
      0;
    /** The sha-256 of each scan file in `folder`, by path. */
    const scanFileHashes = (folder) =>
      Object.fromEntries(
        SCAN_FILE_PATHS.map((file) => [
          file,
          createHash('sha256')
            .update(readFileSync(path.join(folder, file)))
            .digest('hex'),
        ]),
      );

    it.each([
      ['on another branch', (main) => git(main, 'checkout', '-q', '-b', 'x')],
      ['on a detached HEAD', (main) => git(main, 'checkout', '-q', '--detach')],
    ])(
      'lets a clean push from a linked worktree through, and blocks a leak, while the main folder is %s',
      (_label, move) => {
        const setup = makePushRepo();
        cleanTopic(setup);
        leakyBranch(setup);
        move(setup.main);

        const clean = push(setup.repo, ['origin', 'topic']);
        const leak = push(setup.repo, ['origin', 'leaky']);

        expect(pushed(clean, setup.repo, 'topic')).toEqual(PASSED);
        expect(pushed(leak, setup.repo, 'leaky')).toEqual(BLOCKED);
      },
    );

    it('does the same from the main folder itself while it is on a topic branch', () => {
      const { main, published } = makePushRepo();
      cleanTopic({ repo: main, published });
      leakyBranch({ repo: main, published });

      const clean = push(main, ['origin', 'topic']);
      const leak = push(main, ['origin', 'leaky']);

      expect(pushed(clean, main, 'topic')).toEqual(PASSED);
      expect(pushed(leak, main, 'leaky')).toEqual(BLOCKED);
    });

    it.each([
      ['scanner', SCANNER],
      ['wrapper', WRAPPER_PATH],
    ])(
      "blocks a leak while the main folder's %s is edited on disk to let everything through: the edit does not run",
      (_label, file) => {
        const setup = makePushRepo();
        leakyBranch(setup);
        write(setup.main, file, PASS_ALL[file]);

        const result = push(setup.repo, ['origin', 'leaky']);

        expect(pushed(result, setup.repo, 'leaky')).toEqual(BLOCKED);
      },
    );

    /**
     * Lands a change to the scanner on origin/main from the pushing worktree,
     * as a developer does: from then on the scanner prints NEW_SCAN. Returns
     * the landing push and the landed commit.
     */
    const landScanChange = ({ repo, published }) => {
      git(repo, 'checkout', '-q', '--detach', published);
      appendFileSync(
        path.join(repo, SCANNER),
        `\nprocess.stderr.write('${NEW_SCAN}\\n');\n`,
      );
      git(repo, 'add', '--', SCANNER);
      git(repo, 'commit', '-q', '-m', 'a change to the scanner');
      const landing = push(repo, ['origin', 'HEAD:main']);
      return { landing, tip: git(repo, 'rev-parse', 'HEAD') };
    };

    it('runs the old scan for the push that changes it, and the new one from the next push on', () => {
      const setup = makePushRepo();
      const { landing, tip } = landScanChange(setup);
      cleanTopic({ repo: setup.repo, published: tip });

      const next = push(setup.repo, ['origin', 'topic']);

      expect(landing.status).toBe(0);
      expect(landing.stderr).toBe('');
      expect(remoteMain(setup.repo)).toContain(tip);
      expect(next.status).toBe(0);
      expect(next.stderr).toBe(`${NEW_SCAN}\n`);
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('runs the new scan with no fast-forward when the main folder has diverged: a local commit on its main, then a scan change landed from a worktree', () => {
      const setup = makePushRepo();
      const local = commitFile(setup.main, 'docs/notes.md', 'notes\n', 'local');
      const { landing, tip } = landScanChange(setup);
      cleanTopic({ repo: setup.repo, published: tip });

      const next = push(setup.repo, ['origin', 'topic']);

      expect(landing.status).toBe(0);
      expect(landing.stderr).toBe('');
      // Diverged: neither holds the other, and the scanner on the main
      // folder's disk is still the old one.
      expect(git(setup.main, 'rev-parse', 'main')).toBe(local);
      expect(isAncestor(setup.main, local, tip)).toBe(false);
      expect(isAncestor(setup.main, tip, local)).toBe(false);
      expect(
        readFileSync(path.join(setup.main, SCANNER), 'utf8'),
      ).not.toContain(NEW_SCAN);
      expect(next.status).toBe(0);
      expect(next.stderr).toBe(`${NEW_SCAN}\n`);
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('reads the commit --scan-commit names, not refs/remotes/origin/main, so a ref that moves mid-push cannot pair two versions', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      // origin/main's scanner lets this clean push through; the given one
      // blocks every push.
      const given = sideCommit(setup, {
        [SCANNER]:
          "process.stderr.write('scan marker: the given commit\\n');\nprocess.exit(1);\n",
      });
      register(
        setup.main,
        `f() { sh '${wrapperOnDisk(setup)}' --scan-commit ${given} "$@"; }; f`,
      );

      const result = push(setup.repo, ['origin', 'topic']);

      expect(git(setup.main, 'rev-parse', 'refs/remotes/origin/main')).toBe(
        setup.published,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('scan marker: the given commit');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(false);
    });

    it("still scans with origin/main's scanner under the command registered before this one (the 12-21 line), which runs the main folder's wrapper from disk", () => {
      const setup = makePushRepo();
      register(setup.main, OLD_SETUP_COMMAND);
      cleanTopic(setup);
      leakyBranch(setup);
      write(setup.main, SCANNER, PASS_ALL[SCANNER]);

      const clean = push(setup.repo, ['origin', 'topic']);
      const leak = push(setup.repo, ['origin', 'leaky']);

      expect(pushed(clean, setup.repo, 'topic')).toEqual(PASSED);
      expect(pushed(leak, setup.repo, 'leaky')).toEqual(BLOCKED);
    });

    it("leaves the main folder's scan files as they were under that command: the wrapper never writes beside itself", () => {
      const setup = makePushRepo();
      register(setup.main, OLD_SETUP_COMMAND);
      cleanTopic(setup);
      leakyBranch(setup);
      // Each one edited, so a copy of origin/main's written over it would show.
      // The wrapper still runs: the edit is a comment at its end.
      appendFileSync(path.join(setup.main, WRAPPER_PATH), '# edited\n');
      write(setup.main, SCANNER, PASS_ALL[SCANNER]);
      appendFileSync(path.join(setup.main, IMPORTED), '// edited\n');
      const before = scanFileHashes(setup.main);
      const statusBefore = git(setup.main, 'status', '--porcelain', '-uall');

      const clean = push(setup.repo, ['origin', 'topic']);
      const leak = push(setup.repo, ['origin', 'leaky']);

      expect(pushed(clean, setup.repo, 'topic')).toEqual(PASSED);
      expect(pushed(leak, setup.repo, 'leaky')).toEqual(BLOCKED);
      expect(scanFileHashes(setup.main)).toEqual(before);
      expect(git(setup.main, 'status', '--porcelain', '-uall')).toBe(
        statusBefore,
      );
    });

    /** Deletes refs/remotes/origin/main, as a clone that never fetched lacks it. */
    const dropOriginMain = ({ main }) =>
      git(main, 'update-ref', '-d', 'refs/remotes/origin/main');
    /** Points origin/main at a commit with no wrapper. */
    const noWrapper = (setup) =>
      moveOriginMain(setup, { [WRAPPER_PATH]: null });

    it.each([
      [
        'there is no refs/remotes/origin/main',
        'a linked worktree',
        dropOriginMain,
        'repo',
      ],
      [
        'there is no refs/remotes/origin/main',
        'the main folder itself',
        dropOriginMain,
        'main',
      ],
      ['origin/main holds no wrapper', 'a linked worktree', noWrapper, 'repo'],
      [
        'origin/main holds no wrapper',
        'the main folder itself',
        noWrapper,
        'main',
      ],
    ])(
      "refuses with the command's one line when %s, pushing from %s",
      (_why, _from, arrange, folder) => {
        const setup = makePushRepo();
        const from = setup[folder];
        cleanTopic({ repo: from, published: setup.published });
        arrange(setup);

        const result = push(from, ['origin', 'topic']);

        expect(outcome(result, from)).toEqual(
          refused(UNREADABLE, setup.published),
        );
      },
    );

    it("refuses with the wrapper's line when a scan file is missing from origin/main's commit", () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      moveOriginMain(setup, { [IMPORTED]: null });

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(READ_FAILED, setup.published),
      );
      // git's own message, above the line, names the file.
      expect(result.stderr).toContain(IMPORTED);
    });

    it("refuses with the wrapper's line when a git read of a scan file fails", () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const { dir, marker } = gitFailingOn('cat-file');
      register(
        setup.main,
        shimmedCommand(setup, dir, `--scan-commit ${setup.published} "$@"`),
      );

      const result = push(setup.repo, ['origin', 'topic']);

      expect(existsSync(marker)).toBe(true);
      expect(outcome(result, setup.repo)).toEqual(
        refused(READ_FAILED, setup.published),
      );
    });

    it.each([
      ['an empty value', () => "''"],
      ['a name that is no commit', () => 'no-such-commit'],
      [
        'a blob, not a commit',
        ({ main, published }) => git(main, 'rev-parse', `${published}:a.txt`),
      ],
    ])(
      "refuses with the wrapper's line when --scan-commit is given %s",
      (_label, value) => {
        const setup = makePushRepo();
        cleanTopic(setup);
        register(
          setup.main,
          `f() { sh '${wrapperOnDisk(setup)}' --scan-commit ${value(setup)} "$@"; }; f`,
        );

        const result = push(setup.repo, ['origin', 'topic']);

        expect(outcome(result, setup.repo)).toEqual(
          refused(READ_FAILED, setup.published),
        );
      },
    );

    it("refuses with the wrapper's line when --scan-commit is its last argument, with no value", () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      // git's arguments are dropped, so nothing follows the flag.
      register(
        setup.main,
        `f() { sh '${wrapperOnDisk(setup)}' --scan-commit; }; f`,
      );

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(READ_FAILED, setup.published),
      );
      // The refusal comes before anything else runs: no shell error (a shift
      // past the last argument) and no git message above it. Only git push's
      // own closing line follows.
      expect(
        result.stderr
          .split(/\r?\n/)
          .filter(
            (line) =>
              line !== '' &&
              !line.startsWith('error: failed to push some refs'),
          ),
      ).toEqual([READ_FAILED]);
    });

    it.each([
      ['wrapper', 'the command', WRAPPER_PATH],
      ['scanner', 'the wrapper', SCANNER],
    ])(
      "blocks a leak though a replace ref on origin/main's commit swaps in a %s that lets everything through: %s reads the objects as they are",
      (_label, _reader, file) => {
        const setup = makePushRepo();
        leakyBranch(setup);
        // The swap's parent is the commit before published, so the history
        // seen through the replace ref has no loop.
        const swapped = sideCommit(
          setup,
          { [file]: PASS_ALL[file] },
          `${setup.published}^`,
        );
        git(setup.main, 'replace', setup.published, swapped);

        const result = push(setup.repo, ['origin', 'leaky']);

        // The replace ref is in force for any git call that does not opt out.
        expect(
          git(setup.main, 'show', `refs/remotes/origin/main:${file}`),
        ).toBe(PASS_ALL[file].trimEnd());
        expect(pushed(result, setup.repo, 'leaky')).toEqual(BLOCKED);
      },
    );

    // TMPDIR is a fresh folder per case: mktemp makes both temp folders in it.
    it.each([
      ['a pass', () => {}, 'topic', 0, []],
      ['a block by the scanner', () => {}, 'leaky', 1, []],
      [
        "a refusal by the wrapper's core.hooksPath check",
        ({ main }) =>
          git(main, 'config', '--local', '--unset', 'core.hooksPath'),
        'topic',
        1,
        [HOOKS_UNSET],
      ],
      [
        "a refusal by the wrapper's read",
        (setup) => moveOriginMain(setup, { [IMPORTED]: null }),
        'topic',
        1,
        [READ_FAILED],
      ],
      [
        "a refusal by the command's read",
        (setup) => moveOriginMain(setup, { [WRAPPER_PATH]: null }),
        'topic',
        1,
        [UNREADABLE],
      ],
    ])(
      'leaves no temp folder behind after %s',
      (_label, arrange, ref, status, lines) => {
        const setup = makePushRepo();
        cleanTopic(setup);
        leakyBranch(setup);
        arrange(setup);
        const tmp = makeTempDir('private-content-tmpdir-');

        const result = push(setup.repo, ['origin', ref], {
          TMPDIR: slashed(tmp),
        });

        expect(result.status).toBe(status);
        expect(prePushLines(result)).toEqual(lines);
        expect(readdirSync(tmp)).toEqual([]);
      },
    );
  });

  // With core.hooksPath unset or pointing elsewhere, git runs nothing in
  // .githooks, and no hook there would say so. The wrapper is a config hook, so
  // it still runs, and refuses the push. Each refusal case pushes a clean
  // commit: only the check can refuse it.
  describe('the hooks folder (core.hooksPath)', () => {
    const setHooksPath = (main, value) =>
      git(main, 'config', '--local', 'core.hooksPath', value);
    const unsetHooksPath = (main) =>
      git(main, 'config', '--local', '--unset', 'core.hooksPath');
    /** A folder that exists and is none of the push scan's. */
    const otherFolder = () => slashed(makeTempDir('other-hooks-'));

    it('refuses while core.hooksPath is not set, naming it, the hooks that stop and the fix', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      unsetHooksPath(setup.main);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(HOOKS_UNSET, setup.published),
      );
    });

    it('refuses an empty core.hooksPath the same way', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      setHooksPath(setup.main, '');

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(HOOKS_UNSET, setup.published),
      );
    });

    it('refuses a push from the main folder itself while core.hooksPath is not set', () => {
      const { main, published } = makePushRepo();
      commitFile(main, 'src/ok.txt', 'clean\n');
      unsetHooksPath(main);

      const result = push(main, ['origin', 'main']);

      expect(result.status).toBe(1);
      expect(prePushLines(result)).toEqual([HOOKS_UNSET]);
      expect(remoteMain(main)).toContain(published);
    });

    it('refuses another folder, naming the value', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const other = otherFolder();
      setHooksPath(setup.main, other);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(hooksElsewhere(other), setup.published),
      );
    });

    it('refuses a folder that does not exist', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const missing = `${otherFolder()}/not-there`;
      setHooksPath(setup.main, missing);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(hooksElsewhere(missing), setup.published),
      );
    });

    it("refuses the hooks folder of another worktree, though it is a .githooks, because it is not this worktree's or the main folder's", () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const sibling = path.join(setup.parent, 'sibling');
      git(setup.main, 'worktree', 'add', '-q', '--detach', sibling);
      setHooksPath(setup.main, `${slashed(sibling)}/.githooks`);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(
          hooksElsewhere(`${slashed(sibling)}/.githooks`),
          setup.published,
        ),
      );
    });

    it('refuses a relative value in a worktree whose checkout has no such folder, where git finds no hooks either', () => {
      const setup = makePushRepo();
      const worktree = path.join(setup.parent, 'wt');
      git(
        setup.repo,
        'worktree',
        'add',
        '-q',
        worktree,
        '-b',
        'old',
        setup.base,
      );
      expect(existsSync(path.join(worktree, '.githooks'))).toBe(false);
      setHooksPath(setup.main, '.githooks');
      commitFile(worktree, 'src/ok.txt', 'clean\n');

      const result = push(worktree, ['origin', 'old']);

      expect(result.status).toBe(1);
      expect(prePushLines(result)).toEqual([hooksElsewhere('.githooks')]);
      expect(remoteHas(setup.repo, 'refs/heads/old')).toBe(false);
    });

    it.each([
      ['a relative .githooks', () => '.githooks'],
      ['a relative .githooks/ with a trailing slash', () => '.githooks/'],
      ['a relative ./.githooks', () => './.githooks'],
      [
        'an absolute path to the pushing worktree',
        ({ repo }) => `${slashed(repo)}/.githooks`,
      ],
      [
        'an absolute path to the pushing worktree, with a trailing slash',
        ({ repo }) => `${slashed(repo)}/.githooks/`,
      ],
      [
        'an absolute path to the main folder',
        ({ main }) => `${slashed(main)}/.githooks`,
      ],
      [
        'a relative path from the worktree to the main folder',
        () => '../work/.githooks',
      ],
      [
        // git expands a leading ~/ in this value to the home folder (the
        // fixture's made-up one, through HOME), so the folder is reached by
        // walking from there.
        'a path from the home folder, written ~/',
        ({ main }) =>
          `~/${slashed(path.relative(fakeHome, path.join(main, '.githooks')))}`,
      ],
    ])(
      'lets a push from a linked worktree through with %s',
      (_label, value) => {
        const setup = makePushRepo();
        cleanTopic(setup);
        setHooksPath(setup.main, value(setup));

        const result = push(setup.repo, ['origin', 'topic']);

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
      },
    );

    it.each([
      ['a relative .githooks', () => '.githooks'],
      [
        'an absolute path to the main folder',
        ({ main }) => `${slashed(main)}/.githooks`,
      ],
      [
        'an absolute path to the main folder, with a trailing slash',
        ({ main }) => `${slashed(main)}/.githooks/`,
      ],
    ])(
      'lets a push from the main folder itself through with %s',
      (_label, value) => {
        const setup = makePushRepo();
        // Pushed from the main folder itself, on main.
        const tip = commitFile(setup.main, 'src/ok.txt', 'clean\n');
        setHooksPath(setup.main, value(setup));

        const result = push(setup.main, ['origin', 'main']);

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(remoteMain(setup.main)).toContain(tip);
      },
    );

    // Git for Windows: the shell and git.exe read an absolute value two ways.
    // NTFS ignores letter case, so git finds hooks in a folder named in another
    // case, while the shell's pwd -P keeps the case as typed. A value in the
    // shell's own form (/c/Users/...) is a folder to the shell and, to git.exe,
    // a folder at the root of the current drive, where it finds no hooks.
    describe.runIf(process.platform === 'win32')('on Git for Windows', () => {
      it('lets a push through when the absolute value has another letter case than the folder on disk, which NTFS (and so git) takes as the same', () => {
        // The capital W is fixed, so the shell's pwd -P always prints a capital
        // that the lowercased value lacks. The rest of the path may not: the
        // temp folder's prefix collapses into the shell's /tmp mount, and its
        // random suffix may have no capital.
        const setup = makePushRepo({ mainName: 'Work' });
        cleanTopic(setup);
        const value = `${slashed(setup.main).toLowerCase()}/.githooks`;
        expect(value).not.toBe(`${slashed(setup.main)}/.githooks`);
        setHooksPath(setup.main, value);

        const result = push(setup.repo, ['origin', 'topic']);

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
      });

      it("refuses the shell's form of the main folder's .githooks, which git.exe reads as a folder at the root of the drive", () => {
        const setup = makePushRepo();
        cleanTopic(setup);
        // The folder as the hook's own shell names it (git's sh is not on the
        // PATH of every shell that runs this test, so git is asked to run it):
        // /tmp/... or /c/... here, the form the wrapper's pwd -P prints.
        const value = run(setup.main, 'git', [
          '-c',
          'alias.shell-form=!f() { cd "$1" && pwd -P; }; f',
          'shell-form',
          slashed(path.join(setup.main, '.githooks')),
        ]).stdout.trim();
        expect(value).toMatch(/^\/[^/]+\/.+\/\.githooks$/);
        setHooksPath(setup.main, value);

        const result = push(setup.repo, ['origin', 'topic']);

        expect(outcome(result, setup.repo)).toEqual(
          refused(hooksElsewhere(value), setup.published),
        );
      });
    });

    it('is not thrown off by a CDPATH whose folder holds a .githooks of its own, which cd would print and go to', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      setHooksPath(setup.main, '.githooks');
      // A relative CDPATH entry, from the pushing worktree (the hook's working
      // directory): a Windows drive path would split at its colon.
      mkdirSync(path.join(setup.parent, 'decoy', '.githooks'), {
        recursive: true,
      });

      const result = push(setup.repo, ['origin', 'topic'], {
        CDPATH: '../decoy',
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('reads the value of this push, so a one-command override to another folder refuses', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const other = otherFolder();

      const result = run(setup.repo, 'git', [
        '-c',
        `core.hooksPath=${other}`,
        'push',
        '-q',
        'origin',
        'topic',
      ]);

      expect(outcome(result, setup.repo)).toEqual(
        refused(hooksElsewhere(other), setup.published),
      );
    });

    it('sees an override that comes in the environment too', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const other = otherFolder();

      const result = push(setup.repo, ['origin', 'topic'], {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: other,
      });

      expect(outcome(result, setup.repo)).toEqual(
        refused(hooksElsewhere(other), setup.published),
      );
    });

    it('lets the push through when an override names the right folder though the config does not', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      unsetHooksPath(setup.main);

      const result = run(setup.repo, 'git', [
        '-c',
        `core.hooksPath=${slashed(setup.main)}/.githooks`,
        'push',
        '-q',
        'origin',
        'topic',
      ]);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(setup.repo, 'refs/heads/topic')).toBe(true);
    });

    it('refuses for core.hooksPath while the main folder is off main and core.hooksPath is unset', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      git(setup.main, 'checkout', '-q', '-b', 'elsewhere');
      unsetHooksPath(setup.main);

      const result = push(setup.repo, ['origin', 'topic']);

      expect(outcome(result, setup.repo)).toEqual(
        refused(HOOKS_UNSET, setup.published),
      );
    });

    it('refuses, saying git failed, when git cannot read core.hooksPath for this push', () => {
      const setup = makePushRepo();
      cleanTopic(setup);
      const { dir, marker } = gitFailingOn('core.hooksPath');
      register(
        setup.main,
        shimmedCommand(setup, dir, `--scan-commit ${setup.published} "$@"`),
      );

      const result = push(setup.repo, ['origin', 'topic']);

      expect(existsSync(marker)).toBe(true);
      expect(outcome(result, setup.repo)).toEqual(
        refused(HOOKS_GIT_FAILED, setup.published),
      );
      expect(result.stderr).toContain(
        "fatal: the test's git fails on core.hooksPath",
      );
    });
  });

  // Rule C refuses a pushed file that the pushed tip's own .gitignore rules
  // match: only `git add -f` gets one into a commit. Origin's history is
  // seeded before the push that publishes it, which no scan reads.
  describe('rule C: ignored files', () => {
    /**
     * A commit of `files` (name to text) staged with `git add -f`: the way an
     * ignored file gets in, and also the only way to stage a change to a
     * tracked file under an ignored folder (a plain `git add` refuses it).
     */
    const commitForced = (repo, files, message = 'force-added') => {
      for (const [file, body] of Object.entries(files)) write(repo, file, body);
      git(
        repo,
        '--literal-pathspecs',
        'add',
        '-f',
        '--',
        ...Object.keys(files),
      );
      git(repo, 'commit', '-q', '-m', message);
      return git(repo, 'rev-parse', 'HEAD');
    };
    /** The rule `secret/`, as origin's history holds it. */
    const seedRule = (main) =>
      commitFile(main, '.gitignore', 'secret/\n', 'the rule');
    /** A file that was added before its rule existed, then the rule. */
    const seedFileThenRule = (main) => {
      commitFile(main, 'secret/a.txt', 'secret\n', 'the file');
      seedRule(main);
    };
    const refusedC = (result, repo) => ({
      status: result.status,
      blocked: result.stderr.includes('private-content: push blocked'),
      ruleC: result.stderr.includes('rule C: ignored by .gitignore'),
      sent: remoteHas(repo, 'refs/heads/topic'),
    });
    const REFUSED = { status: 1, blocked: true, ruleC: true, sent: false };

    it('refuses a force-added ignored file, names the file and the rule, and lets the push through once the file is taken out and the commit amended', () => {
      const { repo, published } = makePushRepo({ seed: seedRule });
      branch(repo, 'topic', published);
      const tip = commitForced(repo, {
        'secret/a.txt': 'secret\n',
        'src/ok.txt': 'ok\n',
      });

      const refusal = push(repo, ['origin', 'topic']);

      expect(refusedC(refusal, repo)).toEqual(REFUSED);
      expect(refusal.stderr).toContain(
        `${short(tip)} secret/a.txt  rule C: ignored by .gitignore (secret/)`,
      );
      expect(refusal.stderr).toContain('1 ignored file found');
      expect(refusal.stderr).toContain(
        'git rm --cached secret/a.txt, then git commit --amend --no-edit',
      );
      expect(refusal.stderr).not.toContain('private value');

      // The advice, followed: the file leaves the commit, the rest stays.
      git(repo, 'rm', '-q', '--cached', '--', 'secret/a.txt');
      git(repo, 'commit', '-q', '--amend', '--no-edit');
      const retry = push(repo, ['origin', 'topic']);

      expect(retry.status).toBe(0);
      expect(retry.stderr).toBe('');
      expect(remoteHas(repo, 'refs/heads/topic')).toBe(true);
    });

    it('refuses a rename into an ignored folder', () => {
      const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');
      const { repo, published } = makePushRepo({
        seed: (main) => {
          seedRule(main);
          commitFile(main, 'public/a.txt', body, 'a public file');
        },
      });
      branch(repo, 'topic', published);
      mkdirSync(path.join(repo, 'secret'));
      git(repo, 'mv', 'public/a.txt', 'secret/a.txt');
      git(repo, 'commit', '-q', '-m', 'rename it into the ignored folder');
      const tip = git(repo, 'rev-parse', 'HEAD');

      const result = push(repo, ['origin', 'topic']);

      expect(refusedC(result, repo)).toEqual(REFUSED);
      expect(result.stderr).toContain(`${short(tip)} secret/a.txt  rule C`);
    });

    it('refuses a file added and deleted in one push, naming the commit that adds it, and the advice of a reset gets the push through', () => {
      const { repo, published } = makePushRepo({ seed: seedRule });
      branch(repo, 'topic', published);
      const added = commitForced(repo, { 'secret/a.txt': 'secret\n' });
      git(repo, 'rm', '-q', '--', 'secret/a.txt');
      write(repo, 'src/ok.txt', 'ok\n');
      git(repo, '--literal-pathspecs', 'add', '--', 'src/ok.txt');
      git(repo, 'commit', '-q', '-m', 'deletes it');

      const refusal = push(repo, ['origin', 'topic']);

      expect(refusedC(refusal, repo)).toEqual(REFUSED);
      expect(refusal.stderr).toContain(`${short(added)} secret/a.txt  rule C`);
      expect(refusal.stderr).toContain(`git reset --soft ${published}`);

      // The advice, followed: the file is gone from the index already.
      git(repo, 'reset', '-q', '--soft', published);
      git(repo, 'commit', '-q', '-m', 'the change, without the file');
      const retry = push(repo, ['origin', 'topic']);

      expect(retry.status).toBe(0);
      expect(retry.stderr).toBe('');
    });

    it('refuses a merge that keeps an ignored file the other side deleted: the net change shows it', () => {
      const { repo, main, published } = makePushRepo({
        seed: seedFileThenRule,
      });
      branch(repo, 'topic', published);
      commitForced(repo, { 'secret/a.txt': 'changed\n' }, 'modify it');
      // Origin's main untracks the file: its own push adds nothing.
      git(main, 'rm', '-q', '--cached', '--', 'secret/a.txt');
      git(main, 'commit', '-q', '-m', 'untrack it');
      const untracked = push(main, ['origin', 'main']);
      expect(untracked.status).toBe(0);
      expect(untracked.stderr).toBe('');
      // The merge conflicts (modified here, deleted there); keep the file.
      expect(
        run(repo, 'git', ['merge', '--no-edit', 'origin/main']).status,
      ).toBe(1);
      git(repo, '--literal-pathspecs', 'add', '-f', '--', 'secret/a.txt');
      git(repo, 'commit', '-q', '--no-edit');
      const merge = git(repo, 'rev-parse', 'HEAD');

      const result = push(repo, ['origin', 'topic']);

      expect(refusedC(result, repo)).toEqual(REFUSED);
      expect(result.stderr).toContain(`${short(merge)} secret/a.txt  rule C`);
    });

    it('passes a ! rule under a file-pattern rule in the same push', () => {
      const { repo, published } = makePushRepo({
        seed: (main) => commitFile(main, '.gitignore', '*.parquet\n', 'rule'),
      });
      branch(repo, 'topic', published);
      write(repo, '.gitignore', '*.parquet\n!keep.parquet\n');
      write(repo, 'keep.parquet', 'x\n');
      git(
        repo,
        '--literal-pathspecs',
        'add',
        '--',
        '.gitignore',
        'keep.parquet',
      );
      git(repo, 'commit', '-q', '-m', 'opt the file in');

      const result = push(repo, ['origin', 'topic']);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(repo, 'refs/heads/topic')).toBe(true);
    });

    it('refuses a file under a folder rule that a ! rule in the same push names, and gives the folder advice', () => {
      const { repo, published } = makePushRepo({ seed: seedRule });
      branch(repo, 'topic', published);
      write(repo, '.gitignore', 'secret/\n!secret/keep.md\n');
      git(repo, '--literal-pathspecs', 'add', '--', '.gitignore');
      commitForced(repo, { 'secret/keep.md': 'keep\n' });

      const result = push(repo, ['origin', 'topic']);

      expect(refusedC(result, repo)).toEqual(REFUSED);
      expect(result.stderr).toContain('secret/keep.md  rule C');
      expect(result.stderr).toContain(
        'move the file out of the folder, or rewrite the rules so that no folder above it is excluded',
      );
      expect(result.stderr).not.toContain('add a ! rule');
    });

    it('passes a branch cut before the remote untracked an ignored file, pushed to a new branch name', () => {
      const { repo, main, published } = makePushRepo({
        seed: seedFileThenRule,
      });
      branch(repo, 'old', published);
      git(main, 'rm', '-q', '--cached', '--', 'secret/a.txt');
      git(main, 'commit', '-q', '-m', 'untrack it');
      expect(push(main, ['origin', 'main']).status).toBe(0);
      commitFile(repo, 'src/ok.txt', 'ok\n');

      const result = push(repo, ['origin', 'old:refs/heads/fresh']);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(repo, 'refs/heads/fresh')).toBe(true);
    });

    it('refuses an orphan branch that adds an ignored file, and passes one that does not', () => {
      const { repo } = makePushRepo();
      git(repo, 'switch', '-q', '--orphan', 'topic');
      commitForced(repo, {
        '.gitignore': 'secret/\n',
        'a.txt': 'a\n',
        'secret/a.txt': 'secret\n',
      });

      const refusal = push(repo, ['origin', 'topic']);

      expect(refusedC(refusal, repo)).toEqual(REFUSED);
      expect(refusal.stderr).toContain('secret/a.txt  rule C');
      // Only that file: the root commit adds the rule and a.txt too.
      expect(refusal.stderr).toContain('1 ignored file found');

      git(repo, 'rm', '-q', '--cached', '--', 'secret/a.txt');
      git(repo, 'commit', '-q', '--amend', '--no-edit');
      const retry = push(repo, ['origin', 'topic']);

      expect(retry.status).toBe(0);
      expect(retry.stderr).toBe('');
    });

    it('passes a modified ignored file', () => {
      const { repo, published } = makePushRepo({ seed: seedFileThenRule });
      branch(repo, 'topic', published);
      commitForced(repo, { 'secret/a.txt': 'changed\n' }, 'modify it');

      const result = push(repo, ['origin', 'topic']);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(repo, 'refs/heads/topic')).toBe(true);
    });

    // The tracked file leaves the index in one commit and comes back, with
    // `git add -f`, in the next: the commit that re-adds it names it, yet the
    // push changes nothing the remote does not already hold.
    it('passes a tracked ignored file deleted and added back in one push', () => {
      const { repo, published } = makePushRepo({ seed: seedFileThenRule });
      branch(repo, 'topic', published);
      git(repo, 'rm', '-q', '--cached', '--', 'secret/a.txt');
      git(repo, 'commit', '-q', '-m', 'untrack it');
      commitForced(repo, { 'secret/a.txt': 'secret\n' }, 'track it again');
      expect(git(repo, 'diff', '--name-only', published, 'HEAD')).toBe('');

      const result = push(repo, ['origin', 'topic']);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(repo, 'refs/heads/topic')).toBe(true);
    });

    it('passes a new branch name for a commit that the remote already has, whatever its tree holds', () => {
      const { repo, published } = makePushRepo({ seed: seedFileThenRule });

      const result = push(repo, ['origin', `${published}:refs/heads/alias`]);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(remoteHas(repo, 'refs/heads/alias')).toBe(true);
    });
  });
});

/** This repo's wrapper, as text. */
const readWrapper = () =>
  readFileSync(path.join(ROOT, '.githooks', WRAPPER), 'utf8');

/**
 * The scan files the push scan reads from origin/main: the wrapper's one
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
