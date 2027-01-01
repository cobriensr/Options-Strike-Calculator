/**
 * The record of full gates, which a push can be checked against: one JSON line
 * for each full gate that sealed, in `gate-full-seals.jsonl` in the git common
 * dir, so a push from the main folder sees a gate that ran in a worktree. The
 * `seal` command of scripts/review-gate.mjs writes a local gate's line, after
 * the marker (recordFullGate). A gate that ran on GitHub has its own writer,
 * recordGithubGate, and can write while a local gate holds the gate lock, so a
 * line is appended and no writer takes a lock. Lines added at once are all
 * kept, unless two writers find the file full: the rotation can then lose the
 * older lines, which is accepted, since it costs only full gates run again
 * (appendJsonLine).
 *
 * A line says that the gate's whole chain ran on the `global` and `unknown`
 * files of its tree. `seal` takes that tree at the end of the chain, so an
 * edit made while the chain ran is in it without all the checks having seen
 * it. So a local gate goes on the record only when each such path holds, at the
 * end, what it held when the chain started, or what Prettier makes of that (the
 * chain runs `prettier --write`). The two ends are all it compares: an edit
 * that was undone before the seal does not show. A gate on GitHub ran on a
 * snapshot, which cannot change, so it has no such check.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only, at load
 * time, so a push hook can read the record in a worktree with no node_modules.
 * `prettier` is loaded with import(), inside a gate, when a code file changed
 * while it ran. Specs:
 * docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md, 2.3,
 * and 2026-12-31-github-full-gates-design.md, "The record's second writer".
 */
import path from 'node:path';
import { changedPaths } from './gate-changes.mjs';
import { needsFullGate } from './gate-plan.mjs';
import { git, runGit } from './git-run.mjs';
import { EXTENSIONS, prettierText } from './prettier-text.mjs';
import {
  OBJECT_ID,
  appendJsonLine,
  isRecord,
  isStringList,
  jsonLinesIn,
  pathsBetween,
} from './review-gate.mjs';

/** The record's file name inside the git common dir. */
export const FULL_SEALS_FILE = 'gate-full-seals.jsonl';

/** The one older file kept: what the record becomes when it is full. */
const OLD_FULL_SEALS_FILE = 'gate-full-seals.1.jsonl';

/** The most full gates a reader gets: the newest ones. */
export const MAX_FULL_SEALS = 100;

/**
 * @typedef {object} FullSeal One full gate on the record.
 * @property {1} v
 * @property {string} tree The tree it sealed.
 * @property {string} sealedAt When it went on the record (ISO).
 * @property {string} worktree
 * @property {string[]} paths The `global` and `unknown` paths that differed
 *   from origin/main.
 * @property {number} [githubRun] The id of the run, for a gate that ran on
 *   GitHub.
 */

/**
 * @param {unknown} value
 * @returns {value is FullSeal}
 */
function isFullSeal(value) {
  return (
    isRecord(value) &&
    value.v === 1 &&
    typeof value.tree === 'string' &&
    OBJECT_ID.test(value.tree) &&
    typeof value.sealedAt === 'string' &&
    typeof value.worktree === 'string' &&
    isStringList(value.paths)
  );
}

/**
 * The last MAX_FULL_SEALS full gates on the record, oldest first: the older
 * file's, then the current one's; none when there is no file. A line that is
 * not one (a torn write) is skipped before the count, so it takes no place:
 * that can only cost a gate. Throws when a file is there and can't be read.
 *
 * The current file is read first. A rotation between the two reads then gives
 * lines twice, and each is given once; read the other way round, it would hide
 * almost every line, and a push at that moment would be refused.
 *
 * @param {string} commonDir `git rev-parse --git-common-dir`'s folder.
 * @returns {FullSeal[]}
 */
export function readFullSeals(commonDir) {
  const current = jsonLinesIn(path.join(commonDir, FULL_SEALS_FILE));
  const older = jsonLinesIn(path.join(commonDir, OLD_FULL_SEALS_FILE));
  const seals = [...older, ...current].filter(isFullSeal);
  // A Map keeps a repeated line where it came first.
  const once = new Map(seals.map((seal) => [JSON.stringify(seal), seal]));
  return [...once.values()].slice(-MAX_FULL_SEALS);
}

/**
 * Put `entry` on the record: one line appended, and the file rotated, as the
 * gate-runs ledger's is (appendJsonLine). A worktree on older code rewrites the
 * file whole, which can lose a line added at that moment: that costs one more
 * full gate. Throws when the file fails.
 *
 * @param {string} commonDir `git rev-parse --git-common-dir`'s folder.
 * @param {FullSeal} entry
 */
export function addFullSeal(commonDir, entry) {
  appendJsonLine(
    path.join(commonDir, FULL_SEALS_FILE),
    path.join(commonDir, OLD_FULL_SEALS_FILE),
    entry,
  );
}

/**
 * The result of a gate that sealed and is not on the record, with the line
 * that says so. It is no failure of the gate: what it costs is another full
 * gate before a push that needs one.
 *
 * @param {string} why
 * @returns {{ recorded: false, line: string }}
 */
export function notOnRecord(why) {
  return {
    recorded: false,
    line:
      `review-gate: this full gate is NOT on record for the push: ${why}. ` +
      'Run `npm run review -- --full` again before you push a file that needs one.',
  };
}

/** The extensions of the files the chain's `prettier --write` rewrites. */
const PRETTIER_SUFFIXES = new Set(EXTENSIONS.map((ext) => `.${ext}`));

/**
 * The text of `file` in `tree`, or null when git can't give it, as for a path
 * the tree does not hold.
 *
 * @param {string} tree
 * @param {string} file
 * @returns {string | null}
 */
