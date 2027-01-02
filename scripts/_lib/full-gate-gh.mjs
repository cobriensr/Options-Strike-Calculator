/**
 * What a full gate on GitHub asks of GitHub, through the `gh` command, and the
 * push of its snapshot. Spec:
 * docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The command",
 * steps 4, 5 and 10.
 *
 * Each call runs beside this process and has a time limit: the process holds
 * locks meanwhile, and answers the gates waiting for them (HANDSHAKE_MS in
 * gate-lock.mjs is 2 s). Each throws when it fails, runs past its limit, or
 * gets an answer of another shape, and the caller says what that costs. They
 * run in the current directory, where `gh` reads `{owner}/{repo}`.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only:
 * .githooks/pre-commit loads scripts/review-gate.mjs in worktrees that have no
 * node_modules.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { TAG_PREFIX, WORKFLOW } from './full-gate-verdict.mjs';

/** The limit of one call to GitHub. */
const CALL_MS = 60_000;

/** The limit of the push, whose scan alone can take a minute. */
export const PUSH_CAP_MS = 10 * 60_000;

/** The log of a job is under 1 MB; execFile's own 1 MB is close to that. */
const MAX_OUTPUT = 64 * 1024 * 1024;

const REPO = 'repos/{owner}/{repo}';
const TAG_REF_PREFIX = `refs/tags/${TAG_PREFIX}`;

/**
 * @typedef {{ id: number, completed: boolean, url: string }} Run A run of the
 *   gate, and where a person reads it.
 */

/**
 * Run `file` and give its stdout.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {number} limitMs
 * @returns {Promise<string>}
 */
function run(file, args, limitMs) {
  return new Promise((resolve, reject) => {
    const options = {
      encoding: 'utf8',
      timeout: limitMs,
      maxBuffer: MAX_OUTPUT,
      windowsHide: true,
    };
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err === null) {
        resolve(stdout);
        return;
      }
      // A push hook may speak on either stream. `gh` puts the body of the
      // failed answer on stdout, and what it means on stderr.
      const said = file === 'gh' ? stderr : `${stdout}${stderr}`;
      let why = said.trim() || err.message;
      if (err.code === 'ENOENT') why = `${file} is not installed`;
      else if (err.killed) {
        why = `${file} ${args[0]} timed out after ${limitMs / 1000} s`;
      }
      reject(new Error(why, { cause: err }));
    });
  });
}

/** Call the API at `where`, with `args` before it. */
const api = (where, ...args) =>
  run('gh', ['api', ...args, `${REPO}${where}`], CALL_MS);

/** An answer that is not what the API documents. */
const unexpected = (where) =>
  new Error(`unexpected answer from GitHub for ${where}`);

/**
 * The JSON the API answers at `where`, its list taken out by `listIn`.
 *
 * @param {string} where
 * @param {(data: any) => unknown} listIn
 * @returns {Promise<any[]>}
 */
async function listAt(where, listIn) {
  const text = await api(where);
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`the answer from GitHub for ${where} is not JSON`, {
      cause: err,
    });
  }
  const list = listIn(data);
  if (!Array.isArray(list)) throw unexpected(where);
  return list;
}

/** The gate's own runs among those the API lists at `where`. */
async function runsAt(where) {
  const runs = await listAt(where, (data) => data?.workflow_runs);
  return runs.filter((listed) => listed.path === WORKFLOW);
}

/** Throws unless `gh` is there, logged in, and can read this repository. */
export async function checkGh() {
  await api('');
}

/**
 * The run GitHub started for the snapshot's commit, or null while it lists
 * none.
 *
 * @param {string} commit
 * @returns {Promise<Run | null>}
 */
export async function findRun(commit) {
  const runs = await runsAt(`/actions/runs?head_sha=${commit}`);
  const ours = runs.find(
    (listed) => listed.event === 'push' && listed.head_sha === commit,
  );
  if (ours === undefined) return null;
  const { id, status, html_url: url } = ours;
  return { id, completed: status === 'completed', url };
}

/**
 * Every run of the gate that has not completed, whatever started it.
 *
 * @returns {Promise<number[]>} Their ids.
 */
export async function unfinishedRuns() {
  const file = path.posix.basename(WORKFLOW);
  const runs = await runsAt(`/actions/workflows/${file}/runs?per_page=100`);
  return runs
    .filter(({ status }) => status !== 'completed')
    .map(({ id }) => id);
}

/**
 * The jobs of a run, for `judge` (full-gate-verdict.mjs).
 *
 * @param {number} runId
 * @returns {Promise<import('./full-gate-verdict.mjs').GateJob[]>}
 */
export async function jobsOf(runId) {
  const where = `/actions/runs/${runId}/jobs?per_page=100`;
  let total;
  const jobs = await listAt(where, (data) => {
    total = data?.total_count;
    return data?.jobs;
  });
  if (jobs.length !== total) {
    throw new Error(`GitHub listed ${jobs.length} of ${total} jobs`);
  }
  return jobs.map(({ id, name, conclusion, steps }) => ({
    id,
    name,
    conclusion,
    steps: (steps ?? []).map((step) => ({
      name: step.name,
      conclusion: step.conclusion,
    })),
  }));
}

/** The whole log of a job, as text. */
export function logOf(jobId) {
  return api(`/actions/jobs/${jobId}/logs`);
}

/**
 * The tags on GitHub that start the gate.
 *
 * @returns {Promise<string[]>}
 */
export async function gateTags() {
  const refs = await listAt(
    `/git/matching-refs/tags/${TAG_PREFIX}?per_page=100`,
    (data) => data,
  );
  return refs
    .filter(({ ref }) => ref.startsWith(TAG_REF_PREFIX))
    .map(({ ref }) => ref.slice('refs/tags/'.length));
}

/** Ask GitHub to cancel a run. It stops a little later. */
export async function cancelRun(runId) {
  await api(`/actions/runs/${runId}/cancel`, '-X', 'POST');
}

/** Delete a tag on GitHub. Through the API, so no push hook runs. */
export async function deleteTag(tag) {
  await api(`/git/refs/tags/${tag}`, '-X', 'DELETE');
}

/**
 * Push the snapshot's commit as `tag`, with no tag here. The push hooks run as
 * on any push, and the push scan is what reads the content: a push it refuses
 * sends nothing. What git and the hooks said is in the error.
 *
 * A push stopped at its time limit may still send the snapshot: the `git` that
 * was stopped can be a launcher, and the real one outlives it.
 *
 * @param {string} commit
 * @param {string} tag
 */
export async function pushSnapshot(commit, tag) {
  // This tag only, in a clone that sets push.followTags too.
  const args = ['push', '--no-follow-tags', 'origin'];
  try {
    await run('git', [...args, `${commit}:refs/tags/${tag}`], PUSH_CAP_MS);
  } catch (err) {
    // No cause on an error execFile threw itself: git was never started.
    const why = err.cause?.killed
      ? `${err.message}. The snapshot may have been sent all the same; the next gate on GitHub clears it.`
      : `the snapshot was not pushed:\n${err.message}`;
    throw new Error(why, { cause: err });
  }
}
