// @vitest-environment node
// What may go to GitHub as a snapshot, over scratch repos with real git. Each
// refusal is one the spec lists
// (docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The
// command", step 3). Nothing here can reach GitHub: the module only asks git.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkedSnapshot, commitSnapshot } from './full-gate-snapshot.mjs';
import {
  SCAN_COMMAND,
  idOf,
  sendableRepo,
  setScan,
  setupGithubGate,
  setupLine,
} from './full-gate-github.fixtures.mjs';
import { GitError, git as moduleGit, runGit } from './git-run.mjs';
import { git, run, write } from './review-gate.fixtures.mjs';
import { setupScratchGit } from './scratch-git.fixtures.mjs';

// The real runner, which a test can make fail or answer as an older git does.
vi.mock('./git-run.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    git: vi.fn(actual.git),
    runGit: vi.fn(actual.runGit),
  };
});

setupScratchGit();
setupGithubGate();

let repo = '';
beforeEach(() => {
  repo = sendableRepo();
  process.chdir(repo);
});
afterEach(() => {
  // Back to the wrapped real functions.
  vi.mocked(moduleGit).mockReset();
  vi.mocked(runGit).mockReset();
});

/** The text of `file` in `tree`. */
const inTree = (tree, file) => git(repo, 'show', `${tree}:${file}`);

/** The message of the refusal, without the words they all start with. */
function refusal() {
  try {
    checkedSnapshot();
  } catch (err) {
    expect(err.message).toMatch(/^not sent to GitHub: /);
    return err.message.replace('not sent to GitHub: ', '');
  }
  throw new Error('the snapshot was not refused');
}

