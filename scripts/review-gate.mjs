#!/usr/bin/env node
/**
 * Commit gate CLI. Logic lives in scripts/_lib/review-gate.mjs.
 *
 *   run    `npm run review` is this: take this worktree's pipe, which refuses
 *          the run at once when another gate in the worktree already runs or
 *          waits; plan the checks from the files that changed (gate-plan.mjs);
 *          take a lock, waiting its turn behind any other gate on it; plan
 *          again now that the lock is held; run the plan's chain; and give
 *          both back. Exits with the chain's code. The lock is the small lane
 *          for a small plan (isSmallPlan: a few non-spawn test files, or a
 *          tooling plan's Prettier and syntax check), so it runs beside a gate
 *          that holds the machine-wide gate lock, the lock every other plan
 *          takes. A lane chain runs Vitest on one worker under a 5 min hold
 *          cap. A lane gate whose plan is no longer small once it holds the
 *          lane gives the lane back, and only then queues for the gate lock
 *          (spec: 2026-12-23-gate-small-lane-design.md, Design 3 and 7). The
 *          plan line prints once, under the lock the chain runs under.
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
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md and
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md (Design 3, 6
 * and 7).
 *
 * Node builtins and this repo's own scripts/_lib modules only: the hook runs
 * this file in worktrees that have no node_modules.
 */
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fullGateCovers } from './_lib/full-gate-push.mjs';
import { notOnRecord, recordFullGate } from './_lib/full-gate-record.mjs';
import { changedPaths, onBranch } from './_lib/gate-changes.mjs';
import {
  acquireGateLock,
  gatePipeName,
  lanePipeName,
  takeWorktreeLock,
  worktreePipeName,
} from './_lib/gate-lock.mjs';
import {
  NOTHING_TO_CHECK,
  branchHint,
  branchReminder,
  buildPlan,
  chainFor,
  formatPlanLine,
  isNothingToCheck,
  isSmallPlan,
  laneOf,
  needsFullGate,
  shouldClearCaches,
} from './_lib/gate-plan.mjs';
import { releaseLock, runGate } from './_lib/gate-runner.mjs';
import { STAGES } from './_lib/gate-stages.mjs';
import { GitError, git } from './_lib/git-run.mjs';
import {
  appendGateRun,
  chainReporters,
  clear,
  clearCaches,
  clearFailures,
  clearTimeLimits,
  decideCommit,
  decidePlanCoverage,
  driftedPaths,
  failuresPath,
  markerPath,
  needsMarker,
  planFlags,
  readFailures,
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
/** @typedef {import('./_lib/gate-plan.mjs').Plan} Plan */
/** @typedef {import('./_lib/gate-time-limits-reporter.mjs').FailureNote} FailureNote */

const USAGE =
  'usage: node scripts/review-gate.mjs <clear|seal|check|run [--full]|stage <id>>';

/** The most time-limit failures a hold lists; it counts them all. */
const MAX_HOLD_TIME_LIMITS = 50;

/** The most other failures a hold lists; it counts all it read. */
const MAX_HOLD_FAILURES = 20;

/** The flags each command takes; any other extra argument is a usage error. */
const FLAGS = new Map([['run', ['--full']]]);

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
 * Queue for the lock named `pipeName`, the small lane or the gate lock, as
 * that lock's lane says (laneOf): its name in the waiting lines and the
 * give-up message, and the hold cap this gate tells its own waiters once it
 * holds the lock. It tells them too whether its plan is `full`, and `branch`
 * for a branch gate, and takes its place in the line by `queuedAt`.
 *
 * @param {string} pipeName
 * @param {string} worktree
 * @param {{ full: boolean, branch?: true, queuedAt: number }} ticket
 *   `queuedAt` is when the gate first queued, in epoch ms.
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
function queueFor(pipeName, worktree, { full, branch, queuedAt }) {
  const { label, holdCapMs } = laneOf(pipeName);
  return acquireGateLock({
    pipeName,
    holder: { worktree, holdCapMin: holdCapMs / 60_000, full, branch },
    onWait: ({ line }) => console.error(line),
    label,
    queuedAt,
  });
}

/**
 * Queue for the lock named `pipeName` and add the hold to `holds`: when the
 * lock became this gate's, and, once its release resolves, when it went back.
 * The hold starts with no chain on it (`recordChain` adds that).
 *
 * @param {string} pipeName
 * @param {string} worktree
 * @param {Hold[]} holds
 * @param {{ full: boolean, branch?: true, queuedAt: number }} ticket As
 *   `queueFor` takes it.
 * @returns {Promise<{ hold: Hold, release: () => Promise<void> }>}
 */
async function queueAndRecordHold(pipeName, worktree, holds, ticket) {
  const lock = await queueFor(pipeName, worktree, ticket);
  const kind = laneOf(pipeName).lane;
  const hold = {
    pipe: kind === 'small' ? 'lane' : 'main',
    kind,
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
 * Empty a file the chain's reporter appends to, before the chain, so what it
 * holds afterwards is that chain's. False when it could not be emptied: then
 * nothing in it can be trusted. A ledger detail, so it is a warning line and no
 * more.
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
 * Steps 2 to 4 of `runPlan`, from the first queue on: take the lock, plan
 * again, move when the plan grew, and run the chain. Adds to `record` each
 * lock held, with what the chain under it did, and the plan of the chain it
 * ran.
 *
 * @param {{
 *   flags: string[],
 *   scripts: Record<string, string>,
 *   worktree: string,
 *   mainPipe: string,
 *   lanePipe: string,
 *   record: { holds: Hold[], plan: Plan },
 *   queuedAt: number,
 * }} run `record.plan` comes in as the early plan. `queuedAt` is when this gate
 *   first queued, in epoch ms: both queues take their place by it.
 * @returns {Promise<number>}
 */
async function runQueued({
  flags,
  scripts,
  worktree,
  mainPipe,
  lanePipe,
  record,
  queuedAt,
}) {
  let pipe = isSmallPlan(record.plan) ? lanePipe : mainPipe;
  /** The lock held; null between the lane's release and the gate lock. */
  let lock = await queueAndRecordHold(pipe, worktree, record.holds, {
    full: record.plan.full,
    branch: record.plan.branch,
    queuedAt,
  });
  let handedOver = false;
  try {
    let planned = currentPlan(flags);
    if (isNothingToCheck(planned.plan)) return sealWithoutChain(planned);
    if (laneOf(pipe).lane === 'small' && !isSmallPlan(planned.plan)) {
      // The lane goes back before the gate queues for the gate lock.
      await releaseLock(lock);
      lock = null;
      pipe = mainPipe;
      lock = await queueAndRecordHold(pipe, worktree, record.holds, {
        full: planned.plan.full,
        branch: planned.plan.branch,
        queuedAt,
      });
      planned = currentPlan(flags);
      if (isNothingToCheck(planned.plan)) return sealWithoutChain(planned);
    }
    const lane = laneOf(pipe);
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
    writePlanRecord({ plan, startTree });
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
    handedOver = true;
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
    return code;
  } finally {
    if (!handedOver && lock !== null) await releaseLock(lock);
  }
}

/**
 * Take the worktree pipe, plan the checks, take a lock for the ones that need
 * a chain (the small lane for a small plan, the gate lock for any other), run
 * the chain under it, and return its exit code. Any failure before the chain
 * starts, the locks' own (a refused worktree and the 120 min wait cap among
 * them) included, throws, so the chain never runs without the worktree pipe
 * and a lock. Spec for the lane:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3 and 7.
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
 * 2. Otherwise the gate queues: for the small lane when the plan is small
 *    (isSmallPlan), for the gate lock when it is not. Once it holds the lock
 *    the plan is made again, since a wait of up to 120 min can leave the
 *    first one stale. If the changes now leave nothing to check, the run
 *    seals and gives the lock back.
 * 3. The move. A gate in the lane whose new plan is no longer small gives the
 *    lane back first, and only then queues for the gate lock, where it plans
 *    a third time (and seals there, should nothing be left to check). The
 *    lane is never held while the gate waits for the gate lock: sync-deps
 *    holds the gate lock while it waits for the lane, so the other order
 *    could leave each waiting for the other. A gate that holds the gate lock
 *    stays there, whatever its plan becomes. The second wait has its own
 *    120 min cap. Before it, the lane wait is usually seconds; at worst one
 *    `npm ci` (up to its 75 min hold cap) plus up to 5 min for each small
 *    gate queued ahead. The gate keeps its arrival time: it joins the gate
 *    lock's line by when it first queued (spec:
 *    2026-12-28-app-plans-small-lane-design.md, owner decision 4). The `full`
 *    and `branch` it tells its own waiters are those of the last plan made
 *    before each queue, so a gate whose plan becomes full while it waits for
 *    the gate lock runs its chain announcing `full: false`. That costs an
 *    overlap, never safety.
 * 4. Under the lock, the plan line prints, once a run, and for the lane the
 *    lane's line after it: the lane is the lock held (laneOf), never the plan.
 *    Then the chain is built (a bad `review:steps` fails before anything is
 *    deleted), the caches go when the plan says so (a gate ahead may have
 *    been using them until now), `coverage/` goes (every chain starts without
 *    the last run's), and the plan is recorded for `seal`. The time-limit and
 *    failures files are emptied, and the chain runs under that lane's hold cap,
 *    environment (the lane's one Vitest worker, and for every lock the reporter
 *    list that records its failures in those files) and cap-line hint.
 * 5. Two records (spec: 2026-12-28-app-plans-small-lane-design.md, Design 2
 *    and 6). A chain that passes under a full, a branch or an `app` plan
 *    leaves the warm stamp, and a branch gate then says, last, to run the full
 *    one before the push, or that a recorded one covers the tree it sealed
 *    (branchReminder). A gate that queued for a lock adds
 *    one line to the gate-runs ledger as its run returns or throws, with the
 *    commit checked out then, each lock it held and, under the ones a chain
 *    ran, its cap, its time-limit failures and its other failures. A gate
 *    killed first (Ctrl+C while queued, or a closed terminal) adds none, nor
 *    does one refused its worktree, or sealed with nothing to check before it
 *    queued. Neither record can change the exit code.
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
 * @param {string[]} flags The arguments after `run`.
 * @returns {Promise<number>}
 */
async function runPlan(flags) {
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
    const record = { holds: [], plan: early.plan };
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
