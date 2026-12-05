// @vitest-environment node

/**
 * Tests for scripts/_lib/deploy-gate.mjs, the logic of CI's "Deploy Gate" job:
 * the verdict table, the two list filters, and `runDeployGate` against a
 * stubbed `fetch` (GitHub's REST API) with fake timers.
 *
 * The fake GitHub answers by request path, in order: each `route` call queues
 * replies, and the last one repeats. A path with no route throws, which the
 * code under test sees as a network error and reports by name.
 */

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GATE_JOB,
  LOOKBACK_MS,
  POLL_MS,
  WAIT_CAP_MS,
  decideVerdict,
  laterPassedGate,
  pendingPredecessors,
  runDeployGate,
} from './deploy-gate.mjs';

const API = 'https://api.github.test';
const REPO = 'owner/repo';
const TOKEN = 'ghs_test_token_value';
const OWN_ID = 5000;
const OWN_NUMBER = 50;
const WORKFLOW_ID = 77;
const OWN_CREATED = '2026-12-04T18:00:00Z';
const SINCE = '2026-12-03T18:00:00Z';

const RUN_PATH = `/repos/${REPO}/actions/runs/${OWN_ID}`;
const LIST_PATH = `/repos/${REPO}/actions/workflows/${WORKFLOW_ID}/runs?branch=main&created=>=${SINCE}&per_page=100`;
// filter=all: the jobs of every attempt, each with its run_attempt. `latest`
// would drop a Deploy Gate that passed on attempt 1 once that run is re-run.
const jobsPath = (id) =>
  `/repos/${REPO}/actions/runs/${id}/jobs?filter=all&per_page=100`;

const CI_YML = new URL('../../.github/workflows/ci.yml', import.meta.url);

/** A 40-character sha whose first seven characters name the run. */
const sha = (n) => `${String(n).padStart(7, '0')}${'c'.repeat(33)}`;

/** One entry of the workflow-runs list. */
function ciRun(n, over = {}) {
  return {
    id: 9000 + n,
    run_number: n,
    status: 'completed',
    event: 'push',
    head_sha: sha(n),
    ...over,
  };
}

const ownRunBody = () => ({
  workflow_id: WORKFLOW_ID,
  run_number: OWN_NUMBER,
  created_at: OWN_CREATED,
});

const page = (runs, total = runs.length) => ({
  total_count: total,
  workflow_runs: runs,
});

const baseEnv = (over = {}) => ({
  APP_RESULT: 'success',
  E2E_RESULT: 'success',
  E2E_FILTER: 'true',
  GITHUB_API_URL: API,
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: REPO,
  GITHUB_RUN_ID: String(OWN_ID),
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_TOKEN: TOKEN,
  ...over,
});

const reply = (body, status = 200) => ({ status, body });
const notJson = () => ({ status: 200, notJson: true });
const crash = (message, cause) => ({
  crash: new TypeError(message, cause ? { cause: new Error(cause) } : {}),
});
// What AbortSignal.timeout() rejects with when it fires: a TimeoutError, or an
// AbortError where the runtime reports the abort rather than its reason.
const timeoutError = (name = 'TimeoutError') =>
  new DOMException('The operation was aborted due to timeout', name);
/** The request itself times out: fetch() rejects. */
const timesOut = (name) => ({ crash: timeoutError(name) });
/** The headers arrive, then the timeout fires while the body is read. */
const timesOutReadingBody = (name) => ({
  status: 200,
  jsonCrash: timeoutError(name),
});

let fetchMock;
let routes;
let logSpy;

/** Queue replies for a request path; the last one repeats. */
function route(path, ...replies) {
  routes.set(path, replies);
}

const calledPaths = () =>
  fetchMock.mock.calls.map(([url]) => String(url).slice(API.length));
const logLines = () => logSpy.mock.calls.map((args) => args.join(' '));
const lastLine = () => logLines().at(-1);

/** The two calls every pass makes: the run itself, then the list. */
function routeOwnRunAndList(...listReplies) {
  route(RUN_PATH, reply(ownRunBody()));
  route(LIST_PATH, ...listReplies);
}

/**
 * Run the gate to its end, moving fake time past the two 5 s pauses of a
 * request's retries. A request the code makes that has no route then ends the
 * run with a failure the assertions name, not a wait for the test's timeout.
 * Tests that watch the clock start the run themselves.
 */
