#!/usr/bin/env node
/**
 * Commit gate CLI. Logic lives in scripts/_lib/review-gate.mjs.
 *
 *   run    `npm run review` is this: take this worktree's pipe, which refuses
 *          the run at once when another gate in the worktree already runs or
 *          waits; plan the checks from the files that changed (gate-plan.mjs);
 *          take a lock, waiting its turn behind any other gate on it; plan
 *          again now that the lock is held; run the plan's chain; and give
 *          both back. Exits with the chain's code. The lock is the machine-wide
 *          gate lock for most plans. It is the small lane, which runs beside a
 *          gate that holds that lock, for a small plan (isSmallPlan: a few
 *          non-spawn test files, or a tooling plan's Prettier and syntax
 *          check), and for an `app` plan with warm caches when a full or branch
 *          gate holds the gate lock (laneKind, appRoute). A lane chain runs
 *          Vitest on one worker under a 5 min hold cap, 8 min for an `app`
 *          gate. A lane gate whose plan no longer takes the lane, or whose
 *          `app` chain asks to leave or hits its cap, gives the lane back, and
 *          only then queues for the gate lock, after printing
 *          `review-gate: moving to the main lock: <reason>` (specs:
 *          2026-12-23-gate-small-lane-design.md, Design 3 and 7, and
 *          2026-12-28-app-plans-small-lane-design.md). The plan line prints
 *          once for each chain, under the lock it runs under.
 *          A full plan's chain is the `review:steps` script, which is the
 *          chain below. A plan with nothing to check needs no lock: it seals
 *          at once, under the worktree pipe. A gate that queued adds a line to
 *          the gate-runs ledger in the git common dir as its run returns or
 *          throws (a killed gate adds none), and a passing full, `app` or
 *          branch chain leaves the warm stamp in `.cache/`.
 *          On a branch other than main, a change that needs a full gate (a
 *          `global` or unknown path) gets a branch plan instead, which runs
 *          the `app` chain: the run says so before it queues, and after a
 *          passing chain which paths need a full gate before the push. When a
 *          recorded full gate already covers those paths as they are
 *          (full-gate-push.mjs), it says nothing before the queue, and after
 *          the chain that the push needs no other.
 *          `--full` (`npm run review -- --full`), `npm run review --full`
 *          (npm hands that on as `npm_config_full=true`, not as an
 *          argument), or `CI=true` in the environment makes the plan full.
 *          A plan that `shouldClearCaches` first deletes the `.cache/` folder
 *          the chain's tsc, ESLint and Prettier steps reuse, so nothing is
 *          trusted from an earlier gate. It does so once it has the lock, not
 *          while the gate ahead may still be using the caches. Every chain
 *          starts without the last run's `coverage/` folder, and `seal` reads
 *          the plan from a record `run` writes just before the chain, with,
 *          for a full plan, the working tree the chain starts from.
 *          `--github` (`npm run review -- --github`, or `npm run review
 *          --github`, which arrives as `npm_config_github=true`) runs a full
 *          gate on GitHub's machines instead: under the worktree pipe it hands
 *          over to full-gate-github.mjs, which never takes the gate lock.
 *          Spec: 2026-12-31-github-full-gates-design.md, "The command".
 *   clear  `review:steps` runs it first: drop this worktree's marker, so a
 *          failed run leaves none.
 *   seal   `review:steps` runs it last: record the working tree the review
 *          passed on, and the plan it ran. Refused outside `npm run review`.
 *          A full plan's gate then goes on the record of full gates
 *          (full-gate-record.mjs), and a second line says whether it did; one
 *          that did not has passed all the same (exit 0).
 *   stage <id>
 *          `review:steps` runs it before a step whose output review-summary
 *          has to tell from the step before it (the scripts tests, which
 *          print Vitest's banner and totals a second time): print the marker
 *          line `review-gate: stage <id>`. An id that is not one of
 *          gate-stages.mjs's STAGES fails the command, so a mistyped marker
 *          stops the chain.
 *   check  .githooks/pre-commit runs it for Claude Code commits. A commit of
 *          only paths in the `docs`, `python` and `none` areas exits 0 with no
 *          marker (a `guarded` file such as `ci.yml` is not one of them). Any
 *          other exits 1 when there is no marker, a staged path differs from
 *          the sealed tree, or the marker's plan leaves out an area a staged
 *          path is in (a `global` or unknown path needs a full plan, or a
 *          branch gate's for a commit on a branch other than main). It is
 *          blocked too when git cannot say which branch HEAD is on.
 *
 * Exit codes: 0 ok, 1 blocked or failed (check fails closed on any error; run
 * never runs the chain without a lock), 2 usage or a missing `review:steps`.
 * Specs: docs/superpowers/specs/commit-gate-2026-10-28.md,
 * docs/superpowers/specs/gate-lock-2026-11-21.md,
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md,
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md (Design 3, 6
 * and 7) and docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md.
 *
 * Node builtins and this repo's own scripts/_lib modules only: the hook runs
 * this file in worktrees that have no node_modules.
 */
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { runGithubGate } from './_lib/full-gate-github.mjs';
import { fullGateCovers } from './_lib/full-gate-push.mjs';
import { notOnRecord, recordFullGate } from './_lib/full-gate-record.mjs';
import { changedPaths, onBranch } from './_lib/gate-changes.mjs';
import {
  acquireGateLock,
  gatePipeName,
  lanePipeName,
  takeWorktreeLock,
  tryGateLock,
  worktreePipeName,
} from './_lib/gate-lock.mjs';
import {
  NOTHING_TO_CHECK,
  appRoute,
  branchHint,
  branchReminder,
  buildPlan,
  chainFor,
  formatPlanLine,
  isNothingToCheck,
  laneKind,
  laneOf,
  mainHolderOf,
  needsFullGate,
  shouldClearCaches,
} from './_lib/gate-plan.mjs';
import { releaseLock, runGate } from './_lib/gate-runner.mjs';
import { STAGES } from './_lib/gate-stages.mjs';
import { GitError, git } from './_lib/git-run.mjs';
import {
  appendGateRun,
  cachesWarm,
  chainReporters,
  clear,
  clearCaches,
  clearFailures,
  clearLeaveRequest,
  clearTimeLimits,
  decideCommit,
  decidePlanCoverage,
  driftedPaths,
  failuresPath,
  markerPath,
  needsMarker,
  planFlags,
  readFailures,
  readLeaveRequest,
  readMarker,
  readPlanRecord,
  readTimeLimits,
  seal,
  stagedPaths,
  timeLimitsPath,
  workingTree,
  writePlanRecord,
  writeWarmStamp,
} from './_lib/review-gate.mjs';

