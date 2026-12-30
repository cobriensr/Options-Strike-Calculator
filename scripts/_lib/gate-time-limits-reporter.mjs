/**
 * A Vitest reporter for the commit gate's chains: it writes down each failure
 * on a time limit, so the gate-runs ledger can say which tests a load stalled.
 * Only a gate's chain carries it (chainReporters in review-gate.mjs hands it
 * over in `REVIEW_GATE_VITEST_REPORTERS`, which both Vitest configs read).
 * Spec: docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md,
 * Design 6, "Time-limit failures".
 *
 * Each entry goes to the file, one line of JSON, as soon as it is seen: a chain
 * killed at its hold cap never reaches the end of its run, and what it wrote
 * stays. A hook that throws would fail the run (Vitest awaits each reporter),
 * so every hook body is wrapped and only warns.
 *
 * Node builtins only, and nothing that reaches node:child_process, so its test
 * stays in `scripts-main`.
 */
import { appendFileSync } from 'node:fs';

/**
 * @typedef {object} TimeLimit One failure on a time limit.
 * @property {'test' | 'hook' | 'rpc' | 'fixture'} kind Vitest's test or hook
 *   limit, one of its limits on talking to a worker (a call, or a start), or
 *   one of the repo's own.
 * @property {string | null} project The test module's project name.
 * @property {string | null} file The module, repo-relative, forward slashes.
 * @property {string | null} test The test's full name; null for a suite or
 *   module hook, and for 'rpc'.
 * @property {number | null} ms The limit the message names; null for 'rpc',
 *   whose messages name none.
 * @property {string} message The error's first line, at most 200 characters.
 * @property {string} at When the reporter saw it (ISO). An error that no test
 *   or hook holds reaches a reporter only at the run's end.
 */

/** How much of an error's first line an entry keeps. */
const MAX_MESSAGE_LENGTH = 200;

/** Vitest's own message for a test or a hook that ran past its limit. */
const VITEST_LIMIT = /^(Test|Hook) timed out in (\d+)ms\b/;

/** How a worker call that ran past its limit begins (birpc). */
const RPC_LIMIT = '[birpc] timeout on calling "';

/**
 * Vitest's two limits on starting a worker. The pool's (90 s in 4.1) names
 * itself. The pool runner's (60 s) arrives as the cause of a start failure,
 * which any other fault also raises, so only the cause says it was a limit.
 */
const RUNNER_START_LIMIT = /^\[vitest-pool\]: Timeout starting \S+ runner\./;
const WORKER_START_FAILURE =
  /^\[vitest-pool\]: Failed to start \S+ worker for test files /;
const WORKER_ANSWER_LIMIT =
  /^\[vitest-pool-runner\]: Timeout waiting for worker to respond/;

/**
 * The repo's own limits: what each one's message looks like, and the ms in one
 * unit of the number it quotes. Anchored at the start, so a product message
 * that only ends in a timeout is not one of them. The throwers: spawnChild
 * (spawn-timeout.fixtures.mjs), gitTimeoutError (git-run.mjs), the git fixture
 * (scratch-git.fixtures.mjs), soon (review-gate.fixtures.mjs), until
 * (sync-deps.test.mjs) and the waits of gate-lock.test.mjs and
 * gate-runner.test.mjs.
 */
const FIXTURE_LIMITS = [
  { pattern: /^child process timed out after (\d+(?:\.\d+)?) s: /, unit: 1000 },
  { pattern: /^git .*: timed out after (\d+(?:\.\d+)?) s$/, unit: 1000 },
  { pattern: /^git .* timed out after (\d+) ms in /, unit: 1 },
  { pattern: /^gave up after (\d+(?:\.\d+)?) s waiting for /, unit: 1000 },
  { pattern: /^timed out after (\d+(?:\.\d+)?) s waiting for /, unit: 1000 },
];

/** The first line of an error's message; '' for none. */
const firstLine = (message) => String(message ?? '').split(/\r?\n/, 1)[0];

/** Whether an error is one of Vitest's limits on talking to a worker. */
function isWorkerLimit(line, cause) {
  return (
    line.startsWith(RPC_LIMIT) ||
    RUNNER_START_LIMIT.test(line) ||
    (WORKER_START_FAILURE.test(line) &&
      WORKER_ANSWER_LIMIT.test(firstLine(cause?.message)))
  );
}

