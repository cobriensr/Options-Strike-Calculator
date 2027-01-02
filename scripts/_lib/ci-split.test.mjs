// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import * as prettier from 'prettier';
import { beforeAll, describe, expect, it } from 'vitest';
import base from '../../vite.config.ts';
import shard from '../../vitest.shard.config.ts';
import { GATE_JOBS, TAG_PREFIX, WORKFLOW } from './full-gate-verdict.mjs';
import { AREA_PATTERNS, TOOLING_PATTERNS, classifyPath } from './gate-plan.mjs';

/**
 * Guards for the CI test split: what the split's workflow and config rely on
 * stays true. This file grows by phase (the Vitest shard config and the
 * ci.yml split add their blocks), and the first block is the ignore lists:
 * gate-tiers' docs and python plans run no JS checks, so CI's Prettier
 * `--check` and ESLint must skip the same folders or CI fails on files the
 * local gate never looks at.
 * Spec: docs/superpowers/specs/2026-12-05-ci-test-split-design.md, "Kept in
 * step by a test", "Folders the local gate never formats" and "Gate-tiers
 * classification fixes in the same work".
 *
 * The last blocks hold `.github/workflows/full-gate.yml`, the full gate on
 * GitHub's Windows runners, to `review:steps` too (spec:
 * docs/superpowers/specs/2026-12-31-github-full-gates-design.md).
 */

// vitest runs from the repo root (same convention as eslint-api-guard.test.mjs).
const ROOT = process.cwd();

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
// review:steps between its `&&` separators; spec segment k is SEGMENTS[k - 1].
const SEGMENTS = pkg.scripts['review:steps'].split('&&').map((s) => s.trim());
// The extensions in the Prettier segment's glob, "**/*.{ts,tsx,js,jsx,mjs,cjs}"
// (read with indexOf: sonarjs/slow-regex rejects the `\{([^}]+)\}` form).
const PRETTIER_SEGMENT = SEGMENTS.find((s) => s.startsWith('prettier '));
const EXTS = PRETTIER_SEGMENT.slice(
  PRETTIER_SEGMENT.indexOf('{') + 1,
  PRETTIER_SEGMENT.indexOf('}'),
).split(',');
// One probe per Prettier extension under each folder the docs and python areas
// name as `<dir>/**`, kept when the probe classifies there. The none area is
// left out on purpose (spec, "Folders the local gate never formats").
const NON_JS_PROBES = [...AREA_PATTERNS.docs, ...AREA_PATTERNS.python]
  .map((p) => /^([^*/]+)\/\*\*$/.exec(p)?.[1])
  .filter(Boolean)
  .flatMap((dir) => EXTS.map((ext) => `${dir}/probe.${ext}`))
  .filter((rel) => ['docs', 'python'].includes(classifyPath(rel)));
const NON_JS_DIRS = ['docs', 'pine', 'ml', 'sidecar', 'uw-stream', 'nightly'];

describe('JS and TS in the folders whose local plan runs no JS checks', () => {
  let eslint;
  // The extensions ESLint lints under src/. isPathIgnored is also true for a
  // file no config block matches (eslint/lib/eslint/eslint.js:1376-1380).
  const linted = [];
  // ESLint loads eslint.config.ts on its first call, not in the constructor:
  // 2.8 s idle and up to 85 s on a loaded box (eslint-api-guard.test.mjs:141-148),
  // past the 15 s test timeout. So the first calls happen here.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: ROOT });
    for (const ext of EXTS) {
      if (!(await eslint.isPathIgnored(`src/probe.${ext}`))) linted.push(ext);
    }
  }, 300_000);
  it('reads the six extensions from the Prettier glob', () => {
    expect([...EXTS].sort()).toEqual(['cjs', 'js', 'jsx', 'mjs', 'ts', 'tsx']);
  });
  // No eslint.config.ts block matches .jsx, so ESLint reads every .jsx as
  // ignored and its half of the check can't fail there. A config that starts
  // linting .jsx fails this pin and brings .jsx into the check.
  it('ESLint lints every Prettier extension but jsx', () => {
    expect([...linted].sort()).toEqual(['cjs', 'js', 'mjs', 'ts', 'tsx']);
  });
  it('keeps all six probes under each non-JS folder and none under scripts/', () => {
    for (const dir of NON_JS_DIRS) {
      expect(
        NON_JS_PROBES.filter((rel) => rel.startsWith(`${dir}/`)),
      ).toHaveLength(EXTS.length);
    }
    expect(NON_JS_PROBES.filter((rel) => rel.startsWith('scripts/'))).toEqual(
      [],
    );
  });
  it.each(NON_JS_PROBES)(
    '%s is ignored by Prettier, and by ESLint where it lints',
    async (rel) => {
      expect(
        (await prettier.getFileInfo(rel, { ignorePath: '.prettierignore' }))
          .ignored,
      ).toBe(true);
      if (linted.includes(path.extname(rel).slice(1))) {
        expect(await eslint.isPathIgnored(rel)).toBe(true);
      }
    },
  );
  // api/ml/ checks that the `ml` ignores match the top-level folder only.
  it.each(['src/probe.ts', 'scripts/probe.mjs', 'api/ml/probe.ts'])(
    '%s is still linted and formatted',
    async (rel) => {
      expect(await eslint.isPathIgnored(rel)).toBe(false);
      expect(
        (await prettier.getFileInfo(rel, { ignorePath: '.prettierignore' }))
          .ignored,
      ).toBe(false);
    },
  );
  it('leaves Markdown under docs/ to Prettier', async () => {
    expect(
      (
        await prettier.getFileInfo('docs/README.md', {
          ignorePath: '.prettierignore',
        })
      ).ignored,
    ).toBe(false);
  });
});

// The shard provider's path as vitest.shard.config.ts writes it: Vitest
// resolves it against the root (spec, Vitest 4.1.12, "The fix").
const PROVIDER = './scripts/_lib/vitest-shard-coverage.mjs';

describe('vitest.shard.config.ts', () => {
  it('is vite.config.ts with no thresholds, no reporters and the shard provider', () => {
    const { thresholds, ...coverage } = base.test.coverage;
    expect(thresholds).toBeDefined();
    expect(shard).toEqual({
      ...base,
      test: {
        ...base.test,
        coverage: {
          ...coverage,
          reporter: [],
          provider: 'custom',
          customProviderModule: PROVIDER,
        },
      },
    });
    expect(shard.test.coverage.thresholds).toBeUndefined();
  });
  it('leaves the imported base config intact', () => {
    expect(base.test.coverage.thresholds).toMatchObject({
      statements: expect.any(Number),
    });
    // check-coverage-floor reads coverage/lcov.info
    expect(base.test.coverage.reporter).toContain('lcovonly');
    expect(base.test.coverage.provider).toBe('v8');
  });
  it('names a provider module that exists', () => {
    expect(existsSync(path.join(ROOT, PROVIDER))).toBe(true);
  });
});

/** A workflow's lines that say something: no blank line, no comment line. */
function codeLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
}

/**
 * A line reader for one job of a workflow, test-local on purpose: no YAML
 * parser is installed, and adding one means two `global` files and new audit
 * surface. It reads the forms the spec's "How the test reads ci.yml" names and
 * throws `<file> job <id>: <what>` on any other, so a reformatted workflow
 * fails here loudly instead of reading as something it is not (in the style of
 * `ciJobField` in deploy-gate.test.mjs).
 *
 * The job runs from its two-space `<id>:` line to the next line indented two
 * spaces or less. Blank lines and comment lines are dropped first, so neither
 * ends a job. Then, by indent:
 * - 4 spaces: a job key, wherever it sits. `name:`, `needs:`, `if:`,
 *   `runs-on:` and `timeout-minutes:` are kept, `steps:` opens the step list,
 *   `env:` opens a block of entries, and any other key closes the section (its
 *   deeper lines are skipped), apart from `fail-fast:` and `shard:` under
 *   `strategy:` (the latter under `matrix:`). A matrix `include:` or
 *   `exclude:` throws, because the shard list would no longer be what runs.
 * - 6 spaces, under `env:`: an entry, `KEY: value`.
 * - 6 spaces, in the step list: `- ` opens a step, and the text after the dash
 *   is that step's first key.
 * - 8 spaces: a step key. `name`, `id`, `uses`, `run`, `if`, `env` and
 *   `timeout-minutes` are kept, the rest skipped.
 * - 10 spaces: an entry of the step key above it, kept under `with:` and
 *   `env:`.
 *
 * A job's `if:` or `needs:`, or a step's `run:` or `if:`, that goes on to a
 * deeper line throws: YAML joins the two, and the reader would keep the first.
 *
 * A key the job doesn't set is absent from the result, never defaulted.
 * `required` names the job keys that must be there; the ci.yml jobs this file
 * reads all set `needs:` and `if:`.
 *
 * @returns {{ name?: string, needs?: string[], if?: string, runsOn?: string,
 *   timeout?: number, env?: Record<string, string>, failFast?: boolean,
 *   shards?: number[], steps: Array<{ name?: string, id?: string,
 *   uses?: string, run?: string, if?: string, timeout?: number,
 *   env?: Record<string, string>, with: Record<string, string> }> }}
 */
