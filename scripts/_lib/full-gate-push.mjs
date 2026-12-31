/**
 * The full-gate push guard, run from .githooks/pre-push through
 * scripts/pre-push.mjs: it refuses a push to main that changes a gate file (a
 * `global` path or one in no area, needsFullGate) unless one recorded full
 * gate ran on every such file as it is pushed. The record is
 * full-gate-record.mjs's, in the git common dir, so a gate that ran in any
 * worktree of the clone counts. It has no override: the way through is
 * `npm run review -- --full`, then the push again.
 *
 * For each line of the push that changes main:
 *
 * 1. Which gate files it changes: the tree diff between the remote's main (the
 *    fork from origin/main when the remote has none) and the pushed commit.
 *    Not what each commit touched: a merge that leaves a file as the remote has
 *    it changes nothing. A file that only clean reverts of commits on main
 *    changed needs no gate, so that undoing a shipped change never waits, in a
 *    push that is a straight line on top of the remote's main.
 * 2. Whether one record covers them: each of those paths, and each path the
 *    record lists (what the gate ran with), holds in the pushed tree what it
 *    holds in the record's. Trees and not commit ids, so a rebase or a
 *    cherry-pick keeps the cover. One record has to cover them all: two halves
 *    were never run together.
 *
 * The git calls run with the env given, in the repository the hook is run for,
 * and read the objects as they are pushed (AS_PUSHED). A git failure, or a
 * record that can't be read, throws, which pre-push.mjs turns into a refusal.
 *
 * A branch gate asks the same comparison (fullGateCovers) before it tells its
 * session to run a full gate, so that it and this guard agree.
 *
 * Spec: docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md,
 * 2.3 and Phase 3.
 */
import { readFullSeals } from './full-gate-record.mjs';
import { needsFullGate } from './gate-plan.mjs';
import { GitError, git, hasCommit, runGit } from './git-run.mjs';
import {
  AS_PUSHED,
  UnfetchedRemoteError,
  commitPaths,
  diffPaths,
  pushesToMain,
} from './pushed-paths.mjs';

/**
 * The line `git revert` writes into its commit's message. A revert of a merge
 * writes it too, with `, reversing changes made to …` after the id.
 */
const REVERT_LINE = /^This reverts commit ([0-9a-f]{40})\b/gm;

/** The refusal's first line, and what it adds when it lists files of the push. */
const REFUSED = 'full-gate-push: push to main refused.';
const UNTESTED =
  " These files still need a full gate, run on all of the push's gate and config files together:";
const ALSO_RAN =
  "The closest full gate also ran with these, which the push doesn't have that way. Before the next one, commit them, take them out, or, if they came from main, rebase onto origin/main:";
const WAY_OUT =
  'Run `npm run review -- --full` in a checkout of the pushed commit, then push again. A clean `git revert` of a commit on main needs no gate, unless the push has a merge commit or drops a commit of main: then rebase onto origin/main first.';

/**
 * A git call for which exit 1 is an answer too: its status and stdout. Any
 * other exit is a failure and throws, so it is never read as a "no".
 *
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
function answerOf(args, env) {
  const { status, stdout, stderr } = runGit(args, env);
  if (status !== 0 && status !== 1) {
    throw new GitError(args, stderr.trim() || `exit code ${status}`);
  }
  return { status, stdout };
}

/**
 * Whether `ancestor` is `commit` or behind it.
 *
 * @param {string} ancestor
 * @param {string} commit
 * @param {NodeJS.ProcessEnv} env
 */
function isAncestor(ancestor, commit, env) {
  const args = [AS_PUSHED, 'merge-base', '--is-ancestor', ancestor, commit];
  return answerOf(args, env).status === 0;
}

/**
 * The commits of `range`, each with its parents and the ids its message says it
 * reverts.
 *
 * @param {string} range
 * @param {NodeJS.ProcessEnv} env
 */
