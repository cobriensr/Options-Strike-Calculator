// @vitest-environment node

/**
 * Tests for the gate's time-limit reporter (gate-time-limits-reporter.mjs) and
 * for the line each Vitest config reads it in by. The test cases, suites and
 * modules are made up, shaped as Vitest 4's TestCase, TestSuite and
 * TestModule; the real objects are checked by one real run in
 * gate-time-limits-reporter.spawn.test.mjs. The fixture messages are the
 * repo's own throwers' shapes, written out here so that this file starts no
 * child process. Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 6.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TimeLimitsReporter from './gate-time-limits-reporter.mjs';

const SEEN_AT = '2026-01-02T03:04:05.000Z';

const TEST_TIMEOUT_MESSAGE =
  'Test timed out in 15000ms.\nIf this is a long-running test, pass a timeout value as the last argument.';

/** An error as Vitest hands one to a reporter. */
const errorOf = (message, extra = {}) => ({
  name: 'Error',
  message,
  ...extra,
});

const suiteOf = (errors) => ({ errors: () => errors });

function moduleOf({
  file = 'scripts/_lib/a.test.mjs',
  project = 'scripts-main',
  moduleId = `/repo/${file}`,
  errors = [],
  suites = [],
} = {}) {
  return {
    moduleId,
    relativeModuleId: file,
    project: { name: project },
    errors: () => errors,
    children: { allSuites: () => suites.values() },
  };
}

function testCaseOf({
  name = 'a suite > waits',
  state = 'failed',
  errors = [],
  module = moduleOf(),
} = {}) {
  return { fullName: name, module, result: () => ({ state, errors }) };
}

