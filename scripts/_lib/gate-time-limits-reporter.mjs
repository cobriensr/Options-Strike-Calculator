/**
 * A Vitest reporter for the commit gate's chains: it writes down each failure
 * on a time limit, so the gate-runs ledger can say which tests a load stalled,
 * then notes every other failure, so a time-out in wording no pattern knows is
 * still on record. Only a gate's chain carries it (chainReporters in
 * review-gate.mjs hands it over in `REVIEW_GATE_VITEST_REPORTERS`, which both
 * Vitest configs read). Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 6,
 * "Time-limit failures" and "Other failures".
 *
 * Each entry goes to its file, one line of JSON, as soon as it is seen: a chain
 * killed at its hold cap never reaches the end of its run, and what it wrote
 * stays. A hook that throws would fail the run (Vitest awaits each reporter),
 * so every hook body is wrapped and only warns, and each write is too.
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
 * @property {string | null} test The test's full name, or the suite's for a
 *   suite's own hook; null for a module's own error, an unhandled one, and for
 *   'rpc'.
 * @property {number | null} ms The limit the message names; null for 'rpc',
 *   whose messages name none.
 * @property {string} message The error's first line, at most 200 characters.
 * @property {string} at When the reporter saw it (ISO). An error that no test
 *   or hook holds reaches a reporter only at the run's end.
 */

/**
 * @typedef {object} FailureNote One failure that is no time limit.
 * @property {'test' | 'suite' | 'error'} where A test case's error; a suite's
 *   or module's own (a hook, or a file that fails to load); or an unhandled one.
 * @property {string | null} name The error's name, when it is a string.
 * @property {string | null} project As for a TimeLimit, and so are `file`,
 *   `test`, `message` and `at`.
 * @property {string | null} file
 * @property {string | null} test
 * @property {string} message
 * @property {string | null} expected An assertion's value, first line, cut at
 *   80; 'null' if the value is null; null if none, or if String() throws.
 * @property {string | null} actual The same; a killed child's status is 'null'.
 * @property {string} at
 */

/** How much of an error's first line an entry keeps. */
const MAX_MESSAGE_LENGTH = 200;

/** How much of an assertion's expected or actual value a note keeps. */
const MAX_VALUE_LENGTH = 80;

/**
 * The most notes one reporter writes, so a run where nearly everything fails
 * stays a small file. Time limits are written all the same.
 */
const MAX_FAILURE_NOTES = 200;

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
 * (scratch-git.fixtures.mjs), soon (review-gate.fixtures.mjs), the waits of
 * sync-deps.test.mjs, gate-lock.test.mjs and gate-runner.test.mjs, and
 * runProbe (api/__tests__/no-database-guard.test.ts). The thrower contract in
 * gate-time-limits-reporter.test.mjs ties each one to its source.
 */
const FIXTURE_LIMITS = [
  { pattern: /^child process timed out after (\d+(?:\.\d+)?) s: /, unit: 1000 },
  { pattern: /^git .*: timed out after (\d+(?:\.\d+)?) s$/, unit: 1000 },
  { pattern: /^git .* timed out after (\d+) ms in /, unit: 1 },
  { pattern: /^gave up after (\d+(?:\.\d+)?) s waiting for /, unit: 1000 },
  { pattern: /^timed out after (\d+(?:\.\d+)?) s waiting for /, unit: 1000 },
];

/**
 * A value Vitest handed over, as text; null for one that has none. String()
 * throws on some: an Error inside an error arrives from a worker as a plain
 * object whose toString is the string 'Function<toString>'.
 */
function textOf(value) {
  try {
    return String(value);
  } catch {
    return null;
  }
}

/** The first line of an error's message; '' for none, or one with no text. */
const firstLine = (message) =>
  textOf(message ?? '')?.split(/\r?\n/, 1)[0] ?? '';

