// @vitest-environment node
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { spawnChild } from './spawn-timeout.fixtures.mjs';

/**
 * gate-select.mjs end to end: each case copies the fixture project
 * (gate-select-fixtures/project, laid out like the repo) into a temp dir and
 * runs a nested Vitest there, through drive.mjs (which calls runGateSelect)
 * or through the real CLI, scripts/gate-select.mjs. The copy keeps its
 * coverage/ folder and any plan record out of this worktree, whose own plan
 * record is live while a gate runs this test. The pure parts are in
 * gate-select.test.mjs.
 *
 * Spec: docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 3.
 */

setupScratchGit();

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(LIB_DIR, '..', '..');
const FIXTURES = path.join(LIB_DIR, 'gate-select-fixtures');
const PROJECT = path.join(FIXTURES, 'project');
const DRIVE = path.join(FIXTURES, 'drive.mjs');
const CLI = path.join(REPO_ROOT, 'scripts', 'gate-select.mjs');
const REVIEW_GATE_URL = pathToFileURL(path.join(LIB_DIR, 'review-gate.mjs'));

/**
 * What a nested Vitest run gets before spawnSync kills it. It starts a Vite
 * server and a worker pool, so it is slower than a plain node child (and a
 * gate on a loaded machine slower again), and below setupScratchGit's test
 * limit (600 s), so a stuck run fails with an error that names it.
 */
const NESTED_RUN_LIMIT = 240_000;

/**
 * The environment of a nested run: no GIT_* (so a hook's repo isn't the
 * copy's), and nothing that makes it think it is a worker of this run
 * (every VITEST* name and NODE_OPTIONS, as no-database-guard.test.ts does for
 * its nested run). No colour, so the output reads as plain text.
 */
function nestedEnv() {
  const env = cleanEnv({ NO_COLOR: '1', FORCE_COLOR: undefined });
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (name.startsWith('VITEST') || name === 'NODE_OPTIONS') delete env[key];
  }
  return env;
}

/**
 * Run node with `args`, from `cwd`; the status, the output (stdout, then
 * stderr) and the stderr alone. A child that is killed at its limit (`limit`,
 * in ms) throws an error that names it.
 */
