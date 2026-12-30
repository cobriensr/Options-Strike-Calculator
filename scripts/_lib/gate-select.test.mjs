// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import config from '../../vite.config.ts';
import {
  coverageSet,
  decideSelection,
  hasRuntimeCode,
  matchExtraTests,
  scriptsRunAllReason,
  testsForStage,
} from './gate-select.mjs';

/**
 * The pure parts of gate-select.mjs. The Vitest run itself, which needs a
 * project to run, is in gate-select.cli.test.mjs. This file stays out of the
 * spawn project: it starts no process, and gate-select.mjs must not import
 * review-gate.mjs, which reaches `node:child_process`.
 *
 * Spec: docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 3.
 */

/**
 * The repo's own lists, read from vite.config.ts as coverage-thresholds.test.mjs
 * reads them. The cases below run them over made-up files at real paths, so no
 * repo file is read and an edit to one cannot change what this file sees.
 */
const REAL_COVERAGE = config.test.coverage;

/** Every temp dir made through makeProject; removed in afterAll. */
const tempDirs = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

/**
 * A made-up project under the OS temp dir: `files` maps a repo-relative path
 * to its text. Returns the project's root, as a long real path.
 *
 * @param {Record<string, string>} files
 * @returns {string}
 */
function makeProject(files) {
  const dir = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'gate-select-')),
  );
  tempDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return dir;
}

describe('coverageSet, with the repo lists', () => {
  const code = 'export const value = 1;\n';
  const root = makeProject({
    'api/_lib/max-pain.ts': code,
    'api/_lib/logger.ts': code,
    'api/__tests__/x.test.ts': code,
    'api/__tests__/helpers.ts': code,
    'src/App.tsx': 'export function App() {\n  return <div />;\n}\n',
    'src/utils/black-scholes.ts': code,
    'src/types/index.ts': code,
    'scripts/_lib/gate-plan.mjs': code,
    'public/vix-data.json': '{}\n',
  });

  it.each([
    ['a covered api file', 'api/_lib/max-pain.ts', ['api/_lib/max-pain.ts']],
    [
      'a covered src file',
      'src/utils/black-scholes.ts',
      ['src/utils/black-scholes.ts'],
    ],
    ['an excluded app file', 'src/App.tsx', []],
    ['an excluded types folder', 'src/types/index.ts', []],
    ['a test file', 'api/__tests__/x.test.ts', []],
    ['a test helper', 'api/__tests__/helpers.ts', []],
    ['a file outside coverage.include', 'scripts/_lib/gate-plan.mjs', []],
    ['a data file', 'public/vix-data.json', []],
    ['a file that does not exist', 'api/_lib/does-not-exist.ts', []],
  ])('%s', (_what, changed, expected) => {
    expect(coverageSet([changed], REAL_COVERAGE, root)).toEqual(expected);
  });

  it('keeps the covered files among several and sorts them', () => {
    expect(
      coverageSet(
        ['api/_lib/max-pain.ts', 'src/App.tsx', 'api/_lib/logger.ts'],
        REAL_COVERAGE,
        root,
      ),
    ).toEqual(['api/_lib/logger.ts', 'api/_lib/max-pain.ts']);
  });
});

