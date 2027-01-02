/**
 * Commit gate: Claude can't commit content that the last passing
 * `npm run review` didn't see. The CLI is scripts/review-gate.mjs:
 * `npm run review` runs `clear` first and `seal` last, and
 * .githooks/pre-commit runs `check`. A full gate that runs on GitHub seals the
 * tree it was sent instead (`sealTree`).
 *
 * The marker is `$(git rev-parse --git-path review-gate.json)`: per worktree
 * and inside the git dir, so it never shows in `git status`. It records the
 * tree object of the whole working tree (tracked, modified and untracked,
 * minus gitignored) as review saw it, and the plan the review ran: whether it
 * was full or a branch gate, and which areas it checked. The plan itself is
 * handed from `run` to `seal` in a second file beside the marker,
 * `review-gate-plan.json`, with,
 * for a full plan, the tree the chain started from. An app
 * chain in the small lane can ask to leave it with a third,
 * `review-gate-leave-lane.json`, which gate-select writes (spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 5).
 *
 * The hook's `check` asks three things of a commit, in this order. It needs a
 * marker at all unless every staged path is `docs`, `python` or `none`
 * (`needsMarker`), the staged files must match the sealed tree
 * (`decideCommit`), and the marker's plan must cover the areas the staged
 * paths are in (`decidePlanCoverage`).
 *
 * `run` also keeps two records that no commit check reads: the gate-runs
 * ledger (one line a gate, in the git common dir) and the warm stamp (in
 * CACHE_DIR, so clearing the caches removes it). Two more files of this
 * worktree are how a chain tells the gate which of its tests failed:
 * `review-gate-time-limits.jsonl` (on a time limit) and
 * `review-gate-failures.jsonl` (on anything else). Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 2
 * and 6.
 *
 * Every git call passes process.env on purpose (seal's add/write-tree swap
 * in only their temp GIT_INDEX_FILE). Inside the pre-commit hook, git
 * exports GIT_INDEX_FILE (a temp index for `git commit -a` or
 * `git commit -- <paths>`) and, in a linked worktree, GIT_DIR. The check has
 * to read that index, the one being committed, not the on-disk one.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only: the hook
 * runs this in worktrees with no node_modules. Specs:
 * docs/superpowers/specs/commit-gate-2026-10-28.md and
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md.
 */
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findInstall } from './deps-sync.mjs';
import { changedPaths } from './gate-changes.mjs';
import {
  AREAS,
  FULL_ONLY_AREAS,
  SEALED_AREAS,
  buildPlan,
  classifyPath,
} from './gate-plan.mjs';
import { git } from './git-run.mjs';

/** @typedef {import('./gate-plan.mjs').Plan} Plan */
/** @typedef {import('./gate-time-limits-reporter.mjs').TimeLimit} TimeLimit */
/** @typedef {import('./gate-time-limits-reporter.mjs').FailureNote} FailureNote */
/**
 * @typedef {{ full: boolean, branch?: true, areas: string[] }} MarkerPlan
 *   `branch: true` for a branch gate, and no such key otherwise.
 */
/**
 * @typedef {object} Marker
 * @property {string} tree
 * @property {string} head
 * @property {string} sealedAt
 * @property {MarkerPlan} plan What the review ran: `areas` are the plan's
 *   areas whose checks it ran (`SEALED_AREAS`), and a marker from before
 *   plans reads as `{ full: true, areas: [] }`.
 */

/** The marker's file name inside this worktree's git dir. */
export const MARKER_FILE = 'review-gate.json';

/** The plan record's file name inside this worktree's git dir. */
export const PLAN_FILE = 'review-gate-plan.json';

/** The request to leave the small lane, beside the plan record. */
export const LEAVE_LANE_FILE = 'review-gate-leave-lane.json';

/**
 * Where `review:steps` keeps the tsc, ESLint and Prettier caches, under the
 * worktree root (package.json holds the paths).
 */
export const CACHE_DIR = '.cache';

/**
 * What a `run` was asked for, as the two inputs of `buildPlan`, kept apart
 * because the plan names the one that made it full. `full` is a person's
 * request: `--full` is among the arguments, or `npm_config_full` is `true`,
 * which is how `npm run review --full`, written without the `--`, arrives (npm
 * reads the flag as its own config, sets that variable and passes no argument
 * on, checked with npm 11). `ci` is `CI` being `true`, what a CI runner sets.
 * `github`, asked for as `full` is, sends the gate to GitHub
 * (full-gate-github.mjs), and such a gate is always full.
 *
 * @param {{ args: string[], env: NodeJS.ProcessEnv }} input
 * @returns {{ full: boolean, ci: boolean, github: boolean }}
 */