/** @typedef {import('./_lib/review-gate.mjs').GateRun} GateRun */
/** @typedef {import('./_lib/review-gate.mjs').Hold} Hold */
/** @typedef {import('./_lib/gate-plan.mjs').LaneKind} LaneKind */
/** @typedef {import('./_lib/gate-plan.mjs').Plan} Plan */
/** @typedef {import('./_lib/gate-time-limits-reporter.mjs').FailureNote} FailureNote */

const USAGE =
  'usage: node scripts/review-gate.mjs <clear|seal|check|run [--full|--github]|stage <id>>';

/** The most time-limit failures a hold lists; it counts them all. */
const MAX_HOLD_TIME_LIMITS = 50;

/** The most other failures a hold lists; it counts all it read. */
const MAX_HOLD_FAILURES = 20;

/** The flags each command takes; any other extra argument is a usage error. */
const FLAGS = new Map([['run', ['--full', '--github']]]);

/**
 * Whether `args`, what follows `command` on the command line, is a call the
 * command takes: `stage` takes one id, every other command only its flags.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {boolean}
 */
function takesArguments(command, args) {
  if (command === 'stage') return args.length === 1;
  const flags = FLAGS.get(command) ?? [];
  return args.every((arg) => flags.includes(arg));
}

/** A bad invocation or setup the caller can fix: exit 2, not a failure of the gate. */
class UsageError extends Error {}

/**
 * The package.json `scripts`, from the package.json npm names in
 * `npm_package_json` (it is set when npm runs `review`), else from the one in
 * the working directory. They hold the `review:steps` script, which is a full
 * plan's chain and where the other plans' chains copy their ESLint and
 * Prettier steps from.
 *
 * @returns {Record<string, string>}
 */
function readScripts() {
  const file =
    process.env.npm_package_json || path.join(process.cwd(), 'package.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err.message}`, { cause: err });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`, {
      cause: err,
    });
  }
  const scripts = data?.scripts;
  const steps = scripts?.['review:steps'];
  if (typeof steps !== 'string' || steps.trim() === '') {
    throw new UsageError(`no "review:steps" script in ${file}`);
  }
  return scripts;
}

/**
 * The line `seal` prints, and `run` for a plan that seals at once.
 *
 * @param {{ tree: string, head: string }} marker
 * @returns {string}
 */
function sealedLine({ tree, head }) {
  return `review-gate: sealed tree ${tree} (HEAD ${head})`;
}

/**
 * Put the full gate that just sealed `tree` on the record of full gates, and
 * print whether it got there (nothing for a plan that is not full). It never
 * throws: the gate has passed, so a record that fails costs a later gate, not
 * this one. The line goes to stdout, failure or not, and holds the first line
 * of the error.
 *
 * @param {{ tree: string }} marker
 */
async function noteFullGate({ tree }) {
  try {
    const { plan, startTree } = readPlanRecord();
    const { line } = await recordFullGate({ tree, plan, startTree });
    if (line !== '') console.log(line);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(notOnRecord(message.split(/\r?\n/, 1)[0]).line);
  }
}

/**
 * Whether a plan may be a branch plan: HEAD is on a branch other than main. Git
 * that cannot say counts as no, which gives the full plan.
 *
 * @returns {boolean}
 */
function branchPlanAllowed() {
  try {
    return onBranch();
  } catch (err) {
    if (err instanceof GitError) return false;
    throw err;
  }
}

/**
 * Whether one recorded full gate already covers the paths of a branch plan that
 * need one, as the tree `treeOf` gives holds them; false for any other plan,
 * without asking. Any error counts as not covered, and none is thrown: the
 * lines this picks are advice, the gate's exit code is for its checks, and the
 * push guard reads the same record and refuses what it can't check. A wrong
 * "not covered" costs a full gate nobody needed, and a throw would fail a gate
 * whose checks passed.
 *
 * @param {Plan} plan
 * @param {() => string} treeOf The tree to ask about, read only when needed.
 * @returns {boolean}
 */
