// @vitest-environment node

/**
 * The spawned-script guard of the tiered gate. A spawn test runs a repo script
 * as a child process, and Vitest's import graph stops at the spawn, so the
 * graph selects no test for a `src/` or `api/` file the script imports.
 * spawn-reach.mjs's walk over spawned scripts selects a scripts spawn test for
 * such a file, and the app config's spawn tests have no walk. This file finds
 * those files and fails on one that neither the walk nor a RULES row
 * (gate-plan.mjs) selects the test for. It also holds the tests of
 * import-closure.mjs, the walk it follows imports with. Spec:
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 3, "Guard
 * test".
 *
 * spawn-reach.mjs selects a spawn test by the scripts it runs, so this file
 * also fails on a scripts spawn test that shows none and gives no reason, on a
 * hook in .githooks/ that no test declares, and holds that module's cases over
 * the real repo (its cases over made-up trees are in spawn-reach.test.mjs).
 *
 * It is its own file, apart from gate-plan.test.mjs, because it reads app
 * files: every `src/` or `api/` source file has a RULES row that selects it, so
 * an app-only change that adds an import inside a spawned script's closure
 * runs it. gate-plan.test.mjs reads only test files and stays off app paths.
 * It starts no process, so it stays in the `scripts-main` Vitest project.
 */

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SPAWN_TEST_FILES } from '../../vite.config.ts';
import { SCRIPTS_SPAWN_TEST_FILES } from '../../vitest.scripts.config.ts';
import { rulesFor } from './gate-plan.mjs';
import {
  importChain,
  walkImports,
  withoutCommentLines,
} from './import-closure.mjs';
import {
  DECLARED_SPAWNS,
  QUOTED_STRING,
  fixtureModulesOf,
  hookScriptsOf,
  scriptFilesOf,
  spawnTestsReaching,
  spawnedScriptsOf,
} from './spawn-reach.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const GREEK_NOPE_TEST = 'scripts/_lib/greek-nope-backfill.cli.test.mjs';

/** The scratch trees `treeOf` made, removed after each test. */
const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true });
});

