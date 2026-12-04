/**
 * The logic of CI's "Deploy Gate" job (.github/workflows/ci.yml), the one check
 * Vercel's Deployment Checks wait on before a build goes live. The CLI the job
 * runs is scripts/deploy-gate.mjs. Spec: docs/superpowers/specs/
 * 2026-12-04-gate-tiers-design.md, Design 5.
 *
 * The gate passes when this push's own checks passed (`decideVerdict`) and
 * every earlier push to `main` has finished its CI run, so builds go live in
 * push order. It fails closed: any GitHub API answer it cannot read, a
 * predecessor still running after 40 min, and a missing input all fail it.
 *
 * A re-run (`GITHUB_RUN_ATTEMPT` above 1) also fails when a later push's Deploy
 * Gate already passed, so an older build is never promoted over a newer one.
 *
 * Node builtins only (global `fetch` included): the job runs this without
 * `npm ci`.
 */

/** How often the list of earlier runs is read while one is still running. */
export const POLL_MS = 30_000;
/** How long the gate waits on earlier runs before it fails. */
export const WAIT_CAP_MS = 2_400_000;
/** How far back from this run's creation earlier runs are looked for. */
export const LOOKBACK_MS = 86_400_000;

/** Tries per request, and the pause between them. */
const TRIES = 3;
const RETRY_MS = 5_000;
/**
 * Longest one request may take. Without it a stalled connection would hold the
 * wait past its cap, and only the job's own timeout would end it.
 */
const REQUEST_TIMEOUT_MS = 30_000;
/** Runs per page of the list; GitHub's maximum. */
const PER_PAGE = 100;

/** The job name the later-push check looks for; ci.yml's `name:` of the job. */
const GATE_JOB = 'Deploy Gate';

/** A reason the gate fails; its message follows `deploy-gate: fail: `. */
class GateFailure extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'GateFailure';
  }
}

/** @param {unknown} value */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** @param {string} sha */
const sha7 = (sha) => sha.slice(0, 7);

// ---------------------------------------------------------------------------
// The verdict

/**
 * Whether this push's own checks passed.
 *
 * The app job must have succeeded. E2E must have succeeded, or been skipped
 * because its own path filter did not match. An E2E filter output that is not
 * `true` or `false` (empty when the filter key changed) fails: the gate cannot
 * tell whether E2E should have run.
 *
 * @param {{ app: string, e2e: string, e2eFilter: string }} results the
 *   `success` / `failure` / `cancelled` / `skipped` results of the two jobs, and
 *   the `e2e` output of the changes job
 * @returns {{ pass: boolean, reason: string }}
 */
export function decideVerdict({ app, e2e, e2eFilter }) {
  if (app !== 'success') return { pass: false, reason: `app job ${app}` };
  if (e2eFilter !== 'true' && e2eFilter !== 'false') {
    return {
      pass: false,
      reason: `e2e job ${e2e}, and its path filter output is "${e2eFilter}", not "true" or "false"`,
    };
  }
  if (e2e === 'success' || (e2e === 'skipped' && e2eFilter === 'false')) {
    return { pass: true, reason: `app success, e2e ${e2e}` };
  }
  if (e2e === 'skipped') {
    return {
      pass: false,
      reason: 'e2e job skipped, but its path filter said it should run',
    };
  }
  return { pass: false, reason: `e2e job ${e2e}` };
}

// ---------------------------------------------------------------------------
// The two filters over the list of CI runs

/**
 * @typedef {{
 *   id: number,
 *   run_number: number,
 *   status: string,
 *   event: string,
 *   head_sha: string,
 * }} CiRun
 */

/**
 * The earlier pushes' runs that have not finished, oldest first: `push` runs
 * with a lower `run_number` than this one, other than this run, whose status is
 * anything but `completed` (`queued`, `in_progress`, `waiting`, ...). A failed
 * or cancelled run is completed, so it does not hold the gate.
 *
 * @param {CiRun[]} runs
 * @param {{ id: number, runNumber: number }} own
 * @returns {CiRun[]}
 */
export function pendingPredecessors(runs, own) {
  return runs
    .filter(
      (run) =>
        run.event === 'push' &&
        run.id !== own.id &&
        run.run_number < own.runNumber &&
        run.status !== 'completed',
    )
    .sort((a, b) => a.run_number - b.run_number);
}

/**
 * The earliest later push whose Deploy Gate job concluded `success`, or null.
 * A later run whose gate failed, has no conclusion yet or has no such job
 * does not count.
 *
 * @param {CiRun[]} runs
 * @param {{ runNumber: number }} own
 * @param {Map<number, Array<{ name: string, conclusion: string | null }>>} jobsByRun
 *   the jobs of each run, by run id
 * @returns {{ run_number: number, head_sha: string } | null}
 */
export function laterPassedGate(runs, own, jobsByRun) {
  const passed = runs
    .filter(
      (run) =>
        run.event === 'push' &&
        run.run_number > own.runNumber &&
        (jobsByRun.get(run.id) ?? []).some(
          (job) => job.name === GATE_JOB && job.conclusion === 'success',
        ),
    )
    .sort((a, b) => a.run_number - b.run_number);
  const [earliest] = passed;
  return earliest
    ? { run_number: earliest.run_number, head_sha: earliest.head_sha }
    : null;
}

