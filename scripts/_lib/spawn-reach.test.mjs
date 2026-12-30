// @vitest-environment node

/**
 * The tests of spawn-reach.mjs, over made-up trees only. The cases over the
 * real repo are in spawn-closure-guard.test.mjs, which already reads every
 * spawn test.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fixtureModulesOf,
  hookScriptsOf,
  scriptFilesOf,
  spawnTestsReaching,
  spawnedScriptsOf,
} from './spawn-reach.mjs';

/** The scratch trees `treeOf` made, removed after each test. */
const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true });
});

/** A scratch tree: `files` maps repo-relative paths to their text. */
function treeOf(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'spawn-reach-'));
  scratch.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe('spawnedScriptsOf', () => {
  const SCRIPTS = [
    '.githooks/hook-demo.mjs',
    'scripts/_lib/mid-demo.mjs',
    'scripts/run-demo.mjs',
    'scripts/run-demo.ts',
  ];

  it.each([
    ['a bare name', "const RUN = 'run-demo.mjs';", ['scripts/run-demo.mjs']],
    [
      'a path up from the test folder',
      "new URL('../run-demo.mjs', import.meta.url)",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a path in the same folder',
      "import './mid-demo.mjs';",
      ['scripts/_lib/mid-demo.mjs'],
    ],
    [
      'a path from the repo root',
      "path.join(ROOT, 'scripts/run-demo.mjs')",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a word in a command line',
      'const cmd = "node scripts/run-demo.mjs --flag";',
      ['scripts/run-demo.mjs'],
    ],
    [
      'a name after a flag and a colon',
      "'usage: node --import=x scripts/run-demo.mjs'",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a Windows path, whose backslashes are doubled in source',
      "'scripts\\\\run-demo.mjs'",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a template literal path with a variable before the folder',
      '`${base}/scripts/run-demo.mjs`',
      ['scripts/run-demo.mjs'],
    ],
    [
      'a hook script under .githooks',
      "path.join('.githooks', 'hook-demo.mjs')",
      ['.githooks/hook-demo.mjs'],
    ],
    [
      'a name with the other extension',
      "'run-demo.ts'",
      ['scripts/run-demo.ts'],
    ],
    [
      'two names in one string, and one name twice',
      "['run-demo.mjs mid-demo.mjs', 'run-demo.mjs']",
      ['scripts/_lib/mid-demo.mjs', 'scripts/run-demo.mjs'],
    ],
  ])('finds %s', (_what, source, expected) => {
    expect(spawnedScriptsOf(source, SCRIPTS)).toEqual(expected);
  });

  it.each([
    ['a name no script has', "'other-demo.mjs'"],
    ['a name that only ends like a script', "'xrun-demo.mjs'"],
    ['a script name in a comment line', "// 'run-demo.mjs' is the entry"],
    ['a script name in a block comment line', " * spawns 'run-demo.mjs'"],
    ['a bare extension', "'.mjs'"],
    ['a glob', "'*.test.mjs'"],
    ['a name that is not in a quoted string', 'spawn(run-demo.mjs)'],
    // the known limit: a name built at run time is not a quoted script name
    [
      'a name built at run time (a known limit, not a pass)',
      "const name = ['run', 'demo'].join('-') + '.mjs';",
    ],
    ['a name built from a template variable', '`${name}.mjs`'],
  ])('finds nothing in %s', (_what, source) => {
    expect(spawnedScriptsOf(source, SCRIPTS)).toEqual([]);
  });

  it('matches a bare name to every script of that name, and a longer path to one', () => {
    const twins = ['scripts/_lib/twin-demo.mjs', 'scripts/twin-demo.mjs'];
    expect(spawnedScriptsOf("'twin-demo.mjs'", twins)).toEqual(twins);
    expect(spawnedScriptsOf("'./twin-demo.mjs'", twins)).toEqual(twins);
    expect(spawnedScriptsOf("'scripts/twin-demo.mjs'", twins)).toEqual([
      'scripts/twin-demo.mjs',
    ]);
    expect(spawnedScriptsOf("'_lib/twin-demo.mjs'", twins)).toEqual([
      'scripts/_lib/twin-demo.mjs',
    ]);
  });
});

describe('scriptFilesOf', () => {
  it('lists the scripts under scripts/ and .githooks/, sorted, and leaves out tests, node_modules and other files', () => {
    const root = treeOf({
      'scripts/z-demo.mjs': '',
      'scripts/_lib/a-demo.cjs': '',
      'scripts/_lib/typed-demo.ts': '',
      'scripts/_lib/a-demo.test.mjs': '',
      'scripts/_lib/b-demo.spec.ts': '',
      'scripts/notes-demo.md': '',
      'scripts/job-demo.py': '',
      'scripts/node_modules/dep-demo/index.mjs': '',
      '.githooks/hook-demo.mjs': '',
      '.githooks/pre-demo': '',
      'api/other-demo.mjs': '',
    });
    expect(scriptFilesOf(root)).toEqual([
      '.githooks/hook-demo.mjs',
      'scripts/_lib/a-demo.cjs',
      'scripts/_lib/typed-demo.ts',
      'scripts/z-demo.mjs',
    ]);
  });

  it('takes a tree with no .githooks folder', () => {
    expect(scriptFilesOf(treeOf({ 'scripts/only-demo.mjs': '' }))).toEqual([
      'scripts/only-demo.mjs',
    ]);
  });
});