/** A scratch tree: `files` maps repo-relative paths to their text. */
function treeOf(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'spawn-closure-'));
  scratch.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe('walkImports', () => {
  it('follows imports through every file it reaches', () => {
    const root = treeOf({
      'scripts/entry.mjs': "import { a } from './_lib/mid.mjs';\n",
      'scripts/_lib/mid.mjs': "export * from './deep.mjs';\n",
      'scripts/_lib/deep.mjs': 'export const deep = 1;\n',
      'scripts/_lib/unreached.mjs': 'export const unreached = 1;\n',
    });
    expect(walkImports(root, ['scripts/entry.mjs'])).toEqual({
      reached: [
        'scripts/_lib/deep.mjs',
        'scripts/_lib/mid.mjs',
        'scripts/entry.mjs',
      ],
      edges: [
        { importer: 'scripts/entry.mjs', target: 'scripts/_lib/mid.mjs' },
        { importer: 'scripts/_lib/mid.mjs', target: 'scripts/_lib/deep.mjs' },
      ],
      missing: [],
    });
  });

  it('reads multi-line, side-effect and dynamic imports, and a parent folder', () => {
    const root = treeOf({
      'scripts/_lib/entry.mjs': [
        'import {',
        '  one,',
        '  two,',
        "} from './multi.mjs';",
        "import './side.mjs';",
        "const dyn = await import('./dyn.mjs');",
        "import { up } from '../top.mjs';",
      ].join('\n'),
      'scripts/_lib/multi.mjs': '',
      'scripts/_lib/side.mjs': '',
      'scripts/_lib/dyn.mjs': '',
      'scripts/top.mjs': '',
    });
    expect(
      walkImports(root, ['scripts/_lib/entry.mjs']).edges.map(
        ({ target }) => target,
      ),
    ).toEqual([
      'scripts/_lib/multi.mjs',
      'scripts/_lib/side.mjs',
      'scripts/_lib/dyn.mjs',
      'scripts/top.mjs',
    ]);
  });

  it('skips comment lines and names an import that resolves to no file', () => {
    const root = treeOf({
      'scripts/entry.mjs': [
        "// import { ghost } from './ghost.mjs';",
        '/**',
        " * import { ghost } from './ghost-doc.mjs';",
        ' */',
        "import { gone } from './absent.mjs';",
      ].join('\n'),
    });
    const { edges, missing } = walkImports(root, ['scripts/entry.mjs']);
    expect(edges.map(({ target }) => target)).toEqual(['scripts/absent.mjs']);
    expect(missing).toEqual(['scripts/absent.mjs']);
  });

  it('does not read a file twice when two files import it', () => {
    const root = treeOf({
      'scripts/entry.mjs': "import './a.mjs';\nimport './b.mjs';\n",
      'scripts/a.mjs': "import './b.mjs';\n",
      'scripts/b.mjs': "import './a.mjs';\n",
    });
    expect(walkImports(root, ['scripts/entry.mjs']).reached).toEqual([
      'scripts/a.mjs',
      'scripts/b.mjs',
      'scripts/entry.mjs',
    ]);
  });

  // What Vite does for the import graph the gate selects tests from.
  describe('resolves an import as Vite does', () => {
    /** The targets `entry.mjs` of a scratch tree imports, in order. */
    function targetsOf(files) {
      const root = treeOf({ 'scripts/entry.mjs': '', ...files });
      return walkImports(root, ['scripts/entry.mjs']);
    }

    it('maps a .js import to the .ts file when no .js file is there', () => {
      const { edges, missing } = targetsOf({
        'scripts/entry.mjs': "import { a } from '../api/_lib/one.js';\n",
        'api/_lib/one.ts': 'export const a = 1;\n',
      });
      expect(edges).toEqual([
        { importer: 'scripts/entry.mjs', target: 'api/_lib/one.ts' },
      ]);
      expect(missing).toEqual([]);
    });

    it('keeps the .js file when it is there, and tries .tsx after .ts', () => {
      const { edges } = targetsOf({
        'scripts/entry.mjs':
          "import '../api/both.js';\nimport '../src/view.js';\n",
        'api/both.js': '',
        'api/both.ts': '',
        'src/view.tsx': '',
      });
      expect(edges.map(({ target }) => target)).toEqual([
        'api/both.js',
        'src/view.tsx',
      ]);
    });

    it('finds a file with no extension, and a folder by its index file', () => {
      const { edges, missing } = targetsOf({
        'scripts/entry.mjs':
          "import '../api/plain';\nimport '../api/folder';\nimport '../src/data';\n",
        'api/plain.ts': '',
        'api/folder/index.ts': '',
        'src/data.json': '{}',
      });
      expect(edges.map(({ target }) => target)).toEqual([
        'api/plain.ts',
        'api/folder/index.ts',
        'src/data.json',
      ]);
      expect(missing).toEqual([]);
    });

    it('reads a require, and counts a data file it reaches without reading it', () => {
      const { reached } = targetsOf({
        'scripts/entry.mjs': "const x = require('../src/data.json');\n",
        'src/data.json': 'import "../nowhere.mjs"',
      });
      expect(reached).toEqual(['scripts/entry.mjs', 'src/data.json']);
    });

    it('skips an import the transform drops: import type and export type', () => {
      const { edges } = targetsOf({
        'scripts/entry.mjs': [
          "import type { A } from '../api/types-only.ts';",
          'import type {',
          '  B,',
          "} from '../api/multi-line.ts';",
          "export type { C } from '../api/re-export.ts';",
          "import { real } from '../api/real.ts';",
        ].join('\n'),
        'api/types-only.ts': '',
        'api/multi-line.ts': '',
        'api/re-export.ts': '',
        'api/real.ts': '',
      });
      expect(edges.map(({ target }) => target)).toEqual(['api/real.ts']);
    });

    it('names an import that no candidate file matches', () => {
      const { edges, missing } = targetsOf({
        'scripts/entry.mjs': "import '../api/ghost.js';\n",
      });
      expect(edges.map(({ target }) => target)).toEqual(['api/ghost.js']);
      expect(missing).toEqual(['api/ghost.js']);
    });
  });
});

describe('importChain', () => {
  const edges = [
    { importer: 'scripts/s.mjs', target: 'scripts/_lib/m.mjs' },
    { importer: 'scripts/s.mjs', target: 'api/short.ts' },
    { importer: 'scripts/_lib/m.mjs', target: 'api/deep.ts' },
    { importer: 'api/deep.ts', target: 'api/deeper.ts' },
    // a second way in, found later, and an import back to the start
    { importer: 'api/short.ts', target: 'api/deeper.ts' },
    { importer: 'api/deeper.ts', target: 'scripts/s.mjs' },
  ];

  it.each([
    [
      'a file the entry imports',
      'api/short.ts',
      ['scripts/s.mjs', 'api/short.ts'],
    ],
    [
      'a file two imports away, by the first way found',
      'api/deeper.ts',
      ['scripts/s.mjs', 'scripts/_lib/m.mjs', 'api/deep.ts', 'api/deeper.ts'],
    ],
    [
      'the entry itself, which an import cycle also reaches',
      'scripts/s.mjs',
      ['scripts/s.mjs'],
    ],
  ])('names %s', (_what, file, chain) => {
    expect(importChain(edges, 'scripts/s.mjs', file)).toEqual(chain);
  });
});