function coveredByRecord(plan, treeOf) {
  if (plan.branch !== true) return false;
  try {
    const needing = plan.paths.filter(needsFullGate);
    return fullGateCovers(needing, treeOf(), process.env);
  } catch {
    return false;
  }
}

/**
 * The plan for the changes as they are now, and the line that says so. A plan
 * with a reason (`--full`, CI, a git failure) names it in the line in place of
 * the count and the merge-base, which `formatPlanLine` leaves out for it.
 *
 * @param {string[]} flags The arguments after `run`.
 */
function currentPlan(flags) {
  const changes = changedPaths();
  const plan = buildPlan({
    paths: changes?.paths ?? null,
    ...planFlags({ args: flags, env: process.env }),
    onBranch: branchPlanAllowed(),
  });
  return {
    plan,
    line: formatPlanLine(plan, { mergeBase: changes?.mergeBase ?? null }),
  };
}

/**
 * Seal a plan whose only stage is the seal, with no chain: say so, drop the
 * older marker (`review:steps` begins by doing that, so a failed run leaves
 * none), record the plan and seal.
 *
 * @param {{ plan: import('./_lib/gate-plan.mjs').Plan, line: string }} planned
 * @returns {number}
 */
function sealWithoutChain({ plan, line }) {
  console.log(line);
  console.log(NOTHING_TO_CHECK);
  clear();
  writePlanRecord({ plan });
  console.log(sealedLine(seal()));
  return 0;
}

/**
 * What a gate tells the waiters of a lock it takes: its worktree, the hold cap
 * it runs under there (laneOf), and what its plan is.
 *
 * @param {string} pipeName
 * @param {string} worktree
 * @param {{ full: boolean, branch?: true, kind: LaneKind }} ticket
 */
function holderOf(pipeName, worktree, { full, branch, kind }) {
  const { holdCapMs } = laneOf(pipeName, kind);
  return { worktree, holdCapMin: holdCapMs / 60_000, full, branch };
}

/**
 * Queue for the lock named `pipeName`, the small lane or the gate lock, as
 * that lock's lane says (laneOf): its name in the waiting lines and the
 * give-up message, and what this gate tells its own waiters once it holds the
 * lock (holderOf). It takes its place in the line by `queuedAt`.
 *
 * @param {string} pipeName
 * @param {string} worktree
 * @param {{ full: boolean, branch?: true, queuedAt: number, kind: LaneKind }}
 *   ticket `queuedAt` is when the gate first queued, in epoch ms; `kind` what
 *   the gate is to the small lane.
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
function queueFor(pipeName, worktree, ticket) {
  return acquireGateLock({
    pipeName,
    holder: holderOf(pipeName, worktree, ticket),
    onWait: ({ line }) => console.error(line),
    label: laneOf(pipeName, ticket.kind).label,
    queuedAt: ticket.queuedAt,
  });
}

/**
 * Add to `holds` the lock `lock`, which has just become this gate's: which pipe,
 * what the gate is there, when it got it and, once its release resolves, when it
 * went back. The hold starts with no chain on it (`recordChain` adds that).
 *
 * @param {{ release: () => Promise<void> }} lock
 * @param {string} pipeName
 * @param {LaneKind} kind
 * @param {Hold[]} holds
 * @returns {{ hold: Hold, release: () => Promise<void> }}
 */
function recordHold(lock, pipeName, kind, holds) {
  const { lane } = laneOf(pipeName, kind);
  const hold = {
    pipe: lane === 'main' ? 'main' : 'lane',
    kind: lane,
    lockedAt: new Date().toISOString(),
    cap: null,
    timeLimits: null,
    timeLimitCount: null,
    failures: null,
    failureCount: null,
  };
  holds.push(hold);
  return {
    hold,
    async release() {
      await lock.release();
      hold.releasedAt = new Date().toISOString();
    },
  };
}

/**
 * Queue for the lock named `pipeName` (queueFor) and add the hold to `holds`
 * (recordHold).
 *
 * @param {string} pipeName
 * @param {string} worktree
 * @param {Hold[]} holds
 * @param {{ full: boolean, branch?: true, queuedAt: number, kind: LaneKind }}
 *   ticket As `queueFor` takes it.
 * @returns {Promise<{ hold: Hold, release: () => Promise<void> }>}
 */
async function queueAndRecordHold(pipeName, worktree, holds, ticket) {
  const lock = await queueFor(pipeName, worktree, ticket);
  return recordHold(lock, pipeName, ticket.kind, holds);
}

/**
 * Delete a file a chain writes: before the chain, so what the file holds
 * afterwards is that chain's, and for a request to leave that no one will read,
 * after it too. False when it could not be deleted, which is a warning line and
 * no more, since the gate goes on either way. What a failure costs depends on
 * the file. Nothing in a reporter's file is then trusted, so the ledger goes
 * without it. A request to leave cannot be told from an old one, so when the
 * clear before an `app` chain in the small lane fails, a stale request can make
 * a failing chain's gate move to the gate lock once for nothing; a passing
 * chain's gate reads none.
 *
 * @param {() => void} clearFile
 * @param {string} what What the file records, for the warning.
 * @returns {boolean}
 */
