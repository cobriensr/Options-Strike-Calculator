/**
 * `npm run review -- --github`: a full gate that runs on GitHub's machines, and
 * whose pass goes on the same record as a local one. Spec:
 * docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The command".
 * What may be sent is in full-gate-snapshot.mjs, the calls to GitHub and the
 * push in full-gate-gh.mjs, and what a run says in full-gate-verdict.mjs.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only:
 * .githooks/pre-commit loads scripts/review-gate.mjs in worktrees that have no
 * node_modules.
 */
import { setTimeout as pause } from 'node:timers/promises';
import {
  PUSH_CAP_MS,
  cancelRun,
  checkGh,
  deleteTag,
  findRun,
  gateTags,
  jobsOf,
  logOf,
  pushSnapshot,
  unfinishedRuns,
} from './full-gate-gh.mjs';
import { notOnRecord, recordGithubGate } from './full-gate-record.mjs';
import {
  checkedSnapshot,
  commitSnapshot,
  refusal,
} from './full-gate-snapshot.mjs';
import { TAG_PREFIX, failureTails, judge } from './full-gate-verdict.mjs';
import {
  SMALL_HOLD_CAP_MS,
  acquireGateLock,
  githubPipeName,
  lanePipeName,
} from './gate-lock.mjs';
import {
  buildPlan,
  formatStep,
  laneOf,
  shouldClearCaches,
} from './gate-plan.mjs';
import { releaseLock, runGate } from './gate-runner.mjs';
import { runGit } from './git-run.mjs';
import {
  appendGateRun,
  assertRunByReview,
  clear,
  clearCaches,
  sealTree,
} from './review-gate.mjs';

/** @typedef {import('./full-gate-gh.mjs').Run} Run */
/** @typedef {import('./full-gate-snapshot.mjs').Snapshot} Snapshot */
/** @typedef {import('./full-gate-verdict.mjs').FailedJob} FailedJob */
/** @typedef {import('./full-gate-verdict.mjs').GateJob} GateJob */
/** @typedef {import('./gate-plan.mjs').Plan} Plan */
/** @typedef {import('./review-gate.mjs').GithubFields} GithubFields */
/** @typedef {import('./review-gate.mjs').Hold} Hold */

const MINUTE_MS = 60_000;

/** How often GitHub is asked about the run. */
const POLL_MS = 30_000;

/** How long the run has, from the push. */
const RUN_CAP_MS = 45 * MINUTE_MS;

/**
 * What the GitHub lock's holder tells its waiters is its longest hold, apart
 * from a wait for the small lane.
 */
const HOLD_CAP_MS = SMALL_HOLD_CAP_MS + PUSH_CAP_MS + RUN_CAP_MS;

/**
 * What the gate-runs line says of this gate: the lane it held, the plan of what
 * it sent (of the early check until then), and its run and the GitHub lock.
 *
 * @typedef {{ holds: Hold[], plan: Plan, github: GithubFields }} RunRecord
 */

const now = () => new Date().toISOString();

/**
 * Do a part of the gate that must not decide how it ends: a failure is a
 * warning line, and gives undefined.
 *
 * @template T
 * @param {string} what What could not be done, for the line.
 * @param {() => T | Promise<T>} work
 * @returns {Promise<T | undefined>}
 */
async function attempt(what, work) {
  try {
    return await work();
  } catch (err) {
    console.error(`review-gate: could not ${what}: ${err.message}`);
    return undefined;
  }
}

/** The full plan of a change, which says what the ledger and `.cache/` need. */
const fullPlanOf = ({ paths }) => buildPlan({ paths, full: true, ci: false });

/**
 * The working tree as it is now, checked that it may go to GitHub, and that
 * `gh` can send it there. Throws a refusal.
 *
 * @returns {Promise<Snapshot>}
 */
async function readyToSend() {
  const snapshot = checkedSnapshot();
  try {
    await checkGh();
  } catch (err) {
    throw refusal(
      `gh can't read this repository (${err.message}). Check it with \`gh auth status\`.`,
      { cause: err },
    );
  }
  return snapshot;
}