// ── The guard: the scripts a spawn test runs ────────────────────────────────
//
// A spawn test runs a repo script as a child process, and Vitest's graph stops
// at the spawn: the `src/` and `api/` files that script imports are not in the
// test's graph. For a scripts spawn test the spawned-script walk
// (spawn-reach.mjs) adds that link: the scripts stage, in `scripts` and `app`
// plans, selects the spawn tests whose scripts are or import a changed file.
// The app config's spawn tests (SPAWN_TEST_FILES) have no walk, so a change to
// such a file selects them only by a RULES row. This guard finds the scripts
// each spawn test names, follows their static imports, and fails on a `src/` or
// `api/` file that is neither in the test's own import closure, nor selected
// for the test by the walk, nor named for it by a RULES row.
//
// The guard reads app files, so a RULES row selects it for any `.ts`, `.tsx` or
// `.mjs` file under `src/` or `api/` (an import added to a file a spawned
// script reaches is an app-only change, and the guard would not run without
// that row).
//
// Limits, each of which leaves a hole it can't see:
//   - A script name built at run time (`['run', 'x'].join('-') + '.mjs'`, or a
//     template with a variable in the name) is not a quoted string with a script
//     name in it, so the script is not found. Give that test its RULES rows by
//     hand.
//   - A shell hook is not read: a `.githooks/` file with no JS extension is not
//     a script here, and the `node scripts/x.mjs` line inside it is not
//     followed. The test that runs the hook usually names x.mjs too.
//   - A test file named in a string is not a script (`scriptFilesOf` leaves
//     it out). A spawn test that runs a nested Vitest over one is not followed
//     into that file's imports.
//   - It reads imports as text: a specifier built at run time, and an import
//     that esbuild drops without an `import type` (a value import used only as
//     a type), are not seen as the transform sees them.
//   - It finds a script by the end of its path, so a bare name (`'run.mjs'`)
//     matches every script of that name, and a name a test uses for a made-up
//     file can match a real one. That fails the guard with a RULES row to add,
//     never a pass.
// An import of a spawned script that resolves to no file fails the guard too,
// since the closure behind it is unknown. An unresolved import in the test's
// own closure doesn't: that only shrinks the closure, and a smaller closure can
// only add a failure (a test file holds fixture sources with imports of its
// own, which name no file).

/** A file of the app: under `src/` or `api/`. */
const APP_FILE = /^(?:src|api)\//;

/** Whether a repo-relative file exists in this checkout. */
function statExists(file) {
  try {
    return statSync(path.join(REPO_ROOT, file)).isFile();
  } catch {
    return false;
  }
}

/**
 * For each spawn test, the `src/` and `api/` files that a script it names
 * reaches and its own import closure does not.
 *
 * `gaps` lists each as the test, the script, the file and the import chain
 * from the script to it. `unresolved` lists each import of a spawned script
 * that names no file, with the test and the script that led to it. Neither
 * looks at RULES: the caller decides what covers a gap.
 *
 * @param {string} root
 * @param {string[]} tests Repo-relative spawn test files.
 * @returns {{
 *   gaps: Array<{ test: string, script: string, file: string, chain: string[] }>,
 *   unresolved: Array<{ test: string, script: string, importer: string, target: string }>,
 * }}
 */
function spawnGapsOf(root, tests) {
  const scripts = scriptFilesOf(root);
  const gaps = [];
  const unresolved = [];
  for (const test of tests) {
    const own = new Set(walkImports(root, [test]).reached);
    const source = readFileSync(path.join(root, test), 'utf8');
    for (const script of spawnedScriptsOf(source, scripts)) {
      const { reached, edges, missing } = walkImports(root, [script]);
      for (const target of missing) {
        const importer = edges.find((edge) => edge.target === target)?.importer;
        unresolved.push({ test, script, importer, target });
      }
      for (const file of reached) {
        if (!APP_FILE.test(file) || own.has(file)) continue;
        gaps.push({
          test,
          script,
          file,
          chain: importChain(edges, script, file),
        });
      }
    }
  }
  return { gaps, unresolved };
}

/**
 * What a failing gap says, which is what the author has to act on.
 *
 * @param {{ test: string, script: string, file: string, chain: string[] }} gap
 * @returns {string}
 */
function describeGap({ test, script, file, chain }) {
  return (
    `${test} runs ${script}, which reaches ${file} (${chain.join(' -> ')}); ` +
    `a change to ${file} selects ${test} by no graph: add a RULES row for ` +
    `${file} that names ${test}`
  );
}

/**
 * The gaps nothing covers. A RULES row for the file that names the test covers
 * one. So does the spawned-script walk for a scripts spawn test: the scripts
 * stage runs it over every changed path, app files included, in `app` plans
 * too. The app config's spawn tests (SPAWN_TEST_FILES) have no walk, so theirs
 * need a row. It calls the walk itself, so a walk that stops reaching a file
 * leaves the gap uncovered.
 *
 * @param {string} root
 * @param {Array<{ test: string, script: string, file: string, chain: string[] }>} gaps
 * @returns {Array<{ test: string, script: string, file: string, chain: string[] }>}
 */