async function runToEnd(env) {
  const result = runDeployGate(env);
  await vi.advanceTimersByTimeAsync(10_000);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T18:00:05Z'));
  routes = new Map();
  fetchMock = vi.fn(async (url) => {
    const path = String(url).slice(API.length);
    const replies = routes.get(path);
    if (replies === undefined) throw new Error(`unrouted request ${path}`);
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (next.crash) throw next.crash;
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => {
        if (next.jsonCrash) throw next.jsonCrash;
        if (next.notJson) throw new SyntaxError('Unexpected token <');
        return next.body;
      },
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('thresholds', () => {
  it('pins the owner-approved numbers', () => {
    expect(POLL_MS).toBe(30_000);
    expect(WAIT_CAP_MS).toBe(2_400_000);
    expect(LOOKBACK_MS).toBe(86_400_000);
  });

  it('gives every request a 30 s timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    routeOwnRunAndList(reply(page([])));
    expect(await runToEnd(baseEnv())).toBe(0);
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });
});

/**
 * One job-level key of a job in ci.yml, read line by line (this module is
 * builtin-only, so no YAML parser): the value on the first `    <field>:` line
 * (four spaces, so a step's own `if:` or `name:` never matches) after the
 * job's `  <key>:` line and before the next job key, with one pair of quotes
 * stripped. It fails closed: a missing job or field gives `undefined`, and a
 * value written over several lines (`if: >-`) reads as the `>-`, so a test
 * that compares it with the expected text fails.
 */
function ciJobField(jobKey, field) {
  const prefix = `    ${field}:`;
  const lines = readFileSync(CI_YML, 'utf8').split(/\r?\n/);
  const start = lines.indexOf(`  ${jobKey}:`);
  if (start === -1) return undefined;
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) return undefined;
    if (line.startsWith(prefix)) {
      const value = line.slice(prefix.length).trim();
      const quote = value[0];
      const quoted =
        value.length > 1 &&
        (quote === '"' || quote === "'") &&
        value.endsWith(quote);
      return quoted ? value.slice(1, -1) : value;
    }
  }
  return undefined;
}

describe('the job name', () => {
  it('is the name ci.yml gives the deploy-gate job, which the later-push check looks for', () => {
    // Rename the job in ci.yml and decision A (a re-run must not release an
    // older build over a newer one) would silently stop finding any gate.
    expect(ciJobField('deploy-gate', 'name')).toBe(GATE_JOB);
  });
});

describe('the job condition', () => {
  // CI's `push` trigger fires only on main, so the job needs no branch clause.
  // With one, a dispatch on a branch whose tip is main's SHA would skip the
  // job, which leaves a skipped "Deploy Gate" check on that SHA, and GitHub
  // counts a skipped required check as passing. Without always(), a failed
  // upstream job would skip the gate the same way. So every run that is not a
  // pull request runs the job, and the script fails every event but a push.
  it('is always() on every event but a pull request, with no branch clause', () => {
    expect(ciJobField('deploy-gate', 'if')).toBe(
      "always() && github.event_name != 'pull_request'",
    );
  });
});

describe('the ci.yml reader', () => {
  it('reads a job-level key', () => {
    expect(ciJobField('audit', 'name')).toBe('Security Audit');
  });

  it('gives undefined for a missing job or a missing key', () => {
    expect(ciJobField('no-such-job', 'name')).toBeUndefined();
    expect(ciJobField('deploy-gate', 'no-such-key')).toBeUndefined();
  });

  it('stops at the next job, so a later job key is never read', () => {
    // `changes` has no job-level `if:`; `checks`, the next job, has one.
    expect(ciJobField('changes', 'if')).toBeUndefined();
  });
});