function readCiJob(
  text,
  id,
  { file = 'ci.yml', required = ['needs', 'if'] } = {},
) {
  const fail = (what) => new Error(`${file} job ${id}: ${what}`);
  const lines = codeLines(text);
  const start = lines.indexOf(`  ${id}:`);
  if (start === -1) throw fail('not found');

  const job = { steps: [] };
  const at = { section: '', matrix: false, step: undefined, key: '' };
  for (const line of lines.slice(start + 1)) {
    const indent = line.length - line.trimStart().length;
    if (indent <= 2) break;
    const content = line.trim();
    if (indent === 4) readJobKey(content, job, at, fail);
    else if (at.section === 'if' || at.section === 'needs') {
      throw fail(`${at.section} continues on another line`);
    } else if (at.section === 'strategy')
      readStrategy(indent, content, job, at, fail);
    else if (at.section === 'env') readEnvLine(indent, content, job, fail);
    else if (at.section === 'steps')
      readStepLine(indent, content, job, at, fail);
  }

  for (const key of required) {
    if (job[key] === undefined) throw fail(`has no ${key}:`);
  }
  if (job.steps.length === 0) throw fail('has no steps:');
  return job;
}

/**
 * The lines under one top-level key of a workflow, as written, without blank
 * and comment lines. It reads the block form alone, `<key>:` on its own line,
 * and throws on anything else.
 *
 * @returns {string[]}
 */
function readTopBlock(text, key, file = 'ci.yml') {
  const lines = codeLines(text);
  const start = lines.indexOf(`${key}:`);
  if (start === -1) throw new Error(`${file} ${key}: not found as a block`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith(' '));
  return end === -1 ? rest : rest.slice(0, end);
}

const BLOCK_SCALARS = new Set(['|', '>', '|-', '>-', '|+', '>+']);

/** `key: value` to [key, value], split at the first colon; null with no key. */
function splitKey(text) {
  const colon = text.indexOf(':');
  if (colon < 1) return null;
  return [text.slice(0, colon).trim(), text.slice(colon + 1).trim()];
}

/** One pair of surrounding quotes stripped. */
function unquote(value) {
  const quote = value.at(0);
  const quoted =
    value.length > 1 &&
    (quote === '"' || quote === "'") &&
    value.endsWith(quote);
  return quoted ? value.slice(1, -1) : value;
}

/** `[a, b]` to ['a', 'b']; null for anything but a one-line flow list. */
function flowList(value) {
  if (!value.startsWith('[') || !value.endsWith(']')) return null;
  const inner = value.slice(1, -1).trim();
  if (inner === '') return [];
  return inner.split(',').map((item) => unquote(item.trim()));
}

/** A value that must sit on its own line: not empty, not a block scalar. */
function oneLine(value, what, fail) {
  if (value === '' || BLOCK_SCALARS.has(value)) {
    throw fail(`${what} is not a one-line value`);
  }
  return unquote(value);
}

/** Digits only, as a number: `timeout-minutes: 20`. */
function wholeNumber(value, what, fail) {
  if (!/^\d+$/.test(value)) throw fail(`${what} is not a whole number`);
  return Number(value);
}

/** `true` or `false`, as a boolean. */
function readBoolean(value, what, fail) {
  if (value !== 'true' && value !== 'false') {
    throw fail(`${what} is not true or false`);
  }
  return value === 'true';
}

function readJobKey(content, job, at, fail) {
  const pair = splitKey(content);
  if (!pair) return;
  const [key, value] = pair;
  at.section = key;
  at.matrix = false;
  if (key === 'needs') {
    job.needs = flowList(value);
    if (!job.needs) throw fail('needs is not a one-line flow list');
  } else if (key === 'if') {
    job.if = oneLine(value, 'if', fail);
  } else if (key === 'name') {
    job.name = oneLine(value, 'name', fail);
  } else if (key === 'runs-on') {
    job.runsOn = oneLine(value, 'runs-on', fail);
  } else if (key === 'timeout-minutes') {
    job.timeout = wholeNumber(value, 'timeout-minutes', fail);
  } else if (key === 'env') {
    if (value !== '') throw fail('env is not a block of KEY: value lines');
    job.env = {};
  }
}

/** An `env:` entry, 6 spaces in; anything deeper is a continuation. */
function readEnvLine(indent, content, job, fail) {
  if (indent > 6) throw fail('env continues on another line');
  const pair = splitKey(content);
  if (!pair) return;
  if (BLOCK_SCALARS.has(pair[1])) {
    throw fail(`env ${pair[0]} is a block scalar`);
  }
  job.env[pair[0]] = unquote(pair[1]);
}

function readStrategy(indent, content, job, at, fail) {
  const pair = splitKey(content);
  if (!pair) return;
  if (indent === 6) {
    at.matrix = pair[0] === 'matrix';
    if (pair[0] === 'fail-fast') {
      job.failFast = readBoolean(pair[1], 'fail-fast', fail);
    }
  } else if (indent === 8 && at.matrix) {
    readMatrixKey(pair, job, fail);
  }
}

function readMatrixKey([key, value], job, fail) {
  if (key === 'include' || key === 'exclude') {
    throw fail(`matrix ${key} changes which shards run`);
  }
  if (key !== 'shard') return;
  const list = flowList(value);
  if (!list?.every((item) => /^\d+$/.test(item))) {
    throw fail('shard is not a one-line flow list of numbers');
  }
  job.shards = list.map(Number);
}

function readStepLine(indent, content, job, at, fail) {
  if (indent === 6 && content.startsWith('-')) {
    at.step = { with: {} };
    job.steps.push(at.step);
    readStepKey(content.slice(1).trim(), at, fail);
  } else if (indent === 8) {
    readStepKey(content, at, fail);
  } else if (indent > 8 && (at.key === 'run' || at.key === 'if')) {
    throw fail(`${at.key} continues on another line`);
  } else if (indent === 10 && at.step) {
    readStepEntry(content, at, fail);
  } else if (indent > 10 && at.key === 'env') {
    throw fail('step env continues on another line');
  }
}

function readStepKey(text, at, fail) {
  const pair = at.step ? splitKey(text) : null;
  at.key = pair ? pair[0] : '';
  if (!pair || !at.step) return;
  if (at.key === 'uses') at.step.uses = unquote(pair[1]);
  else if (at.key === 'name') {
    at.step.name = oneLine(pair[1], 'step name', fail);
  } else if (at.key === 'id') at.step.id = oneLine(pair[1], 'step id', fail);
  else if (at.key === 'run') at.step.run = oneLine(pair[1], 'run', fail);
  else if (at.key === 'if') at.step.if = oneLine(pair[1], 'step if', fail);
  else if (at.key === 'timeout-minutes') {
    at.step.timeout = wholeNumber(pair[1], 'step timeout-minutes', fail);
  } else if (at.key === 'env') {
    if (pair[1] !== '') {
      throw fail('step env is not a block of KEY: value lines');
    }
    at.step.env = {};
  }
}

function readStepEntry(content, at, fail) {
  const block =
    at.key === 'with' || at.key === 'env' ? at.step[at.key] : undefined;
  const pair = block ? splitKey(content) : null;
  if (!pair) return;
  if (BLOCK_SCALARS.has(pair[1])) {
    throw fail(`${at.key} ${pair[0]} is a block scalar`);
  }
  block[pair[0]] = unquote(pair[1]);
}