function uncoveredGaps(root, gaps) {
  return gaps.filter(
    ({ test, file }) =>
      !rulesFor([file]).includes(test) &&
      !(
        SCRIPTS_SPAWN_TEST_FILES.includes(test) &&
        spawnTestsReaching(root, [test], [file]).includes(test)
      ),
  );
}

describe('uncoveredGaps', () => {
  // Real test names, so each is in the list of its config, over made-up files.
  const SCRIPTS_TEST = GREEK_NOPE_TEST;
  const APP_TEST = 'api/__tests__/vercel-ignore-command.test.ts';
  const tree = () =>
    treeOf({
      [SCRIPTS_TEST]: "const RUN = 'run-demo.mjs';",
      [APP_TEST]: "const RUN = 'run-demo.mjs';",
      'scripts/run-demo.mjs': "import '../api/_lib/walked.ts';",
      'api/_lib/walked.ts': '',
    });

  it.each([
    [
      'a scripts spawn test the walk selects',
      SCRIPTS_TEST,
      'api/_lib/walked.ts',
      false,
    ],
    [
      'an app spawn test, which no walk selects',
      APP_TEST,
      'api/_lib/walked.ts',
      true,
    ],
    [
      'a scripts spawn test the walk does not reach',
      SCRIPTS_TEST,
      'api/_lib/unwalked.ts',
      true,
    ],
    [
      'an app spawn test with a row for the file',
      APP_TEST,
      'vercel.json',
      false,
    ],
  ])('reads %s', (_what, test, file, uncovered) => {
    const gap = { test, script: 'scripts/run-demo.mjs', file, chain: [] };
    expect(uncoveredGaps(tree(), [gap])).toEqual(uncovered ? [gap] : []);
  });
});

describe('spawnGapsOf, on a made-up tree', () => {
  const TEST = 'scripts/_lib/demo.cli.test.mjs';
  const RUN = 'scripts/run-demo.mjs';
  const tree = () =>
    treeOf({
      // imports a helper that reaches covered.ts, names run-demo.mjs, builds
      // another script's name at run time, and names a file no script has
      [TEST]: [
        "import { shared } from './demo-helper.mjs';",
        "const RUN = 'run-demo.mjs';",
        "const LATER = ['run', 'later'].join('-') + '.mjs';",
        "const NONE = 'unrelated.mjs';",
      ].join('\n'),
      'scripts/_lib/demo-helper.mjs': "import '../../api/_lib/covered.ts';\n",
      [RUN]: [
        "import { a } from '../api/_lib/direct.js';",
        "import { c } from '../api/_lib/covered.js';",
        "import type { T } from '../api/_lib/types-only.ts';",
        "import { m } from './_lib/mid-demo.mjs';",
        "const lazy = await import('../src/lazy-demo.ts');",
        "import './gone-demo.mjs';",
      ].join('\n'),
      'scripts/_lib/mid-demo.mjs': "import '../../api/_lib/deep.ts';\n",
      'scripts/run-later.mjs': "import '../api/_lib/later-only.ts';\n",
      'api/_lib/direct.ts': 'export const a = 1;\n',
      'api/_lib/covered.ts': 'export const c = 1;\n',
      'api/_lib/types-only.ts': 'export type T = 1;\n',
      'api/_lib/deep.ts': "import { x } from './deeper.js';\n",
      'api/_lib/deeper.ts': 'export const x = 1;\n',
      'api/_lib/later-only.ts': 'export const l = 1;\n',
      'src/lazy-demo.ts': 'export const z = 1;\n',
    });

  it('lists each src/ or api/ file a spawned script reaches that the test does not import, with its chain', () => {
    const { gaps } = spawnGapsOf(tree(), [TEST]);
    expect(gaps).toEqual([
      {
        test: TEST,
        script: RUN,
        file: 'api/_lib/deep.ts',
        chain: [RUN, 'scripts/_lib/mid-demo.mjs', 'api/_lib/deep.ts'],
      },
      {
        test: TEST,
        script: RUN,
        file: 'api/_lib/deeper.ts',
        chain: [
          RUN,
          'scripts/_lib/mid-demo.mjs',
          'api/_lib/deep.ts',
          'api/_lib/deeper.ts',
        ],
      },
      {
        test: TEST,
        script: RUN,
        file: 'api/_lib/direct.ts',
        chain: [RUN, 'api/_lib/direct.ts'],
      },
      {
        test: TEST,
        script: RUN,
        file: 'src/lazy-demo.ts',
        chain: [RUN, 'src/lazy-demo.ts'],
      },
    ]);
  });

  it('leaves out a file the test reaches itself, a type-only import, and a script it can not see', () => {
    const files = spawnGapsOf(tree(), [TEST]).gaps.map(({ file }) => file);
    // reached through the test's own import of demo-helper.mjs
    expect(files).not.toContain('api/_lib/covered.ts');
    // an import the transform drops
    expect(files).not.toContain('api/_lib/types-only.ts');
    // THE KNOWN LIMIT: run-later.mjs is named by a name built at run time, so
    // the scan never meets it. If the scan learns to see such names, this
    // expectation changes on purpose.
    expect(files).not.toContain('api/_lib/later-only.ts');
  });

  it('names an import of a spawned script that resolves to no file, with the importer', () => {
    expect(spawnGapsOf(tree(), [TEST]).unresolved).toEqual([
      {
        test: TEST,
        script: RUN,
        importer: RUN,
        target: 'scripts/gone-demo.mjs',
      },
    ]);
  });

  it('does not fail on an unresolved import in the test itself', () => {
    const root = treeOf({
      [TEST]: "const SRC = \"import './fixture-only.mjs';\"; 'run-demo.mjs';",
      [RUN]: '',
    });
    expect(spawnGapsOf(root, [TEST])).toEqual({ gaps: [], unresolved: [] });
  });

  it('reports a script for each spawn test that names it', () => {
    const root = treeOf({
      'scripts/_lib/one.cli.test.mjs': "'run-demo.mjs'",
      'scripts/_lib/two.cli.test.mjs': "'run-demo.mjs'",
      [RUN]: "import '../api/_lib/shared.ts';",
      'api/_lib/shared.ts': '',
    });
    expect(
      spawnGapsOf(root, [
        'scripts/_lib/one.cli.test.mjs',
        'scripts/_lib/two.cli.test.mjs',
      ]).gaps.map(({ test, file }) => [test, file]),
    ).toEqual([
      ['scripts/_lib/one.cli.test.mjs', 'api/_lib/shared.ts'],
      ['scripts/_lib/two.cli.test.mjs', 'api/_lib/shared.ts'],
    ]);
  });

  it('finds nothing for a test that names no script, and takes a tree with no .githooks', () => {
    const root = treeOf({ [TEST]: "const NONE = 'unrelated.mjs';" });
    expect(spawnGapsOf(root, [TEST])).toEqual({ gaps: [], unresolved: [] });
  });

  it('puts a gap, its test, its script, the file and the chain in one line', () => {
    expect(
      describeGap({
        test: TEST,
        script: RUN,
        file: 'api/_lib/deep.ts',
        chain: [RUN, 'scripts/_lib/mid-demo.mjs', 'api/_lib/deep.ts'],
      }),
    ).toBe(
      `${TEST} runs ${RUN}, which reaches api/_lib/deep.ts ` +
        `(${RUN} -> scripts/_lib/mid-demo.mjs -> api/_lib/deep.ts); a change ` +
        `to api/_lib/deep.ts selects ${TEST} by no graph: add a RULES row ` +
        `for api/_lib/deep.ts that names ${TEST}`,
    );
  });
});

