// @vitest-environment node
// What a run of full-gate.yml says: each row of the outcome table in
// docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The command",
// step 6, over made-up jobs in the shape GitHub gives them. ci-split.test.mjs
// holds GATE_JOBS to the workflow file; the names here are typed out, so an
// edit to either is seen.
import { describe, expect, it } from 'vitest';
import { failureTails, judge } from './full-gate-verdict.mjs';

const CHECK_STEPS = [
  'Type-check',
  'ESLint',
  'Prettier',
  'Tooling syntax',
  'Build',
  'Build output',
];
const BLOBS = "Every shard's blob arrived";
const INSTALL = 'Install dependencies';
const MERGE = 'Merge shards (thresholds, lcov)';

/** The steps GitHub lists for a job: the setup, `names`, and the clean-up. */
const stepsOf = (names) =>
  [
    'Set up job',
    'Line endings',
    'Run actions/checkout@v6',
    'Run actions/setup-node@v6',
    INSTALL,
    ...names,
    'Post Run actions/setup-node@v6',
    'Complete job',
  ].map((name) => ({ name, conclusion: 'success' }));

const STEPS = [
  ['Gate Checks', CHECK_STEPS],
  ...[1, 2, 3, 4].map((n) => [`Gate App Tests (${n}/4)`, ['Vitest shard']]),
  ...[1, 2, 3].map((n) => [`Gate Scripts Tests (${n}/3)`, ['Scripts tests']]),
  ['Gate Verdict', [BLOBS, MERGE, 'Coverage floor']],
];

/** The nine jobs of a run where everything passed, in a new copy each time. */
const passedJobs = () =>
  STEPS.map(([name, steps], at) => ({
    id: 100 + at,
    name,
    conclusion: 'success',
    steps: stepsOf(steps),
  }));

const jobNamed = (jobs, name) => jobs.find((job) => job.name === name);

/** End the step `step` of `job` in `conclusion`, and the job in `ended`. */
function end(job, step, conclusion, ended = conclusion) {
  job.steps.find(({ name }) => name === step).conclusion = conclusion;
  job.conclusion = ended;
}

/** A passed run with `job` changed by `change`. */
function runWith(job, change) {
  const jobs = passedJobs();
  change(jobNamed(jobs, job), jobs);
  return jobs;
}

describe('judge: passed', () => {
  it('passes a run whose nine jobs and ten gate steps all ended in success', () => {
    expect(judge(passedJobs())).toEqual({ outcome: 'passed' });
  });

  // trial-1 had one: GitHub skips the clean-up of an action that did nothing.
  it('does not count a skipped step that is none of the gate', () => {
    const jobs = passedJobs();
    for (const { steps } of jobs) {
      steps.find(({ name }) => name.startsWith('Post Run')).conclusion =
        'skipped';
    }
    expect(judge(jobs)).toEqual({ outcome: 'passed' });
  });
});

describe('judge: failed', () => {
  it.each(
    STEPS.flatMap(([job, steps]) =>
      steps.filter((step) => step !== BLOBS).map((step) => [job, step]),
    ),
  )('fails a run whose %s failed in %s', (job, step) => {
    const jobs = runWith(job, (it) => end(it, step, 'failure'));
    const { id } = jobNamed(jobs, job);
    expect(judge(jobs)).toEqual({
      outcome: 'failed',
      failed: [{ id, job, steps: [step] }],
    });
  });

  it('names every failed step, in the order of the jobs and their steps', () => {
    const jobs = passedJobs();
    end(jobNamed(jobs, 'Gate Checks'), 'Build', 'failure');
    end(jobNamed(jobs, 'Gate Checks'), 'ESLint', 'failure');
    end(jobNamed(jobs, 'Gate App Tests (3/4)'), 'Vitest shard', 'failure');
    expect(judge(jobs)).toEqual({
      outcome: 'failed',
      failed: [
        { id: 100, job: 'Gate Checks', steps: ['ESLint', 'Build'] },
        { id: 103, job: 'Gate App Tests (3/4)', steps: ['Vitest shard'] },
      ],
    });
  });

  // The first row of the table that fits counts. Gate Verdict never starts
  // after a failed job, and GitHub lists it as skipped or not at all.
  it.each([
    ['a job after it that was skipped', 'skipped'],
    ['another job that was cancelled', 'cancelled'],
    ['another job that is missing', undefined],
  ])('is failed, not without a verdict, beside %s', (_label, conclusion) => {
    const jobs = passedJobs().filter(
      ({ name }) => conclusion !== undefined || name !== 'Gate Verdict',
    );
    end(jobNamed(jobs, 'Gate Checks'), 'ESLint', 'failure');
    const verdict = jobNamed(jobs, 'Gate Verdict');
    if (verdict !== undefined) {
      verdict.conclusion = conclusion;
      verdict.steps = [];
    }
    expect(judge(jobs).outcome).toBe('failed');
  });
});

