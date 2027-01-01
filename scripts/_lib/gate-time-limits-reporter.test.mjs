// @vitest-environment node

/**
 * Tests for the gate's time-limit reporter (gate-time-limits-reporter.mjs),
 * which also notes every other failure, and for the line each Vitest config
 * reads it in by. The test cases, suites and modules are made up, shaped as
 * Vitest 4's TestCase, TestSuite and TestModule; the real objects are checked
 * by one real run in gate-time-limits-reporter.spawn.test.mjs. The thrower
 * contract builds its samples from the throwers' own source, read as text, so
 * that this file starts no child process. Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 6.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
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

const suiteOf = (errors, fullName = 'a suite') => ({
  fullName,
  errors: () => errors,
});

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

/** The entries a file of JSON lines holds; none when there is no file. */
const linesOf = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];

/** What `check` throws, as a test's error. */
function thrownBy(check) {
  try {
    check();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw, but it returned');
}

/**
 * The repo's root. The throwers below are read as text, by bare repo-relative
 * paths: spawn-test-group.test.mjs follows a quoted './' or '../' path into
 * node:child_process, which would make this a spawn test.
 */
const ROOT = process.cwd();

/**
 * A `node_modules/<package>/<rest>` path, in the install Node loads that
 * package from for a file in `root`: root's node_modules, or the nearest one
 * above that holds it, since a worktree may have no packages of its own.
 * Throws Node's "Cannot find module '<package>/package.json'" when none does.
 * Not deps-sync.mjs's findInstall: that module starts git.
 */
function installedPath(root, relative) {
  const [, name, rest] = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(
    relative,
  );
  const manifest = createRequire(path.join(root, 'package.json')).resolve(
    `${name}/package.json`,
  );
  return path.join(path.dirname(manifest), rest);
}

/** `template` with its `${...}`s filled by `values`, one each, in order. */
function fill(template, ...values) {
  let n = 0;
  const filled = template.replaceAll(/\$\{[^}]*\}/g, () => String(values[n++]));
  if (n !== values.length) {
    throw new Error(`${values.length} values for ${n} holes in: ${template}`);
  }
  return filled;
}

/**
 * `piece` inside the body of the function `name`, up to its closing brace at
 * the start of a line, so another function's words cannot stand in for it.
 */
const inFunction = (name, piece) =>
  new RegExp(
    `\\bfunction ${name}\\((?:(?!\\r?\\n\\})[\\s\\S])*?${piece.source}`,
  );

/** The template the copies of `soon`, and gate-runner's `waitFor`, share. */
const GAVE_UP_ON_WHAT =
  /`(gave up after \$\{[^}]*\} s waiting for \$\{[^}]*\})`/;

/** A row for one of those waits. */
const waitRow = (file, name) => ({
  what: `${name} in ${file}`,
  file,
  pieces: [inFunction(name, GAVE_UP_ON_WHAT)],
  error: ([template]) => errorOf(fill(template, 60, 'the thing')),
  kind: 'fixture',
  ms: 60_000,
});

/** A row for one of gate-lock.test.mjs's waits. */
const lockRow = (name, piece, values, ms) => ({
  what: `${name} in gate-lock.test.mjs`,
  file: 'scripts/_lib/gate-lock.test.mjs',
  pieces: [inFunction(name, piece)],
  error: ([template]) => errorOf(fill(template, ...values)),
  kind: 'fixture',
  ms,
});

