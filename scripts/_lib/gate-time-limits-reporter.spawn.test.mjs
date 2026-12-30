// @vitest-environment node

/**
 * Real Vitest runs of the line the repo's configs read the gate's reporter list
 * in by. With the list: Vitest imports the recording reporter from the absolute
 * path chainReporters names, hands it the error objects it makes for a
 * timed-out test, a timed-out beforeAll, a plain failed assertion and one whose
 * value has no text, and still prints its own failure lines. Without it, as
 * outside a gate: the run starts and Vitest makes its own pick. The reporter's
 * own rules are in gate-time-limits-reporter.test.mjs.
 *
 * Each run is a throwaway project in a temp dir, whose config reads the
 * variable the way the repo's two configs do, so it can't import anything of
 * theirs.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chainReporters } from './review-gate.mjs';
import {
  cleanEnv,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { spawnChild } from './spawn-timeout.fixtures.mjs';

setupScratchGit();

const VITEST_BIN = path.join(
  path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
  'vitest.mjs',
);

/** The nested Vitest's own limit, as in api/__tests__/no-database-guard.test.ts. */
const VITEST_TIMEOUT = 120_000;

/** As the repo's configs read it. */
const CONFIG = `export default {
  test: {
    globals: true,
    include: ['**/*.test.mjs'],
    reporters: process.env.REVIEW_GATE_VITEST_REPORTERS
      ? JSON.parse(process.env.REVIEW_GATE_VITEST_REPORTERS)
      : [],
  },
};
`;

const SLOW_TEST = `test('a test that outlives its limit', async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
}, 50);
`;

const MODULE_HOOK = `beforeAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
}, 50);
test('never runs', () => {});
`;

const SUITE_HOOK = `describe('a suite whose setup outlives its limit', () => {
  beforeAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }, 50);
  test('never runs', () => {});
});
`;

const PLAIN_FAILURE = `test('a plain failure', () => {
  expect(1).toBe(2);
});
`;

// Vitest builds no diff for this matcher, so the Error stays the assertion's
// `actual` and arrives as a plain object whose toString is a string: String()
// throws on it. `soft`, so the time-out joins it in the one list of errors.
const VALUE_WITHOUT_TEXT = `test('a value with no text, then a time-out', async () => {
  expect.soft(new Error('boom')).toBeInstanceOf(TypeError);
  await new Promise((resolve) => setTimeout(resolve, 200));
}, 50);
`;

/**
 * The project, in a temp dir: one timed-out test, two timed-out hooks, one
 * plain failure, and one test that fails an assertion and then times out.
 */
function project() {
  const dir = makeTempDir('gate-time-limits-run-');
  mkdirSync(path.join(dir, 'inner'));
  writeFileSync(path.join(dir, 'vitest.config.mjs'), CONFIG);
  writeFileSync(path.join(dir, 'inner', 'slow.test.mjs'), SLOW_TEST);
  writeFileSync(path.join(dir, 'module-hook.test.mjs'), MODULE_HOOK);
  writeFileSync(path.join(dir, 'suite-hook.test.mjs'), SUITE_HOOK);
  writeFileSync(path.join(dir, 'plain.test.mjs'), PLAIN_FAILURE);
  writeFileSync(path.join(dir, 'unshown.test.mjs'), VALUE_WITHOUT_TEXT);
  return dir;
}

/** The entries a file of JSON lines holds, sorted by their `file`. */
const linesByFile = (file) =>
  readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
    .toSorted((a, b) => a.file.localeCompare(b.file));

/**
 * The repo's Vitest on that project, with the variable set to `list` or, given
 * none, unset; its exit code and everything it printed.
 */
function runVitest(dir, list) {
  // A nested run must not think it is a worker of this one, the gate this test
  // may run under must not hand it its own list, and a CI runner's job summary
  // is not its to add to.
  const inherited = Object.keys(process.env).filter((name) =>
    name.toUpperCase().startsWith('VITEST'),
  );
  const { status, stdout, stderr } = spawnChild(
    process.execPath,
    [
      VITEST_BIN,
      'run',
      '--root',
      dir,
      '--config',
      path.join(dir, 'vitest.config.mjs'),
    ],
    {
      env: cleanEnv(
        {
          NO_COLOR: '1',
          FORCE_COLOR: undefined,
          REVIEW_GATE_VITEST_REPORTERS: list && JSON.stringify(list),
        },
        [...inherited, 'NODE_OPTIONS', 'GITHUB_STEP_SUMMARY'],
      ),
      encoding: 'utf8',
      timeout: VITEST_TIMEOUT,
      windowsHide: true,
    },
  );
  return { status, output: `${stdout}${stderr}` };
}

describe('a Vitest run of the config line', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('records its time-outs, notes its plain failure, and still prints them', () => {
    const dir = project();
    const file = path.join(dir, 'limits.jsonl');
    const failuresFile = path.join(dir, 'failures.jsonl');

    const { status, output } = runVitest(
      dir,
      chainReporters({
        agent: true,
        githubActions: false,
        file,
        failuresFile,
      }),
    );

    expect(status, output).toBe(1);
    expect(output).toContain('Test timed out in 50ms.');
    expect(output).toContain('Hook timed out in 50ms.');
    expect(linesByFile(file), output).toEqual([
      expect.objectContaining({
        kind: 'test',
        file: 'inner/slow.test.mjs',
        test: 'a test that outlives its limit',
        ms: 50,
        message: 'Test timed out in 50ms.',
      }),
      expect.objectContaining({
        kind: 'hook',
        file: 'module-hook.test.mjs',
        test: null,
        ms: 50,
      }),
      expect.objectContaining({
        kind: 'hook',
        file: 'suite-hook.test.mjs',
        test: 'a suite whose setup outlives its limit',
        ms: 50,
      }),
      expect.objectContaining({
        kind: 'test',
        file: 'unshown.test.mjs',
        test: 'a value with no text, then a time-out',
        ms: 50,
      }),
    ]);
    expect(linesByFile(failuresFile), output).toEqual([
      expect.objectContaining({
        where: 'test',
        name: 'AssertionError',
        file: 'plain.test.mjs',
        test: 'a plain failure',
        message: expect.stringMatching(/^expected 1 to be 2/),
        expected: '2',
        actual: '1',
      }),
      expect.objectContaining({
        where: 'test',
        name: 'AssertionError',
        file: 'unshown.test.mjs',
        message: 'expected Error: boom to be an instance of TypeError',
        // The matcher names no expected value; the actual one has no text.
        expected: null,
        actual: null,
      }),
    ]);
    expect(output).not.toContain('gate-time-limits: could not record');
  });

  it("runs, and prints its failures, with the variable unset: Vitest's own pick", () => {
    const dir = project();
    // As on a CI runner, where the pick gains the github-actions reporter and
    // that one appends a job summary for every run it sees.
    const summary = path.join(dir, 'summary.md');
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);

    const { status, output } = runVitest(dir);

    expect(status, output).toBe(1);
    expect(output).toContain('Test timed out in 50ms.');
    expect(output).toContain('Test Files  5 failed (5)');
    expect(existsSync(path.join(dir, 'limits.jsonl'))).toBe(false);
    expect(existsSync(path.join(dir, 'failures.jsonl'))).toBe(false);
    // The runner's reporter was in the pick, and the runner's summary was not
    // this run's to write.
    expect(output).toContain('::error ');
    expect(existsSync(summary), 'the job summary').toBe(false);
  });
});