function emptied(clearFile, what) {
  try {
    clearFile();
    return true;
  } catch (err) {
    console.error(`review-gate: could not clear the ${what}: ${err.message}`);
    return false;
  }
}

/**
 * Where a noted failure sorts on a hold, the likeliest stall under load first:
 * an error that is no failed assertion; then an assertion that got `null` where
 * it expected a value (a wait that gave up) or that holds a time under a
 * ceiling; then every other assertion.
 *
 * @param {FailureNote} note
 * @returns {0 | 1 | 2}
 */
function noteTier(note) {
  if (note.name !== 'AssertionError') return 0;
  if (note.actual === 'null' || note.message.includes('to be less than')) {
    return 1;
  }
  return 2;
}

/**
 * Put on `hold` what the chain that just ran under it did: what runGate said of
 * the hold cap, and the failures its reporter wrote, those on a time limit and
 * the others, each only when its file was emptied first. A file that cannot be
 * read leaves its two fields null, and the exit code stays the chain's.
 *
 * @param {Hold} hold
 * @param {NonNullable<Hold['cap']>} cap
 * @param {{ timeLimits: boolean, failures: boolean }} trusted Which of the
 *   files was emptied before the chain.
 */
function recordChain(hold, cap, trusted) {
  hold.cap = cap;
  if (trusted.timeLimits) {
    try {
      const limits = readTimeLimits();
      hold.timeLimits = limits.slice(0, MAX_HOLD_TIME_LIMITS);
      hold.timeLimitCount = limits.length;
    } catch (err) {
      console.error(
        `review-gate: could not read the time limits: ${err.message}`,
      );
    }
  }
  if (trusted.failures) {
    try {
      const notes = readFailures();
      // A stable sort: within a tier the notes stay in the order seen.
      hold.failures = notes
        .toSorted((a, b) => noteTier(a) - noteTier(b))
        .slice(0, MAX_HOLD_FAILURES);
      hold.failureCount = notes.length;
    } catch (err) {
      console.error(`review-gate: could not read the failures: ${err.message}`);
    }
  }
}

/**
 * Note that the chain that just passed left the caches warm, for the folder it
 * ran in. A stamp that cannot be written only leaves the next gate cold, so it
 * is a warning line and the exit code stays the chain's.
 *
 * @param {string} worktree
 */
function stampWarm(worktree) {
  try {
    writeWarmStamp({ worktree, cwd: process.cwd() });
  } catch (err) {
    console.error(
      `review-gate: could not write the warm stamp: ${err.message}`,
    );
  }
}

/**
 * The commit checked out now, for the gate-runs line, or null when it cannot be
 * read. The line is written whatever happened to the run, so this never throws.
 *
 * @returns {string|null}
 */
function checkedOutCommit() {
  try {
    return git(['rev-parse', '--verify', 'HEAD'], process.env).trim();
  } catch {
    return null;
  }
}

/**
 * Add the line of a gate that queued to the gate-runs ledger. A ledger that
 * cannot be written is a warning line and no more: the gate's exit code is the
 * chain's.
 *
 * @param {string} commonDir
 * @param {GateRun} run
 */
function recordGateRun(commonDir, run) {
  try {
    appendGateRun(commonDir, run);
  } catch (err) {
    console.error(
      `review-gate: could not write the gate-runs ledger: ${err.message}`,
    );
  }
}

/**
 * A queued gate: what `runPlan` knows of it before the first lock.
 *
 * @typedef {object} QueuedRun
 * @property {string[]} flags The arguments after `run`.
 * @property {Record<string, string>} scripts The package.json scripts.
 * @property {string} worktree
 * @property {string} mainPipe The gate lock's pipe.
 * @property {string} lanePipe The small lane's pipe.
 * @property {number} queuedAt When this gate first queued, in epoch ms: every
 *   queue it joins takes its place by it.
 * @property {{ holds: Hold[], plan: Plan, moved: GateRun['moved'],
 *   mainHolder: GateRun['mainHolder'] }} record What the gate-runs line says:
 *   each lock held, the plan of the last chain run (the early plan until then),
 *   why it moved, and what an `app` gate was told of the gate lock, or `cold`.
 */

/**
 * The lock a queued gate holds, or null: before its first one, between the
 * lane and the gate lock on a move, and once the lock is handed to runGate.
 *
 * @typedef {{ lock: { hold: Hold, release: () => Promise<void> } | null }} Held
 */

/**
 * tryGateLock for the gate lock, with a failure of it given as `{ error }`: the
 * gate then queues for the lock, as for any holder the lane is not for.
 *
 * @param {string} pipeName
 * @param {Parameters<typeof tryGateLock>[0]['holder']} holder
 */
async function tryMainLock(pipeName, holder) {
  try {
    return await tryGateLock({ pipeName, holder });
  } catch (error) {
    console.error(`${error.message}; queueing for the gate lock instead`);
    return { error };
  }
}

