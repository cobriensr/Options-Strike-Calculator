/**
 * The snapshot a full gate on GitHub runs on, and whether it may go there. The
 * repository is public, so a snapshot is too, for good: the checks here are
 * what keeps back a file nobody meant to send. Spec:
 * docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The command",
 * steps 2 and 3, and "What becomes public".
 *
 * Every git call is a quick one on this clone, in the current directory.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only:
 * .githooks/pre-commit loads scripts/review-gate.mjs in worktrees that have no
 * node_modules.
 */
import { localOnlyPaths } from './full-gate-paths.mjs';
import { WORKFLOW } from './full-gate-verdict.mjs';
import { changedPaths, onBranch } from './gate-changes.mjs';
import { GitError, git, runGit } from './git-run.mjs';
import { AS_PUSHED } from './pushed-paths.mjs';
import { workingTree } from './review-gate.mjs';

/**
 * @typedef {object} Snapshot
 * @property {string} tree The working tree, as workingTree writes it.
 * @property {string} mergeBase The merge-base with origin/main.
 * @property {string[]} paths What differs between the two (changedPaths).
 */

/** The most paths of one kind that a refusal lists. */
const MAX_LISTED = 20;

/** Why a change that is on the local-only list stays here. */
const STAYS = {
  gate: "part of the gate's own machinery",
  secret: 'it checks a login, token or secret, or keeps one out of logs',
};

/**
 * The error that stops the gate with nothing sent.
 *
 * @param {string} why
 * @param {ErrorOptions} [options]
 * @returns {Error}
 */
export function refusal(why, options) {
  return new Error(`not sent to GitHub: ${why}`, options);
}

/** `lines`, indented, and no more than MAX_LISTED of them. */
function listed(lines) {
  const shown = lines.slice(0, MAX_LISTED);
  const more = lines.length - shown.length;
  if (more > 0) shown.push(`and ${more} more`);
  return shown.map((line) => `\n  ${line}`).join('');
}

/**
 * The main checkout can hold other sessions' work, and a snapshot would publish
 * it. A rebase that stopped has HEAD detached too, on commits that are half of
 * the change.
 */
function refuseOffBranch() {
  // Exit 1 is git's answer for a detached HEAD.
  const attached = git(['symbolic-ref', '--quiet', 'HEAD'], process.env, {
    okStatuses: [0, 1],
  });
  if (attached !== '' && onBranch()) return;
  throw refusal(
    `HEAD is ${attached === '' ? 'detached' : 'on main'}. Run it on a branch, in a worktree.`,
  );
}

/** The paths of a `-z` listing. */
const pathsOf = (output) => output.split('\0').filter((file) => file !== '');

/** Every file `tree` holds. */
function filesIn(tree) {
  return pathsOf(
    git(
      [
        AS_PUSHED,
        'ls-tree',
        '-r',
        '-z',
        '--name-only',
        '--full-tree',
        tree,
        '--',
      ],
      process.env,
    ),
  );
}

/**
 * An untracked file, or one whose deletion is staged and that was made again:
 * the working tree holds both, and nobody said they belong to the change.
 *
 * @param {string[]} files Every file of the snapshot.
 */
function refuseNotInIndex(files) {
  const index = new Set(
    pathsOf(git(['ls-files', '-z', '--full-name', '--', ':/'], process.env)),
  );
  const missing = files.filter((file) => !index.has(file));
  if (missing.length === 0) return;
  throw refusal(
    `these files are not in the index, and would be public:${listed(missing)}\n` +
      'Stage the ones that belong to the change, and move or ignore the rest.',
  );
}

/** @param {Snapshot} snapshot */
function refuseLocalOnly({ mergeBase, tree }) {
  const staying = localOnlyPaths(mergeBase, tree);
  if (staying.length === 0) return;
  const lines = staying.map(({ path, reason }) => `${path} (${STAYS[reason]})`);
  throw refusal(
    `these changes stay on this machine:${listed(lines)}\n` +
      'Run `npm run review -- --full` here instead.',
  );
}

const SCAN = 'private-content-push';

/** The setup line of scripts/README.md that registers the scan's command. */
const SCAN_SETUP_LINE =
  /^git config --local hook\.private-content-push\.command '([^']*)'$/m;

/** What `git config <args> --get hook.private-content-push.<key>` prints. */
function scanSetting(key, ...args) {
  const { stdout } = runGit(
    ['config', ...args, '--get', `hook.${SCAN}.${key}`],
    process.env,
  );
  return stdout.replace(/\r?\n$/, '');
}

/**
 * Why a push from this clone might not be scanned, or null when it will be: the
 * three tests .githooks/pre-commit makes (step 0b, which says why each is
 * needed). There they only warn. Here the scan is the last check before the
 * content is public. A git too old for config hooks fails the first.
 *
 * @returns {string | null}
 */
function pushScanGap() {
  const { stdout } = runGit(['hook', 'list', 'pre-push'], process.env);
  // A hook that is turned off is listed with `disabled` before its name.
  if (!stdout.split(/\r?\n/).includes(SCAN)) return 'it is not registered';
  const readme = runGit(
    ['show', 'refs/remotes/origin/main:scripts/README.md'],
    process.env,
  );
  const expected = SCAN_SETUP_LINE.exec(readme.stdout)?.[1];
  if (expected === undefined) {
    return 'origin/main has no setup line to check its command by';
  }
  if (scanSetting('command') !== expected) {
    return 'its command differs from the one on origin/main';
  }
  if (scanSetting('enabled', '--local') !== 'true') {
    return "the clone's own config does not say it is enabled";
  }
  return null;
}

function refuseUnscanned() {
  const gap = pushScanGap();
  if (gap === null) return;
  throw refusal(
    `the push scan is not set up in this clone: ${gap}; see "Push scan setup" in scripts/README.md`,
  );
}

/** @returns {Snapshot} */
function takeSnapshot() {
  const changes = changedPaths();
  if (changes === null) {
    throw refusal('git could not list the changed files');
  }
  return { tree: workingTree(), ...changes };
}

/**
 * Take the working tree as it is now and check that it may go to GitHub. The
 * checks read the tree that was taken, never the files, so an edit made
 * meanwhile is in neither. Throws a refusal, which says what to do instead; git
 * that can't answer one of the questions is a refusal too.
 *
 * @returns {Snapshot}
 */
export function checkedSnapshot() {
  try {
    refuseOffBranch();
    const snapshot = takeSnapshot();
    const files = filesIn(snapshot.tree);
    if (!files.includes(WORKFLOW)) {
      throw refusal(`the snapshot has no ${WORKFLOW}: rebase onto origin/main`);
    }
    refuseNotInIndex(files);
    refuseLocalOnly(snapshot);
    refuseUnscanned();
    return snapshot;
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    throw refusal(`git could not answer: ${err.message}`, { cause: err });
  }
}

/**
 * Put the snapshot in one commit on the merge-base, so neither the branch's
 * commits nor their messages go out. No ref points at it.
 *
 * @param {Snapshot} snapshot
 * @returns {string} The commit's id.
 */
export function commitSnapshot({ tree, mergeBase }) {
  return git(
    ['commit-tree', tree, '-p', mergeBase, '-m', 'Gate snapshot'],
    process.env,
  ).trim();
}