describe('judge: no verdict', () => {
  it.each(['cancelled', 'timed_out', 'skipped', 'neutral'])(
    'has none when a job ended in %s',
    (conclusion) => {
      const jobs = runWith('Gate App Tests (2/4)', (job) =>
        end(job, 'Vitest shard', conclusion),
      );
      expect(judge(jobs)).toEqual({
        outcome: 'none',
        why: `Gate App Tests (2/4) ended in ${conclusion}`,
      });
    },
  );

  it('has none while a job has not ended', () => {
    const jobs = runWith('Gate Checks', (job) => end(job, 'Build', null));
    expect(judge(jobs)).toEqual({
      outcome: 'none',
      why: 'Gate Checks has not ended',
    });
  });

  it('has none when a job is missing, or every job is', () => {
    const jobs = passedJobs();
    jobs.splice(6, 1);
    expect(judge(jobs)).toEqual({
      outcome: 'none',
      why: 'Gate Scripts Tests (2/3) is missing',
    });
    expect(judge([])).toMatchObject({
      outcome: 'none',
      why: expect.stringContaining('Gate Checks is missing'),
    });
  });

  it.each([
    ['Gate Checks', 'Run actions/checkout@v6'],
    ['Gate App Tests (1/4)', INSTALL],
    ['Gate Verdict', BLOBS],
  ])('has none when %s failed in %s, which is no gate step', (job, step) => {
    const jobs = runWith(job, (it) => {
      end(it, step, 'failure');
      const after = it.steps.findIndex(({ name }) => name === step) + 1;
      for (const later of it.steps.slice(after)) later.conclusion = 'skipped';
    });
    expect(judge(jobs)).toEqual({
      outcome: 'none',
      why: `${job} ended in failure (${step})`,
    });
  });

  // GitHub leaves a job in success when one of its steps was skipped.
  it.each(
    STEPS.flatMap(([job, steps]) =>
      steps.filter((step) => step !== BLOBS).map((step) => [job, step]),
    ),
  )('has none when %s is a success with %s skipped', (job, step) => {
    const jobs = runWith(job, (it) => end(it, step, 'skipped', 'success'));
    expect(judge(jobs)).toEqual({
      outcome: 'none',
      why: `${job}: ${step} ended in skipped`,
    });
  });

  it('has none when a job is a success and a gate step is missing in it', () => {
    const jobs = runWith('Gate Verdict', (job) => {
      job.steps = job.steps.filter(({ name }) => name !== 'Coverage floor');
    });
    expect(judge(jobs)).toEqual({
      outcome: 'none',
      why: 'Gate Verdict: Coverage floor is missing',
    });
  });

  it('has none when a gate step is there twice, one of them skipped', () => {
    const jobs = runWith('Gate Checks', (job) => {
      job.steps.push({ name: 'ESLint', conclusion: 'skipped' });
    });
    expect(judge(jobs)).toEqual({
      outcome: 'none',
      why: 'Gate Checks: ESLint is there 2 times',
    });
  });

  // A run the gate doesn't know: its step names can't be trusted either.
  it.each([
    ['two jobs of one name', 'Gate Checks', '2 jobs are named Gate Checks'],
    ['a job it does not know', 'Extra', 'it ran an unknown job (Extra)'],
    [
      'a job named like a built-in property',
      'constructor',
      'it ran an unknown job (constructor)',
    ],
  ])('has none for %s, even beside a failed step', (_label, name, why) => {
    const extra = { id: 999, name, conclusion: 'success', steps: [] };
    const jobs = [...passedJobs(), extra];
    expect(judge(jobs)).toEqual({ outcome: 'none', why });
    end(jobNamed(jobs, 'Gate App Tests (1/4)'), 'Vitest shard', 'failure');
    expect(judge(jobs)).toEqual({ outcome: 'none', why });
  });

  it('gives every reason it finds', () => {
    const jobs = passedJobs();
    jobNamed(jobs, 'Gate App Tests (4/4)').conclusion = 'cancelled';
    jobNamed(jobs, 'Gate Verdict').conclusion = 'skipped';
    expect(judge(jobs).why).toBe(
      'Gate App Tests (4/4) ended in cancelled; Gate Verdict ended in skipped',
    );
  });
});

describe('failureTails', () => {
  const EXIT = '##[error]Process completed with exit code 1.';
  /** A job's log as GitHub gives it: a BOM, and a time before every line. */
  const logOf = (lines) => {
    const timed = lines.map((line) => `2027-01-01T04:08:37.4117973Z ${line}`);
    return `\uFEFF${timed.join('\r\n')}\r\n`;
  };

  it('gives the end of each failed step, without times and colors', () => {
    const log = logOf([
      '##[group]Run npx eslint .',
      '\u001B[31mx.mjs: no-unused-vars\u001B[39m',
      EXIT,
      '##[group]Run npx vite build',
      'could not resolve y',
      '##[error]Process completed with exit code 127.',
      'Post job cleanup.',
    ]);
    expect(failureTails(log, 2)).toEqual([
      ['##[group]Run npx eslint .', 'x.mjs: no-unused-vars', EXIT].join('\n'),
      [
        '##[group]Run npx vite build',
        'could not resolve y',
        '##[error]Process completed with exit code 127.',
      ].join('\n'),
    ]);
  });

  it('cuts a long one to its last 60 lines', () => {
    const lines = Array.from({ length: 200 }, (_, n) => `line ${n}`);
    const [tail] = failureTails(logOf([...lines, EXIT]), 1);
    expect(tail.split('\n')).toEqual([...lines.slice(-59), EXIT]);
  });

  it('gives an empty one for a step whose end the log does not show', () => {
    expect(failureTails(logOf(['cut short']), 1)).toEqual(['']);
    expect(failureTails('', 2)).toEqual(['', '']);
  });
});
