// @vitest-environment node
// A full gate on GitHub from its first check to its clean-up
// (docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "The
// command"): real git in scratch repos, the real locks, and a Prettier step
// that runs a stand-in for Prettier. GitHub is made up: full-gate-gh.mjs, which
// holds every call to it and the push, is mocked whole. The clock is faked, and
// the pause between two questions moves it, so no test waits for one.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
import { runGithubGate } from './full-gate-github.mjs';
import {
  FORMAT_STEP,
  SCRIPTS,
  idOf,
  sendableRepo,
  setupGithubGate,
} from './full-gate-github.fixtures.mjs';
import { readFullSeals } from './full-gate-record.mjs';
import { GATE_JOBS } from './full-gate-verdict.mjs';
import {
  SMALL_HOLD_CAP_MS,
  acquireGateLock,
  gatePipeName,
  githubPipeName,
  lanePipeName,
} from './gate-lock.mjs';
import { runGate } from './gate-runner.mjs';
import {
  chainShell,
  git,
  readHolderLine,
  soon,
  write,
} from './review-gate.fixtures.mjs';
import {
  GATE_RUNS_FILE,
  MARKER_FILE,
  driftedPaths,
  readGateRuns,
  readMarker,
  sealTree,
  workingTree,
} from './review-gate.mjs';
import { makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

vi.mock('./full-gate-gh.mjs');
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));
// The real runner, whose calls the tests read.
vi.mock('./gate-runner.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runGate: vi.fn(actual.runGate) };
});
// The real locks, but where a test lets the wait for one fail.
vi.mock('./gate-lock.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, acquireGateLock: vi.fn(actual.acquireGateLock) };
});

setupScratchGit();
setupGithubGate();

const NOW = new Date('2027-01-01T12:00:00.000Z');
const RUN = 4242;
const URL = 'https://github.example.invalid/runs/4242';
/** How often the gate asks, and for how long. */
const ROUND_MS = 30_000;
const ROUNDS = 90;

/** The jobs of a run where everything passed, as jobsOf gives them. */
const passedJobs = () =>
  [...GATE_JOBS].map(([name, steps], at) => ({
    id: 100 + at,
    name,
    conclusion: 'success',
    steps: ['Set up job', 'Install dependencies', ...steps].map((step) => ({
      name: step,
      conclusion: 'success',
    })),
  }));

/** passedJobs with the step `step` of `job` ended in `conclusion`. */
function jobsWith(job, step, conclusion, ended = conclusion) {
  const jobs = passedJobs();
  const changed = jobs.find(({ name }) => name === job);
  changed.conclusion = ended;
  changed.steps.find(({ name }) => name === step).conclusion = conclusion;
  return jobs;
}

/**
 * GitHub, as one test has it: the tags and unfinished runs there, the jobs its
 * run ends with, and after how many of the gate's pauses it ends. `asked` is
 * what the gate changed there, in order.
 */
let hub;

/** What the gate printed, by stream, and who waits for a line of it. */
let out = [];
let err = [];
let watchers = [];

/** Resolves once the gate prints a line to stderr that `pattern` matches. */
const printed = (pattern) =>
  soon(
    new Promise((resolve) => {
      watchers.push((line) => {
        if (pattern.test(line)) resolve(line);
      });
    }),
    `the gate to print ${pattern}`,
  );

/** The folder on PATH with the stand-in for Prettier. */
let bin = '';

/** Make the Prettier step do what the shell lines `body` say. */
const prettierDoes = (body) =>
  writeFileSync(path.join(bin, 'prettier'), `#!/bin/sh\n${body}\n`, {
    mode: 0o755,
  });

let repo = '';
let pipes;

