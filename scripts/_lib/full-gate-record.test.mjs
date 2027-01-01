// @vitest-environment node

/**
 * Tests for scripts/_lib/full-gate-record.mjs: the file of full gates that the
 * push guard reads, `recordFullGate`, which says whether a sealed full gate
 * goes on it, and `recordGithubGate`, which puts one that ran on GitHub there.
 * A record that says a file was tested when it was not is the failure that
 * matters, so most cases change something between the tree the gate started
 * from and the tree it sealed. The trees are taken with `workingTree`, the
 * function `seal` takes its own with.
 * Spec: docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md,
 * 2.3 and Phase 3, and 2026-12-31-github-full-gates-design.md, "The record's
 * second writer".
 */

import {
  appendFileSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { format } from 'prettier';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  FULL_SEALS_FILE,
  MAX_FULL_SEALS,
  addFullSeal,
  readFullSeals,
  recordFullGate,
  recordGithubGate,
} from './full-gate-record.mjs';
import { LOCAL_ENV_VARS } from './git-run.mjs';
import { walkImports } from './import-closure.mjs';
import {
  FULL_PLAN,
  ROOT,
  git,
  initRepo,
  levelWithOrigin,
  run,
  write,
} from './review-gate.fixtures.mjs';
import { GATE_RUNS_MAX_BYTES, workingTree } from './review-gate.mjs';
import { makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

// Wraps the real appendFileSync, readFileSync and renameSync, so every test
// reads and writes for real but the one that queues a call
// (mockImplementationOnce): to put a writer in the middle of another's write or
// of a read, or to fail as a full disk or a file another process holds open
// does, which a disk won't do on demand.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    appendFileSync: vi.fn(actual.appendFileSync),
    readFileSync: vi.fn(actual.readFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

setupScratchGit();

// `recordFullGate` and `workingTree` run git with process.env: a git hook's
// GIT_DIR and GIT_INDEX_FILE would aim them at the real repository.
beforeAll(() => {
  for (const name of LOCAL_ENV_VARS) vi.stubEnv(name, undefined);
});

/** A made-up line of the file, told apart from another by `n`. */
const entry = (n, extra = {}) => ({
  v: 1,
  tree: n.toString(16).padStart(40, '0'),
  sealedAt: '2026-01-02T03:04:05.000Z',
  worktree: '/made-up/worktree',
  paths: ['package.json'],
  ...extra,
});

const lineOf = (value) => `${JSON.stringify(value)}\n`;

describe('readFullSeals and addFullSeal', () => {
  let dir = '';

  beforeEach(() => {
    dir = makeTempDir('full-seals-');
  });

  afterEach(() => {
    // Back to the wrapped real functions, whatever a test left queued.
    vi.mocked(appendFileSync).mockReset();
    vi.mocked(readFileSync).mockReset();
    vi.mocked(renameSync).mockReset();
  });

  const file = () => path.join(dir, FULL_SEALS_FILE);
  const older = () => path.join(dir, 'gate-full-seals.1.jsonl');

  /** `count` made-up lines, the first one `from`. */
  const entries = (from, count) =>
    Array.from({ length: count }, (_, at) => entry(from + at));

  /** A line so long that the file holding it is due for rotation. */
  const full = () => entry(1, { worktree: 'w'.repeat(GATE_RUNS_MAX_BYTES) });

  it('reads none when there is no file', () => {
    expect(readFullSeals(dir)).toEqual([]);
  });

  it('adds lines, oldest first, and leaves no other file behind', () => {
    addFullSeal(dir, entry(1));
    addFullSeal(dir, entry(2));

    expect(readFullSeals(dir)).toEqual([entry(1), entry(2)]);
    expect(readdirSync(dir)).toEqual([FULL_SEALS_FILE]);
  });

  it('gives the last 100 lines: the oldest goes, and the new one is last', () => {
    writeFileSync(file(), entries(0, 100).map(lineOf).join(''));

    addFullSeal(dir, entry(100));

    expect(MAX_FULL_SEALS).toBe(100);
    expect(readFullSeals(dir)).toEqual(entries(1, 100));
  });

  it('reads the older file, then the current one', () => {
    writeFileSync(older(), entries(1, 2).map(lineOf).join(''));
    expect(readFullSeals(dir)).toEqual(entries(1, 2));

    writeFileSync(file(), lineOf(entry(3)));

    expect(readFullSeals(dir)).toEqual(entries(1, 3));
  });

  it('gives each line once, and loses none, when the record is rotated between its two reads', () => {
    const held = [full(), entry(2)];
    writeFileSync(older(), lineOf(entry(7)));
    writeFileSync(file(), held.map(lineOf).join(''));
    // A writer runs whole right after the reader's first read: its line finds
    // the file full, so the file becomes the older one.
    vi.mocked(readFileSync).mockImplementationOnce((target, options) => {
      const text = readFileSync(target, options);
      addFullSeal(dir, entry(3));
      return text;
    });

    expect(readFullSeals(dir)).toEqual(held);
  });

  it('cuts to 100 only after the lines that are not one are gone, so they take no place', () => {
    writeFileSync(older(), entries(0, 60).map(lineOf).join(''));
    writeFileSync(
      file(),
      `${entries(60, 50).map(lineOf).join('')}not JSON\n{}\n{"v":1,`,
    );

    expect(readFullSeals(dir)).toEqual(entries(10, 100));
  });

  it('gives a line that names a GitHub run, and one that does not', () => {
    const ran = entry(1, { githubRun: 123456789 });
    writeFileSync(file(), lineOf(ran) + lineOf(entry(2)));

    expect(readFullSeals(dir)).toEqual([ran, entry(2)]);
  });

  it.each([
    ['a line that is not JSON', 'not a line of JSON'],
    ['a line that is null', 'null'],
    ['a list', '[]'],
    [
      'a tree that is not an object id',
      JSON.stringify(entry(3, { tree: 'HEAD' })),
    ],
    ['a tree that is missing', JSON.stringify(entry(3, { tree: undefined }))],
    ['no paths', JSON.stringify(entry(3, { paths: undefined }))],
    ['paths that are not strings', JSON.stringify(entry(3, { paths: [1] }))],
    ['no time', JSON.stringify(entry(3, { sealedAt: undefined }))],
    ['no worktree', JSON.stringify(entry(3, { worktree: undefined }))],
    ['another version', JSON.stringify(entry(3, { v: 2 }))],
  ])('skips %s, and gives the good lines in order', (_what, bad) => {
    writeFileSync(file(), `${lineOf(entry(1))}${bad}\n${lineOf(entry(2))}`);

    expect(readFullSeals(dir)).toEqual([entry(1), entry(2)]);
  });

  it('skips a torn last line, and the next one added stands on a line of its own', () => {
    writeFileSync(file(), `${lineOf(entry(1))}{"v":1,"tree":"ab`);

    expect(readFullSeals(dir)).toEqual([entry(1)]);
    addFullSeal(dir, entry(2));
    expect(readFullSeals(dir)).toEqual([entry(1), entry(2)]);
  });

  it('adds its line to the file that is there, and writes no new one', () => {
    addFullSeal(dir, entry(1));
    // A second name for the file as it is: a replaced file would not show the
    // new line under it.
    const before = path.join(dir, 'before');
    linkSync(file(), before);

    addFullSeal(dir, entry(2));

    expect(readFileSync(before, 'utf8')).toBe(
      lineOf(entry(1)) + lineOf(entry(2)),
    );
  });

  it.each([
    ['a file that ends in a whole line', lineOf(entry(1))],
    ['a torn last line', `${lineOf(entry(1))}{"v":1,"tree":"ab`],
  ])(
    'keeps both lines of two writers at the same moment, after %s',
    (_what, before) => {
      writeFileSync(file(), before);
      // The second writer runs whole between what the first one reads of the
      // file and the first one's own write.
      vi.mocked(appendFileSync).mockImplementationOnce((target, data) => {
        addFullSeal(dir, entry(3));
        appendFileSync(target, data);
      });

      addFullSeal(dir, entry(2));

      expect(readFullSeals(dir)).toEqual([entry(1), entry(3), entry(2)]);
    },
  );

  it('moves a file at GATE_RUNS_MAX_BYTES to gate-full-seals.1.jsonl, over the older one, and reads both', () => {
    writeFileSync(older(), lineOf(entry(7)));
    writeFileSync(file(), lineOf(full()));

    addFullSeal(dir, entry(2));

    expect(readFileSync(older(), 'utf8')).toBe(lineOf(full()));
    expect(readFileSync(file(), 'utf8')).toBe(lineOf(entry(2)));
    expect(readFullSeals(dir)).toEqual([full(), entry(2)]);
  });

  it('throws when the rotation fails, and keeps the record as it was', () => {
    writeFileSync(file(), lineOf(full()));
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), {
        code: 'EPERM',
      });
    });

    expect(() => addFullSeal(dir, entry(2))).toThrow(/EPERM/);

    expect(readFileSync(file(), 'utf8')).toBe(lineOf(full()));
    expect(readdirSync(dir)).toEqual([FULL_SEALS_FILE]);
  });

  it('throws when the append fails part way: the earlier lines stay readable, and the next one stands on a line of its own', () => {
    addFullSeal(dir, entry(1));
    vi.mocked(appendFileSync).mockImplementationOnce((target, data) => {
      writeFileSync(target, String(data).slice(0, 10), { flag: 'a' });
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
        code: 'ENOSPC',
      });
    });

    expect(() => addFullSeal(dir, entry(2))).toThrow(/ENOSPC/);

    expect(readFullSeals(dir)).toEqual([entry(1)]);
    addFullSeal(dir, entry(3));
    expect(readFullSeals(dir)).toEqual([entry(1), entry(3)]);
  });

  it('throws when the file cannot be read, as a folder cannot, and adds nothing', () => {
    mkdirSync(file());

    expect(() => readFullSeals(dir)).toThrow(/EISDIR/);
    expect(() => addFullSeal(dir, entry(1))).toThrow(/EISDIR/);
    expect(readdirSync(dir)).toEqual([FULL_SEALS_FILE]);
    expect(readdirSync(file())).toEqual([]);
  });

  it('throws when the older file cannot be read', () => {
    writeFileSync(file(), lineOf(entry(1)));
    mkdirSync(older());

    expect(() => readFullSeals(dir)).toThrow(/EISDIR/);
  });

  it('is one file for every worktree of a repository', () => {
    const repo = initRepo(makeTempDir('full-seals-shared-'));
    const other = path.join(path.dirname(repo), 'other');
    git(repo, 'worktree', 'add', '-q', '-b', 'other', other);
    const commonDir = (worktree) =>
      path.resolve(worktree, git(worktree, 'rev-parse', '--git-common-dir'));

    addFullSeal(commonDir(repo), entry(1));

    expect(readFullSeals(commonDir(other))).toEqual([entry(1)]);
  });
});