/**
 * Queue for a lock, and keep on `times` when it became this gate's and when
 * its release resolved.
 *
 * @param {object} wanted
 * @param {string} wanted.pipeName
 * @param {string} wanted.label The lock's name in the waiting lines.
 * @param {number} wanted.holdCapMs
 * @param {string} wanted.worktree
 * @param {number} wanted.queuedAt When the gate first queued, in epoch ms.
 * @param {GithubFields | Hold} times
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
async function takeLock(
  { pipeName, label, holdCapMs, worktree, queuedAt },
  times,
) {
  const lock = await acquireGateLock({
    pipeName,
    holder: { worktree, holdCapMin: holdCapMs / MINUTE_MS, full: true },
    onWait: ({ line }) => console.error(line),
    label,
    queuedAt,
  });
  times.lockedAt = now();
  return {
    async release() {
      await lock.release();
      times.releasedAt = now();
    },
  };
}

/**
 * Run the chain's own Prettier step, because the workflow only checks. It runs
 * under the small lane, which sync-deps.mjs takes before it replaces
 * node_modules, and runGate gives the lane back.
 *
 * @param {object} step
 * @param {string} step.stepsCmd
 * @param {string} step.lanePipe
 * @param {string} step.worktree
 * @param {number} step.queuedAt
 * @param {RunRecord} record
 */
async function format({ stepsCmd, lanePipe, worktree, queuedAt }, record) {
  // This worktree's own folder, and its pipe keeps any other gate out of it.
  if (shouldClearCaches(record.plan)) clearCaches(worktree);
  const { label, holdCapMs } = laneOf(lanePipe, 'small');
  /** @type {Hold} */
  const hold = {
    pipe: 'lane',
    kind: 'small',
    lockedAt: now(),
    cap: null,
    timeLimits: null,
    timeLimitCount: null,
    failures: null,
    failureCount: null,
  };
  const lock = await takeLock(
    { pipeName: lanePipe, label, holdCapMs, worktree, queuedAt },
    hold,
  );
  record.holds.push(hold);
  const { code, cap } = await runGate({
    stepsCmd,
    shell: process.env.npm_config_script_shell || true,
    lock,
    holdCapMs,
  });
  hold.cap = cap;
  if (code !== 0) throw refusal('the Prettier step failed');
}

/**
 * Cancel every unfinished run of the workflow, then delete every tag that
 * starts it. Under the GitHub lock, each belongs to this gate or to one that
 * was killed before it could do this. A part that fails is left to the next
 * gate.
 */
async function cleanUp() {
  const runs = await attempt('list the unfinished runs', unfinishedRuns);
  for (const id of runs ?? []) {
    await attempt(`cancel run ${id}`, () => cancelRun(id));
  }
  const tags = await attempt("list the gate's tags", gateTags);
  for (const tag of tags ?? []) {
    await attempt(`delete the tag ${tag}`, () => deleteTag(tag));
  }
}

/**
 * Ask about the run of `commit` every POLL_MS until all of it has ended, so
 * that one run shows every failure, and for RUN_CAP_MS at most. A call that
 * fails is made again at the next round. GitHub's list of jobs can lag behind
 * the run, so one that ended with no verdict is asked about once more.
 *
 * @param {string} commit
 * @returns {Promise<{ run: Run | null, jobs: GateJob[], gaveUp: string | null }>}
 *   `jobs` is the last list GitHub gave; `gaveUp` is why the time ran out.
 */
