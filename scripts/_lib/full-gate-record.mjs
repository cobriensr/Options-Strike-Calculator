/**
 * The record of full gates, which a push can be checked against: one JSON line
 * for each full gate that sealed, in `gate-full-seals.jsonl` in the git common
 * dir, so a push from the main folder sees a gate that ran in a worktree. The
 * `seal` command of scripts/review-gate.mjs writes it, after the marker.
 *
 * A line says that the gate's whole chain ran on the `global` and `unknown`
 * files of its tree. `seal` takes that tree at the end of the chain, so an
 * edit made while the chain ran is in it without all the checks having seen
 * it. So a gate goes on the record only when each such path holds, at the end,
 * what it held when the chain started, or what Prettier makes of that (the
 * chain runs `prettier --write`). The two ends are all it compares: an edit
 * that was undone before the seal does not show.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only, at load
 * time, so a push hook can read the record in a worktree with no node_modules.
 * `prettier` is loaded with import(), inside a gate, when a code file changed
 * while it ran. Spec:
 * docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md, 2.3.
 */
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { changedPaths } from './gate-changes.mjs';
import { needsFullGate } from './gate-plan.mjs';
import { git, runGit } from './git-run.mjs';
import { EXTENSIONS, prettierText } from './prettier-text.mjs';
import {
  OBJECT_ID,
  isRecord,
  isStringList,
  jsonLinesIn,
} from './review-gate.mjs';

/** The record's file name inside the git common dir. */
export const FULL_SEALS_FILE = 'gate-full-seals.jsonl';

/** The most lines the record keeps. */
export const MAX_FULL_SEALS = 100;

/**
 * @typedef {object} FullSeal One full gate on the record.
 * @property {1} v
 * @property {string} tree The tree it sealed.
 * @property {string} sealedAt When it went on the record (ISO).
 * @property {string} worktree
 * @property {string[]} paths The `global` and `unknown` paths that differed
 *   from origin/main.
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
 * The full gates on the record, oldest first; none when there is no file. A
 * line that is not one (a torn write) is skipped: that can only cost a gate.
 * Throws when the file is there and can't be read.
 *
 * @param {string} commonDir `git rev-parse --git-common-dir`'s folder.
 * @returns {FullSeal[]}
 */
export function readFullSeals(commonDir) {
  return jsonLinesIn(path.join(commonDir, FULL_SEALS_FILE)).filter(isFullSeal);
}

/**
 * Put `entry` on the record, which keeps its last MAX_FULL_SEALS lines. The
 * whole file is written beside itself and renamed over, so a reader never sees
 * half of it. That is a read and then a write, with no lock of its own: only a
 * full gate writes here, and it holds the main gate lock, so there is one
 * writer at a time.
 *
 * @param {string} commonDir `git rev-parse --git-common-dir`'s folder.
 * @param {FullSeal} entry
 */
export function addFullSeal(commonDir, entry) {
  const file = path.join(commonDir, FULL_SEALS_FILE);
  const lines = [
    ...readFullSeals(commonDir).slice(-(MAX_FULL_SEALS - 1)),
    entry,
  ].map((seal) => `${JSON.stringify(seal)}\n`);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, lines.join(''));
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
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
  return git(
    [
      'diff',
      '--name-only',
      '--no-renames',
      '--no-relative',
      '-z',
      from,
      to,
      '--',
    ],
    process.env,
  )
    .split('\0')
    .filter((file) => file !== '' && needsFullGate(file));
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
  const commonDir = git(['rev-parse', '--git-common-dir'], process.env).trim();
  addFullSeal(path.resolve(commonDir), {
    v: 1,
    tree,
    sealedAt: new Date().toISOString(),
    worktree,
    // From the sealed tree, not the changed files as they are now: an edit
    // undone since the seal is in the tree all the same.
    paths: fullGatePaths(changes.mergeBase, tree),
  });
  return {
    recorded: true,
    line: `review-gate: full gate on record for the push (tree ${tree.slice(0, 9)})`,
  };
}