describe('the time-limit reporter', () => {
  let dir = '';
  let file = '';
  let reporter;
  let stderr;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'gate-time-limits-'));
    file = path.join(dir, 'limits.jsonl');
    reporter = new TimeLimitsReporter({ file });
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(SEEN_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
    stderr.mockRestore();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** The entries the reporter wrote; none when it wrote no file. */
  const entries = () =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];

  it('writes a test that timed out, with its limit, project, file, name, line and time', () => {
    reporter.onTestCaseResult(
      testCaseOf({ errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
    );

    expect(entries()).toEqual([
      {
        kind: 'test',
        project: 'scripts-main',
        file: 'scripts/_lib/a.test.mjs',
        test: 'a suite > waits',
        ms: 15000,
        message: 'Test timed out in 15000ms.',
        at: SEEN_AT,
      },
    ]);
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each([
    ['module', (error) => moduleOf({ errors: [error] })],
    ['suite', (error) => moduleOf({ suites: [suiteOf([error])] })],
  ])('writes a %s hook that timed out, with no test name', (_where, make) => {
    reporter.onTestModuleEnd(
      make(errorOf('Hook timed out in 60000ms.\nIf this is long-running...')),
    );

    expect(entries()).toEqual([
      expect.objectContaining({
        kind: 'hook',
        ms: 60000,
        file: 'scripts/_lib/a.test.mjs',
        project: 'scripts-main',
        test: null,
      }),
    ]);
  });

  it('writes an RPC timeout the run left unhandled, with no limit, test or module', () => {
    reporter.onTestRunEnd(
      [],
      [errorOf('[birpc] timeout on calling "onTaskUpdate"')],
      'failed',
    );

    expect(entries()).toEqual([
      {
        kind: 'rpc',
        project: null,
        file: null,
        test: null,
        ms: null,
        message: '[birpc] timeout on calling "onTaskUpdate"',
        at: SEEN_AT,
      },
    ]);
  });

  it('gives an RPC timeout that fails a test no test name', () => {
    reporter.onTestCaseResult(
      testCaseOf({
        errors: [errorOf('[birpc] timeout on calling "fetch"')],
      }),
    );

    expect(entries()).toEqual([
      expect.objectContaining({ kind: 'rpc', test: null }),
    ]);
  });

  /** The inner start limit of Vitest's pool runner, the cause of a failure. */
  const NO_ANSWER =
    '[vitest-pool-runner]: Timeout waiting for worker to respond';
  const START_FAILED =
    '[vitest-pool]: Failed to start forks worker for test files /repo/a.test.ts.';

  it.each([
    [
      'a runner that never started',
      errorOf('[vitest-pool]: Timeout starting forks runner.'),
    ],
    [
      'a worker that never answered its start',
      errorOf(START_FAILED, { cause: errorOf(NO_ANSWER) }),
    ],
  ])("writes Vitest's worker start limit as rpc: %s", (_what, error) => {
    reporter.onTestRunEnd([], [error], 'failed');

    expect(entries()).toEqual([
      {
        kind: 'rpc',
        project: null,
        file: null,
        test: null,
        ms: null,
        message: error.message,
        at: SEEN_AT,
      },
    ]);
  });

  it.each([
    [
      'a start that failed for another reason',
      errorOf(START_FAILED, { cause: errorOf('spawn ENOMEM') }),
    ],
    ['a start that failed with no cause', errorOf(START_FAILED)],
    [
      'a cause that only quotes the limit',
      errorOf(START_FAILED, { cause: errorOf(`x: ${NO_ANSWER}`) }),
    ],
    [
      'the limit under another message',
      errorOf('[vitest-pool]: Worker forks emitted error.', {
        cause: errorOf(NO_ANSWER),
      }),
    ],
    [
      'a start failure only quoted',
      errorOf(`x: ${START_FAILED}`, { cause: errorOf(NO_ANSWER) }),
    ],
    [
      'a runner timeout only quoted',
      errorOf('x: [vitest-pool]: Timeout starting forks runner.'),
    ],
    [
      'a worker that was slow to stop',
      errorOf('[vitest-pool]: Timeout terminating forks worker.'),
    ],
    ['a cause that is a string', errorOf(START_FAILED, { cause: NO_ANSWER })],
    ['a cause that is a number', errorOf(START_FAILED, { cause: 7 })],
    ['a cause that is null', errorOf(START_FAILED, { cause: null })],
  ])('writes nothing, and warns of nothing, for %s', (_what, error) => {
    reporter.onTestRunEnd([], [error], 'failed');

    expect(existsSync(file)).toBe(false);
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each([
    ['child process timed out after 60 s: node chain.cjs', 60_000],
    ['git status --porcelain: timed out after 300 s', 300_000],
    ['git init -q timed out after 500 ms in /tmp/scratch', 500],
    ['gave up after 60 s waiting for the waiting line', 60_000],
    ['gave up after 10 s waiting for the holder line', 10_000],
    [
      'gave up after 10 s waiting for clean-up: 2 waiter(s) still waiting',
      10_000,
    ],
    [
      'gave up after 60 s waiting for the holder child to hold the lock: ',
      60_000,
    ],
    ['gave up after 14.75 s waiting for a handover, on the fake clock', 14_750],
    ['timed out after 0.5 s waiting for the file', 500],
  ])("writes the repo's own limit: %s", (message, ms) => {
    reporter.onTestCaseResult(testCaseOf({ errors: [errorOf(message)] }));

    expect(entries()).toEqual([
      expect.objectContaining({ kind: 'fixture', ms, message }),
    ]);
  });

  it.each([
    'x: Test timed out in 5ms.',
    'x: [birpc] timeout on calling "fetch"',
    'x: child process timed out after 60 s: node chain.cjs',
    'x: git status: timed out after 300 s',
    'git status: timed out after 300 s, so the plan is full',
    'x: git init timed out after 500 ms in /tmp/scratch',
    'x: gave up after 60 s waiting for the waiting line',
    'x: timed out after 60 s waiting for the file',
  ])('writes nothing for a limit a message only quotes: %s', (message) => {
    reporter.onTestCaseResult(testCaseOf({ errors: [errorOf(message)] }));

    expect(existsSync(file)).toBe(false);
  });

  // gate-lock.test.mjs worded three of its waits this way, which no pattern
  // takes.
  it.each([
    'no holder line within 10 s',
    'clean-up gave up after 10 s with 2 waiter(s) still waiting',
    'holder child did not hold the lock within 60 s: ',
  ])('writes nothing for a wording no pattern takes: %s', (message) => {
    reporter.onTestCaseResult(testCaseOf({ errors: [errorOf(message)] }));

    expect(existsSync(file)).toBe(false);
  });

  it('keeps only the first line, cut at 200 characters', () => {
    const long = `gave up after 5 s waiting for ${'x'.repeat(300)}`;

    reporter.onTestCaseResult(
      testCaseOf({ errors: [errorOf(`${long}\r\nsecond line`)] }),
    );

    const [{ message }] = entries();
    expect(message).toBe(long.slice(0, 200));
    expect(message).toHaveLength(200);
  });

  it.each([
    [
      'a timeout a product message quotes, not at the start',
      errorOf('GET https://example.test/x timed out after 30 s'),
    ],
    [
      'an assertion that quotes a limit',
      errorOf('gave up after 60 s waiting for the chain', {
        name: 'AssertionError',
      }),
    ],
    ['an ordinary failure', errorOf('expected 1 to be 2')],
  ])('writes nothing for %s', (_what, error) => {
    reporter.onTestCaseResult(testCaseOf({ errors: [error] }));

    expect(entries()).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it('writes nothing for a passing test', () => {
    // Vitest gives a pass `errors: undefined`. Built by hand: testCaseOf's
    // default would turn that into an empty list.
    reporter.onTestCaseResult({
      fullName: 'a suite > passes',
      module: moduleOf(),
      result: () => ({ state: 'passed', errors: undefined }),
    });
    reporter.onTestModuleEnd(moduleOf());
    reporter.onTestRunEnd([moduleOf()], [], 'passed');

    expect(existsSync(file)).toBe(false);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('has a test entry in the file as soon as the test ends, before the run does', () => {
    reporter.onTestCaseResult(
      testCaseOf({ errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
    );

    expect(entries()).toHaveLength(1);
  });

  it('keeps two tests that hit the same limit apart', () => {
    for (const name of ['one', 'two']) {
      reporter.onTestCaseResult(
        testCaseOf({ name, errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
      );
    }

    expect(entries().map((entry) => entry.test)).toEqual(['one', 'two']);
  });

  it('writes one hook failure once, seen on its skipped tests and on the suite', () => {
    const error = errorOf('Hook timed out in 50ms.');
    const module = moduleOf({ suites: [suiteOf([error])] });
    for (const name of ['one', 'two']) {
      reporter.onTestCaseResult(
        testCaseOf({ name, state: 'skipped', errors: [error], module }),
      );
    }
    reporter.onTestModuleEnd(module);

    expect(entries()).toEqual([
      expect.objectContaining({ kind: 'hook', test: null }),
    ]);
  });

  it('gives an unhandled error the file and project of the module at its path', () => {
    const module = moduleOf({
      file: 'api/__tests__/b.test.ts',
      project: 'main',
      moduleId: 'F:/dev/x/api/__tests__/b.test.ts',
    });

    reporter.onTestRunEnd(
      [moduleOf(), module],
      [
        errorOf('[birpc] timeout on calling "onTaskUpdate"', {
          VITEST_TEST_PATH: 'f:\\dev\\x\\api\\__tests__\\b.test.ts',
        }),
      ],
      'failed',
    );

    expect(entries()).toEqual([
      expect.objectContaining({
        file: 'api/__tests__/b.test.ts',
        project: 'main',
      }),
    ]);
  });

  it('gives an unhandled error of no module of the run no file or project', () => {
    reporter.onTestRunEnd(
      [moduleOf()],
      [
        errorOf('[birpc] timeout on calling "onTaskUpdate"', {
          VITEST_TEST_PATH: '/repo/scripts/_lib/gone.test.mjs',
        }),
      ],
      'failed',
    );

    expect(entries()).toEqual([
      expect.objectContaining({ file: null, project: null }),
    ]);
  });

  it('warns, and fails nothing, when it cannot write', () => {
    const lost = new TimeLimitsReporter({
      file: path.join(dir, 'no-such-folder', 'limits.jsonl'),
    });

    expect(() =>
      lost.onTestCaseResult(
        testCaseOf({ errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
      ),
    ).not.toThrow();

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0][0]).toMatch(
      /^gate-time-limits: could not record time limits: ENOENT/,
    );
  });

  it.each([
    ['an error with no message', testCaseOf({ errors: [{ name: 'Error' }] })],
    ['a message that is no string', testCaseOf({ errors: [errorOf(42)] })],
    ['a thrown string', testCaseOf({ errors: ['Test timed out in 5ms.'] })],
    ['an error that is null', testCaseOf({ errors: [null] })],
    [
      'a module without its fields',
      testCaseOf({ errors: [errorOf(TEST_TIMEOUT_MESSAGE)], module: {} }),
    ],
    ['no module', { fullName: 'x', result: () => ({ errors: [] }) }],
    ['no result', { fullName: 'x', module: moduleOf() }],
  ])('resolves the hook for %s', (_what, testCase) => {
    expect(() => reporter.onTestCaseResult(testCase)).not.toThrow();
    // Never more than one warning, and only of the one kind.
    expect(stderr.mock.calls.length).toBeLessThanOrEqual(1);
    for (const [line] of stderr.mock.calls) {
      expect(line).toMatch(/^gate-time-limits: could not record/);
    }
  });

  it('resolves the module and run hooks for made-up shapes it cannot read', () => {
    expect(() => reporter.onTestModuleEnd({})).not.toThrow();
    expect(() => reporter.onTestRunEnd(undefined, [null])).not.toThrow();
    expect(stderr).toHaveBeenCalled();
  });

  it.each([
    ['no options', () => new TimeLimitsReporter()],
    ['an empty set of options', () => new TimeLimitsReporter({})],
  ])('does nothing with %s', (_what, make) => {
    const silent = make();

    silent.onTestCaseResult(
      testCaseOf({ errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
    );
    silent.onTestModuleEnd(
      moduleOf({ errors: [errorOf('Hook timed out in 5ms.')] }),
    );
    silent.onTestRunEnd([], [errorOf('[birpc] timeout on calling "x"')]);

    expect(stderr).not.toHaveBeenCalled();
  });
});

describe("the Vitest configs' reporter list", () => {
  const NAME = 'REVIEW_GATE_VITEST_REPORTERS';
  const CONFIGS = [
    ['vite.config.ts', () => import('../../vite.config.ts')],
    [
      'vitest.scripts.config.ts',
      () => import('../../vitest.scripts.config.ts'),
    ],
  ];

  /** The config's `test.reporters`, read with the environment as it is now. */
  async function reportersOf(load) {
    vi.resetModules();
    const { default: config } = await load();
    return config.test.reporters;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(CONFIGS)('%s takes it from the variable', async (_name, load) => {
    const list = [
      'agent',
      ['/made-up/reporter.mjs', { file: '/made-up/out.jsonl' }],
    ];
    vi.stubEnv(NAME, JSON.stringify(list));

    expect(await reportersOf(load)).toEqual(list);
  });

  // Empty, so Vitest makes its own pick. Never `undefined`, which stops a run
  // at start-up. gate-time-limits-reporter.spawn.test.mjs runs a config line
  // with the list and with the variable unset, not with `undefined`.
  it.each(CONFIGS)(
    '%s names none when the variable is unset or empty',
    async (_name, load) => {
      vi.stubEnv(NAME, undefined);
      expect(await reportersOf(load)).toEqual([]);

      vi.stubEnv(NAME, '');
      expect(await reportersOf(load)).toEqual([]);
    },
  );
});