/** What Prettier is run with in the scratch repos, and what their config says. */
const PRETTIER_CONFIG = { singleQuote: true };
/** A config Prettier would rewrite, and one that is as origin/main holds it. */
const UGLY = 'export default { name: "started" };\n';
const ORIGIN_CONFIG = 'export default {};\n';
const ORIGIN_PACKAGE = '{ "name": "scratch" }\n';

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** The result of a gate that went on the record, for the tree `tree`. */
const recorded = (tree) => ({
  recorded: true,
  line: `review-gate: full gate on record for the push (tree ${tree.slice(0, 9)})`,
});

/** The result of a gate that did not, for the reason `why`. */
const notRecorded = (why) => ({
  recorded: false,
  line:
    `review-gate: this full gate is NOT on record for the push: ${why}. ` +
    'Run `npm run review -- --full` again before you push a file that needs one.',
});

/**
 * A repo level with origin/main, then: package.json (a `global` path) and
 * notes.txt (in no area) differ from it, and so does docs/a.md, which needs no
 * full gate. The test moves into it, as a gate runs in its worktree.
 */
function changedRepo() {
  const repo = initRepo(makeTempDir('full-record-'));
  write(repo, '.prettierrc.json', `${JSON.stringify(PRETTIER_CONFIG)}\n`);
  write(repo, '.prettierignore', 'ignored.mjs\n');
  write(repo, 'package.json', ORIGIN_PACKAGE);
  write(repo, 'vite.config.ts', ORIGIN_CONFIG);
  write(repo, 'docs/a.md', 'a doc\n');
  levelWithOrigin(repo);
  write(repo, 'package.json', '{ "name": "scratch", "private": true }\n');
  write(repo, 'notes.txt', 'a note\n');
  write(repo, 'docs/a.md', 'a doc, changed\n');
  process.chdir(repo);
  return repo;
}