/**
 * The first lock of the run (step 2 of runPlan): the small lane for a small
 * plan, the gate lock for most others, and for an `app` plan whose caches are
 * warm, the one the gate lock's holder calls for (appRoute).
 *
 * @param {QueuedRun} run
 * @returns {Promise<{ pipe: string,
 *   lock: { hold: Hold, release: () => Promise<void> } }>}
 */
async function takeFirstLock({
  worktree,
  mainPipe,
  lanePipe,
  record,
  queuedAt,
}) {
  const { full, branch } = record.plan;
  const ticket = (kind) => ({ full, branch, queuedAt, kind });
  const queueOn = async (pipe, kind) => ({
    pipe,
    lock: await queueAndRecordHold(pipe, worktree, record.holds, ticket(kind)),
  });
  const kind = laneKind(record.plan);
  if (kind === 'small') return queueOn(lanePipe, kind);
  if (kind === 'app') {
    // The lane's cap for an app gate allows for warm caches only.
    if (cachesWarm({ worktree, cwd: process.cwd() })) {
      const holder = holderOf(mainPipe, worktree, ticket('main'));
      const tried = await tryMainLock(mainPipe, holder);
      record.mainHolder = mainHolderOf(tried);
      const route = appRoute(tried);
      if (route === 'hold') {
        const lock = recordHold(tried.lock, mainPipe, 'main', record.holds);
        return { pipe: mainPipe, lock };
      }
      if (route === 'lane') return queueOn(lanePipe, kind);
    } else {
      record.mainHolder = 'cold';
    }
  }
  return queueOn(mainPipe, 'main');
}

/**
 * Run `planned`'s chain under the lock in `held` (step 4 of runPlan), and note
 * on its hold what the chain did. From the handover on, only runGate gives the
 * lock back.
 *
 * @param {QueuedRun} run
 * @param {Held} held Holds a lock.
 * @param {{ pipe: string, kind: LaneKind,
 *   planned: { plan: Plan, line: string } }} chain `pipe` is the held lock's,
 *   and `kind` what the gate runs as there.
 * @returns {Promise<{ code: number,
 *   cap: 'none' | 'confirmed' | 'unconfirmed' }>}
 */
async function runUnder(
  { scripts, worktree, record },
  held,
  { pipe, kind, planned },
) {
  const lane = laneOf(pipe, kind);
  const { plan, line } = planned;
  console.log(line);
  if (lane.line !== '') console.log(lane.line);
  const stepsCmd = chainFor(plan, scripts);
  if (shouldClearCaches(plan)) clearCaches(worktree);
  rmSync(path.join(worktree, 'coverage'), { recursive: true, force: true });
  // What a full gate starts from, for the record of full gates. A failure
  // here stops the gate now: `seal` would fail on the same call, after the
  // whole chain.
  const startTree = plan.full ? workingTree() : undefined;
  writePlanRecord({ plan, lane: lane.lane, startTree });
  // Before the lock is handed over: from then on only runGate gives it back.
  const env = {
    ...lane.env,
    REVIEW_GATE_VITEST_REPORTERS: JSON.stringify(
      chainReporters({
        agent: Boolean(process.env.CLAUDECODE),
        githubActions: process.env.GITHUB_ACTIONS === 'true',
        file: timeLimitsPath(),
        failuresFile: failuresPath(),
      }),
    ),
  };
  const trusted = {
    timeLimits: emptied(clearTimeLimits, 'time limits'),
    failures: emptied(clearFailures, 'failures'),
  };
  // So that one found after the chain is this chain's.
  emptied(clearLeaveRequest, 'leave request');
  const { lock } = held;
  held.lock = null;
  const { code, cap } = await runGate({
    stepsCmd,
    shell: process.env.npm_config_script_shell || true,
    lock,
    holdCapMs: lane.holdCapMs,
    env,
    capHint: lane.capHint,
  });
  record.plan = plan;
  recordChain(lock.hold, cap, trusted);
  if (code === 0) {
    // Only a full, a branch or an `app` chain type-checks src and api.
    if (plan.full || plan.branch === true || plan.areas.includes('app')) {
      stampWarm(worktree);
    }
    // Last, so it is the line a person reads once the gate has passed.
    const reminder = branchReminder(plan, {
      covered: coveredByRecord(plan, () => readMarker().tree),
    });
    if (reminder !== '') console.log(reminder);
  }
  return { code, cap };
}

/**
 * Run the chain under the gate lock. A request to leave that it wrote means
 * nothing there, and is deleted.
 *
 * @param {QueuedRun} run
 * @param {Held} held Holds the gate lock.
 * @param {{ plan: Plan, line: string }} planned
 * @returns {Promise<number>}
 */
async function runOnMain(run, held, planned) {
  const { code } = await runUnder(run, held, {
    pipe: run.mainPipe,
    kind: 'main',
    planned,
  });
  emptied(clearLeaveRequest, 'leave request');
  return code;
}

/**
 * Steps 3 and 4 of runPlan for a gate that holds the small lane: run the chain
 * there when the plan still takes the lane, as the kind the plan is now. Gives
 * the chain's exit code, or why the gate has to move to the gate lock: before
 * any chain (the plan no longer fits, or its caches are cold), or after an
 * `app` chain that failed having asked to leave, or that its cap stopped.
 *
 * @param {QueuedRun} run
 * @param {Held} held Holds the lane.
 * @param {{ plan: Plan, line: string }} planned
 * @returns {Promise<{ code: number, move?: undefined } | { move: string }>}
 */