describe('the scripts a spawn test runs', () => {
  const spawnTests = [...SPAWN_TEST_FILES, ...SCRIPTS_SPAWN_TEST_FILES];
  let scan = { gaps: [], unresolved: [] };

  // About 40 spawn tests and the scripts they name, walked into the closure of
  // each. It runs once here, with a timeout of its own, so a loaded gate can't
  // stretch it past the testTimeout.
  beforeAll(() => {
    scan = spawnGapsOf(REPO_ROOT, spawnTests);
  }, 120_000);

  it('reads both configs spawn lists, every file there once', () => {
    expect(spawnTests.length).toBeGreaterThan(30);
    expect(new Set(spawnTests).size).toBe(spawnTests.length);
    expect(spawnTests.filter((file) => !statExists(file))).toEqual([]);
    expect(spawnTests).toContain(GREEK_NOPE_TEST);
    expect(spawnTests).toContain('api/__tests__/no-database-guard.test.ts');
  });

  it('finds the scripts a real spawn test runs, and a src/ or api/ file behind them', () => {
    const source = readFileSync(path.join(REPO_ROOT, GREEK_NOPE_TEST), 'utf8');
    expect(spawnedScriptsOf(source, scriptFilesOf(REPO_ROOT))).toEqual(
      expect.arrayContaining([
        'scripts/backfill-greek-flow-etf-0dte.mjs',
        'scripts/backfill-greek-flow-etf.mjs',
        'scripts/backfill-nope.mjs',
      ]),
    );
    // the reason for the RULES row below: the test imports none of these
    const bulk = scan.gaps.filter(
      ({ test, file }) =>
        test === GREEK_NOPE_TEST && file === 'api/_lib/bulk-upsert.ts',
    );
    expect(bulk.map(({ script }) => script)).toEqual([
      'scripts/backfill-greek-flow-etf-0dte.mjs',
      'scripts/backfill-greek-flow-etf.mjs',
      'scripts/backfill-nope.mjs',
    ]);
    expect(bulk[0].chain).toEqual([
      'scripts/backfill-greek-flow-etf-0dte.mjs',
      'scripts/_lib/greek-nope-backfill.mjs',
      'api/_lib/bulk-upsert.ts',
    ]);
  });

  it('follows every import of every script a spawn test runs', () => {
    expect(
      scan.unresolved,
      'an import of a spawned script names no file, so what it reaches is ' +
        'unknown: fix the import, or the scan if it reads the file wrong',
    ).toEqual([]);
  });

  it('covers every src/ or api/ file a spawned script reaches, by the test importing it, the spawned-script walk or a RULES row', () => {
    expect(
      uncoveredGaps(REPO_ROOT, scan.gaps).map(describeGap),
      'these tests run a script that reaches a src/ or api/ file the test ' +
        'does not import, and neither a RULES row nor the spawned-script walk ' +
        'selects the test for it: a change to the file would pass the app ' +
        'tier unrun',
    ).toEqual([]);
  });
});