export function planFlags({ args, env }) {
  const github = args.includes('--github') || env.npm_config_github === 'true';
  return {
    full: github || args.includes('--full') || env.npm_config_full === 'true',
    ci: env.CI === 'true',
    github,
  };
}

/**
 * Delete the gate's caches under `worktreeRoot`, so the next chain
 * recomputes everything. A folder that is not there is fine. On Windows an
 * editor, a scanner or a tsc that just exited can hold a file in it for a
 * moment (EBUSY, EPERM, ENOTEMPTY), so the delete retries before it gives up.
 * Any failure after that throws, naming the clear and keeping the original
 * message, so the chain does not run on caches that were meant to be gone.
 *
 * @param {string} worktreeRoot
 */
export function clearCaches(worktreeRoot) {
  try {
    rmSync(path.join(worktreeRoot, CACHE_DIR), {
      recursive: true,
      force: true,
      maxRetries: 5,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`could not clear ${CACHE_DIR}: ${detail}`, { cause: err });
  }
}

/**
 * @typedef {object} Hold One lock a gate held.
 * @property {'main' | 'lane'} pipe Which pipe.
 * @property {'main' | 'small' | 'app'} kind What the gate ran as while it held
 *   it; for a lane hold that ran no chain, what it queued as.
 * @property {string} lockedAt When the lock became the gate's (ISO).
 * @property {string} [releasedAt] When its release resolved (ISO); absent
 *   only when the release failed, which the gate reports.
 * @property {'none' | 'confirmed' | 'unconfirmed' | null} cap What runGate
 *   said of the hold cap; null when no chain ran under the lock. Lines written
 *   before this moved here carry it on the GateRun instead.
 * @property {TimeLimit[] | null} timeLimits The chain's first 50 failures on a
 *   time limit; null when no chain ran, or its file could not be cleared or
 *   read. A capped chain's are a floor.
 * @property {number | null} timeLimitCount How many there were; null as above.
 * @property {FailureNote[] | null} failures 20 of the chain's other failures,
 *   the likeliest stalls first (noteTier in scripts/review-gate.mjs); null as
 *   for timeLimits.
 * @property {number | null} failureCount How many there were; null as above.
 *   Each of the chain's Vitest runs writes at most 200, so a chain that reaches
 *   that has a floor.
 */
/**
 * @typedef {object} GateRun One line of the gate-runs ledger: a gate that
 *   queued for a lock.
 * @property {1} v
 * @property {string} worktree
 * @property {string} queuedAt When the gate first queued (ISO).
 * @property {Hold[]} holds One for each lock it held, in order: none for a
 *   gate that gave up on its first lock, the lane's only for a moved gate
 *   that gave up on the gate lock, two for one that moved and got it.
 * @property {string} end When the line was made (ISO).
 * @property {boolean} full Of the plan of the last chain it ran, or of the
 *   early plan when it ran none.
 * @property {true} [branch] The same plan's: present only for a branch gate.
 * @property {string[]} areas The same plan's.
 * @property {string | null} head The commit checked out when the line was made;
 *   null when git could not say. Lines written before this have no such key.
 * @property {number} code The gate's exit code.
 * @property {{ reason: string, at: string } | null} moved Why and when (ISO)
 *   the gate gave up the small lane for the gate lock; null when it did not.
 * @property {'free' | 'full' | 'branch' | 'not-full' | 'no-full-field'
 *   | 'unknown' | 'gone' | 'error' | 'cold' | null} mainHolder What an `app`
 *   gate with warm caches was told of the gate lock before it queued
 *   (mainHolderOf in gate-plan.mjs); `cold` for an `app` gate whose caches were
 *   cold, so it asked no one; null for a gate that queued first as anything but
 *   `app`. Lines written before these two have neither key.
 */

/** The gate-runs ledger's name in the git common dir: one JSON line a gate. */
export const GATE_RUNS_FILE = 'gate-runs.jsonl';

/** The one older ledger kept: what the file becomes when it is full. */
const OLD_GATE_RUNS_FILE = 'gate-runs.1.jsonl';

/**
 * A ledger this long, or longer, is rotated before the next line; so is the
 * record of full gates.
 */
export const GATE_RUNS_MAX_BYTES = 1_000_000;

/**
 * Append `entry` to the file of JSON lines `file`, as one `appendFileSync`, so
 * two writers that append at the same moment leave whole lines. A file of
 * GATE_RUNS_MAX_BYTES or more is renamed over `oldFile`, the one older file,
 * first. After a torn last line (a file that does not end in a newline) the
 * entry starts a line of its own. Throws on any failure but one: a rename that
 * finds nothing means another writer rotated the file just now, and the line
 * is appended all the same.
 *
 * The rotation takes no lock, and one loss is accepted. Two writers that both
 * see a full file can rename one after the other, the first appending its line
 * in between: the second then puts that one-line file over the older one, and
 * the older lines are gone. The gate-runs ledger loses those lines, and for the
 * record of full gates a push that relied on one needs its full gate again.
 *
 * @param {string} file
 * @param {string} oldFile
 * @param {unknown} entry
 */
export function appendJsonLine(file, oldFile, entry) {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size >= GATE_RUNS_MAX_BYTES) {
    try {
      renameSync(file, oldFile);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
        throw err;
      }
    }
  }
  const text = textOf(file);
  const torn = text !== '' && !text.endsWith('\n');
  appendFileSync(file, `${torn ? '\n' : ''}${JSON.stringify(entry)}\n`);
}