async function waitForRun(commit) {
  const deadline = Date.now() + RUN_CAP_MS;
  /** @type {Run | null} */
  let run = null;
  /** @type {GateJob[]} */
  let jobs = [];
  let failure = null;
  // Whether the last answer was a run that had ended, with no verdict.
  let endedWithNone = false;
  while (Date.now() < deadline) {
    await pause(POLL_MS);
    try {
      const found = await findRun(commit);
      if (found !== null) {
        if (run === null) console.log(`review-gate: the run is ${found.url}`);
        run = found;
        jobs = await jobsOf(found.id);
        const ended =
          found.completed &&
          jobs.every(({ conclusion }) => conclusion !== null);
        if (ended && (endedWithNone || judge(jobs).outcome !== 'none')) {
          return { run, jobs, gaveUp: null };
        }
        endedWithNone = ended;
      }
      failure = null;
    } catch (err) {
      failure = err;
    }
  }
  if (endedWithNone) return { run, jobs, gaveUp: null };
  const minutes = RUN_CAP_MS / MINUTE_MS;
  let gaveUp = `the run had not ended after ${minutes} min`;
  if (failure !== null) gaveUp = `GitHub did not answer (${failure.message})`;
  else if (run === null) {
    gaveUp = `GitHub showed no run of the snapshot in ${minutes} min`;
  }
  return { run, jobs, gaveUp };
}

/**
 * Seal the snapshot and put it on the record. Both take its tree, never the
 * commit that was pushed: a commit's id passes for a tree's there, and the
 * commit hook and the push check would then find nothing under it. The warm
 * stamp stays as it is, because nothing warmed this machine's caches.
 *
 * The gate has passed, so a record that fails costs a later gate, not this one.
 *
 * @param {Snapshot} snapshot
 * @param {Run} run
 */
function passed({ tree, mergeBase }, run) {
  const { head } = sealTree(tree);
  console.log(
    `review-gate: passed on GitHub: sealed tree ${tree} (HEAD ${head})`,
  );
  let result;
  try {
    result = recordGithubGate({ tree, mergeBase, githubRun: run.id });
  } catch (err) {
    result = notOnRecord(err.message.split(/\r?\n/, 1)[0]);
  }
  console.log(result.line);
}

/**
 * Drop this worktree's older seal, as a local gate does, and print what failed
 * with the end of each step's log.
 *
 * @param {FailedJob[]} failed
 * @param {Run} run
 */
async function reportFailure(failed, run) {
  clear();
  for (const { id, job, steps } of failed) {
    const log = await attempt(`read the log of ${job}`, () => logOf(id));
    const tails = failureTails(log ?? '', steps.length);
    steps.forEach((step, at) => {
      const name = `review-gate: ${job}: ${step} failed.`;
      if (tails[at] === '') {
        console.error(`${name} Its log is at ${run.url}`);
      } else {
        console.error(`${name} The end of its log:`);
        console.error(tails[at]);
      }
    });
  }
  const names = failed.map(({ job, steps }) => `${job}: ${steps.join(', ')}`);
  console.error(
    `review-gate: FAILED on GitHub: ${names.join('; ')} (${run.url})`,
  );
}

/**
 * Judge the run, do what its outcome calls for, and give the exit code. A gate
 * step that failed counts even when the time ran out on the rest.
 *
 * @param {Snapshot} snapshot
 * @param {Awaited<ReturnType<typeof waitForRun>>} ended
 * @returns {Promise<number>}
 */
async function conclude(snapshot, { run, jobs, gaveUp }) {
  const verdict = judge(jobs);
  if (verdict.outcome === 'passed') {
    passed(snapshot, run);
    return 0;
  }
  if (verdict.outcome === 'failed') {
    await reportFailure(verdict.failed, run);
    return 1;
  }
  // No local gate starts by itself: that load is what this command is to spare.
  console.error(
    `review-gate: no verdict from GitHub: ${gaveUp ?? verdict.why}. Nothing ` +
      'was sealed, and an older seal still stands. For a full gate on this ' +
      'machine, run `npm run review -- --full`.',
  );
  return 1;
}

/**
 * Send the working tree as it is now and see its run through. The checks are
 * made again here, on the very tree that is sent: after the last wait and the
 * formatting, so nothing that appeared meanwhile slips past them.
 *
 * @param {RunRecord} record
 * @returns {Promise<number>} The exit code.
 */