describe('decideVerdict', () => {
  it.each([
    ['success', 'success', 'true', true, 'app success, e2e success'],
    ['success', 'skipped', 'false', true, 'app success, e2e skipped'],
    ['success', 'skipped', 'true', false, 'e2e job skipped'],
    ['success', 'failure', 'true', false, 'e2e job failure'],
    ['success', 'cancelled', 'true', false, 'e2e job cancelled'],
    ['failure', 'skipped', 'true', false, 'app job failure'],
    ['cancelled', 'skipped', 'false', false, 'app job cancelled'],
    ['skipped', 'skipped', 'false', false, 'app job skipped'],
    // No filter output means the filter key changed: fail closed.
    ['success', 'skipped', '', false, 'e2e job skipped'],
    ['success', 'success', '', false, 'path filter'],
    ['success', 'skipped', 'maybe', false, 'path filter'],
    ['success', 'timed_out', 'true', false, 'e2e job timed_out'],
  ])(
    'app %s, e2e %s, filter "%s" gives pass=%s',
    (app, e2e, e2eFilter, pass, reasonPart) => {
      const verdict = decideVerdict({ app, e2e, e2eFilter });
      expect(verdict.pass).toBe(pass);
      expect(verdict.reason).toContain(reasonPart);
    },
  );

  it('names the filter output in the reason when it is empty', () => {
    const verdict = decideVerdict({
      app: 'success',
      e2e: 'skipped',
      e2eFilter: '',
    });
    expect(verdict.reason).toContain('""');
  });
});

describe('pendingPredecessors', () => {
  const own = { id: 9000 + OWN_NUMBER, runNumber: OWN_NUMBER };

  it.each(['in_progress', 'queued', 'waiting'])(
    'keeps a lower-numbered push run that is %s',
    (status) => {
      const pending = pendingPredecessors([ciRun(49, { status })], own);
      expect(pending.map((run) => run.id)).toEqual([9049]);
    },
  );

  it('drops a completed run, its own id, a higher run number, an equal run number and other events', () => {
    const runs = [
      ciRun(49), // completed
      ciRun(48, { id: own.id, status: 'in_progress' }), // its own id
      ciRun(51, { status: 'in_progress' }), // later
      ciRun(OWN_NUMBER, { id: 1, status: 'in_progress' }), // same number
      ciRun(47, { status: 'in_progress', event: 'pull_request' }),
      ciRun(46, { status: 'queued', event: 'workflow_dispatch' }),
      ciRun(45, { status: 'queued' }), // the only one that counts
    ];
    expect(pendingPredecessors(runs, own).map((run) => run.id)).toEqual([9045]);
  });

  it('lists the oldest first, so the log names the one that holds the gate longest', () => {
    const pending = pendingPredecessors(
      [
        ciRun(49, { status: 'in_progress' }),
        ciRun(47, { status: 'queued' }),
        ciRun(48, { status: 'waiting' }),
      ],
      own,
    );
    expect(pending.map((run) => run.run_number)).toEqual([47, 48, 49]);
  });
});

describe('laterPassedGate', () => {
  const own = { runNumber: OWN_NUMBER };
  const gate = (conclusion) => ({ name: 'Deploy Gate', conclusion });

  it.each([
    [
      'the earliest later push whose Deploy Gate succeeded',
      [ciRun(53), ciRun(52), ciRun(51)],
      new Map([
        [9051, [gate('failure')]],
        [9052, [gate('success')]],
        [9053, [gate('success')]],
      ]),
      { run_number: 52, head_sha: sha(52) },
    ],
    [
      'null for a lower run number',
      [ciRun(49)],
      new Map([[9049, [gate('success')]]]),
      null,
    ],
    [
      'null for the same run number',
      [ciRun(OWN_NUMBER, { id: 1 })],
      new Map([[1, [gate('success')]]]),
      null,
    ],
    [
      'null for a workflow_dispatch run',
      [ciRun(51, { event: 'workflow_dispatch' })],
      new Map([[9051, [gate('success')]]]),
      null,
    ],
    [
      'null for a pull_request run',
      [ciRun(51, { event: 'pull_request' })],
      new Map([[9051, [gate('success')]]]),
      null,
    ],
    [
      'null when its Deploy Gate failed',
      [ciRun(51)],
      new Map([[9051, [gate('failure')]]]),
      null,
    ],
    [
      'null when its Deploy Gate has no conclusion yet',
      [ciRun(51)],
      new Map([[9051, [gate(null)]]]),
      null,
    ],
    [
      'null when another job succeeded but no Deploy Gate job exists',
      [ciRun(51)],
      new Map([[9051, [{ name: 'App Quality Gate', conclusion: 'success' }]]]),
      null,
    ],
    ['null when the run has no jobs entry', [ciRun(51)], new Map(), null],
  ])('returns %s', (_label, runs, jobsByRun, expected) => {
    expect(laterPassedGate(runs, own, jobsByRun)).toEqual(expected);
  });
});