/**
 * @typedef {object} GithubFields What only a gate that ran on GitHub has. Each
 *   is null when the gate did not get that far, and the times are ISO.
 * @property {number | null} run The run's id.
 * @property {string | null} lockedAt When the GitHub lock became the gate's.
 * @property {string | null} start When its snapshot was pushed.
 * @property {string | null} end When the wait for the run ended.
 * @property {string | null} releasedAt When the lock's release resolved.
 */
/**
 * The ledger's line of a gate that ran on GitHub (full-gate-github.mjs). Its
 * `holds` are the lane it formatted in, and none for a gate that stopped
 * before that. It asks nobody for the gate lock, so it has neither `moved` nor
 * `mainHolder`.
 *
 * @typedef {Omit<GateRun, 'moved' | 'mainHolder'> & { github: GithubFields }}
 *   GithubGateRun
 */

/**
 * Append one run to the ledger (appendJsonLine). The caller reports what is
 * thrown.
 *
 * @param {string} commonDir `git rev-parse --git-common-dir`'s folder.
 * @param {GateRun | GithubGateRun} entry
 */
export function appendGateRun(commonDir, entry) {
  appendJsonLine(
    path.join(commonDir, GATE_RUNS_FILE),
    path.join(commonDir, OLD_GATE_RUNS_FILE),
    entry,
  );
}

/**
 * The text of `file`, '' when there is none. Throws on any other failure to
 * read.
 *
 * @param {string} file
 * @returns {string}
 */