// A job in the shape ci.yml keeps for the jobs this file reads, with keys the
// reader skips (a step's `shell:` and a matrix `os:`) mixed in among the ones
// it reads. A second job follows it.
const JOB_X = [
  'jobs:',
  '  x:',
  '    name: Job X',
  '    needs: [changes, app]',
  "    if: a == 'b'",
  '    runs-on: ubuntu-latest',
  '    env:',
  '      FORCE: true',
  '    strategy:',
  '      fail-fast: false',
  '      matrix:',
  '        os: [linux]',
  '        shard: [1, 2]',
  '    steps:',
  '      - uses: actions/upload-artifact@v7',
  '        if: always()',
  '        with:',
  '          name: blob-${{ matrix.shard }}',
  "          retention-days: '7'",
  '      - name: Install',
  '        id: install',
  '        timeout-minutes: 5',
  '        shell: bash',
  '        env:',
  '          TOKEN: abc',
  "          TEMP: '${{ runner.temp }}'",
  '        run: npm ci',
  '      - run: "npm test"',
  '  y:',
  '    needs: [x]',
  '    if: z',
  '    steps:',
  '      - run: other',
];
const JOB_X_RESULT = {
  name: 'Job X',
  needs: ['changes', 'app'],
  if: "a == 'b'",
  runsOn: 'ubuntu-latest',
  env: { FORCE: 'true' },
  failFast: false,
  shards: [1, 2],
  steps: [
    {
      uses: 'actions/upload-artifact@v7',
      if: 'always()',
      with: { name: 'blob-${{ matrix.shard }}', 'retention-days': '7' },
    },
    {
      name: 'Install',
      id: 'install',
      run: 'npm ci',
      timeout: 5,
      env: { TOKEN: 'abc', TEMP: '${{ runner.temp }}' },
      with: {},
    },
    { run: 'npm test', with: {} },
  ],
};
// The least a job needs to read: the tests that break one form start here.
const lf = (lines) => lines.join('\n');
const jobX = (...body) => lf(['jobs:', '  x:', ...body]);
const NEEDS = '    needs: [a]';
const IF = '    if: cond';
const STEPS = ['    steps:', '      - run: one'];

describe('readCiJob', () => {
  it('reads needs, if, shards and steps', () => {
    expect(readCiJob(lf(JOB_X), 'x')).toEqual(JOB_X_RESULT);
  });
  // Values unlike JOB_X's: a plain name that holds an expression, quoted and
  // plain env values (one with a colon in it), a true fail-fast, and steps that
  // open on `if:` and on `name:`.
  it("reads name, timeout, env, fail-fast and a step's if and timeout", () => {
    const text = jobX(
      '    name: App Tests (${{ matrix.shard }}/4)',
      NEEDS,
      IF,
      '    timeout-minutes: 20',
      '    strategy:',
      '      fail-fast: true',
      '      matrix:',
      '        shard: [1, 2, 3, 4]',
      '    env:',
      '      FORCE: true',
      "      NODE_OPTIONS: '--max-old-space-size=6144'",
      '      URL: "http://a:b"',
      '    steps:',
      '      - if: failure()',
      '        run: one',
      '      - name: Slow',
      '        timeout-minutes: 15',
      '        run: two',
    );
    expect(readCiJob(text, 'x')).toEqual({
      name: 'App Tests (${{ matrix.shard }}/4)',
      needs: ['a'],
      if: 'cond',
      timeout: 20,
      failFast: true,
      shards: [1, 2, 3, 4],
      env: {
        FORCE: 'true',
        NODE_OPTIONS: '--max-old-space-size=6144',
        URL: 'http://a:b',
      },
      steps: [
        { if: 'failure()', run: 'one', with: {} },
        { name: 'Slow', timeout: 15, run: 'two', with: {} },
      ],
    });
  });
  // toStrictEqual: a key the job doesn't set is absent, not undefined or a
  // default, so a pin on `failFast` can't pass because the reader filled it in.
  it("leaves out a name, timeout, env or fail-fast the job doesn't set", () => {
    expect(readCiJob(lf(JOB_X), 'y')).toStrictEqual({
      needs: ['x'],
      if: 'z',
      steps: [{ run: 'other', with: {} }],
    });
  });
  it('reads an env: with no entries as empty', () => {
    const text = jobX(NEEDS, IF, '    env:', ...STEPS);
    expect(readCiJob(text, 'x').env).toEqual({});
  });
  it('reads a CRLF file the same as LF', () => {
    expect(readCiJob(`${JOB_X.join('\r\n')}\r\n`, 'x')).toEqual(JOB_X_RESULT);
  });
  it('reads the job that is named, to the next job', () => {
    expect(readCiJob(lf(JOB_X), 'y')).toEqual({
      needs: ['x'],
      if: 'z',
      steps: [{ run: 'other', with: {} }],
    });
  });
  it('skips comment lines, at any indent, and blank lines', () => {
    const noisy = JOB_X.flatMap((line) => [line, '', '# a: b']);
    noisy.splice(
      noisy.indexOf("          retention-days: '7'"),
      0,
      '          # name: nope',
      '        # run: npm test',
      '    # needs: [x]',
      '  # y: z',
    );
    expect(readCiJob(lf(noisy), 'x')).toEqual(JOB_X_RESULT);
  });
  it('reads past a blank line inside a job', () => {
    const text = jobX(
      NEEDS,
      '    steps:',
      '      - run: one',
      '',
      '      - run: two',
      '',
      '    if: later',
    );
    expect(readCiJob(text, 'x')).toEqual({
      needs: ['a'],
      if: 'later',
      steps: [
        { run: 'one', with: {} },
        { run: 'two', with: {} },
      ],
    });
  });
  it.each([
    [
      'after the step',
      [NEEDS, '    steps:', '      - run: one', '        if: always()', IF],
    ],
    [
      'before the step',
      [NEEDS, IF, '    steps:', '      - run: one', '        if: always()'],
    ],
  ])("reads the job-level if:, not a step's, written %s", (_, body) => {
    expect(readCiJob(jobX(...body), 'x').if).toBe('cond');
  });
  it('reads a job key placed after steps:', () => {
    const text = jobX(
      '    steps:',
      '      - uses: actions/checkout@v6',
      '        with:',
      '          fetch-depth: 1',
      '      - run: one',
      NEEDS,
      IF,
    );
    expect(readCiJob(text, 'x')).toEqual({
      needs: ['a'],
      if: 'cond',
      steps: [
        { uses: 'actions/checkout@v6', with: { 'fetch-depth': '1' } },
        { run: 'one', with: {} },
      ],
    });
  });
  it('ends the step list at the next job key', () => {
    const text = jobX(NEEDS, IF, ...STEPS, '    env:', '      - not a step');
    expect(readCiJob(text, 'x').steps).toEqual([{ run: 'one', with: {} }]);
  });
  it.each(['|', '>', '>-'])('throws on a block-scalar run: %s', (marker) => {
    const text = jobX(NEEDS, IF, '    steps:', `      - run: ${marker}`);
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*run/);
  });
  it('throws on a run: that continues on another line', () => {
    const text = jobX(NEEDS, IF, ...STEPS, '          and more');
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*run/);
  });
  it('throws on a block-list needs:', () => {
    const text = jobX('    needs:', '      - changes', IF, ...STEPS);
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*needs/);
  });
  it('throws on a block-list shard:', () => {
    const text = jobX(
      NEEDS,
      IF,
      '    strategy:',
      '      matrix:',
      '        shard:',
      '          - 1',
      ...STEPS,
    );
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*shard/);
  });
  it('throws on a shard: that is not a list of numbers', () => {
    const text = jobX(
      NEEDS,
      IF,
      '    strategy:',
      '      matrix:',
      '        shard: [a, b]',
      ...STEPS,
    );
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*shard/);
  });
  it('throws on a block-scalar job-level if:', () => {
    const text = jobX(NEEDS, '    if: >-', '      cond', ...STEPS);
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*if/);
  });
  it('throws on a block-scalar name', () => {
    const text = jobX('    name: >-', '      Job X', NEEDS, IF, ...STEPS);
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*name/);
  });
  it('throws on a timeout-minutes that is not a whole number', () => {
    const text = jobX(NEEDS, IF, '    timeout-minutes: soon', ...STEPS);
    expect(() => readCiJob(text, 'x')).toThrow(
      /ci.yml job x: timeout-minutes is not a whole number/,
    );
  });
  it("throws on a step's timeout-minutes that is not a whole number", () => {
    const text = jobX(NEEDS, IF, ...STEPS, '        timeout-minutes: 1.5');
    expect(() => readCiJob(text, 'x')).toThrow(
      /ci.yml job x: step timeout-minutes is not a whole number/,
    );
  });
  it('throws on a fail-fast that is not true or false', () => {
    const text = jobX(
      NEEDS,
      IF,
      '    strategy:',
      '      fail-fast: ${{ vars.FAST }}',
      ...STEPS,
    );
    expect(() => readCiJob(text, 'x')).toThrow(
      /ci.yml job x: fail-fast is not true or false/,
    );
  });
  it('throws on a block-scalar env: value', () => {
    const text = jobX(
      NEEDS,
      IF,
      '    env:',
      '      A: |',
      '        x',
      ...STEPS,
    );
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*env A/);
  });
  it('throws on an env: value that continues on another line', () => {
    const text = jobX(NEEDS, IF, '    env:', '      A: one', '        two');
    expect(() => readCiJob(text, 'x')).toThrow(
      /ci.yml job x: env continues on another line/,
    );
  });
  it('throws on an env: that is not a block of entries', () => {
    const text = jobX(NEEDS, IF, '    env: { A: b }', ...STEPS);
    expect(() => readCiJob(text, 'x')).toThrow(
      /ci.yml job x: env is not a block/,
    );
  });
  it("throws on a block-scalar step's if:", () => {
    const text = jobX(NEEDS, IF, ...STEPS, '        if: >-', '          cond');
    expect(() => readCiJob(text, 'x')).toThrow(/ci.yml job x: .*step if/);
  });
  it('throws on a block-scalar with: value', () => {
    const text = jobX(
      NEEDS,
      IF,
      '    steps:',
      '      - uses: actions/setup-python@v6',
      '        with:',
      '          cache-dependency-path: |',
      '            a.txt',
    );
    expect(() => readCiJob(text, 'x')).toThrow(
      /ci.yml job x: .*with cache-dependency-path/,
    );
  });
  it.each([
    ['no needs:', [IF, ...STEPS], /ci.yml job x: .*needs/],
    ['no if:', [NEEDS, ...STEPS], /ci.yml job x: .*if/],
    ['no steps:', [NEEDS, IF], /ci.yml job x: .*steps/],
    ['an empty steps:', [NEEDS, IF, '    steps:'], /ci.yml job x: .*steps/],
  ])('throws when the job has %s', (_, body, message) => {
    expect(() => readCiJob(jobX(...body), 'x')).toThrow(message);
  });
  it('throws on a missing job', () => {
    expect(() => readCiJob(lf(JOB_X), 'nope')).toThrow(
      /ci.yml job nope: not found/,
    );
  });
  it('reads a job with no needs: or if: when neither is required', () => {
    const job = readCiJob(jobX(...STEPS), 'x', { required: [] });
    expect(job).toStrictEqual({ steps: [{ run: 'one', with: {} }] });
  });
  it('names the file it was given, and the keys it was told to require', () => {
    const options = { file: 'other.yml', required: ['runsOn'] };
    expect(() => readCiJob(jobX(...STEPS), 'x', options)).toThrow(
      'other.yml job x: has no runsOn:',
    );
  });
  it('reads a step env: with no entries as empty', () => {
    const text = jobX(NEEDS, IF, ...STEPS, '        env:');
    expect(readCiJob(text, 'x').steps[0].env).toEqual({});
  });
  it.each([
    ['runs-on:', ['    runs-on:', '      - self-hosted'], /runs-on/],
    ['step name', ['    steps:', '      - name: >-'], /step name/],
    ['step id', ['    steps:', '      - id: |'], /step id/],
    ['step env', ['    steps:', '      - env: { A: b }'], /step env is not a/],
    [
      'step env value',
      ['    steps:', '      - env:', '          A: |', '            x'],
      /env A is a block scalar/,
    ],
    [
      'step env continuation',
      ['    steps:', '      - env:', '          A: one', '            two'],
      /step env continues on another line/,
    ],
    [
      'run: that goes on 9 in',
      ['    steps:', '      - run: one', '         || true'],
      /run continues on another line/,
    ],
    [
      'run: that goes on 12 in',
      ['    steps:', '      - run: one', '            || true'],
      /run continues on another line/,
    ],
    [
      "step's if: that goes on 10 in",
      ['    steps:', '      - if: a', '          && b'],
      /if continues on another line/,
    ],
    [
      "job's if: that goes on",
      ['    if: a', '      && b'],
      /if continues on another line/,
    ],
    [
      'needs: that goes on',
      ['    needs: [a]', '      || b'],
      /needs continues on another line/,
    ],
    [
      'matrix exclude:',
      ['    strategy:', '      matrix:', '        exclude:'],
      /matrix exclude/,
    ],
    [
      'matrix include:',
      ['    strategy:', '      matrix:', '        include:'],
      /matrix include/,
    ],
  ])('throws on a %s it cannot read', (_what, body, message) => {
    const text = jobX(NEEDS, IF, ...body, ...STEPS);
    expect(() => readCiJob(text, 'x')).toThrow(message);
  });
});