describe('fixtureModulesOf', () => {
  it('lists the *.fixtures.<ext> files the test reaches by import, through a helper too, and no other file', () => {
    const test = 'scripts/_lib/demo.test.mjs';
    const root = treeOf({
      [test]: "import './helper-demo.mjs';\n",
      'scripts/_lib/helper-demo.mjs': "import './deep.fixtures.mjs';\n",
      'scripts/_lib/deep.fixtures.mjs': '',
      'scripts/_lib/unreached.fixtures.mjs': '',
    });
    expect(fixtureModulesOf(root, test)).toEqual([
      'scripts/_lib/deep.fixtures.mjs',
    ]);
  });
});

describe('hookScriptsOf', () => {
  it('finds a script run from beside the hook, and skips comments and paths relative to the repo it runs in', () => {
    const hook = [
      '# node "$(dirname "$0")/../scripts/commented.mjs"',
      'if [ -f scripts/in-cwd.mjs ]; then node scripts/in-cwd.mjs; fi',
      'node "$(dirname "$0")/../scripts/first.mjs" $ADDED || exit 1',
      'exec node "$(dirname "$0")/../scripts/_lib/second.mjs"',
    ].join('\n');
    expect(hookScriptsOf(hook)).toEqual([
      'scripts/_lib/second.mjs',
      'scripts/first.mjs',
    ]);
  });

  it('lists a script run twice once, and skips an indented comment', () => {
    const hook = [
      '  # node "$(dirname "$0")/../scripts/commented.mjs"',
      'node "$(dirname "$0")/../scripts/twice.mjs" check',
      'node "$(dirname "$0")/../scripts/twice.mjs" seal',
    ].join('\r\n');
    expect(hookScriptsOf(hook)).toEqual(['scripts/twice.mjs']);
  });
});

describe('spawnTestsReaching', () => {
  const TEST = 'scripts/_lib/demo.cli.test.mjs';
  const tree = () =>
    treeOf({
      [TEST]:
        "import { go } from './demo.fixtures.mjs';\nconst RUN = 'run-demo.mjs';\n",
      'scripts/_lib/demo.fixtures.mjs':
        "export const CHILD = 'child-demo.mjs';\n",
      'scripts/run-demo.mjs': "import './_lib/deep-demo.mjs';\n",
      'scripts/_lib/deep-demo.mjs': '',
      'scripts/child-demo.mjs': '',
      'scripts/other-demo.mjs': '',
    });

  it.each([
    ['a script it names', 'scripts/run-demo.mjs', [TEST]],
    ["that script's import", 'scripts/_lib/deep-demo.mjs', [TEST]],
    ['a script its fixture module names', 'scripts/child-demo.mjs', [TEST]],
    ['a script nothing names', 'scripts/other-demo.mjs', []],
    ['a file that is gone', 'scripts/gone-demo.mjs', []],
  ])('for %s', (_what, changed, expected) => {
    expect(spawnTestsReaching(tree(), [TEST], [changed])).toEqual(expected);
  });

  it('selects nothing for no changed paths, and each test once for several', () => {
    const root = tree();
    expect(spawnTestsReaching(root, [TEST], [])).toEqual([]);
    expect(
      spawnTestsReaching(
        root,
        [TEST],
        ['scripts/run-demo.mjs', 'scripts/child-demo.mjs'],
      ),
    ).toEqual([TEST]);
  });

  it('lists the tests sorted, each once, however they were given', () => {
    const one = 'scripts/_lib/a-demo.cli.test.mjs';
    const two = 'scripts/_lib/b-demo.cli.test.mjs';
    const root = treeOf({
      [one]: "'run-demo.mjs';",
      [two]: "'run-demo.mjs';",
      'scripts/run-demo.mjs': '',
    });
    expect(
      spawnTestsReaching(root, [two, one, two], ['scripts/run-demo.mjs']),
    ).toEqual([one, two]);
  });

  // DECLARED_SPAWNS is keyed by test path, so these trees borrow two real keys.
  describe('through what a test declares', () => {
    const PUSH_TEST = 'scripts/_lib/pre-push.test.mjs';

    it.each([
      ['the hook file', '.githooks/pre-push', [PUSH_TEST]],
      ['a script the hook runs', 'scripts/hooked-demo.mjs', [PUSH_TEST]],
      ["that script's import", 'scripts/_lib/behind-demo.mjs', [PUSH_TEST]],
      ['a script the hook runs where it is', 'scripts/in-cwd-demo.mjs', []],
    ])('follows a declared hook to %s', (_what, changed, expected) => {
      const root = treeOf({
        [PUSH_TEST]: '',
        '.githooks/pre-push': [
          'node scripts/in-cwd-demo.mjs',
          'exec node "$(dirname "$0")/../scripts/hooked-demo.mjs"',
        ].join('\n'),
        'scripts/hooked-demo.mjs': "import './_lib/behind-demo.mjs';\n",
        'scripts/_lib/behind-demo.mjs': '',
        'scripts/in-cwd-demo.mjs': '',
      });
      expect(spawnTestsReaching(root, [PUSH_TEST], [changed])).toEqual(
        expected,
      );
    });

    it('follows a declared script that no quoted name shows', () => {
      const test = 'scripts/_lib/gate-time-limits-reporter.spawn.test.mjs';
      const reporter = 'scripts/_lib/gate-time-limits-reporter.mjs';
      const root = treeOf({ [test]: '', [reporter]: '' });
      expect(spawnTestsReaching(root, [test], [reporter])).toEqual([test]);
    });
  });
});
