// @vitest-environment node

/**
 * Tests for scripts/_lib/format-staged.mjs, the formatter that
 * .githooks/pre-commit runs first on every commit, and for its CLI,
 * scripts/format-staged.mjs. The direct cases call formatStaged on throwaway
 * repos; the hook cases commit through the real hook, as the owner does (no
 * CLAUDECODE), with an untracked scripts/format-staged.mjs in the scratch repo
 * that imports the real CLI by its file URL. Shared helpers are in
 * review-gate.fixtures.mjs. Design: docs/superpowers/specs/2026-12-05-ci-test-split-design.md,
 * "Format on commit".
 *
 * Each scratch repo carries its own .prettierrc.json with no plugins, since a
 * temp folder has no Prettier config above it.
 */

import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { format } from 'prettier';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTENSIONS, formatStaged } from './format-staged.mjs';
import { GitError, git as gitRun } from './git-run.mjs';
import { ROOT, git, initRepo, run, write } from './review-gate.fixtures.mjs';
import {
  cleanEnv,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

// Wrap the real git runner and Prettier's format, so every test runs real git
// and real Prettier. A test swaps in one change for what neither will do on
// demand: a git call that fails for one file (failGit), a file the user edits
// while Prettier runs (duringFormat).
vi.mock('./git-run.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, git: vi.fn(actual.git) };
});
vi.mock('prettier', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, format: vi.fn(actual.format) };
});

const { git: realGit } = await vi.importActual('./git-run.mjs');
const { format: realFormat } = await vi.importActual('prettier');

setupScratchGit();

afterEach(() => {
  // Back to the wrapped real functions, whatever a failed test left set.
  vi.mocked(gitRun).mockReset();
  vi.mocked(format).mockReset();
});

const UGLY = 'const a = "x"\n';
const PRETTY = "const a = 'x';\n";
const SYNTAX_ERROR = 'const = ;\n';
const SKIP_LINE =
  'format-staged: skipped for git commit -- <paths>; run npm run format';
const CLI = path.join(ROOT, 'scripts', 'format-staged.mjs');

/** A repo on the real hook with a Prettier config of its own, committed. */
function makeRepo() {
  const repo = initRepo(makeTempDir('format-staged-'));
  write(repo, '.prettierrc.json', '{ "singleQuote": true }\n');
  git(repo, 'add', '--', '.prettierrc.json');
  git(repo, 'commit', '-q', '-m', 'prettier config');
  return repo;
}

/** Write `file` and stage it. Literal pathspecs: `src/[a].ts` is a name here. */
function stage(repo, file, text) {
  write(repo, file, text);
  git(repo, '--literal-pathspecs', 'add', '--', file);
}

function commit(repo, file, text) {
  stage(repo, file, text);
  git(repo, 'commit', '-q', '-m', `add ${file}`);
}

/**
 * A blob's text, untrimmed (the fixtures' `git` trims, which would drop the
 * final newline).
 */
function blob(repo, spec) {
  return run(repo, 'git', ['cat-file', 'blob', spec]).stdout;
}

const inIndex = (repo, file) => blob(repo, `:${file}`);
const inHead = (repo, file) => blob(repo, `HEAD:${file}`);
const onDisk = (repo, file) => readFileSync(path.join(repo, file), 'utf8');

/**
 * The untracked script the hook runs in a scratch repo: it imports the real
 * CLI, which then runs in the scratch repo's working directory.
 */
function installShim(repo) {
  write(
    repo,
    'scripts/format-staged.mjs',
    `import '${pathToFileURL(CLI).href}';\n`,
  );
}

/**
 * Run `action` once, inside the next Prettier format: after formatStaged has
 * listed the files whose working copy differs from the index, so it can't see
 * what `action` does. A save by the user during the hook's few seconds.
 */
function duringFormat(action) {
  vi.mocked(format).mockImplementationOnce(async (text, options) => {
    action();
    return realFormat(text, options);
  });
}