describe('checkedSnapshot', () => {
  it('gives the working tree, the merge-base and what differs between them', () => {
    write(repo, 'new.txt', 'staged\n');
    git(repo, 'add', '--', 'new.txt');
    write(repo, 'ignored.txt', 'ignored\n');

    const { tree, mergeBase, paths } = checkedSnapshot();

    expect(git(repo, 'cat-file', '-t', tree)).toBe('tree');
    expect(inTree(tree, 'a.txt')).toBe('edited, not staged');
    expect(inTree(tree, 'b.txt')).toBe('committed on the branch');
    expect(inTree(tree, 'new.txt')).toBe('staged');
    expect(git(repo, 'ls-tree', '--name-only', tree)).not.toContain('ignored');
    expect(mergeBase).toBe(idOf(repo, 'origin/main'));
    expect(paths).toEqual(['a.txt', 'b.txt', 'new.txt']);
  });

  it('refuses on main, under any spelling', () => {
    git(repo, 'switch', '-q', 'main');
    expect(refusal()).toMatch(/^HEAD is on main\. Run it on a branch/);
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/Main');
    expect(refusal()).toMatch(/^HEAD is on main\./);
  });

  it('refuses on a detached HEAD, a stopped rebase of a branch included', () => {
    git(repo, 'switch', '-q', '--detach');
    expect(refusal()).toMatch(/^HEAD is detached\. Run it on a branch/);
    git(repo, 'switch', '-q', 'work');
    git(repo, 'checkout', '-q', '--', 'a.txt');

    const stopped = run(repo, 'git', ['rebase', '--exec', 'exit 1', 'HEAD~1']);

    expect(stopped.status).not.toBe(0);
    expect(refusal()).toMatch(/^HEAD is detached\./);
  });

  it('refuses files that are not in the index, and lists them', () => {
    write(repo, "notes/café 'x'.md", 'untracked\n');
    write(repo, 'z.txt', 'untracked\n');
    write(repo, 'staged.txt', 'staged\n');
    git(repo, 'add', '--', 'staged.txt');

    expect(refusal().split('\n')).toEqual([
      'these files are not in the index, and would be public:',
      "  notes/café 'x'.md",
      '  z.txt',
      'Stage the ones that belong to the change, and move or ignore the rest.',
    ]);
  });

  it('refuses a file whose deletion is staged and that was made again', () => {
    git(repo, 'rm', '-q', '-f', '--', 'a.txt');
    write(repo, 'a.txt', 'made again\n');
    expect(refusal()).toContain('\n  a.txt\n');
  });

  it('shows 20 of many such files, and their number', () => {
    for (let n = 10; n < 35; n += 1) write(repo, `u${n}.txt`, 'x\n');
    const lines = refusal().split('\n');
    expect(lines.slice(1, 21)).toEqual(
      Array.from({ length: 20 }, (_, at) => `  u${at + 10}.txt`),
    );
    expect(lines[21]).toBe('  and 5 more');
  });

  it('refuses a change that stays on this machine, with the reason', () => {
    write(repo, 'scripts/review-gate.mjs', '// gate\n');
    write(repo, 'api/auth/callback.ts', '// login\n');
    git(repo, 'add', '--all');
    expect(refusal().split('\n')).toEqual([
      'these changes stay on this machine:',
      '  api/auth/callback.ts (it checks a login, token or secret, or keeps one out of logs)',
      "  scripts/review-gate.mjs (part of the gate's own machinery)",
      'Run `npm run review -- --full` here instead.',
    ]);
  });

  it('refuses a snapshot without the workflow, and says to rebase', () => {
    git(repo, 'rm', '-q', '--', '.github/workflows/full-gate.yml');
    git(repo, 'commit', '-q', '-m', 'an older main');
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(refusal()).toBe(
      'the snapshot has no .github/workflows/full-gate.yml: rebase onto origin/main',
    );
  });

  describe('when the push scan is not set up', () => {
    const POINTER = '; see "Push scan setup" in scripts/README.md';
    const notSetUp = (why) =>
      `the push scan is not set up in this clone: ${why}${POINTER}`;
    const NOT_REGISTERED = notSetUp('it is not registered');

    it('refuses a clone where it is not registered, or is turned off', () => {
      setScan(repo, 'enabled', 'false');
      expect(refusal()).toBe(NOT_REGISTERED);
      setScan(repo, 'enabled', 'true');
      setScan(repo, 'event', undefined);
      expect(refusal()).toBe(NOT_REGISTERED);
    });

    it('refuses where only a hook with a longer name is registered', () => {
      git(repo, 'config', 'hook.my-private-content-push.event', 'pre-push');
      git(repo, 'config', 'hook.my-private-content-push.command', 'true');
      setScan(repo, 'event', undefined);
      expect(refusal()).toBe(NOT_REGISTERED);
    });

    it('refuses on a git that has no `git hook list`', () => {
      const real = vi.mocked(runGit).getMockImplementation();
      vi.mocked(runGit).mockImplementation((args, ...rest) =>
        args[0] === 'hook'
          ? { status: 129, stdout: '', stderr: 'usage: git hook run' }
          : real(args, ...rest),
      );
      expect(refusal()).toBe(NOT_REGISTERED);
    });

    it('refuses where its command is not the one on origin/main', () => {
      setScan(repo, 'command', 'true');
      expect(refusal()).toBe(
        notSetUp('its command differs from the one on origin/main'),
      );
    });

    it('refuses where origin/main has no setup line to compare with, whatever the branch has', () => {
      write(repo, 'scripts/README.md', 'nothing here\n');
      git(repo, 'commit', '-q', '-a', '-m', 'no setup line');
      git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      write(repo, 'scripts/README.md', setupLine(SCAN_COMMAND));
      git(repo, 'commit', '-q', '-a', '-m', 'a setup line');
      expect(refusal()).toBe(
        notSetUp('origin/main has no setup line to check its command by'),
      );
    });

    it("refuses where the clone's own config does not turn it on, though the global one does", () => {
      const NOT_ON = notSetUp(
        "the clone's own config does not say it is enabled",
      );
      const enabled = 'hook.private-content-push.enabled';
      setScan(repo, 'enabled', undefined);
      expect(refusal()).toBe(NOT_ON);
      // The file's scratch global config, which its other tests share.
      git(repo, 'config', '--global', enabled, 'true');
      try {
        expect(refusal()).toBe(NOT_ON);
      } finally {
        git(repo, 'config', '--global', '--unset', enabled);
      }
    });
  });

  describe('when git cannot answer', () => {
    it('refuses without an origin/main to measure from', () => {
      git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
      expect(refusal()).toBe('git could not list the changed files');
    });

    it.each(['ls-tree', 'ls-files', 'symbolic-ref', 'diff-tree'])(
      'refuses when `git %s` fails',
      (command) => {
        const real = vi.mocked(moduleGit).getMockImplementation();
        vi.mocked(moduleGit).mockImplementation((args, ...rest) => {
          // `ls-files --others` is changedPaths', which gives null for it.
          if (args.includes(command) && !args.includes('--others')) {
            throw new GitError(args, 'made to fail');
          }
          return real(args, ...rest);
        });
        expect(refusal()).toMatch(/^git could not answer: git .*made to fail$/);
      },
    );
  });
});

describe('commitSnapshot', () => {
  it('puts the tree in one commit on the merge-base, under a fixed message and no ref', () => {
    const refs = git(repo, 'for-each-ref');
    const snapshot = checkedSnapshot();

    const commit = commitSnapshot(snapshot);

    expect(idOf(repo, `${commit}^{tree}`)).toBe(snapshot.tree);
    expect(git(repo, 'log', '-1', '--format=%P|%B', commit)).toBe(
      `${idOf(repo, 'origin/main')}|Gate snapshot`,
    );
    expect(git(repo, 'for-each-ref')).toBe(refs);
  });
});
