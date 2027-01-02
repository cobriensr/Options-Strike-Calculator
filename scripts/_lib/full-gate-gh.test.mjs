// @vitest-environment node
// The calls a full gate on GitHub makes: `gh` is a fake here, and nothing else
// could reach GitHub. The push is the real `git push`, to a bare repo in a temp
// dir. The fake answers have the shape GitHub gave for two real runs, with
// made-up ids.
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import {
  idOf,
  sendableRepo,
  setScan,
  setupGithubGate,
} from './full-gate-github.fixtures.mjs';
import { addBareRemote } from './push-repo.fixtures.mjs';
import { forBash, git } from './review-gate.fixtures.mjs';
import { makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

setupScratchGit();
setupGithubGate();

const real = vi.mocked(execFile).getMockImplementation();
const COMMIT = 'c'.repeat(40);

/** What `gh` is asked, and what it answers: a text, or an error to end in. */
let asked = [];
let answer = '';
beforeEach(() => {
  asked = [];
  vi.mocked(execFile).mockImplementation((file, args, options, done) => {
    if (file !== 'gh') return real(file, args, options, done);
    asked.push({ args, timeout: options.timeout });
    const [err, stdout, stderr] =
      answer instanceof Error
        ? [answer, '', answer.stderr ?? '']
        : [null, answer, ''];
    setImmediate(() => done(err, stdout, stderr));
    return undefined;
  });
});

const answerWith = (value) => {
  answer = JSON.stringify(value);
};

/** A run of the gate for COMMIT, as the API lists it. */
const aRun = (extra = {}) => ({
  id: 9001,
  name: 'Full Gate',
  path: '.github/workflows/full-gate.yml',
  event: 'push',
  head_branch: 'full-gate/one',
  head_sha: COMMIT,
  status: 'in_progress',
  conclusion: null,
  html_url: 'https://example.invalid/runs/9001',
  ...extra,
});

const listOf = (...runs) => ({
  total_count: runs.length,
  workflow_runs: runs,
});

describe('findRun', () => {
  it('asks for the runs of the commit and gives the one of the gate', async () => {
    answerWith(listOf(aRun()));
    await expect(findRun(COMMIT)).resolves.toEqual({
      id: 9001,
      completed: false,
      url: 'https://example.invalid/runs/9001',
    });
    expect(asked).toEqual([
      {
        args: ['api', `repos/{owner}/{repo}/actions/runs?head_sha=${COMMIT}`],
        timeout: 60_000,
      },
    ]);
  });

  it('says when it has completed, whatever it ended in', async () => {
    answerWith(listOf(aRun({ status: 'completed', conclusion: 'failure' })));
    await expect(findRun(COMMIT)).resolves.toMatchObject({ completed: true });
  });

  // A run that isn't ours can't pass our gate.
  it.each([
    ['of another workflow', { path: '.github/workflows/ci.yml' }],
    ['that no push started', { event: 'workflow_dispatch' }],
    ['of another commit', { head_sha: 'd'.repeat(40) }],
  ])('passes over a run %s', async (_label, extra) => {
    const other = aRun({ id: 1, ...extra });
    answerWith(listOf(other));
    await expect(findRun(COMMIT)).resolves.toBeNull();
    answerWith(listOf(other, aRun()));
    await expect(findRun(COMMIT)).resolves.toMatchObject({ id: 9001 });
  });

  it('gives null while GitHub lists no run yet', async () => {
    answerWith(listOf());
    await expect(findRun(COMMIT)).resolves.toBeNull();
  });
});

describe('unfinishedRuns', () => {
  it("gives the gate's own runs that have not completed", async () => {
    answerWith(
      listOf(
        aRun({ id: 1, status: 'completed' }),
        aRun({ id: 2, status: 'queued' }),
        aRun({ id: 3, status: 'waiting' }),
        aRun({ id: 4, path: '.github/workflows/ci.yml' }),
      ),
    );
    await expect(unfinishedRuns()).resolves.toEqual([2, 3]);
    expect(asked[0].args).toEqual([
      'api',
      'repos/{owner}/{repo}/actions/workflows/full-gate.yml/runs?per_page=100',
    ]);
  });
});

describe('jobsOf', () => {
  const job = {
    id: 5,
    run_id: 9001,
    name: 'Gate Checks',
    status: 'completed',
    conclusion: 'success',
    steps: [
      {
        number: 1,
        name: 'ESLint',
        status: 'completed',
        conclusion: 'success',
        started_at: '2027-01-01T04:10:33Z',
        completed_at: '2027-01-01T04:10:40Z',
      },
    ],
  };

  it('gives every job with its steps, cut to what the verdict reads', async () => {
    answerWith({ total_count: 1, jobs: [job] });
    await expect(jobsOf(9001)).resolves.toEqual([
      {
        id: 5,
        name: 'Gate Checks',
        conclusion: 'success',
        steps: [{ name: 'ESLint', conclusion: 'success' }],
      },
    ]);
    expect(asked[0].args).toEqual([
      'api',
      'repos/{owner}/{repo}/actions/runs/9001/jobs?per_page=100',
    ]);
  });

  it('gives no steps for a job that has none yet', async () => {
    // JSON leaves an undefined key out.
    const waiting = { ...job, conclusion: null, steps: undefined };
    answerWith({ total_count: 1, jobs: [waiting] });
    await expect(jobsOf(9001)).resolves.toMatchObject([
      { conclusion: null, steps: [] },
    ]);
  });

  // Judged on part of the jobs, a failure could be missed.
  it('throws when GitHub says there are more jobs than it lists', async () => {
    answerWith({ total_count: 2, jobs: [job] });
    await expect(jobsOf(9001)).rejects.toThrow('1 of 2 jobs');
  });
});

describe('gateTags, cancelRun and deleteTag', () => {
  it('gives the names of the tags under full-gate/, and no other', async () => {
    answerWith([
      { ref: 'refs/tags/full-gate/abc-1' },
      { ref: 'refs/tags/v1' },
      { ref: 'refs/heads/full-gate/x' },
      { ref: 'refs/tags/full-gate/def-2' },
    ]);
    await expect(gateTags()).resolves.toEqual([
      'full-gate/abc-1',
      'full-gate/def-2',
    ]);
    expect(asked[0].args).toEqual([
      'api',
      'repos/{owner}/{repo}/git/matching-refs/tags/full-gate/?per_page=100',
    ]);
  });

  it('cancels one run, and deletes one tag through the API', async () => {
    answer = '';
    await cancelRun(9001);
    await deleteTag('full-gate/abc-1');
    expect(asked.map(({ args }) => args)).toEqual([
      ['api', '-X', 'POST', 'repos/{owner}/{repo}/actions/runs/9001/cancel'],
      [
        'api',
        '-X',
        'DELETE',
        'repos/{owner}/{repo}/git/refs/tags/full-gate/abc-1',
      ],
    ]);
  });
});

describe('logOf and checkGh', () => {
  it("gives a job's log as it is", async () => {
    answer = '2027-01-01T04:10:33.1Z not JSON\n';
    await expect(logOf(5)).resolves.toBe(answer);
    expect(asked[0].args).toEqual([
      'api',
      'repos/{owner}/{repo}/actions/jobs/5/logs',
    ]);
  });

  it('asks for the repository itself to see that gh works', async () => {
    answerWith({ full_name: 'made-up/repo' });
    await checkGh();
    expect(asked[0].args).toEqual(['api', 'repos/{owner}/{repo}']);
  });
});

describe('a call that fails', () => {
  const CALLS = [
    ['findRun', () => findRun(COMMIT)],
    ['unfinishedRuns', () => unfinishedRuns()],
    ['jobsOf', () => jobsOf(1)],
    ['gateTags', () => gateTags()],
  ];

  it.each([...CALLS, ['checkGh', () => checkGh()]])(
    'says what gh said: %s',
    async (_name, call) => {
      answer = Object.assign(new Error('Command failed: gh api …'), {
        code: 1,
        stderr: 'gh: Bad credentials (HTTP 401)\n',
      });
      await expect(call()).rejects.toThrow('gh: Bad credentials (HTTP 401)');
    },
  );

  it('says that gh is not installed', async () => {
    answer = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    await expect(checkGh()).rejects.toThrow('gh is not installed');
  });

  it('says that it ran past its limit', async () => {
    answer = Object.assign(new Error('Command failed: gh api …'), {
      killed: true,
      signal: 'SIGTERM',
      code: null,
    });
    await expect(checkGh()).rejects.toThrow('timed out after 60 s');
  });

  it.each(CALLS)(
    'throws on an answer of another shape: %s',
    async (_name, call) => {
      answer = '<html>';
      await expect(call()).rejects.toThrow('not JSON');
      for (const other of [{}, null, { jobs: 1, workflow_runs: 'x' }]) {
        answerWith(other);
        await expect(call()).rejects.toThrow('unexpected answer');
      }
    },
  );
});

describe('pushSnapshot', () => {
  const TAG = 'full-gate/0123456789ab-20270101T120000Z';
  let repo = '';
  let remote = '';
  let commit = '';
  beforeEach(() => {
    repo = sendableRepo();
    remote = addBareRemote(repo, idOf(repo, 'origin/main'));
    commit = git(
      repo,
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      'origin/main',
      '-m',
      'Gate snapshot',
    );
    process.chdir(repo);
  });

  const refsOf = (where) => git(where, 'for-each-ref', '--format=%(refname)');

  it('sends the one commit as a tag, and makes no tag here', async () => {
    const before = refsOf(repo);

    await pushSnapshot(commit, TAG);

    expect(refsOf(remote).split('\n')).toEqual([
      'refs/heads/main',
      `refs/tags/${TAG}`,
    ]);
    expect(idOf(remote, `refs/tags/${TAG}`)).toBe(commit);
    expect(refsOf(repo)).toBe(before);
  });

  it('runs the push hooks, sends nothing when one refuses, and shows what it said', async () => {
    setScan(
      repo,
      'command',
      'f() { echo "line one: refused"; echo "line two" >&2; exit 1; }; f',
    );

    await expect(pushSnapshot(commit, TAG)).rejects.toThrow(
      /^the snapshot was not pushed:\n(?:.*\n)*line one: refused\nline two\n/,
    );

    expect(refsOf(remote)).toBe('refs/heads/main');
  });

  // This process answers the gates waiting behind it meanwhile. The hook waits
  // for a file only this process writes, and gives up after 20 s.
  it('leaves this process free while the push runs', async () => {
    const go = path.join(makeTempDir('full-gate-go-'), 'go');
    const seen = `${go}-seen`;
    const [goPath, seenPath] = [go, seen].map(forBash);
    setScan(
      repo,
      'command',
      `f() { : > "${seenPath}"; n=0; while [ ! -e "${goPath}" ]; do n=$((n+1)); [ $n -gt 200 ] && exit 1; sleep 0.1; done; }; f`,
    );

    const pushed = pushSnapshot(commit, TAG);
    await vi.waitFor(() => expect(existsSync(seen)).toBe(true), {
      timeout: 15_000,
      interval: 50,
    });
    writeFileSync(go, '');

    await pushed;
    expect(idOf(remote, `refs/tags/${TAG}`)).toBe(commit);
  });

  // With push.followTags, git adds each annotated tag here that the pushed
  // commit reaches.
  it('sends no tag of this clone, whatever its push.followTags says', async () => {
    git(repo, 'config', '--local', 'push.followTags', 'true');
    git(repo, 'tag', '-a', 'note-to-self', '-m', 'mine', 'origin/main');

    await pushSnapshot(commit, TAG);

    expect(refsOf(remote).split('\n')).toEqual([
      'refs/heads/main',
      `refs/tags/${TAG}`,
    ]);
  });

  // execFile throws some spawn errors itself and never calls back, as when
  // Windows blocks git.
  it('says that the snapshot was not pushed, and why, when git cannot be started', async () => {
    vi.mocked(execFile).mockImplementation(() => {
      throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
    });

    await expect(pushSnapshot(commit, TAG)).rejects.toThrow(
      /^the snapshot was not pushed:\nspawn EPERM$/,
    );
  });

  // The git that was stopped can be a launcher, and the real one goes on.
  it('gives the push 10 min, and says that one stopped there may have sent the snapshot', async () => {
    const limits = [];
    vi.mocked(execFile).mockImplementation((file, args, options, done) => {
      limits.push([file, args[0], options.timeout]);
      const killed = Object.assign(new Error('x'), { killed: true });
      setImmediate(() => done(killed, '', ''));
    });
    await expect(pushSnapshot(commit, TAG)).rejects.toThrow(
      /^git push timed out after 600 s\. The snapshot may have been sent all the same; the next gate on GitHub clears it\.$/,
    );
    expect(limits).toEqual([['git', 'push', 600_000]]);
  });
});