async function runInLane(run, held, planned) {
  const { worktree, lanePipe } = run;
  const kind = laneKind(planned.plan);
  if (kind === 'main') {
    return { move: 'its plan no longer fits the small lane' };
  }
  if (kind === 'app' && !cachesWarm({ worktree, cwd: process.cwd() })) {
    return { move: 'its caches are cold' };
  }
  // Queued as one kind, it runs as the kind its plan is now.
  held.lock.hold.kind = kind;
  const { code, cap } = await runUnder(run, held, {
    pipe: lanePipe,
    kind,
    planned,
  });
  if (kind === 'small') {
    emptied(clearLeaveRequest, 'leave request');
    return { code };
  }
  // Something of the chain may still run, in this worktree: no second one.
  if (cap === 'unconfirmed') {
    console.error(
      'review-gate: the old chain may still be running, so this gate will ' +
        'not start another in this worktree.',
    );
    return { code };
  }
  if (cap === 'confirmed') {
    const minutes = laneOf(lanePipe, kind).holdCapMs / 60_000;
    return {
      move: `the app gate hit the ${minutes} min hold cap in the small lane`,
    };
  }
  // gate-select exits 1 once it has written a request, and the chain stops
  // there, so one that passed asked nothing: a request on file is an old one.
  if (code === 0) return { code };
  const request = readLeaveRequest();
  if (request === null) return { code };
  return {
    move:
      request === 'unreadable'
        ? 'gate-select asked to leave (its request was unreadable)'
        : request.reason,
  };
}

/**
 * The move (step 3 of runPlan): give the lane back if the gate still has it,
 * say why, queue for the gate lock with the gate's arrival time, plan again and
 * run the chain from the start. The lane is never held while the gate waits for
 * the gate lock.
 *
 * @param {QueuedRun} run
 * @param {Held} held
 * @param {Plan} plan The last plan made, which the gate tells its waiters of.
 * @param {string} reason
 * @returns {Promise<number>}
 */
async function moveToMain(run, held, plan, reason) {
  const { flags, worktree, mainPipe, record, queuedAt } = run;
  if (held.lock !== null) {
    await releaseLock(held.lock);
    held.lock = null;
  }
  record.moved = { reason, at: new Date().toISOString() };
  // Before the queue: review-summary starts its reading at this line.
  console.log(`review-gate: moving to the main lock: ${reason}`);
  const { full, branch } = plan;
  held.lock = await queueAndRecordHold(mainPipe, worktree, record.holds, {
    full,
    branch,
    queuedAt,
    kind: 'main',
  });
  const planned = currentPlan(flags);
  if (isNothingToCheck(planned.plan)) return sealWithoutChain(planned);
  return runOnMain(run, held, planned);
}

/**
 * Steps 2 to 4 of `runPlan`, from the first queue on: take the lock, plan
 * again, run the chain, and move to the gate lock when the lane turns out not
 * to be for it. Adds to `run.record` each lock held, with what the chain under
 * it did, and the plan of the chain it ran.
 *
 * @param {QueuedRun} run `record.plan` comes in as the early plan.
 * @returns {Promise<number>}
 */
async function runQueued(run) {
  /** @type {Held} */
  const held = { lock: null };
  try {
    const first = await takeFirstLock(run);
    held.lock = first.lock;
    const planned = currentPlan(run.flags);
    if (isNothingToCheck(planned.plan)) return sealWithoutChain(planned);
    if (first.pipe === run.mainPipe) {
      return await runOnMain(run, held, planned);
    }
    const inLane = await runInLane(run, held, planned);
    if (inLane.move === undefined) return inLane.code;
    return await moveToMain(run, held, planned.plan, inLane.move);
  } finally {
    // From the handover to runGate on, only it gives a lock back.
    if (held.lock !== null) await releaseLock(held.lock);
  }
}