describe('readTopBlock', () => {
  const WORKFLOW = lf([
    'name: X',
    '',
    'on:',
    '  push:',
    '# not a line of it',
    "    tags: ['a']",
    '',
    'permissions:',
    '  contents: read',
  ]);
  it('reads the lines under a key, to the next top-level key', () => {
    expect(readTopBlock(WORKFLOW, 'on')).toEqual([
      '  push:',
      "    tags: ['a']",
    ]);
  });
  it('reads the last key to the end of the file, CRLF too', () => {
    const crlf = WORKFLOW.replaceAll('\n', '\r\n');
    expect(readTopBlock(crlf, 'permissions')).toEqual(['  contents: read']);
  });
  it.each(['on: [push]', 'on: push'])('throws on "%s"', (line) => {
    expect(() => readTopBlock(line, 'on', 'x.yml')).toThrow(
      'x.yml on: not found as a block',
    );
  });
});

// ci.yml's jobs, read on demand so a reformatted job fails its own test.
const CI_YML = readFileSync(
  path.join(ROOT, '.github/workflows/ci.yml'),
  'utf8',
);
const ciJob = (id) => readCiJob(CI_YML, id);
const stepRuns = (job) =>
  job.steps.filter((step) => step.run !== undefined).map((step) => step.run);
const withOf = (job, uses) =>
  job.steps.find((step) => step.uses === uses)?.with;
const npx = (command) => command.replace(/^npx /, '');
const oneTo = (n) => Array.from({ length: n }, (_, i) => i + 1);
// Global Constraints: the `if:` the old app job had. Every push to main runs it.
const SHARED_IF =
  "(github.event_name == 'push' && github.ref == 'refs/heads/main') || needs.changes.outputs.app == 'true'";