function textOf(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * The values a file of JSON lines holds, oldest first; none when there is no
 * file. A line that does not parse (a torn write) is skipped. Throws on any
 * other failure to read.
 *
 * @param {string} file
 * @returns {any[]}
 */
export function jsonLinesIn(file) {
  return textOf(file)
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/**
 * Every run the ledger and its older file hold, oldest first.
 *
 * @param {string} commonDir `git rev-parse --git-common-dir`'s folder.
 * @returns {(GateRun | GithubGateRun)[]}
 */
export function readGateRuns(commonDir) {
  return [OLD_GATE_RUNS_FILE, GATE_RUNS_FILE].flatMap((name) =>
    jsonLinesIn(path.join(commonDir, name)),
  );
}

/**
 * The time-limit failures of the chain running in this worktree, one JSON line
 * each, in the git dir. `run` clears it before each chain, and the chain's
 * reporter appends to it.
 */
export const TIME_LIMITS_FILE = 'review-gate-time-limits.jsonl';

/** The same for that chain's other failures, which the same reporter writes. */
export const FAILURES_FILE = 'review-gate-failures.jsonl';

/** The reporter that appends to them. */
const TIME_LIMITS_REPORTER = fileURLToPath(
  new URL('./gate-time-limits-reporter.mjs', import.meta.url),
);

/**
 * The reporter list a chain's Vitest runs take (`test.reporters`): Vitest's own
 * pick, named again because any list replaces it, then the reporter that
 * writes the time-limit failures to `file` and the other failures to
 * `failuresFile`. Vitest's pick is `agent` in an agent's shell, else
 * `default`, plus `github-actions` on a runner of its.
 *
 * @param {{
 *   agent: boolean,
 *   githubActions: boolean,
 *   file: string,
 *   failuresFile: string,
 * }} chain
 * @returns {(string | [string, { file: string, failuresFile: string }])[]}
 */
export function chainReporters({ agent, githubActions, file, failuresFile }) {
  return [
    agent ? 'agent' : 'default',
    ...(githubActions ? ['github-actions'] : []),
    [TIME_LIMITS_REPORTER, { file, failuresFile }],
  ];
}

/** The warm stamp's name in CACHE_DIR. */
export const WARM_STAMP = 'gate-warm.json';

/** @param {string} worktree */
function warmStampPath(worktree) {
  return path.join(worktree, CACHE_DIR, WARM_STAMP);
}

/**
 * Note that a passing chain has just filled the caches of `worktree`, running
 * in the folder `cwd`: ESLint's cache is for one folder, so the stamp names it.
 *
 * @param {{ worktree: string, cwd: string }} chain
 */
export function writeWarmStamp({ worktree, cwd }) {
  const file = warmStampPath(worktree);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ cwd, writtenAt: Date.now() })}\n`);
}

/**
 * Whether the caches of `worktree` are warm for a chain run in `cwd`: the
 * stamp parses, names exactly that folder, and is newer than
 * `.package-lock.json` in the install Node uses, which is the nearest
 * node_modules at or above the worktree that holds a package (findInstall in
 * deps-sync.mjs). A worktree with no node_modules, or with only tool caches in
 * it, is judged by the one above it, and a junction is read through. No install
 * counts as cold, and so does anything that can't be read, the lock file of
 * that install included; cold only sends the gate the slower way.
 *
 * @param {{ worktree: string, cwd: string }} chain
 * @returns {boolean}
 */
export function cachesWarm({ worktree, cwd }) {
  let stamp;
  let installedMs;
  try {
    stamp = JSON.parse(readFileSync(warmStampPath(worktree), 'utf8'));
    const install = findInstall(worktree);
    if (install === null) return false;
    installedMs = statSync(path.join(install, '.package-lock.json')).mtimeMs;
  } catch {
    return false;
  }
  return (
    isRecord(stamp) &&
    stamp.cwd === cwd &&
    typeof stamp.writtenAt === 'number' &&
    stamp.writtenAt > installedMs
  );
}

/** A full SHA-1 or SHA-256 object id. */
export const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * `git rev-parse --git-path <name>`, made absolute. Git prints it relative
 * to the current directory in the main worktree and absolute in a linked
 * one.
 *
 * @param {string} name
 * @returns {string}
 */
function gitPath(name) {
  return path.resolve(
    git(['rev-parse', '--git-path', name], process.env).replace(/\r?\n$/, ''),
  );
}

/**
 * Paths from `-z` output: NUL-separated and unquoted, so spaces and
 * non-ASCII names come through verbatim.
 *
 * @param {string} text
 * @returns {string[]}
 */
function nulSeparated(text) {
  return text.split('\0').filter((entry) => entry !== '');
}

/**
 * The paths that differ between `from` and `to`, each a commit or a tree,
 * relative to the top of the work tree; a rename is both of its paths.
 *
 * @param {string} from
 * @param {string} to
 * @returns {string[]}
 */
export function pathsBetween(from, to) {
  return nulSeparated(
    git(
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
    ),
  );
}

/** @returns {string} Absolute path of this worktree's marker. */
export function markerPath() {
  return gitPath(MARKER_FILE);
}

/** @returns {string} Absolute path of this worktree's time-limit file. */
export function timeLimitsPath() {
  return gitPath(TIME_LIMITS_FILE);
}

/** Delete the time-limit file; a no-op when there is none. */
export function clearTimeLimits() {
  rmSync(timeLimitsPath(), { force: true });
}

/**
 * What the time-limit file holds; none when there is no file.
 *
 * @returns {TimeLimit[]}
 */
export function readTimeLimits() {
  return jsonLinesIn(timeLimitsPath());
}

/** @returns {string} Absolute path of this worktree's failures file. */
export function failuresPath() {
  return gitPath(FAILURES_FILE);
}

/** Delete the failures file; a no-op when there is none. */
export function clearFailures() {
  rmSync(failuresPath(), { force: true });
}

/**
 * What the failures file holds; none when there is no file.
 *
 * @returns {FailureNote[]}
 */
export function readFailures() {
  return jsonLinesIn(failuresPath());
}

/** Delete this worktree's marker; a no-op when there is none. */
export function clear() {
  rmSync(markerPath(), { force: true });
}

const REWRITE_HINT = 'Run `npm run review` to rewrite it.';

/**
 * The JSON in `file`, or undefined when there is no such file (JSON has no
 * undefined, so the two cannot be mixed up). Text that is not JSON throws a
 * message that names `what` and the file, with the parser's detail.
 *
 * @param {string} file
 * @param {string} what What the file is, as the message says it.
 * @returns {unknown}
 */
function readJsonFile(file, what) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `corrupt ${what} ${file}: not valid JSON (${detail}). ${REWRITE_HINT}`,
      { cause: err },
    );
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
export function isStringList(value) {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isAreaList(value) {
  return isStringList(value) && value.every((area) => AREAS.includes(area));
}

/**
 * @param {unknown} value
 * @returns {value is MarkerPlan}
 */
function isMarkerPlan(value) {
  return (
    isRecord(value) &&
    typeof value.full === 'boolean' &&
    (value.branch === undefined || value.branch === true) &&
    isAreaList(value.areas)
  );
}

/**
 * The `branch` field of a plan as it is written and read back: `true` for a
 * branch gate's, and no key at all for any other.
 *
 * @param {{ branch?: unknown }} plan
 * @returns {{ branch?: true }}
 */
function branchFieldOf(plan) {
  return plan.branch === true ? { branch: true } : {};
}

/**
 * @param {unknown} value
 * @returns {value is Plan}
 */
function isPlan(value) {
  return (
    isMarkerPlan(value) &&
    isStringList(value.extraTests) &&
    isStringList(value.paths) &&
    typeof value.reason === 'string'
  );
}

/**
 * Hand the plan this run made to the `seal` that ends its chain, in a file
 * beside the marker. `run` writes it once it holds the lock, before the chain
 * starts, so the plan is the one the chain ran. `lane` is written only when it
 * is `'app'`, for an app chain in the small lane, where gate-select checks its
 * selection against the lane's limits. `startTree` is the `workingTree` the
 * chain of a full plan starts from, written only when given.
 *
 * @param {{ plan: Plan, lane?: string | null, startTree?: string }} record
 */
export function writePlanRecord({ plan, lane, startTree }) {
  /** @type {{ plan: Plan, lane?: string, startTree?: string }} */
  const record = lane === 'app' ? { plan, lane } : { plan };
  if (startTree) record.startTree = startTree;
  writeFileSync(gitPath(PLAN_FILE), `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * The plan of the run in progress, or null when no run has recorded one.
 * Throws on a plan it can't trust, so `seal` fails closed. `lane` is `'app'`
 * for an app chain in the small lane, else null. `startTree` is null when the
 * record holds none, or something that is not an object id: it goes into git's
 * argv, and without one the gate only stays off the record of full gates.
 *
 * @returns {{ plan: Plan, lane: 'app' | null, startTree: string | null } | null}
 */