/**
 * Take the worktree pipe, plan the checks, take a lock for the ones that need
 * a chain (the small lane for a small plan and, beside a full or branch gate,
 * for some `app` plans; the gate lock for any other), run the chain under it,
 * and return its exit code. Any failure before the chain starts, the locks' own
 * (a refused worktree and the 120 min wait cap among them) included, throws,
 * so the chain never runs without the worktree pipe and a lock. Specs for the
 * lane: docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3
 * and 7, and docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md,
 * Design 2, 3, 7 and 8.
 *
 * 0. The worktree pipe is taken first, before anything is planned or
 *    written; only the `review:steps` read and the three `git rev-parse`
 *    calls come first. When another gate in this worktree holds it, running
 *    or still queued, the run is refused at once (`takeWorktreeLock`), having
 *    touched none of that gate's marker, plan record, `coverage/` or
 *    `.cache/`. The order is the worktree pipe, then a lock, never the other
 *    way, so two gates cannot each hold one and wait for the other.
 * 1. The plan is made next, with no lock: a plan with nothing to check seals
 *    at once and never waits behind another gate. A branch gate prints here
 *    that it is one and not the full gate (branchHint), unless a recorded full
 *    gate covers its paths as the working tree holds them (coveredByRecord).
 * 2. Otherwise the gate takes a first lock (takeFirstLock), by what laneKind
 *    says it is. A `small` one queues for the small lane and a `main` one for
 *    the gate lock. An `app` one whose caches are cold queues for the gate
 *    lock too, and its ledger line says `cold`. A warm one tries that lock
 *    once (tryGateLock, which never waits) and holds it when it is free. Held
 *    by a full gate, a branch gate, or one that does not say what it is, it
 *    queues for the lane, and stays in that line even if the gate lock frees;
 *    held by any other, it queues for the gate lock. Once it holds a lock the
 *    plan is made again, since a wait of up to 120 min can leave the first one
 *    stale. If the changes now leave nothing to check, the run seals and gives
 *    the lock back.
 * 3. The move. A gate in the lane moves to the gate lock when its new plan no
 *    longer takes the lane (or is `app` and the caches are cold), and, for an
 *    `app` chain, when the chain failed having asked to leave (gate-select's
 *    request, one it cannot read included) or was killed at the hold cap with
 *    the kill confirmed. An unconfirmed kill ends the run with exit 1: the old
 *    chain may still run in this worktree. A move gives the lane back first,
 *    and only then queues for the gate lock, where it plans again (and seals
 *    there, should nothing be left to check) and runs the chain from the
 *    start. The lane is never held while the gate waits for the gate lock:
 *    sync-deps holds the gate lock while it waits for the lane, so the other
 *    order could leave each waiting for the other. A gate that holds the gate
 *    lock stays there, whatever its plan becomes, and ignores a request to
 *    leave.
 *    The second wait has its own 120 min cap. Before it, the lane wait is
 *    usually seconds; at worst one `npm ci` (up to its 75 min hold cap) plus
 *    up to 5 min for each small gate queued ahead, or 8 for each `app` one.
 *    The gate keeps its arrival time: it joins the gate lock's line by when it
 *    first queued (spec: 2026-12-28-app-plans-small-lane-design.md, owner
 *    decision 4). The `full` and `branch` it tells its own waiters are those
 *    of the last plan made before each queue, so a gate whose plan becomes
 *    full while it waits for the gate lock runs its chain announcing
 *    `full: false`. That costs an overlap, never safety.
 * 4. Under the lock, the plan line prints, once for each chain, and for the
 *    lane the lane's line after it: the lane is the lock held (laneOf), never
 *    the plan alone. Then the chain is built (a bad `review:steps` fails before
 *    anything is deleted), the caches go when the plan says so (a gate ahead
 *    may have been using them until now), `coverage/` goes (every chain starts
 *    without the last run's), and the plan is recorded for `seal`, marked for
 *    an `app` chain in the lane, where gate-select checks its selections. The
 *    time-limit, failures and leave-request files are emptied, and the chain
 *    runs under that lane's hold cap, environment (the lane's one Vitest
 *    worker, and for every lock the reporter list that records its failures in
 *    those files) and cap-line hint.
 * 5. Two records (spec: 2026-12-28-app-plans-small-lane-design.md, Design 2
 *    and 6). A chain that passes under a full, a branch or an `app` plan
 *    leaves the warm stamp, and a branch gate then says, last, to run the full
 *    one before the push, or that a recorded one covers the tree it sealed
 *    (branchReminder). A gate that queued for a lock adds
 *    one line to the gate-runs ledger as its run returns or throws, with the
 *    commit checked out then, each lock it held and, under the ones a chain
 *    ran, its cap, its time-limit failures and its other failures, and why it
 *    moved (`moved`) and what an `app` gate was told of the gate lock, or that
 *    its caches were cold (`mainHolder`). A gate killed first (Ctrl+C while
 *    queued, or a closed terminal) adds none, nor does one refused its
 *    worktree, or sealed with nothing to check before it queued. Neither
 *    record can change the exit code.
 *
 * The lock rules (R6): each lock is the OS's, tied to this process, so it is
 * freed however the process ends. Even so, a lock is given back as soon as the
 * run can no longer use it: by `runGate` once the chain has been handed over,
 * and by `runQueued` on every other way out after a lock was taken (a throw
 * from any of the steps above and the seal of a plan with nothing to check
 * alike), the lane on a move included. Without that, a failed run would hold
 * the lock until its process had flushed its output and exited. The worktree
 * pipe follows the same rules, and this function gives it back last, however
 * the run ended.
 *
 * With `--github` the gate runs on GitHub: nothing of steps 1 to 5 happens
 * here, and runGithubGate (full-gate-github.mjs) has its own rules.
 *
 * @param {string[]} flags The arguments after `run`.
 * @returns {Promise<number>}
 */