function commitsOf(range, env) {
  const fields = git(
    [
      AS_PUSHED,
      'log',
      '-z',
      '--no-show-signature',
      '--format=%H%x00%P%x00%B',
      range,
      '--',
    ],
    env,
  ).split('\0');
  const commits = [];
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const [hash, parents, message] = fields.slice(at, at + 3);
    commits.push({
      hash,
      parents: parents.split(' ').filter(Boolean),
      reverted: Array.from(message.matchAll(REVERT_LINE), (match) => match[1]),
    });
  }
  return commits;
}

/**
 * Whether undoing `target` needs no gate: this clone holds it, it has one
 * parent, it is not itself a revert (undoing one brings a change back), and the
 * remote's main has it, so a gate or CI has seen what it undid.
 *
 * @param {string} target
 * @param {string} remote
 * @param {NodeJS.ProcessEnv} env
 */
function isRevertable(target, remote, env) {
  if (!hasCommit(target, env)) return false;
  const [commit] = commitsOf(`${target}^!`, env);
  if (commit.parents.length !== 1 || commit.reverted.length > 0) return false;
  return isAncestor(target, remote, env);
}

/**
 * The paths `commit` does not leave as a clean revert would, or null when it is
 * not a revert that could be one. git redoes the revert here: a merge of the
 * reverted commit's parent into `commit`'s parent, with the reverted commit as
 * the base. Unclean is a path that conflicts in that merge, or that `commit`
 * holds differently from its result.
 *
 * @param {ReturnType<typeof commitsOf>[number]} commit One with one parent.
 * @param {string} remote
 * @param {NodeJS.ProcessEnv} env
 * @returns {Set<string> | null}
 */
function uncleanPaths({ hash, reverted }, remote, env) {
  if (reverted.length !== 1) return null;
  const [target] = reverted;
  if (!isRevertable(target, remote, env)) return null;
  // With -z and --name-only: the result's tree id, then the conflicted paths.
  const { stdout } = answerOf(
    [
      AS_PUSHED,
      'merge-tree',
      '--write-tree',
      '-z',
      '--name-only',
      '--no-messages',
      `--merge-base=${target}`,
      `${hash}^`,
      `${target}^`,
    ],
    env,
  );
  const [tree, ...conflicted] = stdout.split('\0').filter(Boolean);
  return new Set([...conflicted, ...diffPaths([tree, hash], env)]);
}

/**
 * Those of `needed` that only clean reverts changed. There is no such path
 * unless the push is a straight line on top of the remote's main: the remote's
 * main is behind the pushed commit, and no pushed commit is a merge. There
 * every change to a path is one commit's, against its one parent, so checking
 * each commit that changes it checks all of the change: each has to undo a
 * commit of the remote's main there as git would. Off that line a change can
 * be in no commit of its own, such as a merge keeping one side, or a force
 * push dropping a commit of the remote's main.
 *
 * @param {string[]} needed
 * @param {{ localOid: string, remote: string }} push
 * @param {NodeJS.ProcessEnv} env
 * @returns {Set<string>}
 */
function revertedPaths(needed, { localOid, remote }, env) {
  const commits = commitsOf(`${remote}..${localOid}`, env);
  if (commits.every((commit) => commit.reverted.length === 0)) return new Set();
  if (commits.some((commit) => commit.parents.length > 1)) return new Set();
  if (!isAncestor(remote, localOid, env)) return new Set();
  const wanted = new Set(needed);
  const undone = new Set();
  const edited = new Set();
  for (const commit of commits) {
    const changed = commitPaths(`${commit.hash}^!`, env).filter((file) =>
      wanted.has(file),
    );
    if (changed.length === 0) continue;
    const unclean = uncleanPaths(commit, remote, env);
    for (const file of changed) {
      (unclean === null || unclean.has(file) ? edited : undone).add(file);
    }
  }
  return new Set([...undone].filter((file) => !edited.has(file)));
}

/**
 * The record's lines that can still be compared, newest first. A tree git has
 * pruned (nothing reached it for two weeks) is as good as no line.
 *
 * @param {NodeJS.ProcessEnv} env
 */