describe('coverageSet, over a made-up project', () => {
  const lists = { include: ['src/**/*.ts'], exclude: ['src/skipped/**'] };
  const root = makeProject({
    'src/value.ts': 'export const value = 1;\n',
    'src/other.ts': 'export const other = 2;\n',
    'src/types.ts': 'export type A = number;\nexport interface B { a: A }\n',
    'src/skipped/value.ts': 'export const skipped = 3;\n',
    'src/[id].ts': 'export const id = 4;\n',
    'src/foo (copy).ts': 'export const copy = 5;\n',
    'src/my file.ts': 'export const spaced = 6;\n',
    'src/héllo.ts': 'export const hello = 7;\n',
  });

  it('keeps a file that exists, matches and has code', () => {
    expect(coverageSet(['src/value.ts'], lists, root)).toEqual([
      'src/value.ts',
    ]);
  });

  it('drops a path that no longer exists, as a deletion or the old side of a rename lists it', () => {
    expect(coverageSet(['src/gone.ts', 'src/value.ts'], lists, root)).toEqual([
      'src/value.ts',
    ]);
  });

  it('drops a file with no runtime code, which the full gate passes with LF:0', () => {
    expect(coverageSet(['src/types.ts'], lists, root)).toEqual([]);
  });

  it('drops a file that coverage.exclude names', () => {
    expect(coverageSet(['src/skipped/value.ts'], lists, root)).toEqual([]);
  });

  it.each([
    ['brackets', 'src/[id].ts'],
    ['parentheses', 'src/foo (copy).ts'],
    ['a space', 'src/my file.ts'],
    ['a non-ASCII letter', 'src/héllo.ts'],
  ])('keeps a name with %s as it is', (_what, name) => {
    expect(coverageSet([name], lists, root)).toEqual([name]);
  });

  it('reads an absolute path under the root as a repo path', () => {
    expect(
      coverageSet([path.join(root, 'src', 'value.ts')], lists, root),
    ).toEqual(['src/value.ts']);
  });

  it('reads backslashes and a leading ./ as the same repo path', () => {
    expect(coverageSet(['.\\src\\value.ts'], lists, root)).toEqual([
      'src/value.ts',
    ]);
    expect(coverageSet(['./src/value.ts'], lists, root)).toEqual([
      'src/value.ts',
    ]);
  });

  it('lists a file once however its path is written, in sorted order', () => {
    expect(
      coverageSet(
        [
          'src/value.ts',
          path.join(root, 'src', 'other.ts'),
          './src/value.ts',
          'src\\other.ts',
        ],
        lists,
        root,
      ),
    ).toEqual(['src/other.ts', 'src/value.ts']);
  });

  it('drops a path outside the root, absolute or climbing out of it', () => {
    const outside = makeProject({ 'src/value.ts': 'export const v = 1;\n' });
    const there = path.join(outside, 'src', 'value.ts');
    // The file exists in both forms, so only its place keeps it out.
    const climbing = path.relative(root, there);
    expect(climbing.startsWith('..')).toBe(true);
    expect(coverageSet([there, climbing], lists, root)).toEqual([]);
  });

  it.runIf(process.platform === 'win32')(
    'reads a lowercase drive letter and backslashes as the repo path',
    () => {
      const lower = path
        .join(root, 'src', 'value.ts')
        .replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
      expect(lower).not.toBe(path.join(root, 'src', 'value.ts'));
      expect(coverageSet([lower], lists, root)).toEqual(['src/value.ts']);
    },
  );
});

describe('hasRuntimeCode', () => {
  it.each([
    [
      'import type, export type and interface',
      "import type { A } from './a';\nexport type B = A;\nexport interface C { b: B }\n",
      'types.ts',
      false,
    ],
    [
      'a value-style import used only as a type',
      "import { B } from './b';\nexport type C = B;\n",
      'types.ts',
      false,
    ],
    [
      'a type re-export',
      "export type { Foo } from './foo';\n",
      'types.ts',
      false,
    ],
    ['only comments', '// nothing to run here\n/* or here */\n', 'x.ts', false],
    ['an empty file', '', 'x.ts', false],
    ['a const', 'export const x = 1;\n', 'x.ts', true],
    [
      'an enum, which compiles to an object',
      'export enum E { A }\n',
      'x.ts',
      true,
    ],
    [
      'a .tsx component',
      'export function C() {\n  return <div>hi</div>;\n}\n',
      'c.tsx',
      true,
    ],
    ['a plain .mjs function', 'export function f() {}\n', 'f.mjs', true],
    [
      'a type-only file that also re-exports a value',
      "export type A = number;\nexport { v } from './v';\n",
      'x.ts',
      true,
    ],
  ])('%s', (_what, text, fileName, expected) => {
    expect(hasRuntimeCode(text, fileName)).toBe(expected);
  });
});