describe('.github/workflows/ci.yml against review:steps', () => {
  it('review:steps is twelve segments, from clear to seal', () => {
    expect(SEGMENTS).toHaveLength(12);
    expect(SEGMENTS[0]).toBe('node scripts/review-gate.mjs clear');
    expect(SEGMENTS[11]).toBe('node scripts/review-gate.mjs seal');
  });
  it('segment 5 is the tooling syntax check', () => {
    expect(SEGMENTS[4]).toBe('node scripts/check-tooling-syntax.mjs');
  });
  // Segments 10 and 11: the marker that opens the summary's scripts zone, then
  // the scripts run under its own config. The marker has no CI step: CI shows
  // each job on its own.
  it('segment 10 is the scripts stage marker and segment 11 the scripts run', () => {
    expect(SEGMENTS[9]).toBe(
      'node scripts/review-gate.mjs stage scripts-vitest',
    );
    expect(SEGMENTS[10]).toBe('vitest run --config vitest.scripts.config.ts');
  });
  it('checks runs segments 2-7', () => {
    expect(stepRuns(ciJob('checks')).map(npx)).toEqual([
      'npm ci',
      ...SEGMENTS.slice(1, 7).map((segment) =>
        segment.replace('prettier --write', 'prettier --check'),
      ),
    ]);
  });
  // The hooks run under Python 3.14 on the owner's box, and ubuntu's own
  // `python3` is older: without this step the check would reject syntax that
  // works live.
  it('checks sets up Python 3.14 right before the tooling syntax check', () => {
    const { steps } = ciJob('checks');
    const at = steps.findIndex((step) => step.run === SEGMENTS[4]);
    expect(steps[at - 1]).toMatchObject({
      uses: 'actions/setup-python@v6',
      with: { 'python-version': '3.14' },
    });
  });
  it('each vitest shard runs segment 8 with the shard flags', () => {
    const n = ciJob('vitest').shards?.length;
    expect(stepRuns(ciJob('vitest'))).toEqual([
      'npm ci',
      `npx ${SEGMENTS[7]} --config vitest.shard.config.ts --shard=\${{ matrix.shard }}/${n} --reporter=default --reporter=blob --reporter=github-actions`,
    ]);
  });
  it('the scripts-vitest job runs segment 11', () => {
    expect(stepRuns(ciJob('scripts-vitest')).map(npx)).toEqual([
      'npm ci',
      SEGMENTS[10],
    ]);
  });
  it('app counts the blobs, merges them, then runs segment 9', () => {
    const n = ciJob('vitest').shards?.length;
    expect(stepRuns(ciJob('app'))).toEqual([
      'npm ci',
      `test "$(ls .vitest-reports | wc -l)" -eq ${n}`,
      `npx ${SEGMENTS[7]} --merge-reports`,
      SEGMENTS[8],
    ]);
  });
  it('the shard lists run 1..N', () => {
    const vitest = ciJob('vitest');
    expect(vitest.shards).toEqual(oneTo(vitest.shards.length));
    expect(vitest.shards.length).toBeGreaterThanOrEqual(2);
    const e2e = ciJob('e2e');
    const playwright = stepRuns(e2e).find((run) =>
      run.startsWith('npx playwright test'),
    );
    expect(playwright).toBeDefined();
    const count = /--shard=\$\{\{ matrix\.shard \}\}\/(\d+)/.exec(playwright);
    expect(count).not.toBeNull();
    expect(e2e.shards).toEqual(oneTo(Number(count[1])));
  });
  it('checks, vitest, scripts-vitest, app and audit share one if:', () => {
    const ids = ['checks', 'vitest', 'scripts-vitest', 'app', 'audit'];
    expect(ids.map((id) => ciJob(id).if)).toEqual(ids.map(() => SHARED_IF));
  });
  // checks, vitest and scripts-vitest need `changes` alone, so they start
  // together; e2e does not wait for the app jobs. The app job waits for the
  // scripts run too: the Deploy Gate reads its verdict, and a failing scripts
  // test must hold the deploy as it did when the app run held it.
  it('the needs lists are exact', () => {
    const ids = [
      'checks',
      'vitest',
      'scripts-vitest',
      'app',
      'e2e',
      'deploy-gate',
    ];
    expect(Object.fromEntries(ids.map((id) => [id, ciJob(id).needs]))).toEqual({
      checks: ['changes'],
      vitest: ['changes'],
      'scripts-vitest': ['changes'],
      app: ['changes', 'checks', 'vitest', 'scripts-vitest'],
      e2e: ['changes'],
      'deploy-gate': ['changes', 'app', 'e2e'],
    });
  });
  it("the artifact steps carry the spec's inputs", () => {
    expect(withOf(ciJob('vitest'), 'actions/upload-artifact@v7')).toEqual({
      name: 'vitest-blob-${{ matrix.shard }}',
      path: '.vitest-reports/',
      'include-hidden-files': 'true',
      'if-no-files-found': 'error',
      'retention-days': '7',
      overwrite: 'true',
    });
    expect(withOf(ciJob('app'), 'actions/download-artifact@v8')).toEqual({
      pattern: 'vitest-blob-*',
      'merge-multiple': 'true',
      path: '.vitest-reports/',
    });
    expect(withOf(ciJob('e2e'), 'actions/upload-artifact@v7')).toEqual({
      name: 'playwright-report-${{ matrix.shard }}',
      path: 'playwright-report/',
      'retention-days': '14',
      overwrite: 'true',
    });
  });
});

// Filter keys under the `changes` job's `filters: |` sit at this indent, and
// their entries deeper.
const FILTER_INDENT = 12;
const APP_KEY = `${' '.repeat(FILTER_INDENT)}app:`;

/** A value with a trailing YAML comment (whitespace, then `#`) cut off. */
function stripComment(value) {
  for (let i = 1; i < value.length; i++) {
    if (value[i] === '#' && /\s/.test(value[i - 1])) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value;
}

/**
 * The `changes` job's `app` path filter, read from the `            app:` line
 * as one `{ index, line, entry }` per entry: `index` is the line's place in
 * `text.split(/\r?\n/)`, `line` the line as written, and `entry` the pattern,
 * unquoted and without a trailing comment. Test-local, and in `readCiJob`'s
 * style: it reads the one form and throws `ci.yml app filter: <what>` on any
 * other, so a reformatted filter fails loudly instead of being misread.
 *
 * The block runs to the first line indented 12 spaces or less: the next
 * filter's key, or a shallower line when `app:` is the last filter. Blank
 * lines and comment lines, at any indent, are skipped and never end it. Every
 * other line must be `- <pattern>`. It throws when `app:` is missing, on a
 * line that is not an entry, and on a block with no entries (entries written
 * at the key's own indent, which is valid YAML, end it at once).
 *
 * @returns {Array<{ index: number, line: string, entry: string }>}
 */
function readAppFilter(text) {
  const fail = (what) => new Error(`ci.yml app filter: ${what}`);
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf(APP_KEY);
  if (start === -1) throw fail('not found');

  const rows = [];
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index];
    const content = line.trim();
    if (content === '' || content.startsWith('#')) continue;
    if (line.length - line.trimStart().length <= FILTER_INDENT) break;
    if (!content.startsWith('- ')) {
      throw fail(`line ${index + 1} is not an entry: ${content}`);
    }
    const entry = unquote(stripComment(content.slice(2).trim()));
    rows.push({ index, line, entry });
  }
  if (rows.length === 0) throw fail('has no entries');
  return rows;
}

const ML_KEY = `${' '.repeat(FILTER_INDENT)}ml:`;
const item = (value) => `${' '.repeat(FILTER_INDENT + 2)}- ${value}`;

