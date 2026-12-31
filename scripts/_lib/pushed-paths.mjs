/**
 * What a local push would change in the remote's main: the shared half of the
 * pre-push guards. Each guard (the nightly one,
 * scripts/_lib/nightly-push-window.mjs, the uw-stream one,
 * scripts/_lib/uw-stream-push-window.mjs, and the full-gate one,
 * scripts/_lib/full-gate-push.mjs) decides for itself which paths it guards and
 * when a push may go. They share this code so the git work (parsing git's
 * pre-push lines, picking the right diff for a range or a new branch, telling
 * an unfetched remote from a git failure) is done, and tested, once. The two
 * window guards take `pushedPaths`, which lists every path a pushed commit
 * touched; the full-gate guard takes `pushesToMain` and `diffPaths`, which it
 * uses to compare trees.
 *
 * Only a push to main is read: Railway deploys from main, and main is the
 * branch a full gate guards, so no other ref matters. For Railway that rests on
 * its source branch being main; if a service is pointed at another branch,
 * DEPLOY_REF must follow.
 *
 * Git runs with the env it is given, in the repository the hook is run for.
 * Nothing here reads the environment itself.
 */
import { git, hasCommit } from './git-run.mjs';

/** The one ref whose push Railway builds. */
const DEPLOY_REF = 'refs/heads/main';

/** What a main the remote lacks is compared with. */
const NEW_BRANCH_BASE = 'origin/main';

/**
 * Added to a guard's refusal when `pushedPaths` says a pushed commit is a
 * merge: rebasing leaves only the branch's own commits, which drops what a
 * merge of main brought in. Here, beside `hasMerge`, so both window guards say
 * it the same way.
 */
export const REBASE_ADVICE =
  'If these paths came in through a merge of main, rebase onto origin/main instead of merging, and push again.';

/** A git object id: SHA-1 or SHA-256. */
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/**
 * One line of git's pre-push stdin,
 * `<local ref> <local oid> <remote ref> <remote oid>`.
 *
 * @param {string} line
 * @returns {{ localOid: string, remoteRef: string, remoteOid: string }}
 */
function parsePushLine(line) {
  const fields = line.trim().split(/\s+/);
  const [, localOid, remoteRef, remoteOid] = fields;
  // The ids go into a git command line: only a real object id may.
  if (
    fields.length !== 4 ||
    !OBJECT_ID.test(localOid) ||
    !OBJECT_ID.test(remoteOid)
  ) {
    throw new Error(`unexpected pre-push line: ${line}`);
  }
  return { localOid, remoteRef, remoteOid };
}

const isZeroOid = (oid) => /^0+$/.test(oid);

/**
 * The remote's main is a commit this clone does not have: someone else pushed
 * to it and this clone has not fetched since. The diff cannot be made, and
 * the fix is `git fetch`, not the override.
 */
export class UnfetchedRemoteError extends Error {
  /** @param {string} oid */
  constructor(oid) {
    super(`the remote's main is at ${oid}, a commit this clone does not have`);
    this.name = 'UnfetchedRemoteError';
  }
}

/** The paths in git's `-z` output, in order; the empty entries are dropped. */
function splitPaths(out) {
  return out.split('\0').filter((file) => file !== '');
}

/**
 * Starts every git call that reads the pushed commits. `git push` sends the
 * objects as they are (pack-objects ignores `refs/replace/*`), so a replace
 * ref in the pushing repo must not change what the guard reads. A global
 * option, so it goes before the subcommand, as in `hasCommit`.
 */
export const AS_PUSHED = '--no-replace-objects';

/**
 * The paths that differ as `git diff` compares `revs`: one range (`a..b` or
 * `a...b`), or two commits or trees. `--no-renames` lists both names of a
 * rename: git's default shows only the new one, which would hide the
 * removal of an image file that moved somewhere else. `-z` keeps odd file
 * names unquoted.
 *
 * @param {string[]} revs
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function diffPaths(revs, env) {
  return splitPaths(
    git(
      [AS_PUSHED, 'diff', '--name-only', '--no-renames', '-z', ...revs, '--'],
      env,
    ),
  );
}

/**
 * Paths each commit of `range` changes, against its first parent, with one
 * entry per commit and path (a path two commits touch comes twice). For a
 * merge that is everything the merged-in side brought: the tree diff of the
 * range shows none of it when the remote already has that side. The flags
 * are `diffPaths`'s, and no `--first-parent` walk: every commit in the
 * range is read, only a merge's diff is taken against its first parent.
 * `--no-show-signature` keeps a `log.showSignature` setting from writing a
 * signature check into the output, ahead of the commit's first path. `--root`
 * keeps `log.showRoot=false` from dropping a root commit's paths: an orphan
 * history pushed over main has one, and `git push` sends it all the same.
 * `<commit>^!` as the range is that one commit.
 *
 * @param {string} range
 * @param {NodeJS.ProcessEnv} env
 */