describe('recordFullGate', () => {
  let repo = '';

  beforeEach(() => {
    repo = changedRepo();
  });

  afterEach(() => {
    process.chdir(ROOT);
  });

  /** A full gate over the repo: `during` is what happens while it runs. */
  async function fullGate(during = () => {}) {
    const startTree = workingTree();
    during();
    const tree = workingTree();
    const result = await recordFullGate({ tree, plan: FULL_PLAN, startTree });
    return { result, tree };
  }

  const seals = () => readFullSeals(path.join(repo, '.git'));

  /** What the scratch repo's Prettier makes of `text` in `file`. */
  const prettified = (file, text) =>
    format(text, { ...PRETTIER_CONFIG, filepath: path.join(repo, file) });

  it('records the tree, with the global and unknown paths that differ from origin/main', async () => {
    const { result, tree } = await fullGate();

    expect(result).toEqual(recorded(tree));
    expect(seals()).toEqual([
      {
        v: 1,
        tree,
        sealedAt: expect.stringMatching(ISO),
        worktree: git(repo, 'rev-parse', '--show-toplevel'),
        paths: ['notes.txt', 'package.json'],
      },
    ]);
  });

  it('records it in the common dir from a linked worktree, naming that worktree', async () => {
    const other = path.join(path.dirname(repo), 'other');
    git(repo, 'worktree', 'add', '-q', '-b', 'other', other);
    write(other, 'notes.txt', 'another note\n');
    process.chdir(other);

    const { result, tree } = await fullGate();

    expect(result).toEqual(recorded(tree));
    // The main worktree's git dir is the common one.
    expect(seals()).toEqual([
      expect.objectContaining({
        tree,
        worktree: git(other, 'rev-parse', '--show-toplevel'),
        paths: ['notes.txt'],
      }),
    ]);
  });

  it('records a gate during which only a file that needs no full gate changed', async () => {
    const { result, tree } = await fullGate(() =>
      write(repo, 'docs/a.md', 'edited during the run\n'),
    );

    expect(result).toEqual(recorded(tree));
    expect(seals()).toEqual([expect.objectContaining({ tree })]);
  });

  it('records a code file that the run left as Prettier formats it', async () => {
    write(repo, 'vite.config.ts', UGLY);
    const pretty = await prettified('vite.config.ts', UGLY);
    expect(pretty).not.toBe(UGLY);

    const { result, tree } = await fullGate(() =>
      write(repo, 'vite.config.ts', pretty),
    );

    expect(result).toEqual(recorded(tree));
    expect(seals()).toEqual([
      expect.objectContaining({
        paths: ['notes.txt', 'package.json', 'vite.config.ts'],
      }),
    ]);
  });

  it("records nothing for a code file that is Prettier's output plus an edit", async () => {
    write(repo, 'vite.config.ts', UGLY);
    const pretty = await prettified('vite.config.ts', UGLY);

    const { result } = await fullGate(() =>
      write(repo, 'vite.config.ts', `${pretty}export const extra = 1;\n`),
    );

    expect(result).toEqual(notRecorded('vite.config.ts changed while it ran'));
    expect(seals()).toEqual([]);
  });

  it.each([
    [
      'package.json is edited',
      () => write(repo, 'package.json', '{ "name": "edited" }\n'),
      'package.json',
    ],
    [
      // It drops out of the changed paths, so only the two trees show it.
      "package.json goes back to origin/main's content",
      () => write(repo, 'package.json', ORIGIN_PACKAGE),
      'package.json',
    ],
    [
      'a new global file appears',
      () => write(repo, 'eslint.config.ts', 'export default [];\n'),
      'eslint.config.ts',
    ],
    [
      'a global code file is deleted',
      () => unlinkSync(path.join(repo, 'vite.config.ts')),
      'vite.config.ts',
    ],
    [
      'a file that is no code is deleted',
      () => unlinkSync(path.join(repo, 'notes.txt')),
      'notes.txt',
    ],
    [
      'two files are edited, and both are named',
      () => {
        write(repo, 'notes.txt', 'edited\n');
        write(repo, 'package.json', '{}\n');
      },
      'notes.txt, package.json',
    ],
  ])('records nothing when %s', async (_what, during, named) => {
    const { result } = await fullGate(during);

    expect(result).toEqual(notRecorded(`${named} changed while it ran`));
    expect(seals()).toEqual([]);
  });

  it("records nothing for Prettier's formatting of a file the chain's Prettier does not read", async () => {
    write(repo, 'package.json', '{"name":"scratch",\n\n\n"private":true}\n');
    const pretty = await prettified(
      'package.json',
      readFileSync(path.join(repo, 'package.json'), 'utf8'),
    );

    const { result } = await fullGate(() =>
      write(repo, 'package.json', pretty),
    );

    expect(result).toEqual(notRecorded('package.json changed while it ran'));
  });

  it('records nothing for a rewrite of a file Prettier ignores', async () => {
    write(repo, 'ignored.mjs', UGLY);
    const pretty = await prettified('ignored.mjs', UGLY);

    const { result } = await fullGate(() => write(repo, 'ignored.mjs', pretty));

    expect(result).toEqual(notRecorded('ignored.mjs changed while it ran'));
    expect(seals()).toEqual([]);
  });

  it('sees an edit outside the folder it runs in, where git is set to list paths relative to it', async () => {
    git(repo, 'config', 'diff.relative', 'true');
    process.chdir(path.join(repo, 'docs'));

    const { result } = await fullGate(() =>
      write(repo, 'package.json', '{ "name": "edited" }\n'),
    );

    expect(result).toEqual(notRecorded('package.json changed while it ran'));
    expect(seals()).toEqual([]);
  });

  it('records nothing when the changed files cannot be listed', async () => {
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');

    const { result } = await fullGate();

    expect(result).toEqual(
      notRecorded('the changed files could not be listed'),
    );
    expect(seals()).toEqual([]);
  });

  it('records nothing when the tree it started from is unknown', async () => {
    const result = await recordFullGate({
      tree: workingTree(),
      plan: FULL_PLAN,
      startTree: null,
    });

    expect(result).toEqual(notRecorded('the tree it started from is unknown'));
    expect(seals()).toEqual([]);
  });

  it('records nothing for a plan that is not full, and has no line to print', async () => {
    const tree = workingTree();

    const result = await recordFullGate({
      tree,
      plan: { ...FULL_PLAN, full: false },
      startTree: tree,
    });

    expect(result).toEqual({ recorded: false, line: '' });
    expect(seals()).toEqual([]);
  });

  it('throws, and records nothing, when git cannot compare the two trees', async () => {
    const gate = recordFullGate({
      tree: workingTree(),
      plan: FULL_PLAN,
      startTree: '0'.repeat(40),
    });

    await expect(gate).rejects.toThrow(/git diff .*bad object/);
    expect(seals()).toEqual([]);
  });

  it('throws, and records nothing, when Prettier cannot parse what the gate started from, naming the file', async () => {
    write(repo, 'vite.config.ts', 'export default {;\n');

    const gate = fullGate(() => write(repo, 'vite.config.ts', ORIGIN_CONFIG));

    await expect(gate).rejects.toMatchObject({
      message: expect.stringMatching(/^vite\.config\.ts: \S/),
      cause: expect.any(SyntaxError),
    });
    expect(seals()).toEqual([]);
  });

  it('takes the paths on the line from the sealed tree, not from the working copy as it is now', async () => {
    const startTree = workingTree();
    const tree = workingTree();
    // package.json goes back to origin/main's content after the tree was taken,
    // so the changed files listed now do not hold it.
    write(repo, 'package.json', ORIGIN_PACKAGE);

    const result = await recordFullGate({ tree, plan: FULL_PLAN, startTree });

    expect(result).toEqual(recorded(tree));
    expect(seals()).toEqual([
      expect.objectContaining({ paths: ['notes.txt', 'package.json'] }),
    ]);
  });

  it('loads with no node_modules, and needs Prettier only for a code file that changed during the run', () => {
    const lib = makeTempDir('full-record-lib-');
    const { reached } = walkImports(ROOT, [
      'scripts/_lib/full-gate-record.mjs',
    ]);
    for (const file of reached) {
      copyFileSync(path.join(ROOT, file), path.join(lib, path.basename(file)));
    }
    const url = (name) => pathToFileURL(path.join(lib, name)).href;
    // A full gate in a child of its own; argv[1] names the file to edit in it.
    const script = [
      "const { writeFileSync } = await import('node:fs');",
      `const { recordFullGate } = await import(${JSON.stringify(url('full-gate-record.mjs'))});`,
      `const { workingTree } = await import(${JSON.stringify(url('review-gate.mjs'))});`,
      'const startTree = workingTree();',
      "if (process.argv[1]) writeFileSync(process.argv[1], 'export default [];\\n');",
      'const tree = workingTree();',
      'const plan = { full: true };',
      'console.log((await recordFullGate({ tree, plan, startTree })).line);',
    ].join('\n');
    const child = (...args) =>
      run(repo, process.execPath, [
        '--input-type=module',
        '-e',
        script,
        ...args,
      ]);

    const untouched = child();
    expect(untouched.stderr).toBe('');
    expect(untouched.stdout).toContain('full gate on record for the push');

    const notCode = child('notes.txt');
    expect(notCode.stderr).toBe('');
    expect(notCode.stdout).toContain('notes.txt changed while it ran');

    const code = child('vite.config.ts');
    expect(code.status).toBe(1);
    expect(code.stderr).toContain("Cannot find package 'prettier'");
  });
});

