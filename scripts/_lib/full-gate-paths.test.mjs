// @vitest-environment node
// localOnlyPaths over trees built in one throwaway repository, which GIT_DIR
// points the module at: it reads git's objects only, so no work tree is
// needed. full-gate-paths.repo.test.mjs holds the list to this repository.
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { localOnlyPaths } from './full-gate-paths.mjs';
import { AREA_PATTERNS } from './gate-plan.mjs';
import { GitError } from './git-run.mjs';
import { git, makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

setupScratchGit();

let repo = '';
beforeAll(() => {
  repo = makeTempDir('full-gate-paths-');
  git(repo, 'init', '-q');
  // Some trees below hold names that differ only in letter case.
  git(repo, 'config', 'core.ignorecase', 'false');
  vi.stubEnv('GIT_DIR', path.join(repo, '.git'));
});

/** @type {Map<string, string>} Blob ids by content. */
const blobs = new Map();

function blobOf(content) {
  let oid = blobs.get(content);
  if (oid === undefined) {
    const file = path.join(repo, 'blob');
    writeFileSync(file, content);
    oid = git(repo, 'hash-object', '-w', '--no-filters', file);
    blobs.set(content, oid);
  }
  return oid;
}

/** The id of a tree that holds exactly `files`, path to content. */
function treeOf(files) {
  git(repo, 'read-tree', '--empty');
  const entries = Object.entries(files).flatMap(([file, content]) => [
    '--cacheinfo',
    `100644,${blobOf(content)},${file}`,
  ]);
  if (entries.length > 0) git(repo, 'update-index', '--add', ...entries);
  return git(repo, 'write-tree');
}

const commitOf = (files) =>
  git(repo, 'commit-tree', treeOf(files), '-m', 'base');

/** What the module says of a snapshot `after` on a merge-base `before`. */
const between = (before, after) =>
  localOnlyPaths(commitOf(before), treeOf(after));

/** Every one of `paths` as a file of its own. */
const filesAt = (paths, content = 'x\n') =>
  Object.fromEntries(paths.map((file) => [file, content]));

const gate = (file) => ({ path: file, reason: 'gate' });
const secret = (file) => ({ path: file, reason: 'secret' });

/** The result in path order, whatever order git listed it in. */
const byPath = (entries) =>
  [...entries].sort((a, b) => (a.path < b.path ? -1 : 1));

describe('localOnlyPaths: which differences count', () => {
  it('lists a listed file that was changed, added or deleted, with its reason', () => {
    const result = between(
      {
        'api/_lib/schwab.ts': 'one\n',
        'api/_lib/logger.ts': 'gone\n',
        'api/positions.ts': 'one\n',
      },
      {
        'api/_lib/schwab.ts': 'two\n',
        'api/auth/new.ts': 'new\n',
        'api/positions.ts': 'two\n',
        'scripts/review-gate.mjs': 'new\n',
      },
    );
    expect(byPath(result)).toEqual([
      secret('api/_lib/logger.ts'),
      secret('api/_lib/schwab.ts'),
      secret('api/auth/new.ts'),
      gate('scripts/review-gate.mjs'),
    ]);
  });

  it('lists nothing for a listed file that did not change', () => {
    const same = { 'api/_lib/schwab.ts': 'one\n', 'package.json': '{}\n' };
    expect(between(same, { ...same, 'api/positions.ts': 'new\n' })).toEqual([]);
    expect(between(same, same)).toEqual([]);
  });

  it('lists the old name of a listed file that was renamed away', () => {
    expect(
      between(
        { 'api/auth/callback.ts': 'the same text\n' },
        { 'api/moved.ts': 'the same text\n' },
      ),
    ).toEqual([secret('api/auth/callback.ts')]);
  });

  it('lists the new name of a file renamed onto the list', () => {
    expect(
      between(
        { 'api/moved.ts': 'the same text\n' },
        { 'api/auth/callback.ts': 'the same text\n' },
      ),
    ).toEqual([secret('api/auth/callback.ts')]);
  });

  // Git quotes such a name unless it is asked for NULs.
  it('lists a listed file whose name git would quote', () => {
    const file = 'api/auth/café.ts';
    expect(between({ [file]: 'one\n' }, { [file]: 'two\n' })).toEqual([
      secret(file),
    ]);
  });

  // `ignore = all` in .gitmodules leaves a submodule out of a diff unless the
  // command says otherwise.
  it('lists a submodule that .gitmodules says to ignore', () => {
    const submoduleAt = (commit) => {
      git(repo, 'read-tree', '--empty');
      const entry = `160000,${commit},api/auth/vendor`;
      git(repo, 'update-index', '--add', '--cacheinfo', entry);
      return git(repo, 'write-tree');
    };
    const first = submoduleAt('1'.repeat(40));
    const base = git(repo, 'commit-tree', first, '-m', 'base');
    const tree = submoduleAt('2'.repeat(40));
    const modules = path.join(repo, '.gitmodules');
    writeFileSync(
      modules,
      '[submodule "v"]\n\tpath = api/auth/vendor\n\turl = ./v\n\tignore = all\n',
    );
    vi.stubEnv('GIT_WORK_TREE', repo);
    try {
      expect(localOnlyPaths(base, tree)).toEqual([secret('api/auth/vendor')]);
    } finally {
      vi.stubEnv('GIT_WORK_TREE', undefined);
      rmSync(modules);
    }
  });

  // A push sends the objects as they are, so a replace ref in this clone must
  // not change what is read: neither the list of paths nor a file's text.
  it('reads the merge-base as it is pushed, whatever replaces it', () => {
    const base = commitOf({ 'package.json': '{"scripts":{"a":"1"}}' });
    const after = {
      'api/auth/new.ts': 'new\n',
      'package.json': '{"scripts":{"a":"2"}}',
    };
    const tree = treeOf(after);
    git(repo, 'replace', base, commitOf(after));
    try {
      expect(localOnlyPaths(base, tree)).toEqual([
        secret('api/auth/new.ts'),
        gate('package.json'),
      ]);
    } finally {
      git(repo, 'replace', '-d', base);
    }
  });

  it('throws when git cannot answer', () => {
    const tree = treeOf({ 'api/positions.ts': 'one\n' });
    expect(() => localOnlyPaths('0'.repeat(40), tree)).toThrow(GitError);
    expect(() => localOnlyPaths(commitOf({}), 'no-such-tree')).toThrow(
      GitError,
    );
  });
});

describe("localOnlyPaths: the gate's own machinery", () => {
  /** A file that only this pattern of the `global` area names. */
  const sampleOf = (pattern) => pattern.replace(/\*$/, '.mjs');

  const GATE_SAMPLES = AREA_PATTERNS.global
    .filter(
      (pattern) =>
        pattern.startsWith('scripts/') || pattern.startsWith('.githooks/'),
    )
    .map(sampleOf);

  it('keeps every gate script and the pre-commit hook of the global area local', () => {
    expect(GATE_SAMPLES).toContain('.githooks/pre-commit');
    expect(GATE_SAMPLES).toContain('scripts/review-gate.mjs');
    expect(GATE_SAMPLES).toContain('scripts/_lib/full-gate.mjs');
    expect(byPath(between({}, filesAt(GATE_SAMPLES)))).toEqual(
      byPath(GATE_SAMPLES.map(gate)),
    );
  });

  it('keeps the files of a gate fixture folder, and this list itself', () => {
    const paths = [
      'scripts/_lib/full-gate-paths.mjs',
      'scripts/_lib/review-summary-fixtures/full.log',
    ];
    expect(byPath(between({}, filesAt(paths)))).toEqual(paths.map(gate));
  });

  it("keeps a new file of gate-plan's, and no test of the gate but its own", () => {
    const stays = [
      'scripts/_lib/gate-lock.test.mjs',
      'scripts/_lib/gate-plan-chain.mjs',
      'scripts/_lib/gate-plan-fixtures/a.test.mjs',
    ];
    const goes = ['scripts/_lib/gate-plan-chain.test.mjs'];
    expect(byPath(between({}, filesAt([...stays, ...goes])))).toEqual(
      stays.map(gate),
    );
  });

  it("lets gate-plan's tests, and what is not the gate, go", () => {
    const paths = [
      '.github/dependabot.yml',
      '.githooks/pre-push',
      'eslint.config.ts',
      'package-lock.json',
      'scripts/_lib/gate-plan.test.mjs',
      'scripts/backfill-nope.mjs',
      'vite.config.ts',
    ];
    expect(between({}, filesAt(paths))).toEqual([]);
  });

  it('keeps every workflow but ci.yml local: changed, added or deleted', () => {
    const result = between(
      {
        '.github/workflows/full-gate.yml': 'one\n',
        '.github/workflows/ml-pipeline.yml': 'one\n',
      },
      {
        '.github/workflows/full-gate.yml': 'two\n',
        '.github/workflows/new.yml': 'one\n',
      },
    );
    expect(byPath(result)).toEqual([
      gate('.github/workflows/full-gate.yml'),
      gate('.github/workflows/ml-pipeline.yml'),
      gate('.github/workflows/new.yml'),
    ]);
  });
});

describe('localOnlyPaths: gate-plan.mjs counts for what builds the list', () => {
  const PLAN = 'scripts/_lib/gate-plan.mjs';
  // The shape of the real file, which full-gate-paths.repo.test.mjs reads.
  const TEXT = [
    "import path from 'node:path';",
    'const GATE_LIB_PREFIXES = [',
    "  'review-gate',",
    "  'full-gate',",
    '];',
    'export const OTHER = Object.freeze({',
    '  a: Object.freeze([',
    "    'x',",
    '  ]),',
    '});',
    'export const AREA_PATTERNS = Object.freeze({',
    '  global: Object.freeze([',
    "    'scripts/check-coverage-floor.mjs',",
    '  ]),',
    '  guarded: Object.freeze([',
    "    'ml/src/a.py',",
    '  ]),',
    '});',
    'const RULES = [',
    "  { pattern: 'api/**' },",
    '];',
    "const LIB_DIR = 'scripts/_lib/';",
    'const PREFIX_FORM = /x/;',
    'export function matchesPath(filePath, pattern) {',
    '  if (pattern === filePath) return true;',
    '  return path.posix.matchesGlob(filePath, pattern);',
    '}',
    'export function classifyPath() {}',
    '',
  ].join('\n');

  /** TEXT with one piece of it replaced. */
  function edited(from, to) {
    expect(TEXT).toContain(from);
    return TEXT.replace(from, to);
  }
  const judged = (before, after) =>
    between({ [PLAN]: before }, { [PLAN]: after });

  it.each([
    ['a gate module loses its prefix', edited("  'full-gate',\n", '')],
    [
      'a script moves out of the global area',
      edited(
        "    'scripts/check-coverage-floor.mjs',\n  ]),\n  guarded: Object.freeze([\n",
        "  ]),\n  guarded: Object.freeze([\n    'scripts/check-coverage-floor.mjs',\n",
      ),
    ],
    [
      'matchesPath changes',
      edited('  if (pattern === filePath) return true;\n', ''),
    ],
    [
      'the folder matchesPath reads changes',
      edited("const LIB_DIR = 'scripts/_lib/';", "const LIB_DIR = 'x/';"),
    ],
    [
      'matchesPath ends another way',
      edited(
        '  return path.posix.matchesGlob(filePath, pattern);\n',
        '  return false;\n',
      ),
    ],
    ['a block starts twice', `${TEXT}  global: Object.freeze([\n  ]),\n`],
    // Beside the area, and the list is no longer what it reads as.
    [
      'the prefix list is cut down after it',
      edited(
        '];\nexport const OTHER',
        '];\nGATE_LIB_PREFIXES.pop();\nexport const OTHER',
      ),
    ],
    [
      'the areas are exported again through a filter',
      `${edited('export const AREA_PATTERNS', 'const ALL')}export const AREA_PATTERNS = { global: ALL.global.filter(Boolean) };\n`,
    ],
    [
      'the path module comes from elsewhere',
      edited("import path from 'node:path';", "import path from './p.mjs';"),
    ],
  ])('keeps it local when %s', (_label, after) => {
    expect(judged(TEXT, after)).toEqual([gate(PLAN)]);
  });

  it.each([
    ['a rule changes', edited("{ pattern: 'api/**' }", "{ pattern: 'a' }")],
    ["another area's row goes", edited("    'ml/src/a.py',\n", '')],
    [
      'what follows matchesPath changes',
      edited('classifyPath() {}', 'classifyPath() { return 1; }'),
    ],
  ])('lets it go when %s', (_label, after) => {
    expect(judged(TEXT, after)).toEqual([]);
  });

  // With a block missing on both sides there is nothing to compare.
  it.each([
    ['the global area', 'global: Object.freeze(['],
    ['matchesPath', 'const LIB_DIR = '],
    ['the end of matchesPath', 'matchesGlob(filePath, pattern);\n}'],
  ])('keeps it local when neither side has %s', (_label, anchor) => {
    const before = edited(anchor, '');
    const after = before.replace("'ml/src/a.py'", "'ml/src/b.py'");
    expect(judged(before, after)).toEqual([gate(PLAN)]);
  });

  it('keeps it local when it is added or deleted', () => {
    expect(between({}, { [PLAN]: TEXT })).toEqual([gate(PLAN)]);
    expect(between({ [PLAN]: TEXT }, {})).toEqual([gate(PLAN)]);
  });
});

describe('localOnlyPaths: login, token and secret files', () => {
  // The spec's table, written out: "What stays on the PC", second row.
  const SECRET_SAMPLES = [
    'api/auth/callback.ts',
    'api/auth/sub/deeper.ts',
    'api/_lib/schwab.ts',
    'api/_lib/schwab-fetch.ts',
    'api/_lib/auth-failure.ts',
    'api/_lib/auth-helpers.ts',
    'api/_lib/guest-auth.ts',
    'api/_lib/secret-compare.ts',
    'api/_lib/request-scope.ts',
    'api/_lib/cron-helpers.ts',
    'api/_lib/cron-instrumentation.ts',
    'api/_lib/redact-error.ts',
    'api/_lib/redact-upstream-body.ts',
    'api/_lib/logger.ts',
    'api/_lib/sentry.ts',
    'api/ml/analyze-plots.ts',
    'api/push/notify.ts',
    'src/utils/auth.ts',
    'scripts/_lib/schwab-local.mjs',
    'scripts/_lib/backfill-cli.mjs',
    'scripts/_lib/db-host.ts',
    'scripts/_lib/tastytrade-probe.ts',
    'ml/src/research_ledger/envfiles.py',
    'ml/src/research_ledger/redact.py',
    'sidecar/src/auth.py',
    'sidecar/src/health.py',
    'sidecar/src/takeit_server.py',
    'uw-stream/src/auth.py',
    'uw-stream/src/health.py',
    'uw-stream/src/logger_setup.py',
    'sidecar/src/sentry_setup.py',
    'uw-stream/src/sentry_setup.py',
    'nightly/src/monitoring.py',
  ];

  it('keeps each file of the table local', () => {
    expect(byPath(between({}, filesAt(SECRET_SAMPLES)))).toEqual(
      byPath(SECRET_SAMPLES.map(secret)),
    );
  });

  it('lets other server code go', () => {
    const paths = [
      'api/__tests__/secret-compare.test.ts',
      'api/_lib/db.ts',
      'api/authorize.ts',
      'api/positions.ts',
      'sidecar/src/main.py',
      'src/utils/black-scholes.ts',
      'uw-stream/src/db.py',
    ];
    expect(between({}, filesAt(paths))).toEqual([]);
  });
});

describe('localOnlyPaths: letter case', () => {
  // On Windows the two spellings name one file, and git keeps whichever it was
  // given.
  it('matches a listed path in another letter case', () => {
    const paths = [
      '.GitHooks/Pre-Commit',
      '.GitHub/Workflows/new.yml',
      'API/_Lib/Schwab.ts',
      'Package.json',
      'Scripts/_lib/Review-Gate.mjs',
      'api/AUTH/callback.ts',
      'api/_lib/SECRET-new.ts',
    ];
    expect(byPath(between({}, filesAt(paths)))).toEqual([
      gate('.GitHooks/Pre-Commit'),
      gate('.GitHub/Workflows/new.yml'),
      secret('API/_Lib/Schwab.ts'),
      gate('Package.json'),
      gate('Scripts/_lib/Review-Gate.mjs'),
      secret('api/AUTH/callback.ts'),
      secret('api/_lib/SECRET-new.ts'),
    ]);
  });

  it('lists both spellings of a rename that changes letter case alone', () => {
    expect(
      byPath(
        between(
          { 'api/_lib/schwab.ts': 'one\n' },
          { 'api/_lib/Schwab.ts': 'one\n' },
        ),
      ),
    ).toEqual([secret('api/_lib/Schwab.ts'), secret('api/_lib/schwab.ts')]);
  });
});

describe('localOnlyPaths: package.json counts for its scripts alone', () => {
  const packageOf = (value) => ({
    'package.json': `${JSON.stringify(value, null, 2)}\n`,
  });
  const SCRIPTS = { lint: 'eslint .', test: 'vitest' };
  const BASE = packageOf({ scripts: SCRIPTS, dependencies: { a: '1.0.0' } });

  it('lets a change outside the scripts go', () => {
    const after = packageOf({
      scripts: SCRIPTS,
      dependencies: { a: '2.0.0', b: '1.0.0' },
    });
    expect(between(BASE, after)).toEqual([]);
  });

  it('compares the scripts as parsed JSON, not as text', () => {
    const after = {
      'package.json':
        '{"dependencies":{"a":"1.0.0"},"scripts":{"test":"vitest","lint":"eslint ."}}',
    };
    expect(between(BASE, after)).toEqual([]);
  });

  it('keeps a changed script local', () => {
    const after = packageOf({
      scripts: { ...SCRIPTS, lint: 'true' },
      dependencies: { a: '1.0.0' },
    });
    expect(between(BASE, after)).toEqual([gate('package.json')]);
  });

  const BROKEN = { 'package.json': '{"scripts": ' };
  it.each([
    ['is added', {}, BASE],
    ['is deleted', BASE, {}],
    ['stops parsing', BASE, BROKEN],
    ['did not parse before', BROKEN, BASE],
    ['parses on neither side', BROKEN, { 'package.json': '{' }],
    ['has no scripts on either side', packageOf({ a: 1 }), packageOf({ a: 2 })],
    [
      'has scripts that are no object',
      packageOf({ scripts: 'x', a: 1 }),
      packageOf({ scripts: 'x', a: 2 }),
    ],
    [
      'has scripts that are a list',
      packageOf({ scripts: [], a: 1 }),
      packageOf({ scripts: [], a: 2 }),
    ],
    [
      'has scripts that are null',
      packageOf({ scripts: null, a: 1 }),
      packageOf({ scripts: null, a: 2 }),
    ],
    ['is JSON null after', BASE, { 'package.json': 'null\n' }],
  ])('keeps it local when it %s', (_label, before, after) => {
    expect(between(before, after)).toEqual([gate('package.json')]);
  });

  it('judges the root package.json alone', () => {
    expect(
      between(
        { 'sidecar/package.json': '{"scripts":{"a":"1"}}' },
        { 'sidecar/package.json': '{"scripts":{"a":"2"}}' },
      ),
    ).toEqual([]);
  });
});

describe('localOnlyPaths: ci.yml counts for its on: block alone', () => {
  const CI = '.github/workflows/ci.yml';
  const ciOf = (...lines) => ({ [CI]: `${lines.join('\n')}\n` });
  const ON = ['on:', '  push:', '    branches: [main]', '  workflow_dispatch:'];
  // `runs-on:`, which every workflow has, ends in the key's own letters.
  const AFTER_ON = [
    'permissions:',
    '  contents: read',
    'jobs:',
    '  a:',
    '    runs-on: ubuntu-latest',
  ];
  const BASE = ciOf('name: CI', '', ...ON, '', '# who may', ...AFTER_ON);

  it('lets a change outside the block go, its comments and blank lines included', () => {
    const after = ciOf(
      'name: CI again',
      '',
      ...ON,
      '# another comment',
      '',
      '',
      'permissions:',
      '  contents: write',
      'jobs:',
      '  b:',
      '    runs-on: windows-latest',
    );
    expect(between(BASE, after)).toEqual([]);
  });

  it.each([
    [
      'a trigger is added',
      ciOf('name: CI', ...ON, '  pull_request:', ...AFTER_ON),
    ],
    [
      'a branch is changed',
      ciOf(
        'name: CI',
        'on:',
        '  push:',
        "    branches: ['**']",
        '  workflow_dispatch:',
        ...AFTER_ON,
      ),
    ],
    ['the on: key is gone', ciOf('name: CI', ...AFTER_ON)],
    [
      'the key is quoted',
      ciOf('name: CI', '"on":', ...ON.slice(1), ...AFTER_ON),
    ],
    ['there are two on: keys', ciOf('name: CI', ...ON, ...ON, ...AFTER_ON)],
  ])('keeps it local when %s', (_label, after) => {
    expect(between(BASE, after)).toEqual([gate(CI)]);
  });

  it.each([
    ['is added', {}, BASE],
    ['is deleted', BASE, {}],
    ['had no on: block before', ciOf(...AFTER_ON), BASE],
    ['has no on: block on either side', ciOf(...AFTER_ON), ciOf('jobs: {}')],
  ])('keeps it local when it %s', (_label, before, after) => {
    expect(between(before, after)).toEqual([gate(CI)]);
  });

  // YAML takes each of these for the same key.
  it.each(['"on":', "'on':", 'on :'])(
    'keeps it local when a second key is written %s',
    (key) => {
      const after = ciOf(
        'name: CI',
        ...ON,
        ...AFTER_ON,
        key,
        '  pull_request:',
      );
      expect(between(BASE, after)).toEqual([gate(CI)]);
    },
  );

  // YAML ends a line at each of these, so what follows one is no comment.
  it.each([
    ['a carriage return', '\r'],
    ['a next-line character', '\u0085'],
    ['a line separator', '\u2028'],
    ['a paragraph separator', '\u2029'],
  ])('reads a trigger after %s in a comment line', (_label, end) => {
    const comment = `  # who${end}  pull_request:`;
    const after = ciOf('name: CI', ...ON, comment, ...AFTER_ON);
    expect(between(BASE, after)).toEqual([gate(CI)]);
  });

  // YAML lets a list sit at the same depth as its key.
  it('reads a list at the left margin as part of the block', () => {
    expect(
      between(
        ciOf('on:', '- push', ...AFTER_ON),
        ciOf('on:', '- push', '- pull_request', ...AFTER_ON),
      ),
    ).toEqual([gate(CI)]);
  });

  it('reads a block that ends the file', () => {
    const last = (trigger) => ciOf('jobs: {}', 'on:', `  ${trigger}:`);
    expect(between(last('push'), last('pull_request'))).toEqual([gate(CI)]);
    expect(
      between(last('push'), ciOf('jobs: { a: {} }', 'on:', '  push:')),
    ).toEqual([]);
  });

  it('reads a trigger on the line of the key', () => {
    const inline = (trigger, job) => ciOf(`on: ${trigger}`, `jobs: ${job}`);
    expect(between(inline('push', '{}'), inline('push', '[]'))).toEqual([]);
    expect(between(inline('push', '{}'), inline('pull_request', '{}'))).toEqual(
      [gate(CI)],
    );
  });
});