describe('readAppFilter', () => {
  const entries = (text) => readAppFilter(text).map((row) => row.entry);

  it('reads each entry with its line index and its line as written', () => {
    const text = lf(['filters: |', APP_KEY, item("'a'"), item("'b/**'")]);
    expect(readAppFilter(text)).toEqual([
      { index: 2, line: item("'a'"), entry: 'a' },
      { index: 3, line: item("'b/**'"), entry: 'b/**' },
    ]);
  });
  it('stops at the next filter key', () => {
    const text = lf([APP_KEY, item('a'), ML_KEY, item('c')]);
    expect(entries(text)).toEqual(['a']);
  });
  // A filter the reviewer put between app: and ml: with a path the app filter
  // had lost: its entries were read as the app filter's, and the check passed.
  it('does not count a filter between app: and ml:', () => {
    const text = lf([
      APP_KEY,
      item('a'),
      `${' '.repeat(FILTER_INDENT)}python:`,
      item('b'),
      ML_KEY,
      item('c'),
    ]);
    expect(entries(text)).toEqual(['a']);
  });
  it('reads app: as the last filter and stops at a shallower line', () => {
    const text = lf([
      '          filters: |',
      APP_KEY,
      item('a'),
      item('b'),
      '      - run: next',
      item('c'),
    ]);
    expect(entries(text)).toEqual(['a', 'b']);
  });
  it('skips blank lines and comment lines, even at the key indent, and goes on', () => {
    const text = lf([
      APP_KEY,
      item('a'),
      '',
      `${' '.repeat(FILTER_INDENT)}# a comment at the key indent`,
      `${' '.repeat(FILTER_INDENT + 6)}# a deeper one`,
      item('b'),
      '',
      ML_KEY,
    ]);
    expect(readAppFilter(text).map((row) => [row.index, row.entry])).toEqual([
      [1, 'a'],
      [5, 'b'],
    ]);
  });
  it('reads single-quoted, double-quoted and bare entries', () => {
    const text = lf([APP_KEY, item("'one'"), item('"two"'), item('three/**')]);
    expect(entries(text)).toEqual(['one', 'two', 'three/**']);
  });
  it('strips a trailing comment, but not a # inside an entry', () => {
    const text = lf([
      APP_KEY,
      item("'a' # note"),
      item('b/** # note'),
      item("'c'\t# note"),
      item("'d#e'"),
      item('f#g'),
    ]);
    expect(entries(text)).toEqual(['a', 'b/**', 'c', 'd#e', 'f#g']);
  });
  it('reads a CRLF file the same as LF', () => {
    const text = lf([APP_KEY, item("'a'"), '', item('b'), ML_KEY]);
    expect(readAppFilter(text.replaceAll('\n', '\r\n'))).toEqual(
      readAppFilter(text),
    );
  });
  it('throws when there is no app: filter', () => {
    expect(() => readAppFilter(lf(['filters: |', ML_KEY, item('c')]))).toThrow(
      'ci.yml app filter: not found',
    );
  });
  // Valid compact YAML, but the reader ends the block at once: it would read
  // as no entries, and the real-files check would blame a missing entry.
  it('throws on a block whose entries sit at the key indent', () => {
    const flat = `${' '.repeat(FILTER_INDENT)}- a`;
    expect(() => readAppFilter(lf([APP_KEY, flat, ML_KEY]))).toThrow(
      'ci.yml app filter: has no entries',
    );
  });
  it.each(['foo: bar', '-a', '-'])(
    'throws on the line "%s" inside the block',
    (content) => {
      const bad = `${' '.repeat(FILTER_INDENT + 2)}${content}`;
      const text = lf([APP_KEY, item('a'), bad]);
      expect(() => readAppFilter(text)).toThrow(
        /ci.yml app filter: line 3 is not an entry/,
      );
    },
  );
});

// ci.yml's app filter, read on demand like ciJob, so a reformatted filter fails
// the tests that read it with `ci.yml app filter: ...` and not the whole file.
// appFilterRows has each entry with its line index; appFilter holds the
// patterns alone, and appFilterLines the lines as written, trimmed
// (`- 'src/**'`).
const appFilterRows = () => readAppFilter(CI_YML);
const appFilter = () => appFilterRows().map((row) => row.entry);
const appFilterLines = () => appFilterRows().map((row) => row.line.trim());

// A pull request that edits only the scripts Vitest config must still run the
// scripts-vitest job, which the app filter starts.
describe('.github/workflows/ci.yml app path filter', () => {
  it('is found, with src/** in it', () => {
    expect(appFilterLines()).toContain("- 'src/**'");
  });
  it('lists the scripts Vitest config right after the shard config', () => {
    const lines = appFilterLines();
    const at = lines.indexOf("- 'vitest.shard.config.ts'");
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]).toBe("- 'vitest.scripts.config.ts'");
  });
  // App Checks runs the tooling syntax check and Prettier over the tooling, so
  // a pull request that touches nothing else must still start it.
  it('lists every tooling pattern', () => {
    expect(appFilter()).toEqual(expect.arrayContaining([...TOOLING_PATTERNS]));
  });
});

// On a pull request the app jobs, which run the Vitest guard tests, start only
// when a changed file matches the `app:` filter. ci.yml's own comment, "The
// files below are read by a Vitest test (the `guarded` drift guards)", lists
// those files by hand, so this block fails when one of AREA_PATTERNS.guarded
// has no entry there: without it, deleting an entry would quietly stop pull
// requests from running that guard.
//
// An entry covers a pattern in two cases only: the strings are equal, or the
// entry is `<prefix>/**`, the prefix holds no glob character and the pattern
// sits under `<prefix>/`. A glob is never matched against another glob as a
// path (`a/*` matches the string `a/**` but not the path `a/b/c`), and no
// matcher is imported. When the check is unsure it fails, and the author adds
// a literal entry.
const DEEP_SUFFIX = '/**';
const GLOB_CHARS = /[*?[\]{}!]/;

/** Whether one `app:` filter entry covers one guarded pattern. */
function filterCovers(entry, pattern) {
  if (entry.startsWith('!')) return false;
  if (entry === pattern) return true;
  if (!entry.endsWith(DEEP_SUFFIX)) return false;
  const prefix = entry.slice(0, -DEEP_SUFFIX.length);
  return !GLOB_CHARS.test(prefix) && pattern.startsWith(`${prefix}/`);
}

/** The guarded patterns that no entry covers, in the order given. */
function uncoveredGuarded(guarded, entries) {
  return guarded.filter(
    (pattern) => !entries.some((entry) => filterCovers(entry, pattern)),
  );
}

describe('.github/workflows/ci.yml app path filter against the guarded area', () => {
  it('has a guarded area to check', () => {
    expect(AREA_PATTERNS.guarded.length).toBeGreaterThan(0);
  });
  it('covers every guarded pattern', () => {
    expect(
      uncoveredGuarded(AREA_PATTERNS.guarded, appFilter()),
      'add a literal entry, or a <dir>/** entry, for each of these to the app: filter in ci.yml',
    ).toEqual([]);
  });
  // Deletes the lines of the app: block that cover the pattern from ci.yml's
  // text, as editing the file would, and reads the edited text back. Only the
  // block's own lines go: `ml:` and the other filters list some of the same
  // paths, and deleting those would not test the app filter. toContain, not
  // toEqual([pattern]): a broad entry that covers two patterns drops both.
  it.each(AREA_PATTERNS.guarded)(
    'names %s once its app: lines are deleted from ci.yml',
    (pattern) => {
      const rows = appFilterRows();
      const covering = new Set(
        rows
          .filter((row) => filterCovers(row.entry, pattern))
          .map((row) => row.index),
      );
      expect(covering.size).toBeGreaterThan(0);
      const edited = CI_YML.split(/\r?\n/)
        .filter((_, index) => !covering.has(index))
        .join('\n');
      const left = readAppFilter(edited).map((row) => row.entry);
      expect(left).toHaveLength(rows.length - covering.size);
      expect(uncoveredGuarded(AREA_PATTERNS.guarded, left)).toContain(pattern);
    },
  );
  it('lists the patterns it finds uncovered in the order given', () => {
    expect(uncoveredGuarded(['b/x', 'a/y', 'c/z'], ['a/**'])).toEqual([
      'b/x',
      'c/z',
    ]);
  });

  it.each([
    ['an equal string', 'src/**', 'src/**'],
    ['an equal literal', 'nightly/Dockerfile', 'nightly/Dockerfile'],
    [
      'a file under a directory entry',
      '.github/**',
      '.github/workflows/ci.yml',
    ],
    ['a glob under a directory entry', 'ml/data/takeit/**', 'ml/data/takeit/*'],
  ])('filterCovers covers %s', (_what, entry, pattern) => {
    expect(filterCovers(entry, pattern)).toBe(true);
  });
  it.each([
    [
      'a name that only starts like the directory',
      '.github/**',
      '.githubx/a.yml',
    ],
    ['a single-star entry over a deeper path', 'ml/*', 'ml/a/b.py'],
    ['a negated entry', '!ml/**', 'ml/a.py'],
    ['a negated entry equal to the pattern', '!ml/a.py', '!ml/a.py'],
    ['a glob in the prefix', 'ml/*/**', 'ml/x/y.py'],
    ['two different literals', 'ml/a.py', 'ml/b.py'],
    ['a file entry over a path under its stem', 'src/ab.ts', 'src/ab/x.ts'],
    ['a directory entry over the bare directory name', 'ml/data/**', 'ml/data'],
    [
      'a deeper directory entry over a shallower glob',
      'ml/data/takeit/**',
      'ml/data/*',
    ],
  ])('filterCovers does not cover %s', (_what, entry, pattern) => {
    expect(filterCovers(entry, pattern)).toBe(false);
  });
  it.each([...'*?[]{}!'])('filterCovers rejects %s in the prefix', (char) => {
    expect(filterCovers(`ml/${char}x/**`, `ml/${char}x/y.py`)).toBe(false);
  });
});