describe('runDeployGate: input', () => {
  it.each([
    'APP_RESULT',
    'E2E_RESULT',
    'E2E_FILTER',
    'GITHUB_API_URL',
    'GITHUB_EVENT_NAME',
    'GITHUB_REPOSITORY',
    'GITHUB_RUN_ID',
    'GITHUB_RUN_ATTEMPT',
    'GITHUB_TOKEN',
  ])('fails naming %s when it is not set', async (name) => {
    const env = baseEnv();
    delete env[name];
    expect(await runToEnd(env)).toBe(1);
    expect(lastLine()).toMatch(/^deploy-gate: fail: /);
    expect(lastLine()).toContain(name);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'APP_RESULT',
    'GITHUB_TOKEN',
    'GITHUB_REPOSITORY',
    'GITHUB_EVENT_NAME',
  ])('fails naming %s when it is empty', async (name) => {
    expect(await runToEnd(baseEnv({ [name]: '' }))).toBe(1);
    expect(lastLine()).toContain(name);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['GITHUB_RUN_ID', 'abc'],
    ['GITHUB_RUN_ID', '12/../x'],
    ['GITHUB_RUN_ATTEMPT', '0'],
    ['GITHUB_RUN_ATTEMPT', 'two'],
    ['GITHUB_REPOSITORY', 'no-slash'],
  ])('fails naming %s when it is "%s"', async (name, value) => {
    expect(await runToEnd(baseEnv({ [name]: value }))).toBe(1);
    expect(lastLine()).toContain(name);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets an empty E2E_FILTER through to the verdict, which fails it', async () => {
    const code = await runToEnd(
      baseEnv({ E2E_RESULT: 'skipped', E2E_FILTER: '' }),
    );
    expect(code).toBe(1);
    expect(lastLine()).toContain('deploy-gate: fail: e2e job skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runDeployGate: only a push run releases a deployment', () => {
  // A skipped required check counts as passing on GitHub, and Vercel's reading
  // of one is undocumented, so a dispatch on a main SHA must fail, not skip.
  it.each(['workflow_dispatch', 'pull_request', 'schedule'])(
    'fails a %s run at once, with no API call',
    async (event) => {
      expect(await runToEnd(baseEnv({ GITHUB_EVENT_NAME: event }))).toBe(1);
      expect(lastLine()).toBe(
        `deploy-gate: fail: this is a ${event} run; only a push run's Deploy Gate can release a deployment (push again, or use Force Promote)`,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('says so before it reads the verdict', async () => {
    const code = await runToEnd(
      baseEnv({
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        APP_RESULT: 'failure',
      }),
    );
    expect(code).toBe(1);
    expect(lastLine()).toContain('this is a workflow_dispatch run');
    expect(lastLine()).not.toContain('app job');
  });

  it('goes on to the verdict and the API for a push run', async () => {
    routeOwnRunAndList(reply(page([])));
    expect(await runToEnd(baseEnv({ GITHUB_EVENT_NAME: 'push' }))).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH]);
  });
});

describe('runDeployGate: verdict', () => {
  it('fails on a failing verdict, prints it and never calls GitHub', async () => {
    const code = await runToEnd(
      baseEnv({ APP_RESULT: 'failure', E2E_RESULT: 'skipped' }),
    );
    expect(code).toBe(1);
    expect(lastLine()).toBe('deploy-gate: fail: app job failure');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes with no predecessors, after reading the run and the list', async () => {
    routeOwnRunAndList(reply(page([ciRun(49), ciRun(48)])));
    expect(await runToEnd(baseEnv())).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH]);
    const headers = {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
    };
    for (const call of fetchMock.mock.calls) {
      expect(call[1]).toEqual(
        expect.objectContaining({ method: 'GET', headers }),
      );
      expect(call[1].signal).toBeInstanceOf(AbortSignal);
    }
    expect(lastLine()).toBe('deploy-gate: pass (app success, e2e success)');
  });

  it('passes with E2E skipped when its filter did not match', async () => {
    routeOwnRunAndList(reply(page([])));
    const code = await runToEnd(
      baseEnv({ E2E_RESULT: 'skipped', E2E_FILTER: 'false' }),
    );
    expect(code).toBe(0);
    expect(lastLine()).toBe('deploy-gate: pass (app success, e2e skipped)');
  });

  it('prints no line with the token in it', async () => {
    route(RUN_PATH, reply({}, 500));
    const run = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await run).toBe(1);
    expect(logLines().length).toBeGreaterThan(0);
    expect(logLines().join('\n')).not.toContain(TOKEN);
  });
});

describe('runDeployGate: waiting for earlier pushes', () => {
  it('goes on once a predecessor completes on the third poll, after 60 s', async () => {
    const running = ciRun(49, { status: 'in_progress' });
    routeOwnRunAndList(
      reply(page([running])),
      reply(page([running])),
      reply(page([ciRun(49)])),
    );
    let settled = false;
    const result = runDeployGate(baseEnv()).then((code) => {
      settled = true;
      return code;
    });
    await vi.advanceTimersByTimeAsync(2 * POLL_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(0);
    expect(calledPaths().filter((p) => p === LIST_PATH)).toHaveLength(3);
    const waiting = logLines().filter((line) => line.includes('waiting for'));
    expect(waiting).toEqual([
      `deploy-gate: waiting for CI run #49 (${sha(49).slice(0, 7)}) of an earlier push`,
    ]);
    expect(lastLine()).toBe('deploy-gate: pass (app success, e2e success)');
  });

  it('names each predecessor it waits on once, oldest first', async () => {
    const a = ciRun(48, { status: 'queued' });
    const b = ciRun(49, { status: 'in_progress' });
    routeOwnRunAndList(
      reply(page([b, a])),
      reply(page([b, ciRun(48)])),
      reply(page([ciRun(49), ciRun(48)])),
    );
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(await result).toBe(0);
    const waiting = logLines().filter((line) => line.includes('waiting for'));
    expect(waiting).toEqual([
      `deploy-gate: waiting for CI run #48 (${sha(48).slice(0, 7)}) of an earlier push`,
      `deploy-gate: waiting for CI run #49 (${sha(49).slice(0, 7)}) of an earlier push`,
    ]);
  });

  it('fails at 40 min when a predecessor never completes, naming it', async () => {
    routeOwnRunAndList(reply(page([ciRun(49, { status: 'in_progress' })])));
    let settled = false;
    const result = runDeployGate(baseEnv()).then((code) => {
      settled = true;
      return code;
    });
    await vi.advanceTimersByTimeAsync(WAIT_CAP_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(1);
    expect(lastLine()).toBe(
      `deploy-gate: fail: CI run #49 (${sha(49).slice(0, 7)}) of an earlier push still running after 40 min`,
    );
    expect(calledPaths().filter((p) => p === LIST_PATH)).toHaveLength(
      WAIT_CAP_MS / POLL_MS + 1,
    );
    expect(
      logLines().filter((line) => line.includes('waiting for')),
    ).toHaveLength(1);
  });

  it('fetches page 2 when total_count is larger than the first page, and finds a pending run there', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ciRun(i + 100));
    // 100 runs with numbers above this run's, which never hold it, then 1 below.
    route(RUN_PATH, reply(ownRunBody()));
    route(LIST_PATH, reply(page(full, 101)));
    route(
      `${LIST_PATH}&page=2`,
      reply(page([ciRun(3, { status: 'in_progress' })], 101)),
      reply(page([ciRun(3)], 101)),
    );
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toBe(0);
    expect(calledPaths()).toEqual([
      RUN_PATH,
      LIST_PATH,
      `${LIST_PATH}&page=2`,
      LIST_PATH,
      `${LIST_PATH}&page=2`,
    ]);
    expect(
      logLines().some((line) => line.includes('waiting for CI run #3 ')),
    ).toBe(true);
  });

  it('stops paging at an empty page even when total_count says more', async () => {
    routeOwnRunAndList(reply(page([ciRun(49)], 500)));
    route(`${LIST_PATH}&page=2`, reply(page([], 500)));
    expect(await runToEnd(baseEnv())).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH, `${LIST_PATH}&page=2`]);
  });

  it('looks back 24 h from the run creation, dropping the milliseconds', async () => {
    route(
      RUN_PATH,
      reply({ ...ownRunBody(), created_at: '2026-12-04T18:00:00.789Z' }),
    );
    route(LIST_PATH, reply(page([])));
    expect(await runToEnd(baseEnv())).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH]);
  });
});