function textIn(tree, file) {
  const { status, stdout } = runGit(
    ['cat-file', 'blob', `${tree}:${file}`],
    process.env,
  );
  return status === 0 ? stdout : null;
}

/**
 * Whether `file`, which differs between the two trees, holds at the end what
 * Prettier makes of what it held at the start. No other difference counts as
 * that: a file the chain's Prettier does not read, one it ignores, and one
 * that is new or gone. Throws, naming the file, when Prettier cannot parse
 * what it held at the start.
 *
 * @param {{ root: string, file: string, startTree: string, tree: string }} change
 * @returns {Promise<boolean>}
 */
async function onlyPrettierChanged({ root, file, startTree, tree }) {
  if (!PRETTIER_SUFFIXES.has(path.extname(file))) return false;
  const before = textIn(startTree, file);
  const after = textIn(tree, file);
  if (before === null || after === null) return false;
  const prettier = await import('prettier');
  try {
    const formatted = await prettierText({
      prettier,
      root,
      name: file,
      text: before,
    });
    return formatted === after;
  } catch (err) {
    // Prettier's message names no file, and the gate's line quotes it.
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${file}: ${message}`, { cause: err });
  }
}

/**
 * The `global` and `unknown` paths that differ between `from` and `to`, each a
 * commit or a tree.
 *
 * @param {string} from
 * @param {string} to
 * @returns {string[]}
 */
function fullGatePaths(from, to) {
  return pathsBetween(from, to).filter(needsFullGate);
}

/**
 * The `global` and `unknown` paths that were edited between the two trees: the
 * trees are compared, not the changed paths, so a file put back to
 * origin/main's content while the gate ran is one of them.
 *
 * @param {{ root: string, startTree: string, tree: string }} trees
 * @returns {Promise<string[]>}
 */
async function editedBetween({ root, startTree, tree }) {
  const edited = [];
  for (const file of fullGatePaths(startTree, tree)) {
    if (!(await onlyPrettierChanged({ root, file, startTree, tree }))) {
      edited.push(file);
    }
  }
  return edited;
}

/**
 * Add the line of a full gate that passed on `tree` to this repository's
 * record, with the `global` and `unknown` paths that differ from `mergeBase`.
 *
 * @param {object} gate
 * @param {string} gate.tree
 * @param {string} gate.mergeBase
 * @param {string} gate.worktree
 * @param {number} [gate.githubRun] The run's id, for a gate that ran on GitHub.
 * @returns {{ recorded: true, line: string }} `line` is what the gate prints.
 */
function putOnRecord({ tree, mergeBase, worktree, githubRun }) {
  const commonDir = git(['rev-parse', '--git-common-dir'], process.env).trim();
  addFullSeal(path.resolve(commonDir), {
    v: 1,
    tree,
    sealedAt: new Date().toISOString(),
    worktree,
    // From the sealed tree, not the changed files as they are now: an edit
    // undone since the seal is in the tree all the same.
    paths: fullGatePaths(mergeBase, tree),
    // A local gate's is undefined, which the line leaves out.
    githubRun,
  });
  const where = githubRun === undefined ? '' : ', ran on GitHub';
  return {
    recorded: true,
    line: `review-gate: full gate on record for the push (tree ${tree.slice(0, 9)}${where})`,
  };
}

/**
 * Put the full gate that just sealed `tree` on the record, unless the record
 * could say a file was tested that was not: the tree it started from is
 * unknown, the changed files can't be listed, or a `global` or `unknown` file
 * was edited while it ran. A plan that is not full is no full gate, and gets
 * no line at all. Runs git in the current directory. Throws when git, Prettier
 * or the record file fails: the caller says so (notOnRecord), and the gate
 * stays passed.
 *
 * @param {object} gate
 * @param {string} gate.tree The tree `seal` sealed.
 * @param {{ full: boolean }} gate.plan The plan the chain ran.
 * @param {string | null} gate.startTree The `workingTree` the chain started
 *   from.
 * @returns {Promise<{ recorded: boolean, line: string }>} `line` is what the
 *   gate prints, or '' for nothing.
 */
export async function recordFullGate({ tree, plan, startTree }) {
  if (!plan.full) return { recorded: false, line: '' };
  if (!startTree) return notOnRecord('the tree it started from is unknown');
  const changes = changedPaths();
  if (changes === null) {
    return notOnRecord('the changed files could not be listed');
  }
  const worktree = git(['rev-parse', '--show-toplevel'], process.env).trim();
  const edited = await editedBetween({ root: worktree, startTree, tree });
  if (edited.length > 0) {
    return notOnRecord(`${edited.join(', ')} changed while it ran`);
  }
  return putOnRecord({ tree, mergeBase: changes.mergeBase, worktree });
}

/**
 * Put a full gate that passed on GitHub on the record: the line recordFullGate
 * writes, plus the run's id. Its paths are taken from the merge-base the
 * snapshot was made from, not from origin/main as it is now, which may have
 * moved during the run. There is no start-tree check: a snapshot cannot change
 * while it runs. Runs git in the current directory. Throws when git or the
 * record file fails, as recordFullGate does.
 *
 * @param {object} gate
 * @param {string} gate.tree The snapshot's tree, which was sealed.
 * @param {string} gate.mergeBase The commit the snapshot was made on.
 * @param {number} gate.githubRun The run's id.
 * @returns {{ recorded: boolean, line: string }} As recordFullGate's.
 */
export function recordGithubGate({ tree, mergeBase, githubRun }) {
  const worktree = git(['rev-parse', '--show-toplevel'], process.env).trim();
  return putOnRecord({ tree, mergeBase, worktree, githubRun });
}