// The settings the split's jobs carry beyond their steps (the plan's Global
// Constraints): what keeps a hung leg from holding the Deploy Gate for hours,
// a heavy leg from running out of heap, and one failing leg from hiding the
// others. A reformatted job fails in readCiJob, not as a pass.
describe('.github/workflows/ci.yml job settings', () => {
  const fromJobs = (ids, pick) =>
    Object.fromEntries(ids.map((id) => [id, pick(ciJob(id))]));

  // At least 3x the expected run, and below the old single job's 30.
  it('the split jobs keep their timeouts', () => {
    expect(
      fromJobs(
        ['checks', 'vitest', 'scripts-vitest', 'app', 'e2e'],
        (job) => job.timeout,
      ),
    ).toEqual({
      checks: 20,
      vitest: 20,
      'scripts-vitest': 20,
      app: 15,
      e2e: 20,
    });
  });
  // Under the job's 20, so a hung run still leaves time for the report upload.
  it("e2e's Playwright step has its own 15 min timeout", () => {
    const step = ciJob('e2e').steps.find((s) =>
      s.run?.startsWith('npx playwright test'),
    );
    expect(step?.timeout).toBe(15);
  });
  it('checks, vitest, scripts-vitest and app run under the 6 GB heap', () => {
    expect(
      fromJobs(
        ['checks', 'vitest', 'scripts-vitest', 'app'],
        (job) => job.env?.NODE_OPTIONS,
      ),
    ).toEqual({
      checks: '--max-old-space-size=6144',
      vitest: '--max-old-space-size=6144',
      'scripts-vitest': '--max-old-space-size=6144',
      app: '--max-old-space-size=6144',
    });
  });
  // The runner's Node 24 switch for the actions the job uses, as every job has.
  it('scripts-vitest forces the actions onto Node 24, like the jobs beside it', () => {
    expect(
      fromJobs(
        ['vitest', 'scripts-vitest'],
        (job) => job.env?.FORCE_JAVASCRIPT_ACTIONS_TO_NODE24,
      ),
    ).toEqual({ vitest: 'true', 'scripts-vitest': 'true' });
  });
  // false, not just falsy: a job with no fail-fast reads as undefined, and
  // GitHub's default for it is true.
  it('vitest and e2e keep fail-fast off', () => {
    expect(fromJobs(['vitest', 'e2e'], (job) => job.failFast)).toEqual({
      vitest: false,
      e2e: false,
    });
  });
  it("e2e's report upload runs on always()", () => {
    const upload = ciJob('e2e').steps.find(
      (s) => s.uses === 'actions/upload-artifact@v7',
    );
    expect(upload?.if).toBe('always()');
  });
  // The shard counts in the two matrix names come from the shard lists, so a
  // list that grows without its name (or the reverse) fails here.
  it('the job names carry the shard counts', () => {
    const vitestCount = ciJob('vitest').shards?.length;
    const e2eCount = ciJob('e2e').shards?.length;
    expect(
      fromJobs(
        ['checks', 'vitest', 'scripts-vitest', 'app', 'e2e'],
        (job) => job.name,
      ),
    ).toEqual({
      checks: 'App Checks',
      vitest: `App Tests (\${{ matrix.shard }}/${vitestCount})`,
      'scripts-vitest': 'Scripts Tests (Vitest)',
      app: 'App Quality Gate',
      e2e: `E2E Tests (\${{ matrix.shard }}/${e2eCount})`,
    });
  });
});

// The full gate on GitHub's Windows runners. A pass there is to seal a tree as
// a local full gate does, so these pins hold two things: it runs every check of
// review:steps, and no job can end in success with a check skipped, ignored or
// run on another tree.
const FULL_GATE_YML = readFileSync(
  path.join(ROOT, '.github/workflows/full-gate.yml'),
  'utf8',
);
const gateJob = (id) =>
  readCiJob(FULL_GATE_YML, id, { file: 'full-gate.yml', required: [] });
const gateBlock = (key) => readTopBlock(FULL_GATE_YML, key, 'full-gate.yml');
const gateLines = (pattern) =>
  codeLines(FULL_GATE_YML).filter((line) => pattern.test(line));
const GATE_JOB_IDS = ['checks', 'app-tests', 'scripts', 'verdict'];
const fromGate = (pick) =>
  Object.fromEntries(GATE_JOB_IDS.map((id) => [id, pick(gateJob(id))]));

// review:steps without the local gate's own bookkeeping: `clear`, the scripts
// stage marker and `seal`. The workflow must run all the rest.
const GATE_ONLY =
  /^node scripts\/review-gate\.mjs (?:clear|stage scripts-vitest|seal)$/;
const CHECK_SEGMENTS = SEGMENTS.filter((segment) => !GATE_ONLY.test(segment));
const [
  TYPE_CHECK,
  ESLINT,
  PRETTIER,
  TOOLING_SYNTAX,
  VITE_BUILD,
  BUILD_OUTPUT,
  APP_RUN,
  COVERAGE_FLOOR,
  SCRIPTS_RUN,
] = CHECK_SEGMENTS;

const LINE_ENDINGS = 'git config --global core.autocrlf input';
const CHECKOUT = 'actions/checkout@v6';
const SETUP_NODE = 'actions/setup-node@v6';
const SETUP_PYTHON = 'actions/setup-python@v6';
const SETUP = [LINE_ENDINGS, CHECKOUT, SETUP_NODE, 'npm ci'];
// The Node the owner's machine runs.
const NODE_VERSION = readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim();
/** Every step of a job, as the action it uses or the command it runs. */
const sequence = (job) =>
  job.steps.map((step) => step.uses ?? npx(step.run ?? ''));

