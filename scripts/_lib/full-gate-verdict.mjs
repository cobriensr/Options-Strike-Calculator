/**
 * What this side knows of `.github/workflows/full-gate.yml`, and what a run of
 * it says of the snapshot it ran on: passed, failed, or no verdict. Pure: it
 * reads the jobs GitHub listed. ci-split.test.mjs holds the names here to the
 * workflow file.
 * Spec: docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The
 * command", step 6, which has the table.
 *
 * Node builtins only: .githooks/pre-commit loads scripts/review-gate.mjs in
 * worktrees that have no node_modules.
 */
import { stripVTControlCharacters } from 'node:util';

/**
 * A job as GitHub lists it, cut to what the verdict reads. `conclusion` is null
 * until the job, or the step, has ended.
 *
 * @typedef {object} GateJob
 * @property {number} id
 * @property {string} name
 * @property {string | null} conclusion
 * @property {{ name: string, conclusion: string | null }[]} steps
 */

/**
 * @typedef {{ id: number, job: string, steps: string[] }} FailedJob A job, and
 *   the gate steps that failed in it, in the order they ran.
 *
 * @typedef {{ outcome: 'passed' }
 *   | { outcome: 'failed', failed: FailedJob[] }
 *   | { outcome: 'none', why: string }} Verdict
 */

/** The workflow's file, as GitHub names it in a run. */
export const WORKFLOW = '.github/workflows/full-gate.yml';

/** What the name of every tag that starts it begins with. */
export const TAG_PREFIX = 'full-gate/';

/** The entries of GATE_JOBS for a job that runs in `count` shards. */
const shardsOf = (name, count, steps) =>
  Array.from({ length: count }, (_, at) => [
    `${name} (${at + 1}/${count})`,
    steps,
  ]);

/**
 * Every job of the run, and the steps in it that `review:steps` runs too. Any
 * other step (the setup, the artifacts, "Every shard's blob arrived") can keep
 * the run from passing, and can't fail it.
 *
 * @type {ReadonlyMap<string, readonly string[]>}
 */
export const GATE_JOBS = new Map([
  [
    'Gate Checks',
    [
      'Type-check',
      'ESLint',
      'Prettier',
      'Tooling syntax',
      'Build',
      'Build output',
    ],
  ],
  ...shardsOf('Gate App Tests', 4, ['Vitest shard']),
  ...shardsOf('Gate Scripts Tests', 3, ['Scripts tests']),
  ['Gate Verdict', ['Merge shards (thresholds, lcov)', 'Coverage floor']],
]);

/**
 * Why the run is not the workflow as GATE_JOBS has it: a job it does not know,
 * or two of one name. Its names can't be trusted then.
 *
 * @param {GateJob[]} jobs
 * @returns {string[]}
 */
function strangersIn(jobs) {
  const names = jobs.map(({ name }) => name);
  return [...new Set(names)].flatMap((name) => {
    if (!GATE_JOBS.has(name)) return [`it ran an unknown job (${name})`];
    const count = names.filter((other) => other === name).length;
    return count > 1 ? [`${count} jobs are named ${name}`] : [];
  });
}

/** The gate steps of `job` that failed. */
function failedStepsOf({ name, steps }) {
  const failed = steps.filter(({ conclusion }) => conclusion === 'failure');
  return GATE_JOBS.get(name).filter((gateStep) =>
    failed.some((step) => step.name === gateStep),
  );
}

/**
 * What keeps one job from counting as passed: how it ended or, for a job in
 * success, each gate step that did not end in success itself. GitHub leaves a
 * job in success when one of its steps was skipped.
 *
 * @param {string} name
 * @param {GateJob | undefined} job
 * @returns {string[]}
 */
function shortfallsOf(name, job) {
  if (job === undefined) return [`${name} is missing`];
  if (job.conclusion === null) return [`${name} has not ended`];
  if (job.conclusion !== 'success') {
    const at = job.steps
      .filter(({ conclusion }) => conclusion === 'failure')
      .map((step) => step.name);
    const where = at.length > 0 ? ` (${at.join(', ')})` : '';
    return [`${name} ended in ${job.conclusion}${where}`];
  }
  return GATE_JOBS.get(name).flatMap((gateStep) => {
    const found = job.steps.filter((step) => step.name === gateStep);
    if (found.length === 0) return [`${name}: ${gateStep} is missing`];
    if (found.length > 1) {
      return [`${name}: ${gateStep} is there ${found.length} times`];
    }
    const [{ conclusion }] = found;
    return conclusion === 'success'
      ? []
      : [`${name}: ${gateStep} ended in ${conclusion}`];
  });
}

/**
 * The first row of the spec's table that fits. A run with a job it should not
 * have gets no verdict, whatever else it holds.
 *
 * @param {GateJob[]} jobs Every job GitHub lists for the run.
 * @returns {Verdict}
 */
export function judge(jobs) {
  const strangers = strangersIn(jobs);
  if (strangers.length > 0) {
    return { outcome: 'none', why: strangers.join('; ') };
  }
  const failed = jobs.flatMap((job) => {
    const steps = failedStepsOf(job);
    return steps.length > 0 ? [{ id: job.id, job: job.name, steps }] : [];
  });
  if (failed.length > 0) return { outcome: 'failed', failed };
  const shortfalls = [...GATE_JOBS.keys()].flatMap((name) =>
    shortfallsOf(
      name,
      jobs.find((job) => job.name === name),
    ),
  );
  return shortfalls.length > 0
    ? { outcome: 'none', why: shortfalls.join('; ') }
    : { outcome: 'passed' };
}

/** The most lines of a failed step's log that are shown. */
const TAIL_LINES = 60;

/** The time GitHub puts before each line of a log. */
const LOG_TIME = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /;

/** The line a `run:` step that failed ends with. */
const STEP_FAILED = /^##\[error\]Process completed with exit code \d+\.$/;

/**
 * The end of each failed step in a job's log, as plain text: the gate steps are
 * all `run:` steps, so the n-th failed one ends at the log's n-th STEP_FAILED
 * line. '' for one whose end the log does not show.
 *
 * @param {string} log A job's whole log, as GitHub gives it.
 * @param {number} count How many of its gate steps failed.
 * @returns {string[]}
 */
export function failureTails(log, count) {
  const lines = log
    .split(/\r?\n/)
    .map((line) => stripVTControlCharacters(line.replace(LOG_TIME, '')));
  const ends = lines.flatMap((line, at) => (STEP_FAILED.test(line) ? at : []));
  return Array.from({ length: count }, (_, n) => {
    const end = ends[n];
    if (end === undefined) return '';
    const from = Math.max(n === 0 ? 0 : ends[n - 1] + 1, end + 1 - TAIL_LINES);
    return lines.slice(from, end + 1).join('\n');
  });
}