describe('decideSelection', () => {
  // With coverage, the app stage: half of its files is where the whole run,
  // thresholds and all, costs less than it gives back.
  it.each([
    ['more than half selected', 3, 4, ['a.ts'], 'run-all'],
    ['exactly half selected', 2, 4, ['a.ts'], 'run'],
    ['just over half of an odd total', 3, 5, [], 'run-all'],
    ['just under half of an odd total', 2, 5, [], 'run'],
    ['everything selected', 4, 4, [], 'run-all'],
    ['one selected', 1, 4, ['a.ts'], 'run'],
    ['one selected, nothing to cover', 1, 4, [], 'run'],
    ['none selected, nothing to cover', 0, 4, [], 'none'],
    ['none selected, a file to cover', 0, 4, ['a.ts'], 'unreached'],
    ['no tests at all, nothing to cover', 0, 0, [], 'none'],
  ])('app: %s', (_what, selected, total, set, expected) => {
    expect(
      decideSelection({ selected, total, coverage: true, coverageSet: set }),
    ).toBe(expected);
  });

  // Without coverage, the scripts stage: it has no thresholds to check, so it
  // runs what was selected however much of the folder that is.
  it.each([
    ['more than half selected', 3, 4, 'run'],
    ['everything selected', 4, 4, 'run'],
    ['none selected', 0, 4, 'none'],
  ])('scripts: %s', (_what, selected, total, expected) => {
    expect(
      decideSelection({ selected, total, coverage: false, coverageSet: [] }),
    ).toBe(expected);
  });
});

describe('scriptsRunAllReason', () => {
  const root = makeProject({
    'scripts/here.mjs': 'export const v = 1;\n',
    'scripts/_lib/demo-table.json': '{}\n',
    'scripts/_lib/demo.py': 'x = 1\n',
    'scripts/_lib/unchecked-writers-waivers.json': '{}\n',
    '.githooks/commit-msg': '#!/bin/sh\n',
    'scripts/demo.py': 'x = 1\n',
  });

  it.each([
    ['a script that is there', ['scripts/here.mjs'], null],
    [
      'the scripts config',
      ['vitest.scripts.config.ts', 'api/x.ts'],
      'vitest.scripts.config.ts changed',
    ],
    [
      'the scripts config ahead of a path that is gone',
      ['scripts/gone.mjs', 'vitest.scripts.config.ts'],
      'vitest.scripts.config.ts changed',
    ],
    [
      'the scripts config ahead of a data file no row names',
      ['scripts/_lib/demo-table.json', 'vitest.scripts.config.ts'],
      'vitest.scripts.config.ts changed',
    ],
    [
      'a data file no row names',
      ['scripts/_lib/demo-table.json'],
      'no rule names scripts/_lib/demo-table.json',
    ],
    [
      'a Python file under scripts/_lib that no row names',
      ['scripts/_lib/demo.py'],
      'no rule names scripts/_lib/demo.py',
    ],
    [
      'a data file a row names',
      ['scripts/_lib/unchecked-writers-waivers.json'],
      null,
    ],
    ['a hook the hooks row names', ['.githooks/commit-msg'], null],
    ['a Python file directly under scripts/', ['scripts/demo.py'], null],
    [
      'a gone path ahead of a data file no row names',
      ['scripts/_lib/demo-table.json', 'scripts/gone.mjs'],
      'scripts/gone.mjs is gone',
    ],
    [
      'a script that is gone, beside one that is there',
      ['scripts/here.mjs', 'scripts/gone.mjs'],
      'scripts/gone.mjs is gone',
    ],
    [
      'a scripts test that is gone',
      ['scripts/_lib/gone.test.mjs'],
      'scripts/_lib/gone.test.mjs is gone',
    ],
    ['a hook that is gone', ['.githooks/gone'], '.githooks/gone is gone'],
    [
      'gone paths outside the scripts area',
      ['api/gone.ts', 'docs/gone.md', 'scripts/gone.py'],
      null,
    ],
  ])('reads %s', (_what, changed, expected) => {
    expect(scriptsRunAllReason(changed, root)).toBe(expected);
  });
});