/**
 * The kind and limit an error names, or null when it is no time limit.
 *
 * @param {string} line The first line of its message.
 * @param {any} cause Its `cause`, whatever that is.
 * @returns {{ kind: TimeLimit['kind'], ms: number | null } | null}
 */
function limitOf(line, cause) {
  const own = VITEST_LIMIT.exec(line);
  if (own) {
    return { kind: own[1] === 'Test' ? 'test' : 'hook', ms: Number(own[2]) };
  }
  if (isWorkerLimit(line, cause)) return { kind: 'rpc', ms: null };
  for (const { pattern, unit } of FIXTURE_LIMITS) {
    const found = pattern.exec(line);
    if (found) {
      return { kind: 'fixture', ms: Math.round(Number(found[1]) * unit) };
    }
  }
  return null;
}

/** A path as two spellings of it compare: Windows ignores slashes and case. */
const pathKey = (file) => String(file).replaceAll('\\', '/').toLowerCase();

/** Where a test module's failures are filed. */
function placeOf(module) {
  return {
    file: module?.relativeModuleId ?? null,
    project: module?.project?.name ?? null,
  };
}

/** The place of a failure that no module of the run can be named for. */
const NOWHERE = Object.freeze({ file: null, project: null });

export default class TimeLimitsReporter {
  #file;

  /** The entries written, one for each failure however often it is seen. */
  #seen = new Set();

  /** @param {{ file?: string }} [options] Without a file, it does nothing. */
  constructor({ file } = {}) {
    this.#file = file;
  }

  onTestCaseResult(testCase) {
    this.#guard(() => {
      const { state, errors } = testCase.result();
      // A skipped test's error is its suite's hook, not the test's own.
      const test = state === 'skipped' ? null : testCase.fullName;
      for (const error of errors ?? []) {
        this.#add(error, placeOf(testCase.module), test);
      }
    });
  }

  /** The errors of a suite or a module are its beforeAll and afterAll hooks'. */
  onTestModuleEnd(testModule) {
    this.#guard(() => {
      const place = placeOf(testModule);
      for (const error of testModule.errors()) this.#add(error, place, null);
      for (const suite of testModule.children.allSuites()) {
        for (const error of suite.errors()) this.#add(error, place, null);
      }
    });
  }

  /**
   * The errors nothing caught. Vitest puts the path of the test file a worker
   * was running on them (`VITEST_TEST_PATH`).
   */
  onTestRunEnd(testModules, unhandledErrors) {
    this.#guard(() => {
      for (const error of unhandledErrors) {
        const testPath = error?.VITEST_TEST_PATH;
        const module =
          testPath === undefined
            ? undefined
            : testModules.find(
                (each) => pathKey(each.moduleId) === pathKey(testPath),
              );
        this.#add(error, module ? placeOf(module) : NOWHERE, null);
      }
    });
  }

  /** Run a hook's body: what it throws is a warning, never the run's failure. */
  #guard(body) {
    if (!this.#file) return;
    try {
      body();
    } catch (error) {
      process.stderr.write(
        `gate-time-limits: could not record time limits: ${String(error?.message ?? error)}\n`,
      );
    }
  }

  /**
   * Write `error` down when it is a time limit that has not been written yet. A
   * failed assertion is none, even when it quotes one.
   */
  #add(error, { file, project }, test) {
    if (error?.name === 'AssertionError') return;
    const line = firstLine(error?.message);
    const limit = limitOf(line, error?.cause);
    if (limit === null) return;
    /** @type {TimeLimit} */
    const entry = {
      kind: limit.kind,
      project,
      file,
      test: limit.kind === 'rpc' ? null : test,
      ms: limit.ms,
      message: line.slice(0, MAX_MESSAGE_LENGTH),
      at: new Date().toISOString(),
    };
    const key = JSON.stringify([
      entry.kind,
      entry.file,
      entry.test,
      entry.message,
    ]);
    if (this.#seen.has(key)) return;
    appendFileSync(this.#file, `${JSON.stringify(entry)}\n`);
    this.#seen.add(key);
  }
}
