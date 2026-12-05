/**
 * The changed paths the gate plans from: every file that differs from the
 * merge-base of HEAD with origin/main, and every file the pre-commit hook
 * would see as changed against HEAD. Git runs here and not in gate-plan.mjs,
 * so that module stays pure. Spec:
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 1.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only (git-run.mjs),
 * never node_modules: .githooks/pre-commit runs in worktrees with no
 * node_modules.
 *
 * Runs git in the current directory, and gives the same paths from any
 * directory of the work tree, each relative to its top. The diffs list from
 * the top unless the user's `diff.relative` says otherwise, so they take
 * `--no-relative`; `ls-files` lists only below the directory it runs in, and
 * relative to it, so it is given `--full-name` and the `:/` pathspec.
 */
import { GitError, git } from './git-run.mjs';

/** Ascending string order: the one ordering gate-plan.mjs's lists use. */
function byText(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The paths one git listing prints. `-z` is what keeps a path exactly as the
 * file system has it: without it git quotes and escapes a name with a
 * non-ASCII letter, a tab or a quote. Each path ends in a NUL, so the last
 * entry of the split is empty.
 *
 * @param {string[]} args A git command whose output is NUL-terminated paths.
 * @returns {string[]}
 */
function listPaths(args) {
  return git(args, process.env)
    .split('\0')
    .filter((entry) => entry !== '');
}

/**
 * The files changed since `base` and since HEAD, as the sorted union of:
 *   1. the work tree against the merge-base of HEAD and `base`, which covers
 *      every unpushed commit as well as staged and unstaged edits;
 *   2. the work tree against HEAD, and the index against HEAD, which the
 *      pre-commit hook reads. A file put back to its `base` content after an
 *      unpushed commit changed it drops out of (1) and stays in these two;
 *   3. the untracked files that git does not ignore.
 * A deletion is listed by its path and a rename by both its paths
 * (`--no-renames`), so a caller classifies each path on its own.
 *
 * `null` when there is no `base` ref or any git call fails (no repository,
 * git not found, an unreadable index, a shallow clone with no merge-base):
 * the caller plans a full run, never an empty one. Anything that is not a
 * GitError is a bug here and is thrown.
 *
 * @param {{ base?: string }} [options] `base` is the ref to measure from.
 * @returns {{ paths: string[], mergeBase: string } | null}
 */
export function changedPaths({ base = 'origin/main' } = {}) {
  try {
    const mergeBase = git(['merge-base', 'HEAD', base], process.env).trim();
    // `--no-relative` because a user's `diff.relative` would make each diff
    // list paths relative to the directory it runs in, and only those below it.
    const diff = ['diff', '--name-only', '--no-renames', '--no-relative', '-z'];
    const paths = new Set([
      ...listPaths([...diff, mergeBase, '--']),
      ...listPaths([...diff, 'HEAD', '--']),
      ...listPaths([...diff, '--cached']),
      ...listPaths([
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--full-name',
        '--',
        ':/',
      ]),
    ]);
    return { paths: [...paths].sort(byText), mergeBase };
  } catch (err) {
    if (err instanceof GitError) return null;
    throw err;
  }
}