/**
 * Make every git call that `subcommand` names and `matches` throw a GitError
 * with a two-line message; every other call runs the real git.
 */
function failGit(subcommand, matches) {
  vi.mocked(gitRun).mockImplementation((args, env, options) => {
    // args are ['-C', cwd, subcommand, ...].
    if (args[2] === subcommand && matches(args, options)) {
      throw new GitError(args, 'boom\nsecond line');
    }
    return realGit(args, env, options);
  });
}

describe('formatStaged', () => {
  let repo;

  beforeEach(() => {
    // formatStaged reads process.env, and a test run started from a git hook
    // would hand it that hook's repository (scratch-git.fixtures.mjs cleanEnv).
    for (const name of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE']) {
      vi.stubEnv(name, undefined);
    }
    repo = makeRepo();
  });

  it('formats a fully staged file in the index and the working copy', async () => {
    stage(repo, 'src/a.ts', UGLY);

    const result = await formatStaged(repo);

    expect(result).toEqual({
      formatted: ['src/a.ts'],
      failed: [],
      skipped: false,
    });
    expect(inIndex(repo, 'src/a.ts')).toBe(PRETTY);
    expect(onDisk(repo, 'src/a.ts')).toBe(PRETTY);
  });

  it('formats only the staged copy of a partly staged file', async () => {
    stage(repo, 'src/a.ts', UGLY);
    appendFileSync(path.join(repo, 'src/a.ts'), 'const b = "y"\n');

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['src/a.ts']);
    expect(inIndex(repo, 'src/a.ts')).toBe(PRETTY);
    expect(onDisk(repo, 'src/a.ts')).toBe(`${UGLY}const b = "y"\n`);
  });

  it('leaves ignored and non-JS files alone', async () => {
    write(repo, '.prettierignore', 'vendor/\n');
    git(repo, 'add', '--', '.prettierignore');
    git(repo, 'commit', '-q', '-m', 'ignore vendor');
    stage(repo, 'vendor/v.js', UGLY);
    stage(repo, 'notes.md', '#  x\n');

    const result = await formatStaged(repo);

    expect(result).toEqual({ formatted: [], failed: [], skipped: false });
    expect(inIndex(repo, 'vendor/v.js')).toBe(UGLY);
    expect(inIndex(repo, 'notes.md')).toBe('#  x\n');
  });

  it('leaves a force-added file that .gitignore matches alone', async () => {
    // Prettier's own CLI skips what .gitignore lists, so CI's check does too.
    write(repo, '.gitignore', 'ignored.txt\ngenerated/\n');
    git(repo, 'add', '--', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignore generated');
    write(repo, 'generated/g.js', UGLY);
    git(repo, 'add', '-f', '--', 'generated/g.js');

    const result = await formatStaged(repo);

    expect(result).toEqual({ formatted: [], failed: [], skipped: false });
    expect(inIndex(repo, 'generated/g.js')).toBe(UGLY);
  });

  it('does not list a deleted file', async () => {
    commit(repo, 'src/d.ts', UGLY);
    git(repo, 'rm', '-q', '--', 'src/d.ts');

    const result = await formatStaged(repo);

    expect(result).toEqual({ formatted: [], failed: [], skipped: false });
  });

  it('reports a syntax error and formats the rest', async () => {
    stage(repo, 'src/bad.ts', SYNTAX_ERROR);
    stage(repo, 'src/a.ts', UGLY);

    const result = await formatStaged(repo);

    expect(result.failed).toEqual([
      { path: 'src/bad.ts', message: expect.any(String) },
    ]);
    expect(result.failed[0].message).not.toMatch(/[\r\n]/);
    expect(result.formatted).toEqual(['src/a.ts']);
    expect(inIndex(repo, 'src/bad.ts')).toBe(SYNTAX_ERROR);
  });

  it('formats a file whose name has a space', async () => {
    stage(repo, 'src/a b.ts', UGLY);

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['src/a b.ts']);
    expect(inIndex(repo, 'src/a b.ts')).toBe(PRETTY);
  });

  it('formats a file whose name git quotes (non-ASCII)', async () => {
    // Git quotes a name like this (`"src/\303\251.ts"`) in any listing made
    // without -z. A space is never quoted, so the test above can't tell.
    stage(repo, 'src/é.ts', UGLY);

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['src/é.ts']);
    expect(inIndex(repo, 'src/é.ts')).toBe(PRETTY);
    expect(onDisk(repo, 'src/é.ts')).toBe(PRETTY);
  });

  it('leaves a working copy edited after the unstaged check, and formats the index', async () => {
    stage(repo, 'src/a.ts', UGLY);
    const edit = 'const a = "saved while the hook ran"\n';
    duringFormat(() => writeFileSync(path.join(repo, 'src/a.ts'), edit));

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['src/a.ts']);
    expect(inIndex(repo, 'src/a.ts')).toBe(PRETTY);
    expect(onDisk(repo, 'src/a.ts')).toBe(edit);
  });

  it('does not bring back a working copy deleted after the unstaged check', async () => {
    stage(repo, 'src/a.ts', UGLY);
    duringFormat(() => unlinkSync(path.join(repo, 'src/a.ts')));

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['src/a.ts']);
    expect(inIndex(repo, 'src/a.ts')).toBe(PRETTY);
    expect(existsSync(path.join(repo, 'src/a.ts'))).toBe(false);
  });

  it.each([
    ['cat-file', (args) => args.at(-1) === ':src/a.ts', UGLY],
    ['hash-object', (args, options) => options?.input === PRETTY, UGLY],
    ['update-index', (args) => args.at(-1).endsWith(',src/a.ts'), UGLY],
    // The index is already updated when the working copy's checkout fails.
    ['checkout-index', (args) => args.at(-1) === 'src/a.ts', PRETTY],
  ])(
    'records a failed git %s for one file and formats the next',
    async (subcommand, matches, aInIndex) => {
      stage(repo, 'src/a.ts', UGLY);
      stage(repo, 'src/b.ts', 'const b = "y"\n');
      failGit(subcommand, matches);

      const result = await formatStaged(repo);

      expect(result.failed).toEqual([
        { path: 'src/a.ts', message: expect.stringMatching(/: boom$/) },
      ]);
      expect(result.failed[0].message).not.toMatch(/[\r\n]/);
      expect(result.formatted).toEqual(['src/b.ts']);
      expect(inIndex(repo, 'src/a.ts')).toBe(aInIndex);
      expect(inIndex(repo, 'src/b.ts')).toBe("const b = 'y';\n");
      expect(onDisk(repo, 'src/b.ts')).toBe("const b = 'y';\n");
    },
  );

  it.each([
    ['staged-file', (args) => args.includes('--cached')],
    ['unstaged-file', (args) => !args.includes('--cached')],
  ])(
    'still throws when the %s whole-tree git listing fails',
    async (_listing, matches) => {
      stage(repo, 'src/a.ts', UGLY);
      failGit('diff', matches);

      await expect(formatStaged(repo)).rejects.toThrow(GitError);
    },
  );

  it("keeps an executable file's mode", async () => {
    stage(repo, 'scripts/x.mjs', UGLY);
    git(repo, 'update-index', '--chmod=+x', '--', 'scripts/x.mjs');

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['scripts/x.mjs']);
    expect(git(repo, 'ls-files', '-s', '--', 'scripts/x.mjs')).toMatch(
      /^100755 /,
    );
    expect(inIndex(repo, 'scripts/x.mjs')).toBe(PRETTY);
  });

  it('leaves a symlink with a JS name alone', async () => {
    // A link made in the index only, so it works on Windows too. The target
    // text is JS that Prettier would rewrite, if the link were read as code.
    const target = gitRun(
      ['-C', repo, 'hash-object', '-w', '--stdin'],
      cleanEnv(),
      { input: 'target.js' },
    ).trim();
    git(
      repo,
      'update-index',
      '--add',
      '--cacheinfo',
      `120000,${target},src/link.js`,
    );

    const result = await formatStaged(repo);

    expect(result).toEqual({ formatted: [], failed: [], skipped: false });
    expect(git(repo, 'ls-files', '-s', '--', 'src/link.js')).toBe(
      `120000 ${target} 0\tsrc/link.js`,
    );
  });

  it('formats a name that reads as a pathspec glob', async () => {
    stage(repo, 'src/[a].ts', UGLY);
    stage(repo, 'src/a.ts', PRETTY);
    // An unstaged edit to the file the glob `src/[a].ts` would also match.
    appendFileSync(path.join(repo, 'src/a.ts'), '// edit\n');

    const result = await formatStaged(repo);

    expect(result.formatted).toEqual(['src/[a].ts']);
    expect(inIndex(repo, 'src/[a].ts')).toBe(PRETTY);
    expect(onDisk(repo, 'src/[a].ts')).toBe(PRETTY);
    expect(inIndex(repo, 'src/a.ts')).toBe(PRETTY);
  });
});