describe('runDeployGate: GitHub API failures', () => {
  it('fails naming the method, path and status after three tries at 500', async () => {
    route(RUN_PATH, reply({}, 500));
    let settled = false;
    const result = runDeployGate(baseEnv()).then((code) => {
      settled = true;
      return code;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(1);
    expect(calledPaths()).toEqual([RUN_PATH, RUN_PATH, RUN_PATH]);
    expect(lastLine()).toMatch(/^deploy-gate: fail: GET \S+ answered HTTP 500/);
    expect(lastLine()).toContain(`GET ${RUN_PATH}`);
  });

  it('goes on after a 500 followed by a 200', async () => {
    route(RUN_PATH, reply({}, 500), reply(ownRunBody()));
    route(LIST_PATH, reply(page([])));
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, RUN_PATH, LIST_PATH]);
  });

  it.each([
    ['429', reply({}, 429)],
    ['502', reply({}, 502)],
    ['a network error', crash('fetch failed')],
  ])('retries %s three times, then fails', async (_label, failure) => {
    route(RUN_PATH, failure);
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe(1);
    expect(calledPaths()).toHaveLength(3);
    expect(lastLine()).toContain(`GET ${RUN_PATH}`);
  });

  it.each([
    ['the request', timesOut()],
    ['reading the body', timesOutReadingBody()],
    ['the request, as an AbortError', timesOut('AbortError')],
    ['reading the body, as an AbortError', timesOutReadingBody('AbortError')],
  ])(
    'retries three times when the 30 s timeout fires during %s, and names it',
    async (_label, failure) => {
      route(RUN_PATH, failure);
      const result = runDeployGate(baseEnv());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toBe(1);
      expect(calledPaths()).toEqual([RUN_PATH, RUN_PATH, RUN_PATH]);
      expect(lastLine()).toBe(
        `deploy-gate: fail: GET ${RUN_PATH} timed out after 30 s, 3 tries`,
      );
    },
  );

  it('goes on when a timeout is followed by an answer', async () => {
    route(RUN_PATH, timesOutReadingBody(), reply(ownRunBody()));
    route(LIST_PATH, reply(page([])));
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, RUN_PATH, LIST_PATH]);
  });

  it('names a network error by its message', async () => {
    route(LIST_PATH, crash('socket hang up'));
    route(RUN_PATH, reply(ownRunBody()));
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe(1);
    expect(lastLine()).toContain(`GET ${LIST_PATH} failed: socket hang up`);
  });

  it("adds the cause of Node's `fetch failed`, which carries the real reason", async () => {
    route(
      RUN_PATH,
      crash('fetch failed', 'getaddrinfo ENOTFOUND api.github.test'),
    );
    const result = runDeployGate(baseEnv());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe(1);
    expect(lastLine()).toContain(
      `GET ${RUN_PATH} failed: fetch failed (getaddrinfo ENOTFOUND api.github.test)`,
    );
  });

  it('fails closed on an error it did not expect, naming it', async () => {
    routeOwnRunAndList(reply(page([])));
    // The pass line is the first thing this run prints.
    logSpy.mockImplementationOnce(() => {
      throw new Error('stdout closed');
    });
    expect(await runToEnd(baseEnv())).toBe(1);
    expect(lastLine()).toBe(
      'deploy-gate: fail: unexpected error: stdout closed',
    );
  });

  it.each([401, 403, 404, 422])(
    'fails at once on HTTP %i, with no second try',
    async (status) => {
      route(RUN_PATH, reply({ message: 'no' }, status));
      expect(await runToEnd(baseEnv())).toBe(1);
      expect(calledPaths()).toEqual([RUN_PATH]);
      expect(lastLine()).toContain(`GET ${RUN_PATH} answered HTTP ${status}`);
    },
  );

  it.each([
    ['no workflow_runs array', { total_count: 0 }],
    [
      'workflow_runs that is not an array',
      { total_count: 1, workflow_runs: {} },
    ],
    ['no total_count', { workflow_runs: [] }],
    ['a null body', null],
    ['a run entry with no status', page([{ id: 1, run_number: 2 }])],
  ])('fails on a list answer with %s', async (_label, body) => {
    routeOwnRunAndList(reply(body));
    expect(await runToEnd(baseEnv())).toBe(1);
    expect(lastLine()).toBe(
      `deploy-gate: fail: unexpected GitHub API answer for ${LIST_PATH}`,
    );
  });

  it('fails on a list answer that is not JSON', async () => {
    routeOwnRunAndList(notJson());
    expect(await runToEnd(baseEnv())).toBe(1);
    expect(lastLine()).toBe(
      `deploy-gate: fail: unexpected GitHub API answer for ${LIST_PATH}`,
    );
  });

  it.each([
    ['no workflow_id', { run_number: 5, created_at: OWN_CREATED }],
    ['a string run_number', { ...ownRunBody(), run_number: '5' }],
    ['an unparsable created_at', { ...ownRunBody(), created_at: 'soon' }],
    ['no created_at', { workflow_id: 1, run_number: 5 }],
  ])('fails on a run answer with %s', async (_label, body) => {
    route(RUN_PATH, reply(body));
    expect(await runToEnd(baseEnv())).toBe(1);
    expect(lastLine()).toBe(
      `deploy-gate: fail: unexpected GitHub API answer for ${RUN_PATH}`,
    );
    expect(calledPaths()).toEqual([RUN_PATH]);
  });
});