describe('.github/workflows/full-gate.yml against review:steps', () => {
  it('leaves out only clear, the stage marker and seal', () => {
    expect(CHECK_SEGMENTS).toHaveLength(9);
    expect(SEGMENTS).toHaveLength(CHECK_SEGMENTS.length + 3);
  });

  // The local chain writes with Prettier; a runner can only check.
  it('checks runs segments 2-7 after the setup, with Prettier checking', () => {
    expect(sequence(gateJob('checks'))).toEqual([
      ...SETUP,
      TYPE_CHECK,
      ESLINT,
      PRETTIER.replace('prettier --write', 'prettier --check'),
      SETUP_PYTHON,
      TOOLING_SYNTAX,
      VITE_BUILD,
      BUILD_OUTPUT,
    ]);
    expect(withOf(gateJob('checks'), SETUP_PYTHON)).toEqual({
      'python-version': '3.14',
    });
  });

  it('each app shard runs segment 8 with the shard flags', () => {
    const job = gateJob('app-tests');
    expect(sequence(job)).toEqual([
      ...SETUP,
      `${APP_RUN} --config vitest.shard.config.ts --shard=\${{ matrix.shard }}/${job.shards?.length} --reporter=default --reporter=blob --reporter=github-actions`,
      'actions/upload-artifact@v7',
    ]);
  });

  it('each scripts shard runs segment 11 with the shard flag', () => {
    const job = gateJob('scripts');
    expect(sequence(job)).toEqual([
      ...SETUP,
      `${SCRIPTS_RUN} --shard=\${{ matrix.shard }}/${job.shards?.length}`,
    ]);
  });

  it('verdict counts a blob for every app shard, merges them, then runs segment 9', () => {
    const shards = gateJob('app-tests').shards?.length;
    expect(sequence(gateJob('verdict'))).toEqual([
      ...SETUP,
      'actions/download-artifact@v8',
      `test "$(ls .vitest-reports | wc -l)" -eq ${shards}`,
      `${APP_RUN} --merge-reports`,
      COVERAGE_FLOOR,
    ]);
  });

  it('the shard lists run 1..N, and a failed shard stops no other', () => {
    for (const id of ['app-tests', 'scripts']) {
      const { shards, failFast } = gateJob(id);
      expect(shards.length, id).toBeGreaterThanOrEqual(2);
      expect(shards, id).toEqual(oneTo(shards.length));
      expect(failFast, id).toBe(false);
    }
  });

  it('the artifact steps take each blob from its shard to the verdict', () => {
    expect(withOf(gateJob('app-tests'), 'actions/upload-artifact@v7')).toEqual({
      name: 'gate-blob-${{ matrix.shard }}',
      path: '.vitest-reports/',
      'include-hidden-files': 'true',
      'if-no-files-found': 'error',
      'retention-days': '1',
      overwrite: 'true',
    });
    expect(withOf(gateJob('verdict'), 'actions/download-artifact@v8')).toEqual({
      pattern: 'gate-blob-*',
      'merge-multiple': 'true',
      path: '.vitest-reports/',
    });
  });

  // The outcome table (spec, "The command", step 6) reads jobs and steps by
  // these names.
  it('has the four jobs the outcome table reads, under their names', () => {
    expect(gateBlock('jobs').filter((line) => !/^ {3}/.test(line))).toEqual(
      GATE_JOB_IDS.map((id) => `  ${id}:`),
    );
    const app = gateJob('app-tests').shards?.length;
    const scripts = gateJob('scripts').shards?.length;
    expect(fromGate((job) => job.name)).toEqual({
      checks: 'Gate Checks',
      'app-tests': `Gate App Tests (\${{ matrix.shard }}/${app})`,
      scripts: `Gate Scripts Tests (\${{ matrix.shard }}/${scripts})`,
      verdict: 'Gate Verdict',
    });
  });

  it('names the steps as the outcome table reads them', () => {
    const named = fromGate((job) =>
      job.steps.filter((step) => step.run !== undefined).map((s) => s.name),
    );
    const setup = ['Line endings', 'Install dependencies'];
    expect(named).toEqual({
      checks: [
        ...setup,
        'Type-check',
        'ESLint',
        'Prettier',
        'Tooling syntax',
        'Build',
        'Build output',
      ],
      'app-tests': [...setup, 'Vitest shard'],
      scripts: [...setup, 'Scripts tests'],
      verdict: [
        ...setup,
        "Every shard's blob arrived",
        'Merge shards (thresholds, lcov)',
        'Coverage floor',
      ],
    });
  });

  // What `npm run review -- --github` judges the run by. A name that drifted
  // would end every gate there with no verdict.
  it('GATE_JOBS holds every job by its shown name, each with its review:steps steps', () => {
    const checks = CHECK_SEGMENTS.map((segment) =>
      segment.replace('prettier --write', 'prettier --check'),
    );
    const isCheck = ({ run }) =>
      run !== undefined &&
      checks.some((segment) => npx(run).startsWith(segment));
    const shown = GATE_JOB_IDS.flatMap((id) => {
      const job = gateJob(id);
      const steps = job.steps.filter(isCheck).map((step) => step.name);
      return (job.shards ?? ['']).map((n) => [
        job.name.replace('${{ matrix.shard }}', n),
        steps,
      ]);
    });
    expect([...GATE_JOBS]).toEqual(shown);
    expect(WORKFLOW).toBe('.github/workflows/full-gate.yml');
  });

  // No `if:` on verdict: it runs only when all three passed. The others need
  // nothing, so one run shows every failure.
  it('verdict needs the three other jobs and no job has an if:', () => {
    expect(fromGate((job) => job.needs)).toStrictEqual({
      checks: undefined,
      'app-tests': undefined,
      scripts: undefined,
      verdict: ['checks', 'app-tests', 'scripts'],
    });
    for (const id of GATE_JOB_IDS) expect(gateJob(id).if, id).toBeUndefined();
  });
});

// A step that was skipped leaves its job in success, so a condition that never
// holds would pass a gate that checked nothing. Hence the ids and the exact
// conditions.
describe('.github/workflows/full-gate.yml step conditions', () => {
  const AFTER_INSTALL =
    "${{ !cancelled() && steps.install.outcome == 'success' }}";
  const AFTER_PYTHON =
    "${{ !cancelled() && steps.install.outcome == 'success' && steps.python.outcome == 'success' }}";
  const conditions = (job) =>
    job.steps
      .filter((step) => step.id !== undefined || step.if !== undefined)
      .map((step) => ({
        step: step.name ?? step.uses,
        id: step.id,
        if: step.if,
      }));

  it('runs each check after a failed one, but none after a failed npm ci', () => {
    expect(conditions(gateJob('checks'))).toEqual([
      { step: 'Install dependencies', id: 'install' },
      { step: 'Type-check', if: AFTER_INSTALL },
      { step: 'ESLint', if: AFTER_INSTALL },
      { step: 'Prettier', if: AFTER_INSTALL },
      { step: SETUP_PYTHON, id: 'python', if: '${{ !cancelled() }}' },
      { step: 'Tooling syntax', if: AFTER_PYTHON },
      { step: 'Build', if: AFTER_INSTALL },
      { step: 'Build output', if: AFTER_INSTALL },
    ]);
  });

  it.each(['app-tests', 'scripts', 'verdict'])(
    '%s skips every later step after a failed one',
    (id) => {
      expect(conditions(gateJob(id))).toEqual([]);
    },
  );

  it('lets no failed step or job pass', () => {
    expect(gateLines(/continue-on-error/)).toEqual([]);
  });
});

describe('.github/workflows/full-gate.yml trigger, reach and runners', () => {
  it('starts only on a pushed tag full-gate/**', () => {
    expect(gateBlock('on')).toEqual([
      '  push:',
      '    tags:',
      "      - 'full-gate/**'",
    ]);
    expect(`${TAG_PREFIX}**`).toBe('full-gate/**');
  });

  // A job-level `permissions:` would replace the workflow's, so the top-level
  // one is the only line that may name it.
  it('can only read the repo, in every job', () => {
    expect(gateBlock('permissions')).toEqual(['  contents: read']);
    expect(gateLines(/permissions/)).toEqual(['permissions:']);
  });

  it('names no secret and no token', () => {
    expect(gateLines(/secrets|github\.token/i)).toEqual([]);
  });

  it('runs every job on windows-latest, under Git Bash', () => {
    expect(fromGate((job) => job.runsOn)).toEqual(
      fromGate(() => 'windows-latest'),
    );
    expect(gateBlock('defaults')).toEqual(['  run:', '    shell: bash']);
    expect(gateLines(/\bshell:/)).toEqual(['    shell: bash']);
  });

  it.each(GATE_JOB_IDS)(
    '%s sets the line endings before its checkout',
    (id) => {
      const { steps } = gateJob(id);
      const set = steps.findIndex((step) => step.run === LINE_ENDINGS);
      const checkout = steps.findIndex((step) => step.uses === CHECKOUT);
      expect(set).toBeGreaterThanOrEqual(0);
      expect(set).toBeLessThan(checkout);
      expect(steps[set].if).toBeUndefined();
    },
  );

  // No `ref:`, so the checkout is the commit of the pushed tag.
  it.each(GATE_JOB_IDS)('%s checks out the tagged commit', (id) => {
    expect(withOf(gateJob(id), CHECKOUT)).toEqual({
      'fetch-depth': '1',
      'persist-credentials': 'false',
    });
  });

  it.each(GATE_JOB_IDS)(
    '%s sets up the Node of .nvmrc, with no package cache',
    (id) => {
      expect(withOf(gateJob(id), SETUP_NODE)).toEqual({
        'node-version': NODE_VERSION,
        'package-manager-cache': 'false',
      });
    },
  );

  // A step run in another directory, or under a variable the local gate does
  // not set, can pass on less than the local chain checks.
  it('runs every step at the repository root', () => {
    expect(gateLines(/working-directory/)).toEqual([]);
  });

  it('sets env for the whole run and for the scripts tests, and nowhere else', () => {
    expect(gateLines(/\benv:/)).toEqual(['env:', '        env:']);
    expect(gateBlock('env')).toEqual([
      '  FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true',
      "  NODE_OPTIONS: '--max-old-space-size=6144'",
    ]);
  });

  // The runner's own TEMP is a short 8.3 path, which one scripts test fails
  // under.
  it('runs the scripts tests with TEMP and TMP in the runner temp', () => {
    const step = gateJob('scripts').steps.find((s) =>
      s.run?.includes(SCRIPTS_RUN),
    );
    expect(step?.env).toEqual({
      TEMP: '${{ runner.temp }}',
      TMP: '${{ runner.temp }}',
    });
  });
});