export function readPlanRecord() {
  const file = gitPath(PLAN_FILE);
  const data = readJsonFile(file, 'plan record');
  if (data === undefined) return null;
  if (!isRecord(data) || !isPlan(data.plan)) {
    throw new Error(
      `corrupt plan record ${file}: expected { plan: { full, areas, ` +
        `extraTests, paths, reason, branch?: true } }. ${REWRITE_HINT}`,
    );
  }
  const { full, areas, extraTests, paths, reason } = data.plan;
  const { startTree } = data;
  return {
    plan: {
      full,
      ...branchFieldOf(data.plan),
      areas,
      extraTests,
      paths,
      reason,
    },
    lane: data.lane === 'app' ? 'app' : null,
    startTree:
      typeof startTree === 'string' && OBJECT_ID.test(startTree)
        ? startTree
        : null,
  };
}

/**
 * Ask the gate that runs this chain to take it out of the small lane:
 * gate-select writes this, and exits 1, when its selection is not one the lane
 * takes (gate-select.mjs, appLaneLeaveReason).
 *
 * @param {{ stage: string, reason: string }} request
 */
export function writeLeaveRequest({ stage, reason }) {
  writeFileSync(
    gitPath(LEAVE_LANE_FILE),
    `${JSON.stringify({ stage, reason }, null, 2)}\n`,
  );
}

/**
 * The request to leave the small lane in this worktree, or null when there is
 * none. A file that can't be read, or doesn't hold one (a torn write), reads
 * as `'unreadable'`: something asked, so it is not "no request".
 *
 * @returns {{ stage: string, reason: string } | 'unreadable' | null}
 */
export function readLeaveRequest() {
  const file = gitPath(LEAVE_LANE_FILE);
  let data;
  try {
    data = readJsonFile(file, 'leave request');
  } catch {
    return 'unreadable';
  }
  if (data === undefined) return null;
  if (
    !isRecord(data) ||
    typeof data.stage !== 'string' ||
    typeof data.reason !== 'string'
  ) {
    return 'unreadable';
  }
  return { stage: data.stage, reason: data.reason };
}

/** Delete this worktree's leave request; a no-op when there is none. */
export function clearLeaveRequest() {
  rmSync(gitPath(LEAVE_LANE_FILE), { force: true });
}

/**
 * The plan's areas whose checks a passing run ran, in plan order. Docs,
 * Python and the rest have none, so no marker claims them.
 *
 * @param {Plan} plan
 * @returns {string[]}
 */
function sealedAreasOf(plan) {
  return plan.areas.filter((area) => SEALED_AREAS.includes(area));
}

/**
 * Throw when the changed paths moved since the plan was made, in a way the
 * plan did not check: a path that is not in the plan and sits in one of the
 * areas whose checks the run ran. Without this, a file another session
 * created in an area during the run would be sealed with tests that never ran
 * on it. A path the plan already had may be edited again (it is sealed with its
 * new content), a path that left the set needs nothing, and a new path in an
 * area the plan did not run is left to the commit hook's area check.
 *
 * A branch gate's seal covers a commit of a `global` or `unknown` path whatever
 * the marker's areas say (decidePlanCoverage), so a new one of those is refused
 * too: its chain never saw it. That includes a plan made by a lone `unknown`
 * path, which has no area on record.
 *
 * @param {Plan} plan A plan that is not full: a full one checks everything.
 */