function usableRecords(env) {
  const commonDir = git(
    [AS_PUSHED, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    env,
  ).trim();
  const records = readFullSeals(commonDir).reverse();
  if (records.length === 0) return records;
  // One line of answer for each id asked, in order: `<id> <type> <size>`, or
  // `<id> missing`.
  const answers = git([AS_PUSHED, 'cat-file', '--batch-check'], env, {
    input: records.map(({ tree }) => `${tree}\n`).join(''),
  }).split('\n');
  return records.filter((_, at) => answers[at]?.split(' ')[1] === 'tree');
}

/**
 * What the closest record missed: the fewest paths of any, the newer record's
 * on a tie, none when a record covers the push; null when there is no record.
 * A record misses a path of `needed`, or of its own list, that differs between
 * its tree and `treeish`.
 *
 * @param {string[]} needed
 * @param {string} treeish The commit a push sends, or a tree.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[] | null}
 */
function closestMiss(needed, treeish, env) {
  let closest = null;
  for (const { tree, paths } of usableRecords(env)) {
    const differs = new Set(diffPaths([tree, treeish], env));
    const missed = [...new Set([...needed, ...paths])].filter((file) =>
      differs.has(file),
    );
    if (closest === null || missed.length < closest.length) closest = missed;
    if (closest.length === 0) break;
  }
  return closest;
}

/**
 * Whether one recorded full gate covers `files` as `treeish` holds them: the
 * guard's own comparison, for a branch gate to ask before it tells a session to
 * run a full gate (scripts/review-gate.mjs). Throws where `closestMiss` does: a
 * git failure, or a record that can't be read.
 *
 * @param {string[]} files The paths that need a full gate.
 * @param {string} treeish A commit or a tree.
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function fullGateCovers(files, treeish, env) {
  return closestMiss(files, treeish, env)?.length === 0;
}

const listed = (paths) => paths.map((file) => `  ${file}`);

/**
 * The refusal. It splits what the closest record missed in two: the gate files
 * of this push, and what that gate ran with that the push lacks.
 *
 * @param {string[]} needed The gate files the push changes, reverts aside.
 * @param {string[] | null} missed closestMiss's answer.
 */
function refusal(needed, missed) {
  const untested =
    missed === null ? needed : needed.filter((file) => missed.includes(file));
  const alsoRan = (missed ?? []).filter((file) => !needed.includes(file));
  return [
    untested.length > 0 ? `${REFUSED}${UNTESTED}` : REFUSED,
    ...listed(untested),
    ...(alsoRan.length > 0 ? [ALSO_RAN, ...listed(alsoRan)] : []),
    WAY_OUT,
  ].join('\n');
}

/**
 * The refusal of one push to main, or null when it may go.
 *
 * @param {{ localOid: string, remote: string, newMain: boolean }} push
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null}
 */
function refusalFor(push, env) {
  const { localOid, remote, newMain } = push;
  const from = newMain
    ? git([AS_PUSHED, 'merge-base', remote, localOid], env).trim()
    : remote;
  const changed = diffPaths([from, localOid], env).filter(needsFullGate);
  if (changed.length === 0) return null;
  const reverted = revertedPaths(changed, push, env);
  const needed = changed.filter((file) => !reverted.has(file));
  if (needed.length === 0) return null;
  const missed = closestMiss(needed, localOid, env);
  return missed?.length === 0 ? null : refusal(needed, missed);
}

/**
 * The guard's decision over one push: 0 lets it go, 1 refuses it, with the
 * reason on stderr. Throws when it cannot tell.
 *
 * @param {object} input
 * @param {string} input.pushText git's pre-push lines.
 * @param {NodeJS.ProcessEnv} input.env What git runs with.
 * @returns {0 | 1}
 */
export function main({ pushText, env }) {
  try {
    for (const push of pushesToMain(pushText, env)) {
      const message = refusalFor(push, env);
      if (message !== null) {
        console.error(message);
        return 1;
      }
    }
    return 0;
  } catch (err) {
    if (!(err instanceof UnfetchedRemoteError)) throw err;
    console.error(
      [
        `${REFUSED} origin has commits this clone has not fetched; run \`git fetch origin\`, rebase, and push again.`,
        `(${err.message}, so the push cannot be checked.)`,
      ].join('\n'),
    );
    return 1;
  }
}