// ── The guard: every spawn test shows what it runs ──────────────────────────
//
// spawn-reach.mjs selects a spawn test for a changed script by the names in the
// test's text and its fixture modules', and by DECLARED_SPAWNS. A test that
// runs a script neither shows is selected by no change to it. So every scripts
// spawn test names a script, declares one, or is listed here with why it runs
// none; and one that mentions .githooks declares the hook, or says why not. A
// RULES row does not count: a row for one file a test reads says nothing about
// the script it runs.

/** A test that names no script outright, and why it has none to name. */
const STARTS_NO_SCRIPT = Object.freeze({
  'scripts/_lib/backup-dir-from-git.test.mjs':
    'calls the module itself; only git runs as a child',
  'scripts/_lib/deps-sync.test.mjs':
    'calls the module itself; only git runs as a child, and sync-deps.mjs is ' +
    'named inside a message it expects',
  'scripts/_lib/deps-sync-global-setup.test.mjs':
    'starts nothing: it mocks the module that would',
  'scripts/_lib/full-gate-push.test.mjs':
    "calls the guard's `main` itself; only git runs as a child",
  'scripts/_lib/gate-changes.git.test.mjs':
    'calls the module itself; only git runs as a child',
  'scripts/_lib/gate-runner.test.mjs':
    'its real children are shell built-ins, inline `node -e`, a file it ' +
    'writes to a temp dir and the system process listing',
  'scripts/_lib/git-run.test.mjs':
    'only git runs as a child, and the `node -e` of a git alias',
  'scripts/_lib/ignored-adds.test.mjs':
    'calls the module itself; only git runs as a child',
  'scripts/_lib/ignored-adds.cleanup.test.mjs':
    'calls the module itself; only git runs as a child',
  'scripts/_lib/prune-worktrees.ledger.test.mjs':
    'calls the module itself; only git runs as a child',
  'scripts/_lib/prune-worktrees.races.test.mjs':
    'calls the module itself; only git runs as a child',
  'scripts/_lib/scratch-git.test.mjs':
    'only git runs as a child, and the `node -e` of a git alias',
  'scripts/_lib/spawn-timeout.test.mjs':
    'its children are inline `node -e` and a command that does not exist',
  'scripts/_lib/uw-stream-push-window.test.mjs':
    "calls the guard's `main` itself; only git runs as a child",
});

/** A test whose text mentions .githooks and that runs no hook, and why. */
const MENTIONS_NO_HOOK = Object.freeze({
  'scripts/_lib/full-gate-paths.test.mjs':
    'names .githooks/pre-commit and pre-push only as paths in trees it builds ' +
    'with git plumbing; it runs no hook',
  'scripts/_lib/full-gate-push.test.mjs':
    "calls the guard's `main` itself, names .githooks/pre-commit only as a " +
    'file a scratch push changes, and imports only the commit helpers from ' +
    'push-repo.fixtures.mjs, not `hookedPush`',
  'scripts/_lib/gate-select.cli.test.mjs':
    'names .githooks/pre-push only as a changed path it hands to gate-select; ' +
    'its children are node runs over copies of the fixture project, and git',
  'scripts/_lib/sync-deps.test.mjs':
    'imports only the two preload helpers from review-gate.fixtures.mjs, ' +
    'which holds the hooks path',
  'scripts/_lib/uw-stream-push-window.test.mjs':
    "calls the guard's `main` itself and imports only the commit helpers from " +
    'push-repo.fixtures.mjs, not `hookedPush`',
});