const VITEST_CHUNKS = 'node_modules/vitest/dist/chunks';
const RUNNER_DIST = 'node_modules/@vitest/runner/dist';
const VITEST_LIMIT_TEMPLATE = /`(\$\{[^}]*\} timed out in \$\{[^}]*\}ms\.)/;

/**
 * Every thrower of a time-limit message the reporter counts: the repo's own,
 * and Vitest's, from the installed package (its chunk names carry a hash, so
 * such a row names the folder). `pieces` capture the message templates from
 * the source, and `error` builds from them the error the thrower would raise.
 */
const CONTRACT = [
  {
    what: "spawnChild's child that ran past its limit",
    file: 'scripts/_lib/spawn-timeout.fixtures.mjs',
    pieces: [
      /`(timed out after \$\{[^}]*\} s)`/,
      /`(child process \$\{[^}]*\}: )/,
    ],
    error: ([why, head]) => errorOf(fill(head, fill(why, 60))),
    kind: 'fixture',
    ms: 60_000,
  },
  {
    what: 'a git call gitTimeoutError names',
    file: 'scripts/_lib/git-run.mjs',
    pieces: [
      /`(git \$\{[^}]*\}: \$\{[^}]*\})`/,
      /new GitError\(args, `(timed out after \$\{[^}]*\} s)`/,
    ],
    error: ([call, detail]) =>
      errorOf(fill(call, 'status --porcelain', fill(detail, 300))),
    kind: 'fixture',
    ms: 300_000,
  },
  {
    what: "the scratch-git runner's git call",
    file: 'scripts/_lib/scratch-git.fixtures.mjs',
    pieces: [
      /`(git \$\{[^}]*\} timed out after \$\{[^}]*\} ms in \$\{[^}]*\})`/,
    ],
    error: ([template]) =>
      errorOf(fill(template, 'init -q', 500, '/made-up/scratch')),
    kind: 'fixture',
    ms: 500,
  },
  waitRow('scripts/_lib/review-gate.fixtures.mjs', 'soon'),
  waitRow('scripts/_lib/gate-lock.test.mjs', 'soon'),
  waitRow('scripts/_lib/gate-runner.test.mjs', 'soon'),
  waitRow('scripts/_lib/gate-runner.test.mjs', 'waitFor'),
  lockRow(
    'readHolderLine',
    /`(gave up after \$\{[^}]*\} s waiting for the holder line)`/,
    [10],
    10_000,
  ),
  lockRow(
    'drain',
    /`(gave up after \$\{[^}]*\} s waiting for clean-up: \$\{[^}]*\} waiter\(s\) still waiting)`/,
    [10, 2],
    10_000,
  ),
  {
    what: 'inGrace in gate-lock.test.mjs',
    file: 'scripts/_lib/gate-lock.test.mjs',
    pieces: [
      inFunction(
        'inGrace',
        /`(gave up after \$\{[^}]*\} s waiting for \$\{[^}]*\}, )`/,
      ),
      inFunction(
        'inGrace',
        /\+\s*'(with the clock stopped short of the grace)'/,
      ),
    ],
    error: ([head, tail]) => errorOf(fill(head, 10, 'a win') + tail),
    kind: 'fixture',
    ms: 10_000,
  },
  lockRow(
    'handover',
    /`(gave up after \$\{[^}]*\} s waiting for a handover, on the fake clock)`/,
    [14.75],
    14_750,
  ),
  lockRow(
    'spawnHolder',
    /`(gave up after \$\{[^}]*\} s waiting for the holder child to hold the lock: \$\{[^}]*\})`/,
    [60, ''],
    60_000,
  ),
  lockRow(
    'fakeHolderOnceFree',
    /`(gave up after \$\{[^}]*\} s waiting for \$\{[^}]*\} to be free: \$\{[^}]*\})`/,
    [10, 'a-pipe', 'listen EADDRINUSE'],
    10_000,
  ),
  {
    what: 'until in sync-deps.test.mjs',
    file: 'scripts/_lib/sync-deps.test.mjs',
    pieces: [
      inFunction(
        'until',
        /`(timed out after \$\{[^}]*\} s waiting for \$\{[^}]*\})`/,
      ),
    ],
    error: ([template]) => errorOf(fill(template, 60, 'the sync')),
    kind: 'fixture',
    ms: 60_000,
  },
  {
    what: "startSync's child in sync-deps.test.mjs",
    file: 'scripts/_lib/sync-deps.test.mjs',
    pieces: [
      inFunction(
        'startSync',
        /`(gave up after \$\{[^}]*\} s waiting for sync-deps to finish)/,
      ),
    ],
    error: ([template]) => errorOf(fill(template, 300)),
    kind: 'fixture',
    ms: 300_000,
  },
  {
    what: 'expectLockFree in sync-deps.test.mjs',
    file: 'scripts/_lib/sync-deps.test.mjs',
    pieces: [
      inFunction(
        'expectLockFree',
        /`(gave up after 10 s waiting for \$\{[^}]*\} to be free after the run)`/,
      ),
    ],
    error: ([template]) => errorOf(fill(template, 'the gate lock')),
    kind: 'fixture',
    ms: 10_000,
  },
  {
    what: "runProbe's nested Vitest",
    file: 'api/__tests__/no-database-guard.test.ts',
    pieces: [/`(child process timed out after \$\{[^}]*\} s: \$\{[^}]*\})`/],
    error: ([template]) => errorOf(fill(template, 120, 'node vitest.mjs run')),
    kind: 'fixture',
    ms: 120_000,
  },
  {
    what: "Vitest's test limit",
    folder: RUNNER_DIST,
    pieces: [VITEST_LIMIT_TEMPLATE],
    error: ([template]) => errorOf(fill(template, 'Test', 15000)),
    kind: 'test',
    ms: 15_000,
  },
  {
    what: "Vitest's hook limit",
    folder: RUNNER_DIST,
    pieces: [VITEST_LIMIT_TEMPLATE],
    error: ([template]) => errorOf(fill(template, 'Hook', 10000)),
    kind: 'hook',
    ms: 10_000,
  },
  {
    what: "birpc's worker call limit",
    folder: VITEST_CHUNKS,
    pieces: [/`(\[birpc\] timeout on calling "\$\{[^}]*\}")`/],
    error: ([template]) => errorOf(fill(template, 'onTaskUpdate')),
    kind: 'rpc',
    ms: null,
  },
  {
    what: "the pool's runner start limit",
    folder: VITEST_CHUNKS,
    pieces: [/`(\[vitest-pool\]: Timeout starting \$\{[^}]*\} runner\.)`/],
    error: ([template]) => errorOf(fill(template, 'forks')),
    kind: 'rpc',
    ms: null,
  },
  {
    what: "the pool runner's worker start limit",
    folder: VITEST_CHUNKS,
    pieces: [
      /`(\[vitest-pool\]: Failed to start \$\{[^}]*\} worker for test files \$\{[^}]*\}\.)`/,
      /"(\[vitest-pool-runner\]: Timeout waiting for worker to respond)"/,
    ],
    error: ([failed, cause]) =>
      errorOf(fill(failed, 'forks', '/repo/a.test.ts'), {
        cause: errorOf(cause),
      }),
    kind: 'rpc',
    ms: null,
  },
];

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
  const entries = () => linesOf(file);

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
    ['module', (error) => moduleOf({ errors: [error] }), null],
    [
      'suite',
      (error) => moduleOf({ suites: [suiteOf([error], 'outer > inner')] }),
      'outer > inner',
    ],
  ])(
    'writes a %s hook that timed out, with its suite name or null',
    (_where, make, test) => {
      reporter.onTestModuleEnd(
        make(errorOf('Hook timed out in 60000ms.\nIf this is long-running...')),
      );

      expect(entries()).toEqual([
        expect.objectContaining({
          kind: 'hook',
          ms: 60000,
          file: 'scripts/_lib/a.test.mjs',
          project: 'scripts-main',
          test,
        }),
      ]);
    },
  );

  it('keeps two suites of a file whose beforeAll both time out apart', () => {
    const error = errorOf('Hook timed out in 50ms.');

    reporter.onTestModuleEnd(
      moduleOf({
        suites: [suiteOf([error], 'one'), suiteOf([error], 'two')],
      }),
    );

    expect(entries().map((entry) => entry.test)).toEqual(['one', 'two']);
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

  it('writes one hook failure once, under its suite, and nothing for the skipped tests', () => {
    const module = moduleOf({
      suites: [suiteOf([errorOf('Hook timed out in 50ms.')], 'a suite')],
    });
    // Vitest gives a skipped test `errors: undefined`. Built by hand:
    // testCaseOf's default would turn that into an empty list.
    for (const name of ['one', 'two']) {
      reporter.onTestCaseResult({
        fullName: name,
        module,
        result: () => ({ state: 'skipped', errors: undefined }),
      });
    }
    reporter.onTestModuleEnd(module);

    expect(entries()).toEqual([
      expect.objectContaining({ kind: 'hook', test: 'a suite' }),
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

  describe('its failure notes', () => {
    let failuresFile = '';
    let noting;

    beforeEach(() => {
      failuresFile = path.join(dir, 'failures.jsonl');
      noting = new TimeLimitsReporter({ file, failuresFile });
    });

    /** The notes the reporter wrote; none when it wrote no file. */
    const notes = () => linesOf(failuresFile);

    const assertion = (message, extra = {}) =>
      errorOf(message, { name: 'AssertionError', ...extra });

    it('notes an assertion, with where, name, place, test, line, values and time', () => {
      noting.onTestCaseResult(
        testCaseOf({
          errors: [
            assertion('expected 1 to be 2\n+ a diff line', {
              expected: '2',
              actual: '1',
            }),
          ],
        }),
      );

      expect(notes()).toEqual([
        {
          where: 'test',
          name: 'AssertionError',
          project: 'scripts-main',
          file: 'scripts/_lib/a.test.mjs',
          test: 'a suite > waits',
          message: 'expected 1 to be 2',
          expected: '2',
          actual: '1',
          at: SEEN_AT,
        },
      ]);
      expect(existsSync(file)).toBe(false);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('notes a time-out in wording no pattern takes, under its name', () => {
      noting.onTestCaseResult(
        testCaseOf({ errors: [errorOf('connect ETIMEDOUT 10.0.0.1:443')] }),
      );

      expect(notes()).toEqual([
        expect.objectContaining({
          where: 'test',
          name: 'Error',
          message: 'connect ETIMEDOUT 10.0.0.1:443',
          expected: null,
          actual: null,
        }),
      ]);
      expect(existsSync(file)).toBe(false);
    });

    it('writes a limit, and no note, for a time-out it knows', () => {
      noting.onTestCaseResult(
        testCaseOf({ errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
      );

      expect(entries()).toHaveLength(1);
      expect(existsSync(failuresFile)).toBe(false);
    });

    it('notes an assertion that quotes a limit, and writes no limit', () => {
      noting.onTestCaseResult(
        testCaseOf({
          errors: [assertion('timed out after 60 s waiting for the file')],
        }),
      );

      expect(notes()).toHaveLength(1);
      expect(existsSync(file)).toBe(false);
    });

    it('notes a module that failed to load as a suite error, with no test', () => {
      noting.onTestModuleEnd(
        moduleOf({ errors: [errorOf('Cannot find module "./gone.mjs"')] }),
      );

      expect(notes()).toEqual([
        expect.objectContaining({
          where: 'suite',
          test: null,
          file: 'scripts/_lib/a.test.mjs',
          project: 'scripts-main',
        }),
      ]);
    });

    it("notes a suite's own error under the suite's full name", () => {
      noting.onTestModuleEnd(
        moduleOf({ suites: [suiteOf([errorOf('boom')], 'outer > inner')] }),
      );

      expect(notes()).toEqual([
        expect.objectContaining({ where: 'suite', test: 'outer > inner' }),
      ]);
    });

    it('notes an unhandled error with the file and project of the module at its path', () => {
      const module = moduleOf({
        file: 'api/__tests__/b.test.ts',
        project: 'main',
        moduleId: 'F:/dev/x/api/__tests__/b.test.ts',
      });

      noting.onTestRunEnd(
        [moduleOf(), module],
        [
          errorOf('x is not a function', {
            name: 'TypeError',
            VITEST_TEST_PATH: 'f:\\dev\\x\\api\\__tests__\\b.test.ts',
          }),
        ],
        'failed',
      );

      expect(notes()).toEqual([
        expect.objectContaining({
          where: 'error',
          name: 'TypeError',
          file: 'api/__tests__/b.test.ts',
          project: 'main',
          test: null,
        }),
      ]);
    });

    it('writes no notes, and no failures file, for a passing run', () => {
      noting.onTestCaseResult({
        fullName: 'a suite > passes',
        module: moduleOf(),
        result: () => ({ state: 'passed', errors: undefined }),
      });
      noting.onTestModuleEnd(moduleOf());
      noting.onTestRunEnd([moduleOf()], [], 'passed');

      expect(existsSync(failuresFile)).toBe(false);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('keeps one failure to one note, and gives two tests with one message two', () => {
      for (const name of ['one', 'one', 'two']) {
        noting.onTestCaseResult(
          testCaseOf({ name, errors: [assertion('expected 1 to be 2')] }),
        );
      }

      expect(notes().map((note) => note.test)).toEqual(['one', 'two']);
    });

    it('keeps one test and message in two files apart', () => {
      for (const named of ['a.test.mjs', 'b.test.mjs']) {
        noting.onTestCaseResult(
          testCaseOf({
            errors: [assertion('expected 1 to be 2')],
            module: moduleOf({ file: named }),
          }),
        );
      }

      expect(notes().map((note) => note.file)).toEqual([
        'a.test.mjs',
        'b.test.mjs',
      ]);
    });

    it("keeps a module's error and an unhandled error of one file apart", () => {
      const module = moduleOf({ errors: [errorOf('boom')] });

      noting.onTestModuleEnd(module);
      noting.onTestRunEnd(
        [module],
        [errorOf('boom', { VITEST_TEST_PATH: module.moduleId })],
        'failed',
      );

      expect(notes().map((note) => note.where)).toEqual(['suite', 'error']);
    });

    it('keeps a custom assertion message, and the values it carries', () => {
      const error = thrownBy(() => expect(null, 'child said: x').toBe(0));

      noting.onTestCaseResult(testCaseOf({ errors: [error] }));

      expect(notes()).toEqual([
        expect.objectContaining({
          name: 'AssertionError',
          message: expect.stringMatching(/^child said: x/),
          expected: '0',
          actual: 'null',
        }),
      ]);
    });

    it.each([
      ['a TypeError', errorOf('x', { name: 'TypeError' }), null, null],
      ['an assertion without them', assertion('boom'), null, null],
      [
        'values of several lines',
        assertion('m', { expected: 'Object {\n  "a": 1,\n}', actual: '{}' }),
        'Object {',
        '{}',
      ],
      [
        'a value of 500 characters',
        assertion('m', { expected: 'x', actual: 'y'.repeat(500) }),
        'x',
        'y'.repeat(80),
      ],
      [
        'values that are no strings',
        assertion('m', { expected: 3, actual: null }),
        '3',
        'null',
      ],
    ])('keeps the values of %s', (_what, error, expected, actual) => {
      noting.onTestCaseResult(testCaseOf({ errors: [error] }));

      expect(notes()).toEqual([expect.objectContaining({ expected, actual })]);
    });

    it('notes a name that is no string as null', () => {
      noting.onTestCaseResult(
        testCaseOf({ errors: [errorOf('m', { name: 7 })] }),
      );

      expect(notes()).toEqual([expect.objectContaining({ name: null })]);
    });

    // What an Error inside an error becomes on its way from a worker: its
    // prototype's toString arrives as a string, so String() throws on it.
    const NO_TEXT = Object.freeze({ toString: 'Function<toString>' });
    const LATER_LIMIT = errorOf('Test timed out in 5ms.');

    it.each(['expected', 'actual'])(
      'notes an %s value that has no text as null, and goes on to a later limit',
      (field) => {
        const values = { expected: '1', actual: '2', [field]: NO_TEXT };

        noting.onTestCaseResult(
          testCaseOf({ errors: [assertion('m', values), LATER_LIMIT] }),
        );

        expect(notes()).toEqual([
          expect.objectContaining({ ...values, [field]: null }),
        ]);
        expect(entries()).toEqual([expect.objectContaining({ kind: 'test' })]);
        expect(stderr).not.toHaveBeenCalled();
      },
    );

    it('notes a message that has no text as empty, and goes on to a later limit', () => {
      noting.onTestCaseResult(
        testCaseOf({ errors: [errorOf(NO_TEXT), LATER_LIMIT] }),
      );

      expect(notes()).toEqual([expect.objectContaining({ message: '' })]);
      expect(entries()).toEqual([expect.objectContaining({ kind: 'test' })]);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('reads a cause whose message has no text as no limit, and goes on', () => {
      const failed =
        '[vitest-pool]: Failed to start forks worker for test files /repo/a.';
      const error = errorOf(failed, { cause: errorOf(NO_TEXT) });

      noting.onTestCaseResult(testCaseOf({ errors: [error, LATER_LIMIT] }));

      expect(notes()).toEqual([expect.objectContaining({ message: failed })]);
      expect(entries()).toEqual([expect.objectContaining({ kind: 'test' })]);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('files an error whose test path has no text under no module, and goes on', () => {
      noting.onTestRunEnd(
        [moduleOf()],
        [
          errorOf('boom', { VITEST_TEST_PATH: NO_TEXT }),
          errorOf('[birpc] timeout on calling "x"'),
        ],
        'failed',
      );

      expect(notes()).toEqual([
        expect.objectContaining({ file: null, project: null }),
      ]);
      expect(entries()).toEqual([expect.objectContaining({ kind: 'rpc' })]);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('warns, and throws nothing, when what a hook throws has no text', () => {
      const testCase = {
        fullName: 'x',
        module: moduleOf(),
        result: () => {
          throw Object.assign(new Error('boom'), { message: NO_TEXT });
        },
      };

      expect(() => noting.onTestCaseResult(testCase)).not.toThrow();

      expect(stderr.mock.calls.map(([line]) => line)).toEqual([
        'gate-time-limits: could not record time limits or failures: an error with no text\n',
      ]);
    });

    it('cuts a message at 200 characters', () => {
      noting.onTestCaseResult(
        testCaseOf({ errors: [errorOf('x'.repeat(300))] }),
      );

      expect(notes()).toEqual([
        expect.objectContaining({ message: 'x'.repeat(200) }),
      ]);
    });

    it('writes 200 notes at most, and still writes a time limit after them', () => {
      for (let n = 0; n < 201; n++) {
        noting.onTestCaseResult(
          testCaseOf({
            name: `test ${n}`,
            errors: [assertion('expected 1 to be 2')],
          }),
        );
      }
      noting.onTestCaseResult(
        testCaseOf({ name: 'last', errors: [errorOf(TEST_TIMEOUT_MESSAGE)] }),
      );

      expect(notes()).toHaveLength(200);
      expect(notes().at(-1).test).toBe('test 199');
      expect(entries()).toEqual([expect.objectContaining({ test: 'last' })]);
    });

    it('counts a failure toward that bound once, however often it is seen', () => {
      for (let n = 0; n < 250; n++) {
        noting.onTestCaseResult(testCaseOf({ errors: [assertion('same')] }));
      }
      noting.onTestCaseResult(testCaseOf({ errors: [assertion('another')] }));

      expect(notes().map((note) => note.message)).toEqual(['same', 'another']);
    });

    it('writes no notes without a failuresFile, while a file alone takes the limits', () => {
      reporter.onTestCaseResult(
        testCaseOf({
          errors: [errorOf('boom'), errorOf(TEST_TIMEOUT_MESSAGE)],
        }),
      );

      expect(existsSync(failuresFile)).toBe(false);
      expect(entries()).toHaveLength(1);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('writes notes, and no limits, with a failuresFile alone', () => {
      const only = new TimeLimitsReporter({ failuresFile });

      only.onTestCaseResult(
        testCaseOf({
          errors: [errorOf('boom'), errorOf(TEST_TIMEOUT_MESSAGE)],
        }),
      );

      expect(notes().map((note) => note.message)).toEqual(['boom']);
      expect(existsSync(file)).toBe(false);
      expect(stderr).not.toHaveBeenCalled();
    });

    it('warns when a note cannot be written, and still writes a later limit', () => {
      const lost = new TimeLimitsReporter({
        file,
        failuresFile: path.join(dir, 'no-such-folder', 'failures.jsonl'),
      });

      expect(() =>
        lost.onTestModuleEnd(
          moduleOf({
            errors: [errorOf('boom'), errorOf('Hook timed out in 5ms.')],
          }),
        ),
      ).not.toThrow();

      expect(stderr).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls[0][0]).toMatch(
        /^gate-time-limits: could not record failures: ENOENT/,
      );
      expect(entries()).toEqual([expect.objectContaining({ kind: 'hook' })]);
    });

    it('warns when a limit cannot be written, and still notes a later failure', () => {
      const lost = new TimeLimitsReporter({
        file: path.join(dir, 'no-such-folder', 'limits.jsonl'),
        failuresFile,
      });

      lost.onTestModuleEnd(
        moduleOf({
          errors: [errorOf('Hook timed out in 5ms.'), errorOf('boom')],
        }),
      );

      expect(stderr).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls[0][0]).toMatch(
        /^gate-time-limits: could not record time limits: ENOENT/,
      );
      expect(notes().map((note) => note.message)).toEqual(['boom']);
    });
  });

  describe('the thrower contract', () => {
    it.each(CONTRACT)('counts $what, in the words its source has', (row) => {
      const where = row.file ?? row.folder;
      const advice =
        `${where} reworded its time-limit message? Change the reporter's ` +
        'pattern in scripts/_lib/gate-time-limits-reporter.mjs and this row together';
      const folder = row.folder && installedPath(ROOT, row.folder);
      const paths = row.file
        ? [path.resolve(ROOT, row.file)]
        : readdirSync(folder)
            .filter((name) => name.endsWith('.js'))
            .map((name) => path.join(folder, name));
      const pieces = paths
        .map((each) => {
          const source = readFileSync(each, 'utf8');
          return row.pieces.map((piece) => piece.exec(source)?.[1]);
        })
        .find((found) => found.every((text) => text !== undefined));

      expect(pieces, advice).toBeDefined();
      reporter.onTestCaseResult(testCaseOf({ errors: [row.error(pieces)] }));

      expect(entries(), advice).toEqual([
        expect.objectContaining({ kind: row.kind, ms: row.ms }),
      ]);
    });
  });
});

describe('the installed package a contract row reads', () => {
  let main;
  let worktree;

  beforeEach(() => {
    main = realpathSync(mkdtempSync(path.join(tmpdir(), 'install-walk-')));
    const pkg = path.join(main, 'node_modules', 'made-up');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), '{"name":"made-up"}');
    // A worktree with no packages of its own, only a tool's cache.
    worktree = path.join(main, '.worktrees', 'w');
    mkdirSync(path.join(worktree, 'node_modules', '.vite'), {
      recursive: true,
    });
  });

  afterEach(() => {
    rmSync(main, { recursive: true, force: true });
  });

  it('is found in the main folder, for a worktree with no packages of its own', () => {
    expect(installedPath(worktree, 'node_modules/made-up/dist')).toBe(
      path.join(main, 'node_modules', 'made-up', 'dist'),
    );
  });

  it('fails, naming the package, when no install holds it', () => {
    expect(() =>
      installedPath(worktree, 'node_modules/@made-up/absent/dist'),
    ).toThrow("Cannot find module '@made-up/absent/package.json'");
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