async function runPlan(flags) {
  const { github, ci } = planFlags({ args: flags, env: process.env });
  if (github && ci) {
    throw new UsageError(
      '--github is for a worktree on your own machine, and CI=true is set',
    );
  }
  // Read the scripts first: a repo with no `review:steps` fails at once, not
  // after a turn in the queue.
  const scripts = readScripts();
  const commonDir = git(['rev-parse', '--git-common-dir'], process.env).trim();
  const gitDir = git(['rev-parse', '--absolute-git-dir'], process.env).trim();
  const worktree = git(['rev-parse', '--show-toplevel'], process.env).trim();

  const worktreeLock = await takeWorktreeLock({
    pipeName: worktreePipeName(gitDir, process.cwd()),
    holder: { worktree },
  });
  try {
    if (github) return await runGithubGate({ scripts, commonDir, worktree });
    const early = currentPlan(flags);
    if (isNothingToCheck(early.plan)) return sealWithoutChain(early);
    // Before the queue, so a branch's last gate can be stopped in time.
    const hint = branchHint(early.plan, {
      covered: coveredByRecord(early.plan, workingTree),
    });
    if (hint !== '') console.log(hint);

    // Both names before either lock, so a name that cannot be made fails
    // with nothing but the worktree pipe held.
    const mainPipe = gatePipeName(commonDir, process.cwd());
    const lanePipe = lanePipeName(commonDir, process.cwd());
    // Epoch ms, the form a waiting gate's ticket takes.
    const queuedAt = Date.now();
    const record = {
      holds: [],
      plan: early.plan,
      moved: null,
      mainHolder: null,
    };
    // What the ledger says of a run that throws: the CLI exits 1.
    let code = 1;
    try {
      code = await runQueued({
        flags,
        scripts,
        worktree,
        mainPipe,
        lanePipe,
        record,
        queuedAt,
      });
      return code;
    } finally {
      recordGateRun(commonDir, {
        v: 1,
        worktree,
        queuedAt: new Date(queuedAt).toISOString(),
        holds: record.holds,
        end: new Date().toISOString(),
        full: record.plan.full,
        ...(record.plan.branch === true ? { branch: true } : {}),
        areas: record.plan.areas,
        head: checkedOutCommit(),
        code,
        moved: record.moved,
        mainHolder: record.mainHolder,
      });
    }
  } finally {
    // Here, not at process exit: a process that lingers after its run must
    // not refuse the next gate in this worktree.
    await releaseLock(worktreeLock);
  }
}

/**
 * The hook's check, as a run of early exits: a commit of only `docs`,
 * `python` and `none` paths passes with no marker (and the marker is not read);
 * otherwise a marker must exist, the staged files must match the tree it
 * sealed, and its plan must cover the areas the staged paths are in.
 *
 * @returns {number}
 */
function check() {
  const staged = stagedPaths();
  if (!needsMarker(staged)) return 0;
  const marker = readMarker();
  if (marker === null) {
    console.error(
      'review-gate: commit blocked. No passing `npm run review` is on record ' +
        `for this worktree (${markerPath()} does not exist). ` +
        'Run `npm run review`, then commit again.',
    );
    return 1;
  }
  const reason =
    decideCommit({ staged, drifted: driftedPaths(marker.tree) }) ??
    // A git failure here is left to throw, which blocks the commit.
    decidePlanCoverage({ staged, plan: marker.plan, onBranch: onBranch() });
  if (reason === null) return 0;
  console.error(`review-gate: ${reason}`);
  return 1;
}

/**
 * Print the marker line for a stage: `review-gate: stage <id>`. review-summary
 * opens the scripts tests' zone on it, because the Vitest banner and totals
 * that follow look like the app run's.
 *
 * @param {string[]} args The one id `takesArguments` let through.
 * @returns {number}
 */
function markStage([id]) {
  if (!STAGES.some((stage) => stage.id === id)) {
    const known = STAGES.map((stage) => stage.id).join(', ');
    throw new Error(`no stage ${id} (the stages are ${known})`);
  }
  console.log(`review-gate: stage ${id}`);
  return 0;
}

/**
 * A Map, so `toString` and other prototype keys are not commands. Each takes
 * the arguments after its name (`takesArguments` says which).
 *
 * @type {Map<string, (args: string[]) => number | Promise<number>>}
 */
const COMMANDS = new Map([
  [
    'clear',
    () => {
      clear();
      return 0;
    },
  ],
  [
    'seal',
    async () => {
      const marker = seal();
      console.log(sealedLine(marker));
      await noteFullGate(marker);
      return 0;
    },
  ],
  ['check', check],
  ['run', runPlan],
  ['stage', markStage],
]);

/**
 * @param {string[]} args
 * @returns {Promise<number>}
 */
async function main(args) {
  const [command = '', ...rest] = args;
  const run = COMMANDS.get(command);
  if (run === undefined || !takesArguments(command, rest)) {
    console.error(USAGE);
    return 2;
  }
  try {
    return await run(rest);
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err))
      // The lock's own messages carry the prefix already.
      .replace(/^review-gate: /, '');
    if (err instanceof UsageError) {
      console.error(`review-gate ${command}: ${message}`);
      return 2;
    }
    const prefix =
      command === 'check'
        ? 'review-gate: commit blocked, the check failed:'
        : `review-gate ${command} failed:`;
    console.error(`${prefix} ${message}`);
    return 1;
  }
}

/** Resolve once what was written to `stream` has been handed to the OS. */
function flushed(stream) {
  return new Promise((resolve) => stream.write('', resolve));
}

const command = process.argv[2];
const code = await main(process.argv.slice(2));
if (command === 'run') {
  // After a give-up on a chain that would not die, its ChildProcess handle
  // still holds the event loop open, so `run` ends the process itself, once
  // everything it printed has gone out.
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
}
process.exitCode = code;