function node(args, cwd, limit = NESTED_RUN_LIMIT) {
  const result = spawnChild(process.execPath, args, {
    cwd,
    env: nestedEnv(),
    encoding: 'utf8',
    timeout: limit,
    windowsHide: true,
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    stderr: result.stderr,
  };
}

/** A fresh copy of the fixture project, removed with the other temp dirs. */
function copyProject() {
  const dir = makeTempDir('gate-select-project-');
  cpSync(PROJECT, dir, { recursive: true });
  return dir;
}

/** The copy as a git repo, so the CLI finds its own plan record there. */
function gitCopy() {
  const dir = copyProject();
  git(dir, 'init', '-q');
  return dir;
}

/** Write `text` to a repo-relative `name` in the copy. */
function put(copy, name, text) {
  writeFileSync(path.join(copy, name), text);
}

/** Read a repo-relative `name` from the copy. */
function get(copy, name) {
  return readFileSync(path.join(copy, name), 'utf8');
}

/** Change `name` in the copy: its text, with `from` replaced by `to`. */
function edit(copy, name, from, to) {
  const before = get(copy, name);
  expect(before, `${name} has no ${from}`).toContain(from);
  put(copy, name, before.replace(from, to));
}

/**
 * runGateSelect over the copy, through drive.mjs. The defaults are the app
 * stage: the config Vitest finds on its own, with coverage. `limit` is the
 * child's time limit in ms.
 */
function drive(copy, options, limit = NESTED_RUN_LIMIT) {
  const given = {
    config: null,
    coverage: true,
    changed: [],
    extraTests: [],
    ...options,
    root: copy,
  };
  return node([DRIVE, JSON.stringify(given)], REPO_ROOT, limit);
}

/**
 * Record a plan in the copy's own git dir. `writePlanRecord` resolves the file
 * from its cwd, so it runs in a child from the copy: run here, it would
 * overwrite this worktree's live record.
 */
function recordPlan(copy, { paths, extraTests = [], lane }) {
  const plan = { full: false, areas: ['app'], extraTests, paths, reason: '' };
  const script =
    `import { writePlanRecord } from ${JSON.stringify(REVIEW_GATE_URL.href)};\n` +
    'writePlanRecord(JSON.parse(process.argv[1]));';
  const result = node(
    ['--input-type=module', '-e', script, JSON.stringify({ plan, lane })],
    copy,
  );
  expect(result.status, result.output).toBe(0);
}

/** The leave request gate-select wrote in the copy's git dir, or null. */
function leaveRequest(copy) {
  const file = path.join(
    git(copy, 'rev-parse', '--absolute-git-dir'),
    'review-gate-leave-lane.json',
  );
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

/** The stdout line drive.mjs prints for a request to leave the lane. */
function leaveLine(stage, reason) {
  return JSON.stringify({ leave: { stage, reason } });
}

/**
 * The copy's app config with two projects, `spawn` (one test) and `main`, as
 * the real one has, and no root include: a project that extends the config
 * joins its include onto the root one, so a root include would put every test
 * in `spawn`.
 */
function addSpawnProject(copy) {
  edit(
    copy,
    'vitest.config.mjs',
    "    include: ['tests/**/*.fixture-test.mjs'],\n",
    `    projects: [
      {
        extends: true,
        test: { name: 'spawn', include: ['tests/a.fixture-test.mjs'] },
      },
      {
        extends: true,
        test: {
          name: 'main',
          include: ['tests/**/*.fixture-test.mjs'],
          exclude: ['tests/a.fixture-test.mjs'],
        },
      },
    ],\n`,
  );
}

/** `scripts/gate-select.mjs <stage>`, run from `cwd` (the copy by default). */
function cli(copy, stage, cwd = copy) {
  return node([CLI, stage], cwd);
}

/** The lcov text under the copy's coverage/ folder. */
function lcov(copy) {
  return get(copy, 'coverage/lcov.info');
}

/** The `SF:` paths of an lcov report, with forward slashes (Vitest writes backslashes on Windows). */
function sourceFiles(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('SF:'))
    .map((line) => line.slice(3).replaceAll('\\', '/'));
}

/** The line count of one `SF:` record: `{ found, hit }`. */
function lineCounts(text, file) {
  const record = text
    .replaceAll('\\', '/')
    .split('end_of_record')
    .find((part) => part.includes(`SF:${file}`));
  const found = /^LF:(\d+)$/m.exec(record ?? '');
  const hit = /^LH:(\d+)$/m.exec(record ?? '');
  expect(found, `no LF line for ${file}`).not.toBeNull();
  expect(hit, `no LH line for ${file}`).not.toBeNull();
  return { found: Number(found[1]), hit: Number(hit[1]) };
}

/**
 * b.mjs with four functions no test calls: one of its five lines runs, which is
 * under the per-file floor (lines 60). It still returns what b.mjs did.
 */
const MOSTLY_UNTESTED_B = `import { shared } from './shared.mjs';

export function b(n) {
  return shared(n) + 2;
}

export function unusedOne() {
  return 1;
}

export function unusedTwo() {
  return 2;
}

export function unusedThree() {
  return 3;
}

export function unusedFour() {
  return 4;
}
`;

/** The edits that take the fixture config's global and folder thresholds to 0. */
const THRESHOLDS_OFF = [
  ['statements: 90,', 'statements: 0,'],
  ['branches: 80,', 'branches: 0,'],
  ['functions: 90,', 'functions: 0,'],
  ['        lines: 90,\n', '        lines: 0,\n'],
  [
    "'src/**': { branches: 90, lines: 90 }",
    "'src/**': { branches: 0, lines: 0 }",
  ],
];

/**
 * Names that read as globs: brackets (a dynamic route's file), parentheses, a
 * brace group, a `!` and a space. Each is a legal file name on Windows and
 * POSIX, and the coverage provider matches it against an absolute path.
 */
const GLOB_NAMES = [
  '[g].mjs',
  'foo (copy).mjs',
  'a{b,c}.mjs',
  '!bang.mjs',
  'my file.mjs',
];

/** `src/<name>` in the copy, and a test of its own that calls it. */
function addGlobNamed(copy, name) {
  put(copy, `src/${name}`, 'export function g(n) {\n  return n + 7;\n}\n');
  const specifier = JSON.stringify(`../src/${name}`);
  put(
    copy,
    'tests/g.fixture-test.mjs',
    `/* global describe, it, expect */\nimport { g } from ${specifier};\n\ndescribe('g', () => {\n  it('adds seven', () => {\n    expect(g(1)).toBe(8);\n  });\n});\n`,
  );
}

/**
 * A test reporter in the copy that starts an interval nothing clears, in the
 * main process, as soon as Vitest makes it: a handle that keeps node alive
 * after the run, as a plugin or a worker pool can. A run that runs no test
 * makes it too. `teardownTimeout` is short, so the timer that ends the process
 * after it is quick to see.
 */
const HELD_OPEN_MS = 1_500;
/** What a run that holds a handle open gets: far above its own run and the hold. */
const HELD_OPEN_LIMIT = 90_000;

function holdProcessOpen(copy) {
  put(
    copy,
    'hold-open.mjs',
    'export default class HoldOpen {\n  constructor() {\n    setInterval(() => {}, 60_000);\n  }\n}\n',
  );
  edit(
    copy,
    'vitest.config.mjs',
    "reporters: ['verbose']",
    "reporters: ['verbose', './hold-open.mjs']",
  );
  edit(
    copy,
    'vitest.config.mjs',
    '    globals: true,\n',
    `    globals: true,\n    teardownTimeout: ${HELD_OPEN_MS},\n`,
  );
}

/**
 * A coverage reporter in the copy that runs after lcovonly and overwrites its
 * report with text that is not a report: a record with no end_of_record.
 */
function writeMalformedLcov(copy) {
  put(
    copy,
    'malformed-lcov.cjs',
    "const fs = require('node:fs');\nconst path = require('node:path');\n\nmodule.exports = class MalformedLcov {\n  execute(context) {\n    fs.writeFileSync(path.join(context.dir, 'lcov.info'), 'SF:x\\nLF:4\\nLH:4\\n');\n  }\n};\n",
  );
  edit(
    copy,
    'vitest.config.mjs',
    "['lcovonly']",
    `['lcovonly', [${JSON.stringify(path.join(copy, 'malformed-lcov.cjs'))}]]`,
  );
}

const BANNER = /RUN\s+v\d/;
const NO_COVERAGE_SET =
  'coverage floor: skipped (no changed coverage-included files)';
const UNTESTED = 'export function c(n) {\n  return n + 100;\n}\n';
/**
 * b.mjs with a function no test calls: 4 of its 5 lines run, which the per-file
 * floor (lines 60) passes and the fixture config's global and folder floors
 * (lines 90) do not. It still returns what b.mjs did, for its test.
 */
const PARTLY_TESTED_B = `import { shared } from './shared.mjs';

function twice(n) {
  return n + 2;
}

export function b(n) {
  const x = shared(n);
  const y = twice(x);
  return y;
}

export function unusedB(n) {
  return n * 3;
}
`;

describe('gate-select, through drive.mjs', () => {
  it('(a) selects the tests that reach the changed file and reports its coverage', () => {
    const copy = copyProject();
    const result = drive(copy, { changed: ['src/a.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 1 of 4 test files selected (1 by import graph, 0 by rule); coverage on 1 changed files',
    );
    expect(result.output).toMatch(BANNER);
    expect(result.output).toMatch(/Test Files\s+1 passed \(1\)/);
    expect(result.output).toContain('a.fixture-test.mjs');
    expect(result.output).not.toContain('b.fixture-test.mjs');
    expect(sourceFiles(lcov(copy))).toEqual(['src/a.mjs']);
    expect(result.output).toContain('coverage floor: OK (1 changed files)');
  });

  it('(b) leaves the global and folder thresholds off for the changed files', () => {
    const copy = copyProject();
    put(copy, 'src/b.mjs', PARTLY_TESTED_B);
    const result = drive(copy, { changed: ['src/b.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('does not meet');
    expect(result.output).toContain('coverage floor: OK (1 changed files)');
    // The case only means something when b.mjs is under the folder floor
    // (lines 90) and over the per-file one (lines 60).
    const { found, hit } = lineCounts(lcov(copy), 'src/b.mjs');
    expect(hit * 100).toBeGreaterThanOrEqual(60 * found);
    expect(hit * 100).toBeLessThan(90 * found);
  });

  it('(c) fails a changed file that no test reaches, without running', () => {
    const copy = copyProject();
    put(copy, 'src/c.mjs', UNTESTED);
    const result = drive(copy, { changed: ['src/c.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'no test reaches src/c.mjs; the full gate would fail it at 0%',
    );
    expect(result.output).not.toMatch(BANNER);
    expect(result.output).not.toContain('Test Files');
    expect(existsSync(path.join(copy, 'coverage'))).toBe(false);
  });

  it('(d) runs nothing for a change no test reaches and nothing covers', () => {
    const copy = copyProject();
    const result = drive(copy, { changed: ['public/x.txt'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 0 of 4 test files selected (0 by import graph, 0 by rule); coverage on 0 changed files',
    );
    expect(result.output).toContain(NO_COVERAGE_SET);
    expect(result.output).not.toContain('Test Files');
  });

  it('(e) runs every test, and reports every file, when a change reaches more than half', () => {
    const copy = copyProject();
    const result = drive(copy, { changed: ['src/shared.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 3 of 4 test files selected (3 by import graph, 0 by rule); coverage on 1 changed files',
    );
    expect(result.output).toContain(
      'gate-select: more than half the test files are selected, so all of them run',
    );
    expect(result.output).toMatch(/Test Files\s+4 passed \(4\)/);
    expect(sourceFiles(lcov(copy)).sort()).toEqual([
      'src/a.mjs',
      'src/b.mjs',
      'src/d.mjs',
      'src/e.mjs',
      'src/shared.mjs',
    ]);
    expect(result.output).toContain('coverage floor: OK, 5 files checked');
  });

  it('(g) fails a selected test that fails, and prints no coverage floor line', () => {
    const copy = copyProject();
    edit(copy, 'tests/a.fixture-test.mjs', 'toBe(5)', 'toBe(999)');
    const result = drive(copy, { changed: ['src/a.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain('FAIL');
    expect(result.output).not.toContain('coverage floor:');
    expect(result.output).not.toContain('no coverage in lcov.info');
  });

  it('(t) fails an unhandled error that comes after the tests pass', () => {
    const copy = copyProject();
    edit(
      copy,
      'tests/a.fixture-test.mjs',
      '    expect(a(2)).toBe(5);\n',
      "    expect(a(2)).toBe(5);\n    setTimeout(() => {\n      throw new Error('late failure');\n    }, 0);\n",
    );
    const result = drive(copy, { changed: ['src/a.mjs'] });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('late failure');
    expect(result.output).not.toContain('coverage floor:');
  });

  it('(h) fails a coverage aggregate below the config threshold when every test runs', () => {
    const copy = copyProject();
    put(copy, 'src/b.mjs', PARTLY_TESTED_B);
    edit(
      copy,
      'vitest.config.mjs',
      '        lines: 90,\n',
      '        lines: 100,\n',
    );
    const result = drive(copy, { changed: ['src/shared.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'gate-select: more than half the test files are selected, so all of them run',
    );
    expect(result.output).toContain('does not meet');
    expect(result.output).not.toContain('coverage floor:');
  });

  it('(u) fails a changed file under the per-file floor, with the lines it measured', () => {
    const copy = copyProject();
    put(copy, 'src/b.mjs', MOSTLY_UNTESTED_B);
    const result = drive(copy, { changed: ['src/b.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toMatch(/^coverage floor: FAILED$/m);
    expect(result.output).toMatch(/src[\\/]b\.mjs: lines \d+\.\d% < 60%/);
    expect(result.output).not.toContain('coverage floor: OK');
    expect(result.output).not.toContain('does not meet');
  });

  it('(v) holds a full run to the per-file floor once the config thresholds pass', () => {
    const copy = copyProject();
    put(copy, 'src/b.mjs', MOSTLY_UNTESTED_B);
    for (const [from, to] of THRESHOLDS_OFF) {
      edit(copy, 'vitest.config.mjs', from, to);
    }
    const result = drive(copy, { changed: ['src/shared.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'gate-select: more than half the test files are selected, so all of them run',
    );
    expect(result.output).not.toContain('does not meet');
    expect(result.output).toMatch(/src[\\/]b\.mjs: lines \d+\.\d% < 60%/);
    expect(result.output).toContain('coverage floor: FAILED, ');
    expect(result.output).not.toContain('coverage floor: OK');
  });

  it('(w) names a changed file whose coverage the run did not write, and says what usually causes it', () => {
    const copy = copyProject();
    edit(copy, 'vitest.config.mjs', "['lcovonly']", "['json']");
    const result = drive(copy, { changed: ['src/a.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'coverage floor: FAILED: src/a.mjs have no coverage in lcov.info. The known cause is a lowercase-drive cwd (f:\\); run the gate from F:\\',
    );
    expect(result.output).not.toContain('no test reaches');
    expect(result.output).not.toContain('coverage floor: OK');
  });

  it('(x) fails a full run whose coverage report is not there', () => {
    const copy = copyProject();
    edit(copy, 'vitest.config.mjs', "['lcovonly']", "['json']");
    const result = drive(copy, { changed: ['src/shared.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'coverage floor: FAILED, coverage/lcov.info not found or unreadable.',
    );
    expect(result.output).not.toContain('coverage floor: OK');
  });

  it('(z) fails a coverage report that is not a report, by name', () => {
    const copy = copyProject();
    writeMalformedLcov(copy);
    const result = drive(copy, { changed: ['src/a.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'coverage floor: FAILED, malformed lcov report: ',
    );
    expect(result.output).toContain('unterminated record for x');
    expect(result.output).not.toContain('coverage floor: OK');
    expect(result.output).not.toContain('have no coverage');
  });

  it('(aa) ends a passing run that leaves a handle open, with exit code 0', () => {
    const copy = copyProject();
    holdProcessOpen(copy);
    const result = drive(copy, { changed: ['src/a.mjs'] }, HELD_OPEN_LIMIT);

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('coverage floor: OK (1 changed files)');
  });

  it('(ab) ends a failing run that leaves a handle open, with exit code 1', () => {
    const copy = copyProject();
    holdProcessOpen(copy);
    edit(copy, 'tests/a.fixture-test.mjs', 'toBe(5)', 'toBe(999)');
    const result = drive(copy, { changed: ['src/a.mjs'] }, HELD_OPEN_LIMIT);

    expect(result.status).toBe(1);
    expect(result.output).toContain('FAIL');
    expect(result.output).not.toContain('coverage floor:');
  });

  // The run-all reasons are the scripts stage's: the app stage keeps to its
  // graph and its rules, whatever has gone from scripts/.
  it('(ac) keeps the app stage to its selection when a scripts path is gone', () => {
    const copy = copyProject();
    const result = drive(copy, { changed: ['src/a.mjs', 'scripts/gone.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 1 of 4 test files selected (1 by import graph, 0 by rule); coverage on 1 changed files',
    );
  });

  it('(i) runs a test that only a rule names, besides the ones the import graph reaches', () => {
    const copy = copyProject();
    const result = drive(copy, {
      changed: ['src/e.mjs'],
      extraTests: ['tests/d.fixture-test.mjs'],
    });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 2 of 4 test files selected (1 by import graph, 1 by rule); coverage on 1 changed files',
    );
    expect(result.output).toContain('d.fixture-test.mjs');
    expect(result.output).toContain('e.fixture-test.mjs');
    expect(result.output).not.toContain('a.fixture-test.mjs');
    expect(result.output).not.toContain('b.fixture-test.mjs');
  });

  it('(j) fails the untested file among tested ones as unreached, not as a missing report', () => {
    const copy = copyProject();
    put(copy, 'src/c.mjs', UNTESTED);
    const result = drive(copy, { changed: ['src/a.mjs', 'src/c.mjs'] });

    expect(result.status).toBe(1);
    expect(result.output).toMatch(/Test Files\s+1 passed \(1\)/);
    expect(result.output).toContain(
      'no test reaches src/c.mjs; the full gate would fail it at 0%',
    );
    expect(result.output).not.toContain('no test reaches src/a.mjs');
    expect(result.output).not.toContain('lowercase-drive');
    expect(result.output).not.toContain('coverage floor: OK');
  });

  it('(k) fails a rule that names no test file, without running', () => {
    const copy = copyProject();
    const result = drive(copy, {
      changed: ['src/a.mjs'],
      extraTests: ['tests/nope.fixture-test.mjs'],
    });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'gate-select: rule test tests/nope.fixture-test.mjs matches no test file',
    );
    expect(result.output).not.toContain('Test Files');
  });

  it('(l) passes a deletion, which covers nothing and reaches no test', () => {
    const copy = copyProject();
    rmSync(path.join(copy, 'src', 'e.mjs'));
    rmSync(path.join(copy, 'tests', 'e.fixture-test.mjs'));
    const result = drive(copy, {
      changed: ['src/e.mjs', 'tests/e.fixture-test.mjs'],
    });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('gate-select: 0 of 3 test files selected');
    expect(result.output).toContain(NO_COVERAGE_SET);
    expect(result.output).not.toContain('no coverage in lcov.info');
  });

  it('(m) runs the test of a renamed file and reports the new name', () => {
    const copy = copyProject();
    renameSync(
      path.join(copy, 'src', 'e.mjs'),
      path.join(copy, 'src', 'e2.mjs'),
    );
    edit(copy, 'tests/e.fixture-test.mjs', '../src/e.mjs', '../src/e2.mjs');
    const result = drive(copy, {
      changed: ['src/e.mjs', 'src/e2.mjs', 'tests/e.fixture-test.mjs'],
    });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('e.fixture-test.mjs');
    expect(sourceFiles(lcov(copy))).toEqual(['src/e2.mjs']);
    expect(result.output).toContain('coverage floor: OK (1 changed files)');
    expect(result.output).not.toContain('no coverage in lcov.info');
  });

  it.each(GLOB_NAMES)('(s) finds a tested changed file named %s', (name) => {
    const copy = copyProject();
    addGlobNamed(copy, name);
    const result = drive(copy, { changed: [`src/${name}`] });

    expect(result.status, result.output).toBe(0);
    expect(sourceFiles(lcov(copy))).toEqual([`src/${name}`]);
    expect(result.output).toContain('coverage floor: OK (1 changed files)');
  });

  it.each(GLOB_NAMES)(
    '(y) fails an untested changed file named %s as unreached, not as missing',
    (name) => {
      const copy = copyProject();
      put(copy, `src/${name}`, UNTESTED);
      const result = drive(copy, { changed: ['src/a.mjs', `src/${name}`] });

      expect(result.status).toBe(1);
      expect(result.output).toContain(
        `no test reaches src/${name}; the full gate would fail it at 0%`,
      );
      expect(result.output).not.toContain('no test reaches src/a.mjs');
      expect(result.output).not.toContain('lowercase-drive');
    },
  );

  it('(o) runs the scripts config with no coverage', () => {
    const copy = copyProject();
    const result = drive(copy, {
      config: 'vitest.scripts.config.ts',
      coverage: false,
      changed: ['src/a.mjs'],
    });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(
      /gate-select: 1 of 3 test files selected \(1 by import graph, 0 by spawned script, 0 by rule\); no coverage$/m,
    );
    expect(result.output).toContain('scripts/a.fixture-test.mjs');
    expect(result.output).not.toContain('scripts/f.fixture-test.mjs');
    expect(result.output).not.toContain('coverage floor:');
    expect(existsSync(path.join(copy, 'coverage'))).toBe(false);
  });

  it('(p) never judges coverage for the scripts config', () => {
    const copy = copyProject();
    put(copy, 'src/c.mjs', UNTESTED);
    const result = drive(copy, {
      config: 'vitest.scripts.config.ts',
      coverage: false,
      changed: ['src/c.mjs'],
    });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('gate-select: 0 of 3 test files selected');
    expect(result.output).not.toContain('no test reaches');
    expect(result.output).not.toContain('coverage floor:');
  });
});

// The scripts stage beyond the import graph: the spawn tests whose named
// scripts reach a change, and the cases that run every test. The fixture's
// spawn test, scripts/s.fixture-test.mjs, names run-s.mjs, which imports
// deep-s.mjs.
describe('gate-select, the scripts stage, through drive.mjs', () => {
  /** runGateSelect over the fixture's scripts config, with no coverage. */
  const scriptsStage = (copy, options) =>
    drive(copy, {
      config: 'vitest.scripts.config.ts',
      coverage: false,
      ...options,
    });

  it('runs the spawn test whose script reaches the changed file, and no other', () => {
    const copy = copyProject();
    const result = scriptsStage(copy, { changed: ['scripts/deep-s.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 1 of 3 test files selected (0 by import graph, 1 by spawned script, 0 by rule); no coverage',
    );
    expect(result.output).toContain('scripts/s.fixture-test.mjs');
    expect(result.output).not.toContain('scripts/a.fixture-test.mjs');
    expect(result.output).not.toContain('scripts/f.fixture-test.mjs');
  });

  // Only the scripts-spawn project's tests are followed: a test in
  // scripts-main starts no child, so a script name in it is only a word.
  it('follows the script names of the spawn project alone', () => {
    const copy = copyProject();
    edit(
      copy,
      'scripts/f.fixture-test.mjs',
      "describe('scripts f', () => {",
      "const UNRUN = 'run-s.mjs';\n\ndescribe(`scripts f, ${UNRUN}`, () => {",
    );
    const result = scriptsStage(copy, { changed: ['scripts/deep-s.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 1 of 3 test files selected (0 by import graph, 1 by spawned script, 0 by rule)',
    );
    expect(result.output).not.toContain('scripts/f.fixture-test.mjs');
  });

  it.each([
    [
      'a spawn test a rule also names, as spawned',
      { changed: ['scripts/deep-s.mjs'] },
      ['scripts/s.fixture-test.mjs'],
      '(0 by import graph, 1 by spawned script, 0 by rule)',
    ],
    [
      'a spawn test the graph also reaches, by the graph',
      { changed: ['scripts/s.fixture-test.mjs', 'scripts/deep-s.mjs'] },
      [],
      '(1 by import graph, 0 by spawned script, 0 by rule)',
    ],
  ])('counts %s', (_what, { changed }, extraTests, how) => {
    const copy = copyProject();
    const result = scriptsStage(copy, { changed, extraTests });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      `gate-select: 1 of 3 test files selected ${how}; no coverage`,
    );
  });

  it('runs what the graph and the spawned script select, though that is over half', () => {
    const copy = copyProject();
    const result = scriptsStage(copy, {
      changed: ['src/a.mjs', 'scripts/deep-s.mjs'],
    });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 2 of 3 test files selected (1 by import graph, 1 by spawned script, 0 by rule); no coverage',
    );
    expect(result.output).not.toContain('more than half');
    expect(result.output).toMatch(/Test Files\s+2 passed \(2\)/);
    expect(result.output).not.toContain('scripts/f.fixture-test.mjs');
  });

  it.each([
    [
      'a changed scripts path is gone',
      'scripts/gone.mjs',
      'scripts/gone.mjs is gone',
      {},
    ],
    [
      'no rule names a changed data file',
      'scripts/_lib/demo-table.json',
      'no rule names scripts/_lib/demo-table.json',
      { 'scripts/_lib/demo-table.json': '{}\n' },
    ],
  ])('runs every test, and says why, when %s', (_what, file, reason, added) => {
    const copy = copyProject();
    for (const [name, text] of Object.entries(added)) {
      mkdirSync(path.join(copy, path.dirname(name)), { recursive: true });
      put(copy, name, text);
    }
    const result = scriptsStage(copy, { changed: [file, 'src/a.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      `gate-select: 3 of 3 test files selected (${reason}, so all of them); no coverage`,
    );
    expect(result.output).toMatch(/Test Files\s+3 passed \(3\)/);
  });

  // spawnTestsReaching throws on a hook it cannot read: a listed test that
  // declares one (DECLARED_SPAWNS) stands in for that. The gone hook runs every
  // test, and the spawned-script walk is not made.
  it('does not walk the spawned scripts when it runs every test anyway', () => {
    const copy = copyProject();
    mkdirSync(path.join(copy, 'scripts/_lib'));
    put(
      copy,
      'scripts/_lib/pre-push.test.mjs',
      "/* global describe, it, expect */\n\ndescribe('push', () => {\n  it('passes', () => {\n    expect(1).toBe(1);\n  });\n});\n",
    );
    edit(
      copy,
      'vitest.scripts.config.ts',
      "include: ['scripts/s.fixture-test.mjs'],",
      "include: ['scripts/s.fixture-test.mjs', 'scripts/_lib/pre-push.test.mjs'],",
    );
    const result = scriptsStage(copy, { changed: ['.githooks/pre-push'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 4 of 4 test files selected (.githooks/pre-push is gone, so all of them); no coverage',
    );
  });

  it('fails a rule that names no test file before it looks for a reason', () => {
    const copy = copyProject();
    const result = scriptsStage(copy, {
      changed: ['scripts/gone.mjs'],
      extraTests: ['scripts/nope.fixture-test.mjs'],
    });

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'gate-select: rule test scripts/nope.fixture-test.mjs matches no test file',
    );
    expect(result.output).not.toContain('is gone');
    expect(result.output).not.toContain('Test Files');
  });
});

// An app lane chain's gate-select asks to leave instead of running what the lane
// should not take (gate-select.mjs, appLaneLeaveReason). The fixture's
// api/spawned.mjs is reached only through deep-s.mjs, which the spawn test's
// run-s.mjs imports.
describe('gate-select in the small lane, through drive.mjs', () => {
  /** runGateSelect over the fixture's scripts config, as the lane runs it. */
  const scriptsLane = (copy, options) =>
    drive(copy, {
      config: 'vitest.scripts.config.ts',
      coverage: false,
      lane: 'app',
      stage: 'scripts-vitest',
      ...options,
    });
  /** runGateSelect over the fixture's app config, as the lane runs it. */
  const appLane = (copy, options, limit) =>
    drive(copy, { lane: 'app', stage: 'vitest', ...options }, limit);
  const WHOLE_APP = leaveLine(
    'vitest',
    'the whole vitest suite would run (more than half the test files are selected)',
  );

  it('asks to leave, and runs no test, when the spawned script reaches a spawn test', () => {
    const copy = copyProject();
    const result = scriptsLane(copy, { changed: ['api/spawned.mjs'] });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(
      'gate-select: 1 of 3 test files selected (0 by import graph, 1 by spawned script, 0 by rule); no coverage',
    );
    expect(result.output.split(/\r?\n/)).toContain(
      leaveLine(
        'scripts-vitest',
        'the selection holds the spawn test scripts/s.fixture-test.mjs',
      ),
    );
    expect(result.output).not.toMatch(BANNER);
    expect(result.output).not.toContain('Test Files');
  });

  it('asks to leave when the scripts stage would run every test', () => {
    const copy = copyProject();
    const result = scriptsLane(copy, { changed: ['scripts/gone.mjs'] });

    expect(result.status, result.output).toBe(1);
    expect(result.output.split(/\r?\n/)).toContain(
      leaveLine(
        'scripts-vitest',
        'the whole scripts-vitest suite would run (scripts/gone.mjs is gone)',
      ),
    );
    expect(result.output).not.toMatch(BANNER);
  });

  it('asks to leave before the app stage runs every test', () => {
    const copy = copyProject();
    const result = appLane(copy, { changed: ['src/shared.mjs'] });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('gate-select: 3 of 4 test files selected');
    expect(result.output.split(/\r?\n/)).toContain(WHOLE_APP);
    expect(result.output).not.toContain('so all of them run');
    expect(result.output).not.toMatch(BANNER);
  });

  it('runs a selection that has nothing to leave for', () => {
    const copy = copyProject();
    const result = appLane(copy, { changed: ['src/a.mjs'] });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('coverage floor: OK (1 changed files)');
    expect(result.output).not.toContain('"leave"');
  });

  // The timer that ends a held process takes the exit code of the run. An
  // object there makes process.exit throw, with a stack in the gate log.
  it('ends a leave that leaves a handle open, with exit code 1 and no error', () => {
    const copy = copyProject();
    holdProcessOpen(copy);
    const result = appLane(
      copy,
      { changed: ['src/shared.mjs'] },
      HELD_OPEN_LIMIT,
    );

    expect(result.status, result.output).toBe(1);
    expect(result.output.split(/\r?\n/)).toContain(WHOLE_APP);
    expect(result.output).not.toContain('ERR_INVALID_ARG_TYPE');
  });
});

describe('gate-select, through the CLI', () => {
  it('(n) reads the plan record and runs its changed paths', () => {
    const copy = gitCopy();
    const missing = cli(copy, 'vitest');
    expect(missing.status).toBe(1);
    expect(missing.output).toContain(
      'gate-select: no plan on record for this run; run npm run review',
    );

    recordPlan(copy, { paths: ['public/x.txt'] });
    const result = cli(copy, 'vitest');
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('gate-select: 0 of 4 test files selected');
    expect(result.output).toContain(NO_COVERAGE_SET);
  });

  it('(q) leaves the app stage tests of the plan out of the scripts stage', () => {
    const copy = gitCopy();
    recordPlan(copy, {
      paths: ['src/a.mjs'],
      extraTests: ['api/__tests__/nope.test.ts', 'scripts/f.fixture-test.mjs'],
    });
    const result = cli(copy, 'scripts-vitest');

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 2 of 3 test files selected (1 by import graph, 0 by spawned script, 1 by rule); no coverage',
    );
    expect(result.output).toContain('scripts/a.fixture-test.mjs');
    expect(result.output).toContain('scripts/f.fixture-test.mjs');
    expect(result.output).not.toContain('scripts/s.fixture-test.mjs');
    expect(result.output).not.toContain('matches no test file');
    expect(result.output).toContain('no coverage');
  });

  it.each([
    ['vitest', 'src/a.mjs', addSpawnProject, 'tests/a.fixture-test.mjs'],
    [
      'scripts-vitest',
      'api/spawned.mjs',
      () => {},
      'scripts/s.fixture-test.mjs',
    ],
  ])(
    'writes a leave request and exits 1 when a %s run in the lane selects a spawn test',
    (stage, changed, prepare, spawnTest) => {
      const copy = gitCopy();
      prepare(copy);
      recordPlan(copy, { paths: [changed], lane: 'app' });
      const result = cli(copy, stage);

      const reason = `the selection holds the spawn test ${spawnTest}`;
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(
        `gate-select: leaving the small lane: ${reason}`,
      );
      expect(leaveRequest(copy)).toEqual({ stage, reason });
      expect(result.output).not.toMatch(BANNER);
    },
  );

  it('runs a small lane selection that holds only the build-file-set test', () => {
    const copy = gitCopy();
    const name = 'scripts/_lib/vercel-build-file-set.test.mjs';
    mkdirSync(path.join(copy, 'scripts/_lib'));
    put(
      copy,
      name,
      "/* global describe, it, expect */\n\ndescribe('build file set', () => {\n  it('passes', () => {\n    expect(1).toBe(1);\n  });\n});\n",
    );
    edit(
      copy,
      'vitest.scripts.config.ts',
      "include: ['scripts/s.fixture-test.mjs'],",
      `include: ['scripts/s.fixture-test.mjs', '${name}'],`,
    );
    recordPlan(copy, {
      paths: ['public/x.txt'],
      extraTests: [name],
      lane: 'app',
    });
    const result = cli(copy, 'scripts-vitest');

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      'gate-select: 1 of 4 test files selected (0 by import graph, 0 by spawned script, 1 by rule); no coverage',
    );
    expect(result.output).toMatch(/Test Files\s+1 passed \(1\)/);
    expect(leaveRequest(copy)).toBeNull();
  });

  it('runs a spawn test as before when no lane is on record', () => {
    const copy = gitCopy();
    recordPlan(copy, { paths: ['api/spawned.mjs'] });
    const result = cli(copy, 'scripts-vitest');

    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(/Test Files\s+1 passed \(1\)/);
    expect(result.output).not.toContain('leaving the small lane');
    expect(leaveRequest(copy)).toBeNull();
  });

  it('(r) refuses a stage it does not know', () => {
    const copy = gitCopy();
    const result = cli(copy, 'other');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'gate-select: unknown stage other; expected vitest or scripts-vitest',
    );
  });

  it('reports a corrupt plan record instead of running on it', () => {
    const copy = gitCopy();
    const where = git(copy, 'rev-parse', '--absolute-git-dir');
    writeFileSync(path.join(where, 'review-gate-plan.json'), '{not json');
    const result = cli(copy, 'vitest');

    expect(result.status).toBe(1);
    expect(result.output).toContain('gate-select: corrupt plan record');
    expect(result.output).not.toContain('Test Files');
  });

  it('prints the stack of an error it catches after the message line, which stays the first line of stderr', () => {
    const copy = gitCopy();
    const where = git(copy, 'rev-parse', '--absolute-git-dir');
    writeFileSync(path.join(where, 'review-gate-plan.json'), '{not json');
    const result = cli(copy, 'vitest');

    expect(result.status).toBe(1);
    // review-summary keys on this line, as the failure reason of the stage
    const lines = result.stderr.split(/\r?\n/);
    expect(lines[0]).toMatch(/^gate-select: corrupt plan record /);
    // the stack follows it: its header, then at least one frame
    expect(lines[1]).toMatch(/^Error: corrupt plan record /);
    expect(lines.slice(2).some((line) => /^\s+at \S/.test(line))).toBe(true);
  });

  it.runIf(process.platform === 'win32')(
    '(f) selects and covers from a working directory with a lowercase drive letter',
    () => {
      const copy = gitCopy();
      const lower = copy.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
      // The case means nothing unless the child sees the lowercase letter.
      expect(lower).not.toBe(copy);
      expect(node(['-p', 'process.cwd()'], lower).output.trim()).toBe(lower);

      recordPlan(copy, { paths: ['src/a.mjs'] });
      const result = cli(copy, 'vitest', lower);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain(
        'gate-select: 1 of 4 test files selected',
      );
      expect(result.output).toContain('a.fixture-test.mjs');
      expect(result.output).not.toContain('b.fixture-test.mjs');
      expect(sourceFiles(lcov(copy))).toEqual(['src/a.mjs']);

      // A changed test file selects itself, which Vitest compares with the
      // drive letter's case.
      recordPlan(copy, { paths: ['tests/d.fixture-test.mjs'] });
      const own = cli(copy, 'vitest', lower);
      expect(own.status, own.output).toBe(0);
      expect(own.output).toContain('gate-select: 1 of 4 test files selected');
      expect(own.output).toContain('d.fixture-test.mjs');
      expect(own.output).not.toContain('a.fixture-test.mjs');
    },
  );
});