/** What a note keeps of an assertion's value; null for none, or no text. */
const shownValue = (value) => {
  const text = value === undefined ? null : textOf(value);
  return text === null ? null : firstLine(text).slice(0, MAX_VALUE_LENGTH);
};

/** A warning: the reporter never fails a run. */
function warn(what, error) {
  const why = textOf(error?.message ?? error) ?? 'an error with no text';
  process.stderr.write(`gate-time-limits: could not record ${what}: ${why}\n`);
}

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
const pathKey = (file) =>
  (textOf(file) ?? '').replaceAll('\\', '/').toLowerCase();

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

  #failuresFile;

  /** The entries written, one for each failure however often it is seen. */
  #seen = new Set();

  /** How many notes are written. */
  #notes = 0;

  /**
   * Each kind of entry is written only when its file is given; with neither, the
   * reporter does nothing.
   *
   * @param {{ file?: string, failuresFile?: string }} [options]
   */
  constructor({ file, failuresFile } = {}) {
    this.#file = file;
    this.#failuresFile = failuresFile;
  }

  onTestCaseResult(testCase) {
    this.#guard(() => {
      const { errors } = testCase.result();
      for (const error of errors ?? []) {
        this.#add(error, placeOf(testCase.module), 'test', testCase.fullName);
      }
    });
  }

  /** The errors of a suite or a module are its beforeAll and afterAll hooks'. */
  onTestModuleEnd(testModule) {
    this.#guard(() => {
      const place = placeOf(testModule);
      for (const error of testModule.errors()) {
        this.#add(error, place, 'suite', null);
      }
      for (const suite of testModule.children.allSuites()) {
        for (const error of suite.errors()) {
          this.#add(error, place, 'suite', suite.fullName);
        }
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
        this.#add(error, module ? placeOf(module) : NOWHERE, 'error', null);
      }
    });
  }

  /** Run a hook's body: what it throws is a warning, never the run's failure. */
  #guard(body) {
    if (!this.#file && !this.#failuresFile) return;
    try {
      body();
    } catch (error) {
      warn('time limits or failures', error);
    }
  }

  /**
   * Write `error` down: as a time limit, or else as a note. A failed assertion
   * is no time limit, even when it quotes one.
   *
   * @param {any} error
   * @param {{ file: string | null, project: string | null }} place
   * @param {FailureNote['where']} where
   * @param {string | null} test The test's or suite's full name, if any.
   */
  #add(error, place, where, test) {
    const line = firstLine(error?.message);
    const limit =
      error?.name === 'AssertionError' ? null : limitOf(line, error?.cause);
    if (limit === null) this.#note(error, place, where, test, line);
    else this.#limit(limit, place, test, line);
  }

  #limit(limit, { file, project }, test, line) {
    if (!this.#file) return;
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
    const key = [entry.kind, entry.file, entry.test, entry.message];
    this.#write(this.#file, entry, key, 'time limits');
  }

  #note(error, { file, project }, where, test, line) {
    if (!this.#failuresFile || this.#notes >= MAX_FAILURE_NOTES) return;
    /** @type {FailureNote} */
    const note = {
      where,
      name: typeof error?.name === 'string' ? error.name : null,
      project,
      file,
      test,
      message: line.slice(0, MAX_MESSAGE_LENGTH),
      expected: shownValue(error?.expected),
      actual: shownValue(error?.actual),
      at: new Date().toISOString(),
    };
    const key = [where, file, test, note.message];
    if (this.#write(this.#failuresFile, note, key, 'failures')) {
      this.#notes += 1;
    }
  }

  /**
   * Append `entry` to `target` once for its `key`, which says whether it did. A
   * write that throws is a warning naming `what`.
   */
  #write(target, entry, key, what) {
    const id = JSON.stringify([target, ...key]);
    if (this.#seen.has(id)) return false;
    try {
      appendFileSync(target, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      warn(what, error);
      return false;
    }
    this.#seen.add(id);
    return true;
  }
}