export function commitPaths(range, env) {
  return splitPaths(
    git(
      [
        AS_PUSHED,
        'log',
        '--no-show-signature',
        '--root',
        '--format=',
        '--name-only',
        '--no-renames',
        '-z',
        '--diff-merges=first-parent',
        range,
      ],
      env,
    ),
  );
}

/**
 * Whether some commit of `range` has more than one parent.
 *
 * @param {string} range
 * @param {NodeJS.ProcessEnv} env
 */
function hasMergeCommit(range, env) {
  const merge = git(
    [AS_PUSHED, 'rev-list', '--min-parents=2', '--max-count=1', range],
    env,
  );
  return merge.trim() !== '';
}

/**
 * The lines of the push that change the remote's main. Only the lines whose
 * remote ref is DEPLOY_REF count (a line is still read and checked for form,
 * whatever its ref), and a deletion is left out. `remote` is the remote's oid,
 * or `origin/main` when the remote has no main (`newMain`).
 *
 * Throws UnfetchedRemoteError when the remote's main is a commit this clone
 * does not have.
 *
 * @param {string} pushText
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ localOid: string, remote: string, newMain: boolean }[]}
 */
export function pushesToMain(pushText, env) {
  const pushes = [];
  for (const line of pushText.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const { localOid, remoteRef, remoteOid } = parsePushLine(line);
    if (remoteRef !== DEPLOY_REF || isZeroOid(localOid)) continue;
    const newMain = isZeroOid(remoteOid);
    if (!newMain && !hasCommit(remoteOid, env)) {
      throw new UnfetchedRemoteError(remoteOid);
    }
    const remote = newMain ? NEW_BRANCH_BASE : remoteOid;
    pushes.push({ localOid, remote, newMain });
  }
  return pushes;
}

/**
 * Every path the push would change in the remote's main, and whether it
 * carries a merge. The lines are `pushesToMain`'s. The paths are the union,
 * each once across every line of the push and in first-seen order, of two
 * lists per line:
 *
 * - the tree diff. Main exists on the remote: `<remote>..<local>`, which a
 *   force push that drops a remote commit shows (the dropped commit is not in
 *   the commit list below) and so does a merge that takes the branch's side.
 *   The remote has no main: `origin/main...<local>`, the changes since the
 *   local history left origin/main. Three dots, not two: with two, whatever
 *   main gained since the fork would count as this push's.
 * - what each pushed commit changes against its first parent, over the commits
 *   `<remote>..<local>`, or `origin/main..<local>` when the remote has no
 *   main. It adds what the tree diff hides: a merge of main into a branch,
 *   whose diff against its first parent (the branch) holds everything main
 *   brought in (the 2026-11-22 push of 7dd131e4d redeployed nightly through
 *   one), and an edit and its revert in one push.
 *
 * `hasMerge` is true when a pushed commit has more than one parent, so a
 * guard can say how to drop the paths a merge brought in (rebase onto
 * origin/main instead).
 *
 * Throws UnfetchedRemoteError when the remote's main is a commit this clone
 * does not have. A deletion adds nothing.
 *
 * @param {string} pushText
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ paths: string[], hasMerge: boolean }}
 */
export function pushedPaths(pushText, env) {
  const paths = new Set();
  let hasMerge = false;
  for (const { localOid, remote, newMain } of pushesToMain(pushText, env)) {
    const commits = `${remote}..${localOid}`;
    const treeRange = newMain ? `${remote}...${localOid}` : commits;
    for (const file of diffPaths([treeRange], env)) paths.add(file);
    for (const file of commitPaths(commits, env)) paths.add(file);
    hasMerge = hasMerge || hasMergeCommit(commits, env);
  }
  return { paths: [...paths], hasMerge };
}