/** A module the test loads, which is no child: `from`, `import` and `require`. */
const IMPORT_SPECIFIER =
  /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)(['"`])[^'"`\r\n]*\1/g;
/** A module a `vi` call replaces or loads, which is no child either. */
const MOCK_SPECIFIER =
  /\bvi\.(?:mock|doMock|unmock|doUnmock|importActual|importMock)(?:<[^(]*>)?\(\s*(['"`])[^'"`\r\n]*\1/g;
/** A shared test module or a fixture folder: not a script a test runs. */
const FIXTURE_PATH = /fixtures[./]/;

/**
 * The scripts a source names outright, which is stricter than spawnedScriptsOf:
 * an import or a mocked module is dropped, a quoted string counts only when all
 * of it, less a leading `${…}/`, `./` or `../`, is a script's path or the end of
 * one, and a fixture file never counts.
 *
 * @param {string} source
 * @param {string[]} scriptFiles
 * @returns {string[]}
 */
function scriptsNamedOutright(source, scriptFiles) {
  const code = withoutCommentLines(source)
    .replaceAll(IMPORT_SPECIFIER, '')
    .replaceAll(MOCK_SPECIFIER, '');
  const runnable = scriptFiles.filter((file) => !FIXTURE_PATH.test(file));
  const named = new Set();
  for (const match of code.matchAll(QUOTED_STRING)) {
    const tail = (match[1] ?? match[2] ?? match[3] ?? '')
      .replaceAll(/\\+/g, '/')
      .replace(/^(?:\$\{[^}]*\}\/|\.{1,2}\/)+/, '');
    for (const file of runnable) {
      if (file === tail || file.endsWith(`/${tail}`)) named.add(file);
    }
  }
  return [...named].sort();
}

/** A test's own source and its fixture modules'. */
function textsOf(root, test) {
  return [test, ...fixtureModulesOf(root, test)].map((file) =>
    readFileSync(path.join(root, file), 'utf8'),
  );
}

/** The tests that name no script outright, declare none and give no reason. */
function showingNoScript(root, tests) {
  const scripts = scriptFilesOf(root);
  return tests.filter(
    (test) =>
      !Object.hasOwn(DECLARED_SPAWNS, test) &&
      !Object.hasOwn(STARTS_NO_SCRIPT, test) &&
      textsOf(root, test).every(
        (text) => scriptsNamedOutright(text, scripts).length === 0,
      ),
  );
}

/** The tests that mention .githooks, declare no hook and give no reason. */
function showingNoHook(root, tests) {
  return tests.filter(
    (test) =>
      !DECLARED_SPAWNS[test]?.some((file) => file.startsWith('.githooks/')) &&
      !Object.hasOwn(MENTIONS_NO_HOOK, test) &&
      textsOf(root, test).some((text) =>
        withoutCommentLines(text).includes('.githooks'),
      ),
  );
}

/**
 * Every file in a tree's .githooks/, at any depth, that no DECLARED_SPAWNS entry
 * names. Sorted, repo-relative. Several tests point core.hooksPath at the real
 * folder, so git runs a new hook in their commits, while nothing selects them
 * for a change to it.
 */
function undeclaredHooks(root) {
  const declared = new Set(Object.values(DECLARED_SPAWNS).flat());
  return readdirSync(path.join(root, '.githooks'), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(root, path.join(entry.parentPath, entry.name))
        .replaceAll('\\', '/'),
    )
    .filter((file) => !declared.has(file))
    .sort();
}

describe('undeclaredHooks', () => {
  it('reports each hook no test declares, at any depth, and no declared one', () => {
    const root = treeOf({
      '.githooks/pre-push': '',
      '.githooks/commit-msg': '',
      '.githooks/lib/shared.sh': '',
    });
    expect(undeclaredHooks(root)).toEqual([
      '.githooks/commit-msg',
      '.githooks/lib/shared.sh',
    ]);
  });

  it("finds every file in this repo's .githooks/ declared by some test", () => {
    expect(
      undeclaredHooks(REPO_ROOT),
      'no test declares these hooks, yet git runs one in every commit or push ' +
        'of the tests that point core.hooksPath at .githooks, and a change to ' +
        'it would select none of them: declare the hook in DECLARED_SPAWNS ' +
        '(spawn-reach.mjs) for every test that commits or pushes through the ' +
        'folder',
    ).toEqual([]);
  });
});

describe('what a spawn test shows it runs', () => {
  const SCRIPTS = [
    'scripts/_lib/demo.fixtures.mjs',
    'scripts/_lib/demo-fixtures/child.mjs',
    'scripts/run-demo.mjs',
  ];

  it.each([
    ['a file name', "const RUN = 'run-demo.mjs';", ['scripts/run-demo.mjs']],
    [
      'a path from a variable',
      '`${ROOT}/scripts/run-demo.mjs`',
      ['scripts/run-demo.mjs'],
    ],
    [
      'a path up from the folder',
      "'../run-demo.mjs'",
      ['scripts/run-demo.mjs'],
    ],
    ['an import', "import { a } from './run-demo.mjs';", []],
    ['a side-effect import', "import './run-demo.mjs';", []],
    ['a dynamic import', "await import('./run-demo.mjs');", []],
    ['a require', "require('./run-demo.mjs');", []],
    ['a mocked module', "vi.mock('./run-demo.mjs', () => ({}));", []],
    [
      'the real module behind a mock',
      "await vi.importActual('./run-demo.mjs');",
      [],
    ],
    [
      'the real module behind a typed mock',
      "await vi.importActual<typeof import('./run-demo.mjs')>('./run-demo.mjs');",
      [],
    ],
    ['a name inside a longer string', "'node.exe run-demo.mjs'", []],
    ['a fixture module', "'demo.fixtures.mjs'", []],
    ['a file in a fixture folder', "'child.mjs'", []],
    ['a name in a comment line', "// 'run-demo.mjs'", []],
  ])('counts %s as the plan says', (_what, source, expected) => {
    expect(scriptsNamedOutright(source, SCRIPTS)).toEqual(expected);
  });

  const TEST = 'scripts/_lib/demo.test.mjs';

  it('reports a test that only imports a helper, whatever the helper names', () => {
    const root = treeOf({
      [TEST]: "import { go } from './demo-helper.mjs';\n",
      'scripts/_lib/demo-helper.mjs': "export const RUN = 'run-demo.mjs';\n",
      'scripts/run-demo.mjs': '',
    });
    expect(showingNoScript(root, [TEST])).toEqual([TEST]);
  });

  it('takes a script its fixture module names', () => {
    const root = treeOf({
      [TEST]: "import { go } from './demo.fixtures.mjs';\n",
      'scripts/_lib/demo.fixtures.mjs': "export const RUN = 'run-demo.mjs';\n",
      'scripts/run-demo.mjs': '',
    });
    expect(showingNoScript(root, [TEST])).toEqual([]);
  });

  it('reports a test that reaches .githooks only through a fixture module', () => {
    const root = treeOf({
      [TEST]: "import { go } from './demo.fixtures.mjs';\n",
      'scripts/_lib/demo.fixtures.mjs':
        "export const HOOKS = path.join(ROOT, '.githooks');\n",
    });
    expect(showingNoHook(root, [TEST])).toEqual([TEST]);
  });

  it('takes a .githooks that only a comment holds', () => {
    const root = treeOf({ [TEST]: '// .githooks/pre-commit runs this\n' });
    expect(showingNoHook(root, [TEST])).toEqual([]);
  });

  it('every spawn test names a script, declares one, or says why not', () => {
    expect(
      showingNoScript(REPO_ROOT, SCRIPTS_SPAWN_TEST_FILES),
      'these spawn tests show no script they run, so a change to one would ' +
        'not select them: add each to DECLARED_SPAWNS (spawn-reach.mjs), or ' +
        'to STARTS_NO_SCRIPT in this file with why it runs none',
    ).toEqual([]);
  });

  it('every spawn test that mentions .githooks declares a hook or says why not', () => {
    expect(
      showingNoHook(REPO_ROOT, SCRIPTS_SPAWN_TEST_FILES),
      'these spawn tests mention .githooks and declare no hook, so a change ' +
        'to a hook or a script it runs would not select them: add each to ' +
        'DECLARED_SPAWNS (spawn-reach.mjs), or to MENTIONS_NO_HOOK in this ' +
        'file with why it runs none',
    ).toEqual([]);
  });

  it('lists only scripts spawn tests, and declares only files that are there', () => {
    const listed = [
      ...Object.keys(STARTS_NO_SCRIPT),
      ...Object.keys(MENTIONS_NO_HOOK),
      ...Object.keys(DECLARED_SPAWNS),
    ];
    expect(
      listed.filter((test) => !SCRIPTS_SPAWN_TEST_FILES.includes(test)),
    ).toEqual([]);
    expect(
      Object.values(DECLARED_SPAWNS)
        .flat()
        .filter((file) => !statExists(file)),
    ).toEqual([]);
    // A declared hook also stands for every script it runs, and
    // spawnTestsReaching throws when it walks one that is gone.
    expect(
      [...new Set(Object.values(DECLARED_SPAWNS).flat())]
        .filter((file) => file.startsWith('.githooks/'))
        .flatMap((hook) =>
          hookScriptsOf(readFileSync(path.join(REPO_ROOT, hook), 'utf8')),
        )
        .filter((file) => !statExists(file)),
      'a declared hook runs a script that is not there',
    ).toEqual([]);
  });

  it("follows a declared hook: the hook file, the script it runs and that script's imports", () => {
    const pushTests = [
      'scripts/_lib/nightly-push-window.test.mjs',
      'scripts/_lib/pre-push.test.mjs',
    ];
    // spawnTestsReaching judges each test on its own, so it gets only these
    // two: the whole spawn list would add time and nothing else to prove. This
    // assertion holds them in that list.
    expect(SCRIPTS_SPAWN_TEST_FILES).toEqual(expect.arrayContaining(pushTests));
    for (const changed of [
      '.githooks/pre-push',
      'scripts/pre-push.mjs',
      'scripts/_lib/pre-push.mjs',
    ]) {
      expect(
        spawnTestsReaching(REPO_ROOT, pushTests, [changed]),
        changed,
      ).toEqual(pushTests);
    }
  });
});