describe('matchExtraTests', () => {
  const candidates = [
    'api/__tests__/a.test.ts',
    'api/__tests__/b.test.ts',
    'src/__tests__/c.test.ts',
    'src/hooks/__tests__/d.test.ts',
  ];

  it('reports a folder entry as unmatched: an entry names one file', () => {
    expect(matchExtraTests(candidates, ['api/__tests__/'])).toEqual({
      matched: [],
      unmatched: ['api/__tests__/'],
    });
  });

  it('matches a file entry to that candidate and no other', () => {
    expect(matchExtraTests(candidates, ['api/__tests__/b.test.ts'])).toEqual({
      matched: ['api/__tests__/b.test.ts'],
      unmatched: [],
    });
  });

  it('does not match a file entry as a prefix of a longer name', () => {
    expect(matchExtraTests(candidates, ['api/__tests__/a.test'])).toEqual({
      matched: [],
      unmatched: ['api/__tests__/a.test'],
    });
  });

  it('reads backslashes and a leading ./ in an entry, so it never matches nothing silently', () => {
    expect(
      matchExtraTests(candidates, [
        'api\\__tests__\\a.test.ts',
        './src/__tests__/c.test.ts',
        'src\\hooks\\__tests__\\d.test.ts',
      ]),
    ).toEqual({
      matched: [
        'api/__tests__/a.test.ts',
        'src/__tests__/c.test.ts',
        'src/hooks/__tests__/d.test.ts',
      ],
      unmatched: [],
    });
  });

  it.each([
    ['a Windows absolute path', 'C:/work/api/__tests__/a.test.ts'],
    [
      'a Windows absolute path with backslashes',
      'C:\\work\\api\\__tests__\\a.test.ts',
    ],
    ['a POSIX absolute path', '/work/api/__tests__/a.test.ts'],
  ])('reports %s as unmatched', (_what, entry) => {
    expect(matchExtraTests(candidates, [entry])).toEqual({
      matched: [],
      unmatched: [entry],
    });
  });

  it('reports a file that is not a candidate as unmatched, and still matches the rest', () => {
    expect(
      matchExtraTests(candidates, [
        'api/__tests__/gone.test.ts',
        'src/__tests__/c.test.ts',
      ]),
    ).toEqual({
      matched: ['src/__tests__/c.test.ts'],
      unmatched: ['api/__tests__/gone.test.ts'],
    });
  });

  it('lists a candidate once when two entries name it, in sorted order', () => {
    expect(
      matchExtraTests(candidates, [
        'src/__tests__/c.test.ts',
        'api/__tests__/b.test.ts',
        './src/__tests__/c.test.ts',
      ]),
    ).toEqual({
      matched: ['api/__tests__/b.test.ts', 'src/__tests__/c.test.ts'],
      unmatched: [],
    });
  });

  it('matches nothing, and reports nothing, for no entries', () => {
    expect(matchExtraTests(candidates, [])).toEqual({
      matched: [],
      unmatched: [],
    });
  });
});

describe('testsForStage', () => {
  const entries = ['api/__tests__/a.test.ts', 'scripts/_lib/b.test.mjs'];

  it('gives the app run the tests under src/ and api/', () => {
    expect(testsForStage(entries, 'vitest')).toEqual([
      'api/__tests__/a.test.ts',
    ]);
  });

  it('gives the scripts run the tests under scripts/', () => {
    expect(testsForStage(entries, 'scripts-vitest')).toEqual([
      'scripts/_lib/b.test.mjs',
    ]);
  });

  it('gives a stage with none of its tests an empty list', () => {
    expect(
      testsForStage(['src/__tests__/c.test.ts'], 'scripts-vitest'),
    ).toEqual([]);
    expect(testsForStage([], 'vitest')).toEqual([]);
  });

  it('throws on an entry no Vitest run would pick up, rather than leave it out', () => {
    expect(() => testsForStage(['docs/x.test.ts'], 'vitest')).toThrow(
      /docs\/x\.test\.ts is under neither/,
    );
  });
});