function assertPlanStillHolds(plan) {
  const now = changedPaths();
  if (now === null) {
    throw new Error(
      'could not list the changed paths to check the plan; ' +
        'run npm run review again',
    );
  }
  const planned = new Set(plan.paths);
  const checked =
    plan.branch === true
      ? [...sealedAreasOf(plan), ...FULL_ONLY_AREAS]
      : sealedAreasOf(plan);
  const joined = now.paths.filter(
    (file) => !planned.has(file) && checked.includes(classifyPath(file)),
  );
  if (joined.length > 0) {
    throw new Error(
      `files changed during the run: ${joined.join(', ')}; ` +
        'run npm run review again',
    );
  }
}

/**
 * The tree object of the whole working tree (tracked, modified and untracked,
 * minus gitignored), written from a copy of the worktree's index (which keeps
 * git's stat cache, so unchanged files aren't re-hashed) with `git add -A`
 * run into it. The real index is never touched, and the copy is deleted even
 * on failure.
 *
 * @returns {string}
 */
export function workingTree() {
  const tempIndex = gitPath(`review-gate-index-${process.pid}.tmp`);
  try {
    copyFileSync(gitPath('index'), tempIndex);
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    git(['add', '-A'], env);
    return git(['write-tree'], env).trim();
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

/**
 * Throw unless npm runs this as part of the `review` script, so an agent can't
 * write the marker without running the review.
 */
export function assertRunByReview() {
  const event = process.env.npm_lifecycle_event;
  if (event !== 'review') {
    const got = event === undefined ? 'unset' : JSON.stringify(event);
    throw new Error(
      'only `npm run review` may seal the review marker ' +
        `(npm_lifecycle_event is ${got}, expected "review"). ` +
        'Run `npm run review`.',
    );
  }
}

/**
 * Write this worktree's marker: `tree`, and what `plan` checked on it.
 *
 * @param {string} tree
 * @param {Plan} plan
 * @returns {Marker}
 */
function writeMarker(tree, plan) {
  /** @type {Marker} */
  const marker = {
    tree,
    head: git(['rev-parse', '--verify', 'HEAD'], process.env).trim(),
    sealedAt: new Date().toISOString(),
    plan: {
      full: plan.full,
      ...branchFieldOf(plan),
      areas: sealedAreasOf(plan),
    },
  };
  writeFileSync(markerPath(), `${JSON.stringify(marker, null, 2)}\n`);
  return marker;
}

/**
 * Record the working tree that `npm run review` just passed on (`workingTree`),
 * and the plan it ran.
 *
 * Refuses unless npm runs it as part of the `review` script
 * (assertRunByReview) and `run` left a plan on record. A plan that is not full
 * is also checked against the changed paths as they are now, after the tree is
 * taken (assertPlanStillHolds): a new path in one of the plan's sealed areas
 * that the plan did not have is refused, so no file in those areas is sealed
 * with checks that never ran on it. That is all it refuses. A new path in an
 * area the plan did not run is left to the commit hook's area check, using the
 * plan the marker holds.
 *
 * @returns {Marker}
 */
export function seal() {
  assertRunByReview();
  const record = readPlanRecord();
  if (record === null) {
    throw new Error('no plan on record for this run; run npm run review');
  }
  const { plan } = record;

  const tree = workingTree();
  if (!plan.full) assertPlanStillHolds(plan);
  return writeMarker(tree, plan);
}

/**
 * Seal `tree` with a full plan: the tree a full gate that ran on GitHub passed
 * on, which the working copy may have left behind since. An edit made meanwhile
 * is not in it, so the commit check blocks that edit.
 *
 * The marker is the one a local full gate writes. Its areas are those of the
 * paths the tree changes from the merge-base with origin/main, and none when
 * git can't name one. Such a gate has no plan on record, and a full plan has
 * nothing to check against the changed paths. Refuses unless npm runs it as
 * part of the `review` script (assertRunByReview).
 *
 * @param {string} tree A full object id.
 * @returns {Marker}
 */
export function sealTree(tree) {
  assertRunByReview();
  if (!OBJECT_ID.test(tree)) {
    throw new Error(
      `cannot seal ${JSON.stringify(tree)}: it is not a full object id`,
    );
  }
  const changes = changedPaths();
  const paths = changes === null ? null : pathsBetween(changes.mergeBase, tree);
  return writeMarker(tree, buildPlan({ paths, full: true, ci: false }));
}

/**
 * The marker's fields before the plan was added to it: a marker written then
 * has no `plan`.
 *
 * @param {unknown} value
 * @returns {value is Omit<Marker, 'plan'> & { plan?: MarkerPlan }}
 */
function isMarker(value) {
  if (!isRecord(value)) return false;
  const { tree, head, sealedAt, plan } = value;
  return (
    typeof tree === 'string' &&
    OBJECT_ID.test(tree) &&
    typeof head === 'string' &&
    OBJECT_ID.test(head) &&
    typeof sealedAt === 'string' &&
    (plan === undefined || isMarkerPlan(plan))
  );
}

/**
 * This worktree's marker, or null when there is none. Throws on a marker it
 * can't trust, so the check fails closed. The tree id must be a bare object
 * id because it goes into git's argv. A marker with no plan (an older one) is
 * a full plan, which is what its review was.
 *
 * @returns {Marker | null}
 */
export function readMarker() {
  const file = markerPath();
  const data = readJsonFile(file, 'review marker');
  if (data === undefined) return null;
  if (!isMarker(data)) {
    throw new Error(
      `corrupt review marker ${file}: expected { tree, head, sealedAt } ` +
        'with object ids for tree and head, and, when it has a plan, ' +
        `plan: { full: boolean, areas: area names, branch?: true }. ${REWRITE_HINT}`,
    );
  }
  const sealed = data.plan ?? { full: true, areas: [] };
  return {
    tree: data.tree,
    head: data.head,
    sealedAt: data.sealedAt,
    plan: { full: sealed.full, ...branchFieldOf(sealed), areas: sealed.areas },
  };
}

/**
 * Paths this commit changes: the index being committed vs HEAD.
 * `--no-renames` lists both sides of a rename, so a deleted path can't hide
 * behind its new name.
 *
 * @returns {string[]}
 */
export function stagedPaths() {
  return nulSeparated(
    git(['diff', '--cached', '--no-renames', '--name-only', '-z'], process.env),
  );
}

/**
 * Throw a fix-it message when the sealed tree is gone. Nothing references
 * it, so `git gc` prunes it once it is older than gc.pruneExpire (two weeks
 * by default), and the drift diff would otherwise fail on a raw
 * `fatal: bad object`. The message carries what git actually said, because
 * the CLI prints only the message, and a corrupt object store shouldn't read
 * as a routine prune.
 *
 * @param {string} tree The marker's tree id.
 */
function assertSealedTreeExists(tree) {
  /** @type {string} */
  let found;
  /** @type {unknown} */
  let cause;
  try {
    const type = git(['cat-file', '-t', tree], process.env).trim();
    if (type === 'tree') return;
    found = `git cat-file -t ${tree} printed "${type}"`;
  } catch (err) {
    cause = err;
    found = err instanceof Error ? err.message : String(err);
  }
  throw new Error(
    `the sealed tree ${tree} is no longer in the object store ` +
      '(git gc prunes unreferenced objects after about two weeks). ' +
      `${found}. Run \`npm run review\`, then commit again.`,
    { cause },
  );
}

/**
 * Paths whose content in the index being committed differs from the sealed
 * tree. This includes reviewed changes that aren't staged. Throws when the
 * sealed tree has been pruned.
 *
 * @param {string} tree The marker's tree id.
 * @returns {string[]}
 */
export function driftedPaths(tree) {
  assertSealedTreeExists(tree);
  return nulSeparated(
    git(
      ['diff', '--cached', '--no-renames', '--name-only', '-z', tree, '--'],
      process.env,
    ),
  );
}

/**
 * Decide whether a commit may go ahead, by the per-file rule (owner
 * decision, 2026-10-28):
 *
 * - Block when any staged path is also in `drifted`: the content about to be
 *   committed for that path isn't what the last passing `npm run review` saw.
 * - Allow drift in paths that aren't staged. Reviewed changes left unstaged,
 *   such as another session's work in the same checkout, don't block.
 * - The block reason lists every offending path (staged and drifted, and only
 *   those), one per line with no cap, and tells Claude to re-run
 *   `npm run review`. The CLI prints it to stderr after `review-gate: `, and
 *   git shows it in Claude's tool result.
 *
 * @param {{ staged: string[], drifted: string[] }} paths `staged`: what the
 *   commit changes (index vs HEAD). `drifted`: where the index differs from
 *   the tree the last review sealed.
 * @returns {string | null} null to allow the commit, or the block reason
 *   shown to Claude.
 */
export function decideCommit({ staged, drifted }) {
  const driftedSet = new Set(drifted);
  const offending = staged.filter((file) => driftedSet.has(file));
  if (offending.length === 0) return null;
  const list = offending.map((file) => `  ${file}`).join('\n');
  return (
    'commit blocked. These staged files changed after the last passing `npm run review`:\n' +
    `${list}\n` +
    'Run `npm run review`, then commit again.'
  );
}

/**
 * The areas no check of the gate covers, which are the ones a seal never
 * records (`docs`, `python` and `none` today): no plan runs a check on a file
 * in these areas, so a commit of only these needs no review. (A `guarded` file
 * such as `ci.yml` is a Python, docs or `.github` path too, but it is in its
 * own area, which a plan does check.) Taken from AREAS and SEALED_AREAS, so a
 * new area is one or the other.
 */
const UNCHECKED_AREAS = Object.freeze(
  AREAS.filter((area) => !SEALED_AREAS.includes(area)),
);

/**
 * Whether a commit of these staged paths needs a passing `npm run review` on
 * record: false when every path is in `docs`, `python` or `none`, and for an
 * empty list (git refuses an empty commit unless it is `--allow-empty`). A
 * `guarded` path is not in `python` even when it is a Python file, since a JS
 * test reads it, and a path in no area (`unknown`) needs a review too.
 *
 * @param {string[]} staged What the commit changes (index vs HEAD).
 * @returns {boolean}
 */
export function needsMarker(staged) {
  return staged.some((file) => !UNCHECKED_AREAS.includes(classifyPath(file)));
}

/** The fixed ending of every block `decidePlanCoverage` gives. */
const COVERAGE_FIX =
  'Run `npm run review`, then commit again ' +
  '(`npm run review -- --full` if the plan still leaves the area out).';

/**
 * Whether the plan a marker holds did not check `area`. A full plan covers
 * every area. A branch gate's covers `global` and `unknown` too, for a commit
 * on a branch: the full gate then runs before the branch's push, and the push
 * check refuses one that did not. Otherwise those two are not covered, and each
 * of the other sealed areas is covered when the plan names it.
 *
 * @param {string} area The area of a staged path, or `unknown`.
 * @param {MarkerPlan} plan
 * @param {boolean} onBranch Whether the commit is on a branch other than main.
 * @returns {boolean}
 */
function lacksCoverage(area, plan, onBranch) {
  if (plan.full) return false;
  if (FULL_ONLY_AREAS.includes(area)) {
    return !(plan.branch === true && onBranch);
  }
  return SEALED_AREAS.includes(area) && !plan.areas.includes(area);
}

/**
 * Why the plan does not cover `file`, in the words the block uses. On a branch
 * a branch gate would have covered a `global` or `unknown` file, so the plan
 * was neither that nor full.
 *
 * @param {string} file
 * @param {string} area
 * @param {boolean} onBranch
 * @returns {string}
 */
function uncoveredBecause(file, area, onBranch) {
  if (!FULL_ONLY_AREAS.includes(area)) {
    return `${file} is in the \`${area}\` area, which the last passing \`npm run review\` did not check`;
  }
  const where =
    area === 'unknown'
      ? 'is in no area the gate knows (`unknown`)'
      : 'is in the `global` area';
  return onBranch
    ? `${file} ${where}, so only a branch gate or a full review checks it, and the last passing \`npm run review\` was neither a branch gate nor full`
    : `${file} ${where}, so only a full review checks it, and the last passing \`npm run review\` was not full`;
}

/**
 * Decide whether the plan the sealed review ran covers every area the staged
 * paths need (spec: docs/superpowers/specs/2026-12-04-gate-tiers-design.md,
 * Design 4):
 *
 * - A full plan covers every path.
 * - A `global` or `unknown` path needs a full plan, or a branch gate's plan for
 *   a commit on a branch (spec:
 *   docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md,
 *   2.4).
 * - A `guarded`, `app` or `scripts` path needs its area in `plan.areas`.
 * - A `docs`, `python` or `none` path needs nothing.
 *
 * The paths are checked in the order given, and the reason names the area and
 * the first path that needs one the plan lacks. It ends with what to run.
 *
 * @param {{ staged: string[], plan: MarkerPlan, onBranch?: boolean }} input
 *   `staged`: what the commit changes (index vs HEAD). `plan`: the marker's
 *   plan. `onBranch`: whether the commit is on a branch other than main
 *   (gate-changes.mjs); left out, it is not.
 * @returns {string | null} null to allow the commit, or the block reason
 *   shown to Claude.
 */
export function decidePlanCoverage({ staged, plan, onBranch = false }) {
  for (const file of staged) {
    const area = classifyPath(file);
    if (!lacksCoverage(area, plan, onBranch)) continue;
    const covered = plan.areas.length > 0 ? plan.areas.join(', ') : 'no area';
    return (
      `commit blocked. ${uncoveredBecause(file, area, onBranch)} ` +
      `(its plan covered: ${covered}). ${COVERAGE_FIX}`
    );
  }
  return null;
}