// ---------------------------------------------------------------------------
// GitHub's REST API

/**
 * @typedef {{
 *   apiUrl: string,
 *   repo: string,
 *   runId: number,
 *   attempt: number,
 *   token: string,
 *   app: string,
 *   e2e: string,
 *   e2eFilter: string,
 * }} Config
 */

/** @param {string} path */
const unexpected = (path) =>
  new GateFailure(`unexpected GitHub API answer for ${path}`);

/** @param {unknown} err */
function describeError(err) {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? ` (${err.cause.message})` : '';
  return `${err.message}${cause}`;
}

/**
 * Network errors, 5xx and 429 pass with time; any other status will not.
 *
 * @param {number} status
 */
const isRetryable = (status) => status === 429 || status >= 500;

/**
 * GET one API path and return its parsed JSON body. Tries each request
 * `TRIES` times, `RETRY_MS` apart, on a network error, a 5xx or a 429; any
 * other non-2xx status fails at once. Every failure names the method, the path
 * and what went wrong, and none of them prints the token.
 *
 * @param {Config} config
 * @param {string} path the path and query, starting with `/`
 * @returns {Promise<unknown>}
 */
async function getJson(config, path) {
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: 'application/vnd.github+json',
  };
  for (let attempt = 1; ; attempt += 1) {
    let problem;
    try {
      const response = await fetch(`${config.apiUrl}${path}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        try {
          return await response.json();
        } catch {
          throw unexpected(path);
        }
      }
      problem = `GET ${path} answered HTTP ${response.status}`;
      if (!isRetryable(response.status)) throw new GateFailure(problem);
    } catch (err) {
      if (err instanceof GateFailure) throw err;
      problem = `GET ${path} failed: ${describeError(err)}`;
    }
    if (attempt >= TRIES) throw new GateFailure(`${problem}, ${TRIES} tries`);
    console.log(
      `deploy-gate: ${problem}; try ${attempt + 1} of ${TRIES} in ${RETRY_MS / 1000} s`,
    );
    await sleep(RETRY_MS);
  }
}

/**
 * This run's own workflow id, run number and creation time.
 *
 * @param {Config} config
 */
async function readOwnRun(config) {
  const path = `/repos/${config.repo}/actions/runs/${config.runId}`;
  const body = await getJson(config, path);
  const { workflow_id: workflowId, run_number: runNumber } = isRecord(body)
    ? body
    : {};
  const created = isRecord(body) ? body.created_at : undefined;
  const createdMs = typeof created === 'string' ? Date.parse(created) : NaN;
  if (
    typeof workflowId !== 'number' ||
    typeof runNumber !== 'number' ||
    Number.isNaN(createdMs)
  ) {
    throw unexpected(path);
  }
  return { id: config.runId, workflowId, runNumber, createdMs };
}

/** @param {unknown} run */
function isCiRun(run) {
  return (
    isRecord(run) &&
    typeof run.id === 'number' &&
    typeof run.run_number === 'number' &&
    typeof run.status === 'string' &&
    typeof run.event === 'string' &&
    typeof run.head_sha === 'string'
  );
}

/**
 * Every run of this workflow on `main` created in the 24 h before this one,
 * all pages: it keeps fetching `&page=N` until the runs fetched reach the
 * answer's `total_count` or a page comes back empty.
 *
 * @param {Config} config
 * @param {{ workflowId: number, createdMs: number }} own
 * @returns {Promise<CiRun[]>}
 */
async function listRuns(config, own) {
  // Whole seconds: the milliseconds of toISOString() are not part of the
  // date-time syntax GitHub documents for `created`.
  const since = new Date(own.createdMs - LOOKBACK_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
  const first = `/repos/${config.repo}/actions/workflows/${own.workflowId}/runs?branch=main&created=>=${since}&per_page=${PER_PAGE}`;
  /** @type {CiRun[]} */
  const runs = [];
  for (let pageNumber = 1; ; pageNumber += 1) {
    const path = pageNumber === 1 ? first : `${first}&page=${pageNumber}`;
    const body = await getJson(config, path);
    if (
      !isRecord(body) ||
      typeof body.total_count !== 'number' ||
      !Array.isArray(body.workflow_runs) ||
      !body.workflow_runs.every(isCiRun)
    ) {
      throw unexpected(path);
    }
    runs.push(...body.workflow_runs);
    if (body.workflow_runs.length === 0 || runs.length >= body.total_count) {
      return runs;
    }
  }
}

/**
 * Poll the list until no earlier push's run is pending, or the cap passes.
 * Prints one line per run it waits on, not one per poll.
 *
 * @param {Config} config
 * @param {{ id: number, workflowId: number, runNumber: number, createdMs: number }} own
 * @returns {Promise<CiRun[]>} the last list read, with nothing pending in it
 */
async function waitForPredecessors(config, own) {
  const startedAt = Date.now();
  const announced = new Set();
  for (;;) {
    const runs = await listRuns(config, own);
    const [oldest] = pendingPredecessors(runs, own);
    if (oldest === undefined) return runs;

    const label = `CI run #${oldest.run_number} (${sha7(oldest.head_sha)}) of an earlier push`;
    // Checked after a poll, so the gate gives up at the first poll that lands
    // at or past the cap, never before it.
    if (Date.now() - startedAt >= WAIT_CAP_MS) {
      throw new GateFailure(
        `${label} still running after ${WAIT_CAP_MS / 60_000} min`,
      );
    }
    if (!announced.has(oldest.id)) {
      announced.add(oldest.id);
      console.log(`deploy-gate: waiting for ${label}`);
    }
    await sleep(POLL_MS);
  }
}

/**
 * The jobs of each later push run, then `laterPassedGate` over them. One
 * request after another: a re-run is rare and the list is short.
 *
 * @param {Config} config
 * @param {{ runNumber: number }} own
 * @param {CiRun[]} runs
 */
async function findLaterPassedGate(config, own, runs) {
  const later = runs
    .filter((run) => run.event === 'push' && run.run_number > own.runNumber)
    .sort((a, b) => a.run_number - b.run_number);
  /** @type {Map<number, Array<{ name: string, conclusion: string | null }>>} */
  const jobsByRun = new Map();
  for (const run of later) {
    const path = `/repos/${config.repo}/actions/runs/${run.id}/jobs?filter=latest`;
    const body = await getJson(config, path);
    if (!isRecord(body) || !Array.isArray(body.jobs)) throw unexpected(path);
    jobsByRun.set(run.id, body.jobs);
  }
  return laterPassedGate(runs, own, jobsByRun);
}

// ---------------------------------------------------------------------------
// The job

const REQUIRED = [
  'APP_RESULT',
  'E2E_RESULT',
  'GITHUB_API_URL',
  'GITHUB_REPOSITORY',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_TOKEN',
];

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {Config}
 */
function readConfig(env) {
  for (const name of REQUIRED) {
    if (!env[name]) throw new GateFailure(`${name} is not set`);
  }
  // Set but possibly empty: the changes job gives '' when its filter key is gone,
  // which the verdict fails. Unset means the workflow did not pass it at all.
  if (env.E2E_FILTER === undefined) {
    throw new GateFailure('E2E_FILTER is not set');
  }
  const runId = env.GITHUB_RUN_ID ?? '';
  const attempt = env.GITHUB_RUN_ATTEMPT ?? '';
  const repo = env.GITHUB_REPOSITORY ?? '';
  if (!/^\d+$/.test(runId)) {
    throw new GateFailure(`GITHUB_RUN_ID is "${runId}", not a number`);
  }
  if (!/^[1-9]\d*$/.test(attempt)) {
    throw new GateFailure(`GITHUB_RUN_ATTEMPT is "${attempt}", not 1 or more`);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new GateFailure(`GITHUB_REPOSITORY is "${repo}", not owner/name`);
  }
  return {
    apiUrl: env.GITHUB_API_URL ?? '',
    repo,
    runId: Number(runId),
    attempt: Number(attempt),
    token: env.GITHUB_TOKEN ?? '',
    app: env.APP_RESULT ?? '',
    e2e: env.E2E_RESULT ?? '',
    e2eFilter: env.E2E_FILTER,
  };
}

/**
 * Run the gate. Prints `deploy-gate: ...` lines and returns the exit code: 0
 * to let the deploy go live, 1 to hold it. Every failure path, including a
 * bug in this file, returns 1 with its reason printed: the gate never passes
 * by accident.
 *
 * Order: the verdict first (a failing verdict makes no API call), then this
 * run's own workflow id, run number and creation time, then the wait on earlier
 * pushes, and on a re-run one more check for a later push that already passed.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<0 | 1>}
 */
export async function runDeployGate(env) {
  try {
    const config = readConfig(env);
    const verdict = decideVerdict({
      app: config.app,
      e2e: config.e2e,
      e2eFilter: config.e2eFilter,
    });
    if (!verdict.pass) throw new GateFailure(verdict.reason);

    const own = await readOwnRun(config);
    const runs = await waitForPredecessors(config, own);

    // A first attempt cannot have a later push that passed first: that push's
    // gate waits for this run to finish.
    if (config.attempt > 1) {
      const later = await findLaterPassedGate(config, own, runs);
      if (later !== null) {
        throw new GateFailure(
          `a later push (CI run #${later.run_number}, ${sha7(later.head_sha)}) already passed its Deploy Gate, so this older build must not go live over it; push a change Vercel builds, or use Force Promote`,
        );
      }
    }
    console.log(`deploy-gate: pass (${verdict.reason})`);
    return 0;
  } catch (err) {
    const reason =
      err instanceof GateFailure
        ? err.message
        : `unexpected error: ${describeError(err)}`;
    console.log(`deploy-gate: fail: ${reason}`);
    return 1;
  }
}