describe('recordGithubGate', () => {
  let repo = '';
  /** The commit a snapshot of `repo` would be made on. */
  let mergeBase = '';

  beforeEach(() => {
    repo = changedRepo();
    mergeBase = git(repo, 'rev-parse', 'origin/main');
  });

  afterEach(() => {
    process.chdir(ROOT);
    vi.mocked(appendFileSync).mockReset();
  });

  const seals = () => readFullSeals(path.join(repo, '.git'));
  const record = (tree, base = mergeBase) =>
    recordGithubGate({ tree, mergeBase: base, githubRun: 123456789 });

  it("puts the line a local gate puts, plus the run's id, and says it ran on GitHub", () => {
    const tree = workingTree();

    const result = record(tree);

    expect(result).toEqual({
      recorded: true,
      line: `review-gate: full gate on record for the push (tree ${tree.slice(0, 9)}, ran on GitHub)`,
    });
    expect(seals()).toStrictEqual([
      {
        v: 1,
        tree,
        sealedAt: expect.stringMatching(ISO),
        worktree: git(repo, 'rev-parse', '--show-toplevel'),
        paths: ['notes.txt', 'package.json'],
        githubRun: 123456789,
      },
    ]);
  });

  it('lists its paths from the merge-base it is given, though origin/main has moved', () => {
    const tree = workingTree();
    // As a push during the run would leave it: origin/main holds all of it.
    git(repo, 'add', '--all');
    git(repo, 'commit', '-q', '-m', 'on origin/main meanwhile');
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    record(tree);

    expect(seals()).toEqual([
      expect.objectContaining({ paths: ['notes.txt', 'package.json'] }),
    ]);
  });

  it('records the tree whatever the working copy holds by now: a snapshot cannot change while it runs', () => {
    const tree = workingTree();
    write(repo, 'package.json', ORIGIN_PACKAGE);

    expect(record(tree).recorded).toBe(true);
    expect(seals()).toEqual([
      expect.objectContaining({
        tree,
        paths: ['notes.txt', 'package.json'],
      }),
    ]);
  });

  it('throws, and records nothing, when git cannot compare the tree with the merge-base', () => {
    const tree = workingTree();

    expect(() => record(tree, '0'.repeat(40))).toThrow(/git diff .*bad object/);
    expect(seals()).toEqual([]);
  });

  it('throws when the record cannot be written', () => {
    vi.mocked(appendFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, open'), {
        code: 'EPERM',
      });
    });

    expect(() => record(workingTree())).toThrow(/EPERM/);
    expect(seals()).toEqual([]);
  });
});