beforeEach(() => {
  repo = sendableRepo();
  process.chdir(repo);
  pipes = {
    main: gatePipeName('.git', repo),
    lane: lanePipeName('.git', repo),
    github: githubPipeName('.git', repo),
  };
  bin = makeTempDir('full-gate-bin-');
  prettierDoes("printf 'formatted\\n' > b.txt");
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
  vi.stubEnv('npm_config_script_shell', chainShell());
  vi.stubEnv('npm_lifecycle_event', 'review');
  // Only the clock: the locks keep their real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });

  out = [];
  err = [];
  watchers = [];
  vi.spyOn(console, 'log').mockImplementation((line) => {
    out.push(line);
  });
  vi.spyOn(console, 'error').mockImplementation((line) => {
    err.push(line);
    for (const watcher of watchers) watcher(line);
  });

  hub = {
    tags: new Set(),
    unfinished: new Set(),
    pushed: null,
    jobs: passedJobs(),
    rounds: 0,
    endsAfter: 2,
    onPush: () => {},
    onRound: () => {},
    asked: [],
  };
  vi.mocked(pushSnapshot).mockImplementation(async (commit, tag) => {
    hub.asked.push('push');
    hub.pushed = { commit, tag };
    hub.tags.add(tag);
    hub.unfinished.add(RUN);
    await hub.onPush();
  });
  vi.mocked(pause).mockImplementation(async (ms) => {
    vi.setSystemTime(Date.now() + ms);
    hub.rounds += 1;
    if (hub.rounds === hub.endsAfter) hub.unfinished.delete(RUN);
    await hub.onRound();
  });
  vi.mocked(findRun).mockImplementation(async (commit) =>
    commit === hub.pushed?.commit
      ? { id: RUN, completed: !hub.unfinished.has(RUN), url: URL }
      : null,
  );
  // While it runs, only its first job has ended.
  vi.mocked(jobsOf).mockImplementation(async () =>
    hub.jobs.map((job, at) =>
      at > 0 && hub.unfinished.has(RUN) ? { ...job, conclusion: null } : job,
    ),
  );
  vi.mocked(unfinishedRuns).mockImplementation(async () => [...hub.unfinished]);
  vi.mocked(cancelRun).mockImplementation(async (id) => {
    hub.asked.push(`cancel ${id}`);
    hub.unfinished.delete(id);
  });
  vi.mocked(gateTags).mockImplementation(async () => [...hub.tags]);
  vi.mocked(deleteTag).mockImplementation(async (tag) => {
    hub.asked.push(`delete ${tag}`);
    hub.tags.delete(tag);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(runGate).mockReset();
  vi.mocked(acquireGateLock).mockReset();
  for (const mocked of [
    cancelRun,
    checkGh,
    deleteTag,
    findRun,
    gateTags,
    jobsOf,
    logOf,
    pause,
    pushSnapshot,
    unfinishedRuns,
  ]) {
    vi.mocked(mocked).mockReset();
  }
});

/** The gate, started as `run --github` starts it. */
const start = () =>
  runGithubGate({ scripts: SCRIPTS, commonDir: '.git', worktree: repo });

/** The tree of the snapshot that was pushed. */
const sentTree = () => idOf(repo, `${hub.pushed.commit}^{tree}`);

/** The text of `file` in the snapshot that was pushed. */
const sent = (file) => git(repo, 'show', `${hub.pushed.commit}:${file}`);

/** Seal the branch's last commit, as an older gate did; gives its tree. */
function sealBefore() {
  const tree = idOf(repo, 'HEAD^{tree}');
  sealTree(tree);
  return tree;
}

/** Whether another gate can have the lock named `pipeName`. */
async function isFree(pipeName) {
  try {
    await readHolderLine(pipeName);
    return false;
  } catch {
    return true;
  }
}

/** A lock that another gate in `worktree` holds. */
const heldBy = (worktree, pipeName) =>
  acquireGateLock({ pipeName, holder: { worktree }, onWait: () => {} });

describe('runGithubGate: what it sends', () => {
  it('sends the formatted working tree, as one commit on the merge-base and a tag of its own', async () => {
    const before = git(repo, 'for-each-ref');

    expect(await start()).toBe(0);

    const { commit, tag } = hub.pushed;
    expect(tag).toBe(`full-gate/${sentTree().slice(0, 12)}-20270101T120000Z`);
    expect(git(repo, 'log', '-1', '--format=%P|%B', commit)).toBe(
      `${idOf(repo, 'origin/main')}|Gate snapshot`,
    );
    expect(sent('a.txt')).toBe('edited, not staged');
    expect(sent('b.txt')).toBe('formatted');
    // Nothing here moved: no tag, no branch, no commit.
    expect(git(repo, 'for-each-ref')).toBe(before);
  });

  it("formats with the chain's own step in the small lane, from an empty .cache/", async () => {
    write(repo, '.cache/prettier', 'old');
    const { runGate: realRunGate } = await vi.importActual('./gate-runner.mjs');
    let seen;
    vi.mocked(runGate).mockImplementationOnce(async (options) => {
      seen = {
        cache: existsSync(path.join(repo, '.cache')),
        lane: await readHolderLine(pipes.lane),
        pushed: hub.pushed,
      };
      return realRunGate(options);
    });

    expect(await start()).toBe(0);

    expect(seen).toMatchObject({
      cache: false,
      lane: { worktree: repo, holdCapMin: 5 },
      pushed: null,
    });
    expect(runGate).toHaveBeenCalledTimes(1);
    expect(runGate).toHaveBeenCalledWith(
      expect.objectContaining({
        stepsCmd: FORMAT_STEP,
        shell: chainShell(),
        holdCapMs: SMALL_HOLD_CAP_MS,
      }),
    );
  });

  it('holds only the GitHub lock while it sends and while it waits', async () => {
    const seen = [];
    const look = async () => {
      seen.push({
        github: await readHolderLine(pipes.github),
        laneFree: await isFree(pipes.lane),
        mainFree: await isFree(pipes.main),
      });
    };
    hub.onPush = look;
    hub.onRound = look;

    expect(await start()).toBe(0);

    expect(seen).toHaveLength(3);
    for (const at of seen) {
      expect(at).toMatchObject({
        github: { worktree: repo, full: true, holdCapMin: 60 },
        laneFree: true,
        mainFree: true,
      });
    }
    expect(await isFree(pipes.github)).toBe(true);
  });

  it('waits behind another gate on GitHub, and checks the tree again after it', async () => {
    const other = await heldBy('other-wt', pipes.github);
    hub.tags.add('full-gate/theirs-1');
    const waiting = printed(/./);
    const gate = start();
    gate.catch(() => {});

    const line = await waiting;
    const meanwhile = {
      asked: [...hub.asked],
      laneFree: await isFree(pipes.lane),
      b: readFileSync(path.join(repo, 'b.txt'), 'utf8'),
    };
    write(repo, 'new.txt', 'made while it waited\n');
    await other.release();

    await expect(gate).rejects.toThrow(
      /^not sent to GitHub: these files are not in the index, .*\n {2}new\.txt\n/,
    );
    expect(line).toMatch(
      /^review-gate: waiting for the gate \(GitHub\) in other-wt /,
    );
    expect(meanwhile).toEqual({
      asked: [],
      laneFree: true,
      b: 'committed on the branch\n',
    });
    expect(hub.pushed).toBeNull();
  });

  it('waits for the small lane while it holds the GitHub lock', async () => {
    const other = await heldBy('other-wt', pipes.lane);
    const waiting = printed(/./);
    const gate = start();

    const line = await waiting;
    const holder = await readHolderLine(pipes.github);
    await other.release();

    expect(await gate).toBe(0);
    expect(line).toMatch(
      /^review-gate: waiting for the gate \(small lane\) in other-wt /,
    );
    expect(holder.worktree).toBe(repo);
  });
});

describe('runGithubGate: refusals', () => {
  const ledger = () => readGateRuns(path.join(repo, '.git'));

  it.each([
    [
      'HEAD is on main',
      () => git(repo, 'switch', '-q', 'main'),
      /^not sent to GitHub: HEAD is on main/,
    ],
    [
      'gh can read nothing',
      () =>
        vi.mocked(checkGh).mockRejectedValue(new Error('gh is not installed')),
      /^not sent to GitHub: gh can't read this repository \(gh is not installed\).*gh auth status/,
    ],
    [
      'npm runs another script',
      () => vi.stubEnv('npm_lifecycle_event', 'test'),
      /^only `npm run review` may seal the review marker/,
    ],
  ])('refuses at once when %s', async (_label, change, message) => {
    const tree = sealBefore();
    change();

    await expect(start()).rejects.toThrow(message);

    expect(runGate).not.toHaveBeenCalled();
    expect(hub.asked).toEqual([]);
    expect(readMarker().tree).toBe(tree);
    expect(ledger()).toEqual([]);
  });

  it('refuses at once when review:steps has no Prettier step', async () => {
    const scripts = { 'review:steps': 'eslint .' };

    await expect(
      runGithubGate({ scripts, commonDir: '.git', worktree: repo }),
    ).rejects.toThrow('review:steps has no prettier step');

    expect(ledger()).toEqual([]);
  });

  it.each([
    [
      'an untracked file',
      "printf 'x\\n' > new.txt",
      /^not sent to GitHub: these files are not in the index, .*\n {2}new\.txt\n/,
    ],
    [
      'a file on the local-only list',
      "mkdir -p api/auth && printf 'x\\n' > api/auth/made-up.ts && git add api/auth/made-up.ts",
      /^not sent to GitHub: these changes stay on this machine:\n {2}api\/auth\/made-up\.ts \(it checks a login/,
    ],
  ])(
    'refuses %s that appears after the first check',
    async (_label, body, message) => {
      const tree = sealBefore();
      prettierDoes(body);

      await expect(start()).rejects.toThrow(message);

      expect(hub.pushed).toBeNull();
      expect(readMarker().tree).toBe(tree);
      expect(ledger()).toHaveLength(1);
      expect(await isFree(pipes.github)).toBe(true);
    },
  );

  it('refuses when gh stops answering after the first check', async () => {
    vi.mocked(checkGh)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('HTTP 401'));

    await expect(start()).rejects.toThrow(
      /^not sent to GitHub: gh can't read this repository \(HTTP 401\)/,
    );

    expect(hub.pushed).toBeNull();
  });

  it('sends nothing when the Prettier step fails', async () => {
    const tree = sealBefore();
    prettierDoes('exit 2');

    await expect(start()).rejects.toThrow(
      'not sent to GitHub: the Prettier step failed',
    );

    expect(hub.pushed).toBeNull();
    expect(readMarker().tree).toBe(tree);
    expect(await isFree(pipes.lane)).toBe(true);
    expect(await isFree(pipes.github)).toBe(true);
  });
});

describe('runGithubGate: a run that passed', () => {
  const seals = () => readFullSeals(path.join(repo, '.git'));

  it("seals the snapshot's tree, never its commit, and puts it on the record with the run's id", async () => {
    sealBefore();

    expect(await start()).toBe(0);

    const tree = sentTree();
    expect(git(repo, 'cat-file', '-t', tree)).toBe('tree');
    expect(readMarker()).toMatchObject({ tree, plan: { full: true } });
    expect(seals()).toEqual([
      expect.objectContaining({
        tree,
        githubRun: RUN,
        paths: ['a.txt', 'b.txt'],
      }),
    ]);
    expect(out).toEqual([
      `review-gate: sent to GitHub as ${hub.pushed.tag}; its run has 45 min`,
      `review-gate: the run is ${URL}`,
      `review-gate: passed on GitHub: sealed tree ${tree} (HEAD ${idOf(repo, 'HEAD')})`,
      `review-gate: full gate on record for the push (tree ${tree.slice(0, 9)}, ran on GitHub)`,
    ]);
    expect(err).toEqual([]);
  });

  it('leaves an edit made during the run out of the seal', async () => {
    hub.onRound = () => write(repo, 'a.txt', 'edited during the run\n');

    expect(await start()).toBe(0);

    expect(readMarker().tree).toBe(sentTree());
    expect(sent('a.txt')).toBe('edited, not staged');
    expect(workingTree()).not.toBe(sentTree());
    // What the commit hook then says: this one file was not in the gate.
    git(repo, 'add', '--', 'a.txt', 'b.txt');
    expect(driftedPaths(readMarker().tree)).toEqual(['a.txt']);
  });

  it('records the paths from the merge-base it was sent on, though origin/main has moved', async () => {
    // Left as the branch's commit has it, b.txt is a change only until then.
    prettierDoes('exit 0');
    hub.onRound = () =>
      git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    expect(await start()).toBe(0);

    expect(seals()).toEqual([
      expect.objectContaining({ paths: ['a.txt', 'b.txt'] }),
    ]);
  });

  it('has passed all the same when the record fails, and says it is not on it', async () => {
    mkdirSync(path.join(repo, '.git', 'gate-full-seals.jsonl'));

    expect(await start()).toBe(0);

    expect(readMarker().tree).toBe(sentTree());
    expect(out.at(-1)).toMatch(
      /^review-gate: this full gate is NOT on record for the push: E[A-Z]+\b.*\. Run `npm run review -- --full` again/,
    );
  });

  // Nothing of it ran here, so this machine's caches are as cold as before.
  it('leaves no warm stamp', async () => {
    expect(await start()).toBe(0);
    expect(existsSync(path.join(repo, '.cache'))).toBe(false);
  });

  it('asks every 30 seconds until every job has ended', async () => {
    hub.endsAfter = 4;

    expect(await start()).toBe(0);

    expect(vi.mocked(pause).mock.calls).toEqual(
      Array.from({ length: 4 }, () => [ROUND_MS]),
    );
  });

  // GitHub can say a run has completed before it has ended every job. Longer
  // than the one round more that a run with no verdict gets.
  it('waits for a job that has not ended in a run that has', async () => {
    const jobs = passedJobs();
    jobs.at(-1).conclusion = null;
    hub.jobs = jobs;
    hub.onRound = () => {
      if (hub.rounds === 5) hub.jobs = passedJobs();
    };

    expect(await start()).toBe(0);

    expect(hub.rounds).toBe(5);
  });

  it('waits for a job that GitHub does not list yet', async () => {
    hub.endsAfter = 3;
    const [first] = passedJobs();
    vi.mocked(jobsOf).mockResolvedValueOnce([]).mockResolvedValueOnce([first]);

    expect(await start()).toBe(0);

    expect(hub.rounds).toBe(3);
  });

  // GitHub's list of jobs can lag behind the run.
  it('asks once more about a run that has completed with a job missing', async () => {
    hub.jobs = passedJobs().slice(0, -1);
    hub.onRound = () => {
      if (hub.rounds === 3) hub.jobs = passedJobs();
    };

    expect(await start()).toBe(0);

    expect(hub.rounds).toBe(3);
    expect(err).toEqual([]);
  });

  it('does not count a call that failed as the second answer about it', async () => {
    hub.jobs = passedJobs().slice(0, -1);
    hub.onRound = () => {
      if (hub.rounds === 3) {
        vi.mocked(findRun).mockRejectedValueOnce(new Error('HTTP 502'));
      }
      if (hub.rounds === 4) hub.jobs = passedJobs();
    };

    expect(await start()).toBe(0);

    expect(hub.rounds).toBe(4);
  });

  it('asks again at the next round when a call to GitHub fails', async () => {
    vi.mocked(findRun).mockRejectedValueOnce(new Error('HTTP 502'));
    vi.mocked(jobsOf).mockRejectedValueOnce(new Error('HTTP 503'));

    expect(await start()).toBe(0);

    expect(hub.rounds).toBe(3);
    expect(err).toEqual([]);
  });

  it('has passed when every job did, though GitHub never says that the run completed', async () => {
    vi.mocked(findRun).mockResolvedValue({
      id: RUN,
      completed: false,
      url: URL,
    });

    expect(await start()).toBe(0);

    expect(hub.rounds).toBe(ROUNDS);
    expect(readMarker()).toMatchObject({
      tree: sentTree(),
      plan: { full: true },
    });
    expect(err).toEqual([]);
  });
});

describe('runGithubGate: a run that failed', () => {
  const LOG = [
    '2027-01-01T12:00:01.0000000Z src/made-up.ts',
    '2027-01-01T12:00:02.0000000Z   1:1  error  Made up',
    '2027-01-01T12:00:03.0000000Z ##[error]Process completed with exit code 1.',
  ].join('\n');

  it('drops the older seal, and shows each failed step with the end of its log', async () => {
    sealBefore();
    hub.jobs = jobsWith('Gate Checks', 'ESLint', 'failure');
    vi.mocked(logOf).mockResolvedValue(LOG);

    expect(await start()).toBe(1);

    expect(readMarker()).toBeNull();
    expect(readFullSeals(path.join(repo, '.git'))).toEqual([]);
    expect(logOf).toHaveBeenCalledWith(100);
    expect(err).toEqual([
      'review-gate: Gate Checks: ESLint failed. The end of its log:',
      [
        'src/made-up.ts',
        '  1:1  error  Made up',
        '##[error]Process completed with exit code 1.',
      ].join('\n'),
      `review-gate: FAILED on GitHub: Gate Checks: ESLint (${URL})`,
    ]);
  });

  it('names every failed step of every failed job, a log it cannot show included', async () => {
    const jobs = jobsWith('Gate Checks', 'ESLint', 'failure');
    const build = jobs[0].steps.find(({ name }) => name === 'Build');
    build.conclusion = 'failure';
    Object.assign(jobs[1], { conclusion: 'failure' });
    jobs[1].steps.at(-1).conclusion = 'failure';
    hub.jobs = jobs;
    vi.mocked(logOf)
      .mockResolvedValueOnce(LOG)
      .mockRejectedValueOnce(new Error('HTTP 404'));

    expect(await start()).toBe(1);

    expect(err).toEqual([
      'review-gate: Gate Checks: ESLint failed. The end of its log:',
      expect.stringContaining('Made up'),
      `review-gate: Gate Checks: Build failed. Its log is at ${URL}`,
      'review-gate: could not read the log of Gate App Tests (1/4): HTTP 404',
      `review-gate: Gate App Tests (1/4): Vitest shard failed. Its log is at ${URL}`,
      `review-gate: FAILED on GitHub: Gate Checks: ESLint, Build; Gate App Tests (1/4): Vitest shard (${URL})`,
    ]);
  });

  // One run shows every failure, so nothing is judged before all have ended.
  it('waits for the other jobs', async () => {
    hub.endsAfter = 5;
    hub.jobs = jobsWith('Gate Checks', 'ESLint', 'failure');
    vi.mocked(logOf).mockResolvedValue(LOG);

    expect(await start()).toBe(1);

    expect(hub.rounds).toBe(5);
    expect(hub.asked.filter((ask) => ask.startsWith('cancel'))).toEqual([]);
  });

  it('has failed when a gate step did, though the 45 minutes ran out', async () => {
    sealBefore();
    hub.endsAfter = Number.POSITIVE_INFINITY;
    hub.jobs = jobsWith('Gate Checks', 'ESLint', 'failure');
    vi.mocked(logOf).mockResolvedValue(LOG);

    expect(await start()).toBe(1);

    expect(readMarker()).toBeNull();
    expect(err.at(-1)).toMatch(/^review-gate: FAILED on GitHub: Gate Checks/);
  });
});

describe('runGithubGate: a run with no verdict', () => {
  const noVerdict = (why) =>
    `review-gate: no verdict from GitHub: ${why}. Nothing was sealed, and an ` +
    'older seal still stands. For a full gate on this machine, run ' +
    '`npm run review -- --full`.';

  const missingJob = () =>
    passedJobs().filter(({ name }) => name !== 'Gate Verdict');
  const missingStep = () => {
    const jobs = passedJobs();
    jobs[0].steps = jobs[0].steps.filter(({ name }) => name !== 'Build');
    return jobs;
  };

  it.each([
    [
      'a job was cancelled',
      () => jobsWith('Gate Checks', 'Build', 'cancelled'),
      'Gate Checks ended in cancelled',
    ],
    [
      'the setup of a job failed',
      () => jobsWith('Gate Checks', 'Install dependencies', 'failure'),
      'Gate Checks ended in failure (Install dependencies)',
    ],
    [
      'a gate step was skipped in a job that ended in success',
      () => jobsWith('Gate Checks', 'Build', 'skipped', 'success'),
      'Gate Checks: Build ended in skipped',
    ],
    ['a gate step is missing', missingStep, 'Gate Checks: Build is missing'],
    ['a job is missing', missingJob, 'Gate Verdict is missing'],
  ])(
    'keeps the older seal, and starts no gate here, when %s',
    async (_label, jobs, why) => {
      const tree = sealBefore();
      hub.jobs = jobs();

      expect(await start()).toBe(1);

      expect(err).toEqual([noVerdict(why)]);
      // It completed at the second round, and was asked about once more.
      expect(hub.rounds).toBe(3);
      expect(readMarker().tree).toBe(tree);
      expect(readFullSeals(path.join(repo, '.git'))).toEqual([]);
      // The Prettier step, and no chain after it.
      expect(runGate).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['there is no time left to ask again', () => {}],
    [
      'GitHub does not answer the second time',
      () => {
        hub.endsAfter = ROUNDS - 1;
        vi.mocked(findRun).mockImplementation(async () => {
          if (hub.rounds === ROUNDS) throw new Error('HTTP 502');
          return { id: RUN, completed: !hub.unfinished.has(RUN), url: URL };
        });
      },
    ],
  ])(
    'says what a run that has completed lacks when %s',
    async (_label, change) => {
      hub.endsAfter = ROUNDS;
      hub.jobs = missingJob();
      change();

      expect(await start()).toBe(1);

      expect(err).toEqual([noVerdict('Gate Verdict is missing')]);
      expect(hub.rounds).toBe(ROUNDS);
    },
  );

  it.each([
    [
      'the run has not ended',
      () => {
        hub.endsAfter = Number.POSITIVE_INFINITY;
      },
      'the run had not ended after 45 min',
    ],
    [
      'GitHub shows no run, or only one that is not ours',
      () => vi.mocked(findRun).mockResolvedValue(null),
      'GitHub showed no run of the snapshot in 45 min',
    ],
    [
      'GitHub does not answer',
      () => vi.mocked(findRun).mockRejectedValue(new Error('HTTP 502')),
      'GitHub did not answer (HTTP 502)',
    ],
  ])('keeps the older seal when after 45 min %s', async (_l, change, why) => {
    const tree = sealBefore();
    change();

    expect(await start()).toBe(1);

    expect(err).toEqual([noVerdict(why)]);
    expect(hub.rounds).toBe(ROUNDS);
    expect(readMarker().tree).toBe(tree);
  });
});

describe('runGithubGate: a push that fails', () => {
  it('stops with what the hook said, and keeps the older seal', async () => {
    const tree = sealBefore();
    vi.mocked(pushSnapshot).mockRejectedValue(
      new Error('the snapshot was not pushed:\nprivate-content: refused'),
    );

    await expect(start()).rejects.toThrow(
      'the snapshot was not pushed:\nprivate-content: refused',
    );

    expect(readMarker().tree).toBe(tree);
    expect(pause).not.toHaveBeenCalled();
  });
});

describe('runGithubGate: the clean-up', () => {
  it('first cancels every unfinished run and deletes every tag a killed gate left', async () => {
    hub.unfinished.add(7).add(8);
    hub.tags.add('full-gate/left-1').add('full-gate/left-2');

    expect(await start()).toBe(0);

    expect(hub.asked).toEqual([
      'cancel 7',
      'cancel 8',
      'delete full-gate/left-1',
      'delete full-gate/left-2',
      'push',
      `delete ${hub.pushed.tag}`,
    ]);
  });

  const TIMES_OUT = () => {
    hub.endsAfter = Number.POSITIVE_INFINITY;
  };

  it.each([
    ['passed', () => {}, 0],
    [
      'failed',
      () => {
        hub.jobs = jobsWith('Gate Checks', 'ESLint', 'failure');
        vi.mocked(logOf).mockResolvedValue('');
      },
      1,
    ],
    [
      'gave no verdict',
      () => {
        hub.jobs = jobsWith('Gate Checks', 'Build', 'cancelled');
      },
      1,
    ],
    ['had not ended', TIMES_OUT, 1],
  ])(
    'leaves no run and no tag when the run %s',
    async (_label, change, code) => {
      change();

      expect(await start()).toBe(code);

      expect(hub.pushed).not.toBeNull();
      expect([...hub.tags]).toEqual([]);
      expect([...hub.unfinished]).toEqual([]);
    },
  );

  it('cancels what is left of the run before it deletes the tag', async () => {
    TIMES_OUT();

    await start();

    expect(hub.asked).toEqual([
      'push',
      `cancel ${RUN}`,
      `delete ${hub.pushed.tag}`,
    ]);
  });

  // A push past its time limit may have landed all the same.
  it('cleans up after a push that failed', async () => {
    hub.onPush = () => {
      throw new Error('the snapshot was not pushed:\ntimed out');
    };

    await expect(start()).rejects.toThrow('timed out');

    expect([...hub.tags]).toEqual([]);
    expect([...hub.unfinished]).toEqual([]);
  });

  it('cleans up after a throw, and gives the lock back', async () => {
    mkdirSync(path.join(repo, '.git', MARKER_FILE));

    await expect(start()).rejects.toThrow(/EISDIR|EPERM|EACCES/);

    expect(hub.pushed).not.toBeNull();
    expect([...hub.tags]).toEqual([]);
    expect(await isFree(pipes.github)).toBe(true);
  });

  it('warns about each part that fails, does the rest, and keeps the exit code', async () => {
    hub.tags.add('full-gate/left-1').add('full-gate/left-2');
    vi.mocked(unfinishedRuns).mockRejectedValueOnce(new Error('HTTP 500'));
    vi.mocked(deleteTag).mockRejectedValueOnce(new Error('HTTP 422'));
    vi.mocked(gateTags)
      .mockResolvedValueOnce(['full-gate/left-1', 'full-gate/left-2'])
      .mockRejectedValueOnce(new Error('HTTP 503'));

    expect(await start()).toBe(0);

    expect(err).toEqual([
      'review-gate: could not list the unfinished runs: HTTP 500',
      'review-gate: could not delete the tag full-gate/left-1: HTTP 422',
      "review-gate: could not list the gate's tags: HTTP 503",
    ]);
    expect(hub.asked).toEqual(['delete full-gate/left-2', 'push']);
  });

  it('goes on to the tags when a run cannot be cancelled', async () => {
    hub.unfinished.add(7);
    hub.tags.add('full-gate/left-1');
    vi.mocked(cancelRun).mockRejectedValueOnce(new Error('HTTP 409'));

    expect(await start()).toBe(0);

    expect(err).toEqual(['review-gate: could not cancel run 7: HTTP 409']);
    expect(hub.asked.slice(0, 2)).toEqual(['delete full-gate/left-1', 'push']);
  });
});

describe('runGithubGate: its line in the gate-runs ledger', () => {
  const lines = () => readGateRuns(path.join(repo, '.git'));
  const at = (ms) => new Date(NOW.getTime() + ms).toISOString();

  it('says what was sent, when, and how long it held which lock', async () => {
    // In the areas only if they are those of the snapshot, not the first check.
    prettierDoes(
      "mkdir -p docs && printf 'x\\n' > docs/new.md && git add docs/new.md",
    );

    // The last clean-up, under the GitHub lock still, takes a second.
    vi.mocked(deleteTag).mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 1_000);
    });

    expect(await start()).toBe(0);

    const over = at(2 * ROUND_MS + 1_000);
    expect(lines()).toEqual([
      {
        v: 1,
        worktree: repo,
        queuedAt: at(0),
        holds: [
          {
            pipe: 'lane',
            kind: 'small',
            lockedAt: at(0),
            releasedAt: at(0),
            cap: 'none',
            timeLimits: null,
            timeLimitCount: null,
            failures: null,
            failureCount: null,
          },
        ],
        end: over,
        full: true,
        areas: ['docs'],
        head: idOf(repo, 'HEAD'),
        code: 0,
        github: {
          run: RUN,
          lockedAt: at(0),
          start: at(0),
          end: at(2 * ROUND_MS),
          releasedAt: over,
        },
      },
    ]);
  });

  it('has the locks, and no run, for a gate that sent nothing', async () => {
    prettierDoes('exit 2');

    await expect(start()).rejects.toThrow('the Prettier step failed');

    expect(lines()).toMatchObject([
      {
        code: 1,
        holds: [{ pipe: 'lane', lockedAt: at(0), releasedAt: at(0) }],
        github: {
          run: null,
          lockedAt: at(0),
          start: null,
          end: null,
          releasedAt: at(0),
        },
      },
    ]);
  });

  it.each([
    ['github', null],
    ['lane', at(0)],
  ])(
    'has no hold for a gate that gave up waiting for the %s lock',
    async (lock, had) => {
      const acquire = vi.mocked(acquireGateLock).getMockImplementation();
      vi.mocked(acquireGateLock).mockImplementation(async (wanted) => {
        if (wanted.pipeName === pipes[lock]) throw new Error('gave up');
        return acquire(wanted);
      });

      await expect(start()).rejects.toThrow('gave up');

      expect(hub.pushed).toBeNull();
      expect(lines()).toMatchObject([
        {
          code: 1,
          holds: [],
          github: {
            run: null,
            lockedAt: had,
            start: null,
            end: null,
            releasedAt: had,
          },
        },
      ]);
    },
  );

  it('has the code and the run of a gate that failed', async () => {
    hub.jobs = jobsWith('Gate Checks', 'ESLint', 'failure');
    vi.mocked(logOf).mockResolvedValue('');

    expect(await start()).toBe(1);

    expect(lines()).toMatchObject([{ code: 1, github: { run: RUN } }]);
  });

  it('never decides the exit code', async () => {
    rmSync(path.join(repo, '.git', GATE_RUNS_FILE), { force: true });
    mkdirSync(path.join(repo, '.git', GATE_RUNS_FILE));

    expect(await start()).toBe(0);

    expect(err).toEqual([
      expect.stringMatching(
        /^review-gate: could not write the gate-runs ledger: E[A-Z]+/,
      ),
    ]);
  });
});