describe('EXTENSIONS', () => {
  it("matches the extensions in review:steps' Prettier glob", () => {
    const { scripts } = JSON.parse(
      readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
    );
    const segment = scripts['review:steps']
      .split('&&')
      .find((step) => /\bprettier\b/.test(step));
    const open = segment.indexOf('{');
    const close = segment.indexOf('}', open);

    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    expect(new Set(segment.slice(open + 1, close).split(','))).toEqual(
      new Set(EXTENSIONS),
    );
  });
});

describe('the pre-commit hook, as the owner commits', () => {
  let repo;

  beforeEach(() => {
    repo = makeRepo();
    installShim(repo);
  });

  it('a plain commit commits the formatted text', () => {
    stage(repo, 'src/a.ts', UGLY);

    git(repo, 'commit', '-q', '-m', 'x');

    expect(inHead(repo, 'src/a.ts')).toBe(PRETTY);
    expect(git(repo, 'status', '--porcelain', '--', 'src/a.ts')).toBe('');
  });

  it('git commit -a commits the formatted text and rewrites the working copy', () => {
    commit(repo, 'src/a.ts', PRETTY);
    // Still different from HEAD once formatted: were the whole change undone,
    // git would make an empty commit and this test would prove nothing.
    writeFileSync(path.join(repo, 'src/a.ts'), 'const a = "y"\n');

    git(repo, 'commit', '-qam', 'x');

    expect(inHead(repo, 'src/a.ts')).toBe("const a = 'y';\n");
    expect(onDisk(repo, 'src/a.ts')).toBe("const a = 'y';\n");
  });

  it('git commit -- <path> commits as staged and prints the skip line', () => {
    commit(repo, 'src/a.ts', PRETTY);
    writeFileSync(path.join(repo, 'src/a.ts'), UGLY);

    const result = run(repo, 'git', ['commit', '-m', 'x', '--', 'src/a.ts']);

    expect(result.status).toBe(0);
    expect(inHead(repo, 'src/a.ts')).toBe(UGLY);
    expect(result.stderr).toContain(SKIP_LINE);
  });

  it('commits a file with a syntax error as staged', () => {
    stage(repo, 'src/bad.ts', SYNTAX_ERROR);

    const result = run(repo, 'git', ['commit', '-q', '-m', 'x']);

    expect(result.status).toBe(0);
    expect(inHead(repo, 'src/bad.ts')).toBe(SYNTAX_ERROR);
    expect(result.stderr).toMatch(
      /^format-staged: could not format src\/bad\.ts:/m,
    );
  });
});

describe('the CLI', () => {
  it('exits 0 with one line when git fails', () => {
    const dir = makeTempDir('format-staged-nogit-');

    const result = run(dir, process.execPath, [CLI]);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/^format-staged: [^\r\n]+\r?\n$/);
  });
});