describe('runDeployGate: a re-run', () => {
  const rerunEnv = () => baseEnv({ GITHUB_RUN_ATTEMPT: '2' });
  /** One page of a run's jobs, in the answer's shape. */
  const jobsBody = (jobs, total = jobs.length) => ({
    total_count: total,
    jobs,
  });
  const job = (name, conclusion, attempt = 1) => ({
    name,
    conclusion,
    run_attempt: attempt,
  });
  const gateJobs = (conclusion) =>
    jobsBody([
      job('App Quality Gate', 'success'),
      job('Deploy Gate', conclusion),
    ]);
  const laterPassedLine = (n) =>
    `deploy-gate: fail: a later push (CI run #${n}, ${sha(n).slice(0, 7)}) already passed its Deploy Gate, so this older build must not go live over it; push a change Vercel builds, or use Force Promote`;

  it('fails when a later push already passed its Deploy Gate, naming it', async () => {
    routeOwnRunAndList(reply(page([ciRun(51), ciRun(49)])));
    route(jobsPath(9051), reply(gateJobs('success')));
    expect(await runToEnd(rerunEnv())).toBe(1);
    expect(lastLine()).toBe(laterPassedLine(51));
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH, jobsPath(9051)]);
  });

  // filter=latest would show only attempt 2 here, and the gate that let run 51
  // go live on attempt 1 would drop out.
  it.each([
    ['still running', null],
    ['failed', 'failure'],
  ])(
    'fails when a later push passed on attempt 1 and its re-run is %s',
    async (_label, latest) => {
      routeOwnRunAndList(reply(page([ciRun(51)])));
      route(
        jobsPath(9051),
        reply(
          jobsBody([
            job('App Quality Gate', 'success', 1),
            job('Deploy Gate', 'success', 1),
            job('App Quality Gate', 'success', 2),
            job('Deploy Gate', latest, 2),
          ]),
        ),
      );
      expect(await runToEnd(rerunEnv())).toBe(1);
      expect(lastLine()).toBe(laterPassedLine(51));
    },
  );

  it('fails when a later push passed on its second attempt only', async () => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(
      jobsPath(9051),
      reply(
        jobsBody([
          job('Deploy Gate', 'failure', 1),
          job('Deploy Gate', 'success', 2),
        ]),
      ),
    );
    expect(await runToEnd(rerunEnv())).toBe(1);
    expect(lastLine()).toBe(laterPassedLine(51));
  });

  it('passes when no attempt of the later push passed its Deploy Gate', async () => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(
      jobsPath(9051),
      reply(
        jobsBody([
          job('Deploy Gate', 'failure', 1),
          job('Deploy Gate', null, 2),
        ]),
      ),
    );
    expect(await runToEnd(rerunEnv())).toBe(0);
  });

  it('reads every page of the jobs list, so a Deploy Gate on page 2 counts', async () => {
    const filler = Array.from({ length: 100 }, (_, i) =>
      job(`filler ${i}`, 'success'),
    );
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(jobsPath(9051), reply(jobsBody(filler, 101)));
    route(
      `${jobsPath(9051)}&page=2`,
      reply(jobsBody([job('Deploy Gate', 'success')], 101)),
    );
    expect(await runToEnd(rerunEnv())).toBe(1);
    expect(lastLine()).toBe(laterPassedLine(51));
    expect(calledPaths()).toEqual([
      RUN_PATH,
      LIST_PATH,
      jobsPath(9051),
      `${jobsPath(9051)}&page=2`,
    ]);
  });

  it('fails closed when the jobs list ends short of its total_count', async () => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(
      jobsPath(9051),
      reply(jobsBody([job('App Quality Gate', 'success')], 3)),
    );
    route(`${jobsPath(9051)}&page=2`, reply(jobsBody([], 3)));
    expect(await runToEnd(rerunEnv())).toBe(1);
    expect(lastLine()).toBe(
      `deploy-gate: fail: unexpected GitHub API answer for ${jobsPath(9051)}&page=2`,
    );
  });

  it.each([
    ['its Deploy Gate failed', reply(gateJobs('failure'))],
    ['its Deploy Gate has no conclusion', reply(gateJobs(null))],
    [
      'it has no Deploy Gate job yet',
      reply(jobsBody([job('Detect Changes', 'success')])),
    ],
  ])('passes when the later run is not a pass: %s', async (_label, answer) => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(jobsPath(9051), answer);
    expect(await runToEnd(rerunEnv())).toBe(0);
    expect(lastLine()).toBe('deploy-gate: pass (app success, e2e success)');
  });

  it('names the earliest later push that passed, asking about each later push run', async () => {
    routeOwnRunAndList(
      reply(page([ciRun(53), ciRun(52), ciRun(51), ciRun(49)])),
    );
    route(jobsPath(9051), reply(gateJobs('failure')));
    route(jobsPath(9052), reply(gateJobs('success')));
    route(jobsPath(9053), reply(gateJobs('success')));
    expect(await runToEnd(rerunEnv())).toBe(1);
    expect(lastLine()).toContain(`CI run #52, ${sha(52).slice(0, 7)}`);
    expect(calledPaths().slice(2)).toEqual([
      jobsPath(9051),
      jobsPath(9052),
      jobsPath(9053),
    ]);
  });

  it('asks only about later push runs', async () => {
    routeOwnRunAndList(
      reply(
        page([
          ciRun(53, { event: 'workflow_dispatch' }),
          ciRun(52, { event: 'pull_request' }),
          ciRun(49),
        ]),
      ),
    );
    expect(await runToEnd(rerunEnv())).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH]);
  });

  it('checks after the wait, not before it', async () => {
    const running = ciRun(49, { status: 'in_progress' });
    routeOwnRunAndList(
      reply(page([running, ciRun(51)])),
      reply(page([ciRun(49), ciRun(51)])),
    );
    route(jobsPath(9051), reply(gateJobs('success')));
    const result = runDeployGate(rerunEnv());
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toBe(1);
    expect(calledPaths()).toEqual([
      RUN_PATH,
      LIST_PATH,
      LIST_PATH,
      jobsPath(9051),
    ]);
  });

  it('treats any attempt above 1 as a re-run', async () => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(jobsPath(9051), reply(gateJobs('success')));
    expect(await runToEnd(baseEnv({ GITHUB_RUN_ATTEMPT: '3' }))).toBe(1);
  });

  it('makes no /jobs call on a first attempt, even with a later run in the list', async () => {
    routeOwnRunAndList(reply(page([ciRun(51), ciRun(49)])));
    expect(await runToEnd(baseEnv({ GITHUB_RUN_ATTEMPT: '1' }))).toBe(0);
    expect(calledPaths()).toEqual([RUN_PATH, LIST_PATH]);
  });

  it('fails naming the path when the jobs call answers 500 three times', async () => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(jobsPath(9051), reply({}, 500));
    const result = runDeployGate(rerunEnv());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe(1);
    expect(lastLine()).toContain(`GET ${jobsPath(9051)} answered HTTP 500`);
  });

  it.each([
    ['no jobs array', { total_count: 0 }],
    ['a jobs value that is not an array', { total_count: 1, jobs: {} }],
    ['no total_count', { jobs: [] }],
    ['a null body', null],
    [
      'a job with no name',
      { total_count: 1, jobs: [{ conclusion: 'success' }] },
    ],
    [
      'a job whose conclusion is a number',
      { total_count: 1, jobs: [{ name: 'Deploy Gate', conclusion: 1 }] },
    ],
  ])('fails on a jobs answer with %s', async (_label, body) => {
    routeOwnRunAndList(reply(page([ciRun(51)])));
    route(jobsPath(9051), reply(body));
    expect(await runToEnd(rerunEnv())).toBe(1);
    expect(lastLine()).toBe(
      `deploy-gate: fail: unexpected GitHub API answer for ${jobsPath(9051)}`,
    );
  });
});