async function sendAndWait(record) {
  const snapshot = await readyToSend();
  record.plan = fullPlanOf(snapshot);
  const { github } = record;
  const time = now().replaceAll(/[-:]|\.\d+/g, '');
  const tag = `${TAG_PREFIX}${snapshot.tree.slice(0, 12)}-${time}`;
  const commit = commitSnapshot(snapshot);
  try {
    await pushSnapshot(commit, tag);
    github.start = now();
    console.log(
      `review-gate: sent to GitHub as ${tag}; its run has ${RUN_CAP_MS / MINUTE_MS} min`,
    );
    const ended = await waitForRun(commit);
    github.run = ended.run?.id ?? null;
    github.end = now();
    return await conclude(snapshot, ended);
  } finally {
    // After a failed push too: one stopped at its time limit may have landed.
    // It may also land after this, and the next gate's first clean-up ends it.
    await cleanUp();
  }
}

/** The commit checked out, for the gate-runs line, or null. */
function checkedOutCommit() {
  const { status, stdout } = runGit(
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    process.env,
  );
  return status === 0 ? stdout.trim() : null;
}

/**
 * Run the full gate on GitHub, and give the command's exit code. The caller
 * holds the worktree's pipe. Throws when nothing could be sent, whatever the
 * reason, and then leaves the older seal alone.
 *
 * The locks (R6). Each is the OS's, tied to this process, with no renew and no
 * TTL, and is given back on every way out.
 *
 * - The order is the worktree's pipe, the GitHub lock, the small lane. Nothing
 *   that holds the lane waits for the GitHub lock, so no two gates can wait for
 *   each other. The gate lock is never taken: local gates run beside this one.
 * - The GitHub lock is held from the first clean-up to the last, so that what
 *   either finds on GitHub belongs to nobody else. Two gates at once would also
 *   take the jobs a push to main needs.
 * - The lane is held for the formatting only.
 * - While it holds one, this process answers the gates waiting for it, so the
 *   push and every call to GitHub run beside it. Its own git calls are short.
 * - A killed gate frees its locks and leaves its run and its tag on GitHub. The
 *   next gate's first clean-up ends both.
 *
 * @param {object} gate
 * @param {Record<string, string>} gate.scripts package.json's `scripts`.
 * @param {string} gate.commonDir What `git rev-parse --git-common-dir` printed.
 * @param {string} gate.worktree
 * @returns {Promise<number>}
 */
export async function runGithubGate({ scripts, commonDir, worktree }) {
  assertRunByReview();
  // Only to fail before the wait.
  const plan = fullPlanOf(await readyToSend());
  const stepsCmd = formatStep(scripts);
  const lanePipe = lanePipeName(commonDir, process.cwd());
  const pipeName = githubPipeName(commonDir, process.cwd());

  const queuedAt = Date.now();
  /** @type {RunRecord} */
  const record = {
    holds: [],
    plan,
    github: {
      run: null,
      lockedAt: null,
      start: null,
      end: null,
      releasedAt: null,
    },
  };
  // What the ledger says of a run that throws: the CLI exits 1.
  let code = 1;
  try {
    const lock = await takeLock(
      {
        pipeName,
        label: 'GitHub',
        holdCapMs: HOLD_CAP_MS,
        worktree,
        queuedAt,
      },
      record.github,
    );
    try {
      await cleanUp();
      await format({ stepsCmd, lanePipe, worktree, queuedAt }, record);
      code = await sendAndWait(record);
      return code;
    } finally {
      await releaseLock(lock);
    }
  } finally {
    await attempt('write the gate-runs ledger', () =>
      appendGateRun(commonDir, {
        v: 1,
        worktree,
        queuedAt: new Date(queuedAt).toISOString(),
        holds: record.holds,
        end: now(),
        full: true,
        areas: record.plan.areas,
        head: checkedOutCommit(),
        code,
        github: record.github,
      }),
    );
  }
}
