// @vitest-environment node

/**
 * scripts/_lib/ignored-adds.mjs through real git: every case commits the rule
 * files of a scratch repo and asks which paths they ignore. The scratch repo is
 * the "real" repository of the module, reached the way a pre-push hook reaches
 * it: through a `GIT_DIR` in the env the caller passes (the process's own
 * directory is this repo's checkout, which must never be read). The module's
 * temporary repository must not see that variable, nor the scratch repo's
 * config, excludes or ignorecase, nor the developer's global ones.
 *
 * The cleanup failures, which need `node:fs` mocked, are in
 * ignored-adds.cleanup.test.mjs.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitError } from './git-run.mjs';
import {
  basePaths,
  ignoredPaths,
  netAddedPaths,
  netBase,
} from './ignored-adds.mjs';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

setupScratchGit();

/** git's id for the empty tree: what `netBase` answers when nothing is shared. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Write `files` (relative name to text) under `dir`, folders included. */
function writeFiles(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

/** Commit `files` on top of whatever the scratch repo holds; the new commit's id. */
function commit(repo, files, message = 'commit') {
  writeFiles(repo, files);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** A scratch repo whose one commit holds `files`. */
function makeRepo(files) {
  const repo = makeTempDir('ignored-adds-');
  git(repo, 'init', '-q', '-b', 'main');
  return { repo, sha: commit(repo, files) };
}

/**
 * A scratch repo whose one commit holds `files` at exactly these paths, built
 * from objects and not from a working tree: a case-insensitive file system
 * cannot hold `Docs/.gitignore` and `docs/.gitignore` at once, git can.
 */
function makeRepoFromObjects(files) {
  const repo = makeTempDir('ignored-adds-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.ignorecase', 'false');
  const blob = path.join(makeTempDir('ignored-adds-blob-'), 'blob');
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(blob, text);
    const oid = git(repo, 'hash-object', '-w', blob);
    git(repo, 'update-index', '--add', '--cacheinfo', `100644,${oid},${name}`);
  }
  const tree = git(repo, 'write-tree');
  return { repo, sha: git(repo, 'commit-tree', tree, '-m', 'objects') };
}

/**
 * The env a pre-push hook would pass: git aimed at the scratch repo, which
 * `extra` can change or add to. cleanEnv puts `extra` last.
 */
function envFor(repo, extra = {}) {
  return cleanEnv({ GIT_DIR: path.join(repo, '.git'), ...extra });
}

/** `ignoredPaths` against the scratch repo's commit `sha`. */
function ask(repo, sha, paths, extra) {
  return ignoredPaths(sha, paths, envFor(repo, extra));
}

/** One expected result entry. */
const hit = (file, pattern, folderRule, source = '.gitignore') => ({
  path: file,
  pattern,
  source,
  folderRule,
});

describe('ignoredPaths', () => {
  it('refuses a file under a folder rule', () => {
    const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });

    expect(ask(repo, sha, ['docs/tmp/a.md'])).toEqual([
      hit('docs/tmp/a.md', 'docs/tmp/', true),
    ]);
  });

  it('refuses a file under a file-pattern rule', () => {
    const { repo, sha } = makeRepo({ '.gitignore': '**/*.parquet\n' });

    expect(ask(repo, sha, ['x/y.parquet'])).toEqual([
      hit('x/y.parquet', '**/*.parquet', false),
    ]);
  });

  it('passes a file that no rule matches', () => {
    const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });

    expect(ask(repo, sha, ['src/a.ts'])).toEqual([]);
  });

  it('a ! rule re-includes under a file-pattern rule', () => {
    const { repo, sha } = makeRepo({
      '.gitignore': '**/*.parquet\n!/scripts/fixtures/k.parquet\n',
    });

    expect(
      ask(repo, sha, [
        'scripts/fixtures/k.parquet',
        'scripts/fixtures/j.parquet',
      ]),
    ).toEqual([hit('scripts/fixtures/j.parquet', '**/*.parquet', false)]);
  });

  it('a ! rule does not re-include under a folder rule', () => {
    const { repo, sha } = makeRepo({
      '.gitignore': 'docs/tmp/\n!docs/tmp/keep.md\n',
    });

    expect(ask(repo, sha, ['docs/tmp/keep.md'])).toEqual([
      hit('docs/tmp/keep.md', 'docs/tmp/', true),
    ]);
  });

  it('dir/* plus !dir/file re-includes', () => {
    const { repo, sha } = makeRepo({
      '.gitignore': 'docs/tmp/*\n!docs/tmp/keep.md\n',
    });

    expect(ask(repo, sha, ['docs/tmp/keep.md', 'docs/tmp/other.md'])).toEqual([
      hit('docs/tmp/other.md', 'docs/tmp/*', false),
    ]);
  });

  it('a folder excluded by a slash-less pattern is a folder rule', () => {
    const { repo, sha } = makeRepo({ '.gitignore': 'dist\n!dist/x.js\n' });

    expect(ask(repo, sha, ['dist/x.js'])).toEqual([
      hit('dist/x.js', 'dist', true),
    ]);
  });

  it('a folder excluded by a star pattern is a folder rule', () => {
    const { repo, sha } = makeRepo({
      '.gitignore': '.claude/skills/*\n!.claude/skills/other/SKILL.md\n',
    });

    expect(ask(repo, sha, ['.claude/skills/other/SKILL.md'])).toEqual([
      hit('.claude/skills/other/SKILL.md', '.claude/skills/*', true),
    ]);
  });

  it('dir/* does not re-include two levels down', () => {
    const { repo, sha } = makeRepo({
      '.gitignore': 'docs/tmp/*\n!docs/tmp/sub/keep.md\n',
    });

    expect(ask(repo, sha, ['docs/tmp/sub/keep.md'])).toEqual([
      hit('docs/tmp/sub/keep.md', 'docs/tmp/*', true),
    ]);
  });

  it('nested .gitignore applies', () => {
    const { repo, sha } = makeRepo({
      '.gitignore': 'node_modules/\n',
      'ml/.gitignore': 'out/\n',
    });

    expect(ask(repo, sha, ['ml/out/a.csv', 'out/a.csv'])).toEqual([
      hit('ml/out/a.csv', 'out/', true, 'ml/.gitignore'),
    ]);
  });

  it('returns the entries in input order, one per input path', () => {
    const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n*.log\n' });

    expect(
      ask(repo, sha, [
        'z/last.log',
        'src/a.ts',
        'docs/tmp/b.md',
        'a/first.log',
        'z/last.log',
      ]),
    ).toEqual([
      hit('z/last.log', '*.log', false),
      hit('docs/tmp/b.md', 'docs/tmp/', true),
      hit('a/first.log', '*.log', false),
      hit('z/last.log', '*.log', false),
    ]);
  });

  it('answers an empty list with an empty list, without reading the commit', () => {
    const { repo } = makeRepo({ '.gitignore': 'docs/tmp/\n' });

    expect(ask(repo, '0'.repeat(40), [])).toEqual([]);
  });

  describe('the commit is the only source of rules', () => {
    it('keeps a rule that only the working tree has dropped', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'a/\n' });
      writeFileSync(path.join(repo, '.gitignore'), '');

      expect(ask(repo, sha, ['a/x'])).toEqual([hit('a/x', 'a/', true)]);
    });

    it('does not apply a rule that only the working tree has added', () => {
      const { repo, sha } = makeRepo({ '.gitignore': '' });
      writeFileSync(path.join(repo, '.gitignore'), 'a/\n');

      expect(ask(repo, sha, ['a/x'])).toEqual([]);
    });

    it("ignores the clone's excludes and ignorecase", () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const excludes = path.join(makeTempDir('ignored-adds-excl-'), 'excludes');
      writeFileSync(excludes, 'src/\n');
      git(repo, 'config', 'core.excludesFile', excludes);
      git(repo, 'config', 'core.ignorecase', 'true');
      writeFiles(path.join(repo, '.git'), { 'info/exclude': 'lib/\n' });

      expect(ask(repo, sha, ['src/a.ts', 'lib/b.ts', 'Docs/Tmp/a.md'])).toEqual(
        [],
      );
    });

    it('ignores the XDG excludes file', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const xdg = makeTempDir('ignored-adds-xdg-');
      writeFiles(xdg, { 'git/ignore': 'src/\n' });

      expect(
        ask(repo, sha, ['src/a.ts', 'docs/tmp/a.md'], {
          XDG_CONFIG_HOME: xdg,
        }),
      ).toEqual([hit('docs/tmp/a.md', 'docs/tmp/', true)]);
    });

    it('ignores a global core.excludesFile and ignorecase', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const home = makeTempDir('ignored-adds-global-');
      const excludes = path.join(home, 'excludes');
      writeFileSync(excludes, 'lib/\n');
      const config = path.join(home, 'gitconfig');
      writeFileSync(
        config,
        `[core]\n\texcludesFile = ${excludes.replaceAll('\\', '/')}\n\tignorecase = true\n`,
      );

      expect(
        ask(repo, sha, ['lib/b.ts', 'Docs/Tmp/a.md', 'docs/tmp/a.md'], {
          GIT_CONFIG_GLOBAL: config,
        }),
      ).toEqual([hit('docs/tmp/a.md', 'docs/tmp/', true)]);
    });

    it.each(['GIT_TEMPLATE_DIR', 'init.templateDir'])(
      'ignores the template of git init (%s)',
      (how) => {
        const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
        const template = makeTempDir('ignored-adds-template-');
        writeFiles(template, { 'info/exclude': 'src/\n' });
        const home = makeTempDir('ignored-adds-template-config-');
        const config = path.join(home, 'gitconfig');
        writeFileSync(
          config,
          `[init]\n\ttemplateDir = ${template.replaceAll('\\', '/')}\n`,
        );
        const extra =
          how === 'GIT_TEMPLATE_DIR'
            ? { GIT_TEMPLATE_DIR: template }
            : { GIT_CONFIG_GLOBAL: config };

        expect(ask(repo, sha, ['src/a.ts', 'docs/tmp/a.md'], extra)).toEqual([
          hit('docs/tmp/a.md', 'docs/tmp/', true),
        ]);
      },
    );

    it('reads blobs through no replace ref', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const blob = git(repo, 'rev-parse', `${sha}:.gitignore`);
      writeFiles(repo, { 'swap.txt': 'src/\n' });
      const swapped = git(repo, 'hash-object', '-w', 'swap.txt');
      git(repo, 'replace', '-f', blob, swapped);

      expect(ask(repo, sha, ['src/a.ts', 'docs/tmp/a.md'])).toEqual([
        hit('docs/tmp/a.md', 'docs/tmp/', true),
      ]);
    });

    it('reads the commit through no replace ref', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      writeFiles(repo, { '.gitignore': 'src/\n' });
      git(repo, 'add', '.gitignore');
      const twin = git(
        repo,
        'commit-tree',
        git(repo, 'write-tree'),
        '-m',
        'twin',
      );
      git(repo, 'replace', '-f', sha, twin);

      expect(ask(repo, sha, ['src/a.ts', 'docs/tmp/a.md'])).toEqual([
        hit('docs/tmp/a.md', 'docs/tmp/', true),
      ]);
    });
  });

  describe("the caller's environment", () => {
    const BASELINE = [hit('docs/tmp/a.md', 'docs/tmp/', true)];

    it.each([
      'GIT_LITERAL_PATHSPECS',
      'GIT_GLOB_PATHSPECS',
      'GIT_NOGLOB_PATHSPECS',
      'GIT_ICASE_PATHSPECS',
      'git_literal_pathspecs',
    ])('ignores %s', (name) => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });

      expect(ask(repo, sha, ['docs/tmp/a.md'], { [name]: '1' })).toEqual(
        BASELINE,
      );
    });

    // What `git -c core.ignorecase=true push` exports to the pre-push hook: a
    // command-line setting, which outranks the temporary repository's own config
    // unless the module drops it.
    it.each([
      [
        'GIT_CONFIG_COUNT with its key and value',
        {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'core.ignorecase',
          GIT_CONFIG_VALUE_0: 'true',
        },
      ],
      [
        'GIT_CONFIG_PARAMETERS',
        { GIT_CONFIG_PARAMETERS: "'core.ignorecase=true'" },
      ],
    ])("ignores the outer push's config override in %s", (_label, extra) => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });

      expect(ask(repo, sha, ['Docs/Tmp/a.md', 'docs/tmp/a.md'], extra)).toEqual(
        BASELINE,
      );
    });

    it('keeps the hook variables out of its temporary repository', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const before = git(repo, 'config', '--local', '--list');

      expect(
        ask(repo, sha, ['docs/tmp/a.md'], {
          GIT_INDEX_FILE: path.join(repo, '.git', 'index'),
        }),
      ).toEqual(BASELINE);
      expect(git(repo, 'config', '--local', '--list')).toBe(before);
    });

    it.runIf(process.platform === 'win32')(
      'drops the hook variables whatever their letter case',
      () => {
        const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
        const before = git(repo, 'config', '--local', '--list');
        const env = cleanEnv({ Git_Dir: path.join(repo, '.git') });

        expect(ignoredPaths(sha, ['docs/tmp/a.md'], env)).toEqual(BASELINE);
        expect(git(repo, 'config', '--local', '--list')).toBe(before);
      },
    );
  });

  describe('rule text and path names', () => {
    it('reads a CRLF .gitignore with the CR stripped from each rule', () => {
      const lines = ['docs/tmp/', '!docs/tmp/keep.md', '*.log', 'dist'];
      const { repo, sha } = makeRepo({
        '.gitignore': `${lines.join('\r\n')}\r\n`,
      });
      const paths = ['docs/tmp/keep.md', 'a/b.log', 'dist/x.js', 'src/a.ts'];

      expect(git(repo, 'show', 'HEAD:.gitignore')).toContain('\r');
      expect(ask(repo, sha, paths)).toEqual([
        hit('docs/tmp/keep.md', 'docs/tmp/', true),
        hit('a/b.log', '*.log', false),
        hit('dist/x.js', 'dist', true),
      ]);
    });

    it('reads an escaped hash as a rule, not a comment', () => {
      const { repo, sha } = makeRepo({ '.gitignore': '\\#notes.md\n' });

      expect(ask(repo, sha, ['#notes.md'])).toEqual([
        hit('#notes.md', '\\#notes.md', false),
      ]);
    });

    it('returns odd names as written', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const names = [
        'docs/tmp/a b.md',
        'docs/tmp/é.md',
        'docs/tmp/q"uote.md',
        "docs/tmp/it's.md",
      ];

      expect(ask(repo, sha, names)).toEqual(
        names.map((name) => hit(name, 'docs/tmp/', true)),
      );
    });

    it('reads a nested .gitignore in a folder with an odd name', () => {
      const { repo, sha } = makeRepo({
        'sp ace/.gitignore': 'out/\n',
        'é/.gitignore': 'out/\n',
      });

      expect(ask(repo, sha, ['sp ace/out/a', 'é/out/b', 'out/c'])).toEqual([
        hit('sp ace/out/a', 'out/', true, 'sp ace/.gitignore'),
        hit('é/out/b', 'out/', true, 'é/.gitignore'),
      ]);
    });

    // check-ignore reads a name that starts with `:` as pathspec magic: `:secret`
    // would be asked about as `secret`, and `:!x.log` is refused outright.
    it.each([':secret', ':!x.log', ':(top)y'])(
      'matches the top-level name %s as written, not as pathspec magic',
      (name) => {
        const { repo, sha } = makeRepo({ '.gitignore': `${name}\n` });

        expect(ask(repo, sha, [name, 'src/a.ts'])).toEqual([
          hit(name, name, false),
        ]);
      },
    );

    it('answers 3,000 paths in one call', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const ignored = Array.from(
        { length: 1500 },
        (_, i) => `docs/tmp/f${i}.md`,
      );
      const kept = Array.from({ length: 1500 }, (_, i) => `src/f${i}.ts`);
      const mixed = ignored.flatMap((name, i) => [name, kept[i]]);

      expect(ask(repo, sha, mixed).map((entry) => entry.path)).toEqual(ignored);
    });
  });

  describe('failures', () => {
    it('throws the GitError for a commit it cannot read', () => {
      const { repo } = makeRepo({ '.gitignore': 'docs/tmp/\n' });

      expect(() => ask(repo, '0'.repeat(40), ['docs/tmp/a.md'])).toThrow(
        GitError,
      );
    });

    // One folder on a case-insensitive file system: whichever file is written
    // last would replace the other's rules, and the push would pass.
    // The pairs differ in what folds them: `toLowerCase` makes the first and
    // third equal, `toUpperCase` the first and second (a file system folds by its
    // own table, so the module counts a pair as one when either does).
    const FOLDS = [
      ['letter case', 'Docs', 'docs'],
      ['a dotless i, which only toUpperCase folds', 'ix', 'ıx'],
      ['a Kelvin sign, which only toLowerCase folds', 'kx', 'Kx'],
    ];

    it.each(FOLDS)(
      'refuses two .gitignore files whose folders differ only in %s',
      (_label, one, other) => {
        const { repo, sha } = makeRepoFromObjects({
          [`${one}/.gitignore`]: '*.md\n',
          [`${other}/.gitignore`]: '# no rules here\n',
        });

        expect(() => ask(repo, sha, [`${one}/x.md`])).toThrow(
          /only in letter case/,
        );
      },
    );

    // A false pass on a case-insensitive file system: the temporary repository
    // reads `docs/.gitignore` and the file system opens `Docs/.gitignore`, whose
    // `!x.md` overrides the root rule that refuses `docs/x.md` on a
    // case-sensitive one.
    describe('a folder that is a case twin of a rule folder', () => {
      const RULES = { '.gitignore': '*.md\n', 'Docs/.gitignore': '!x.md\n' };

      it.each(FOLDS)(
        'refuses a path under the twin of a rule folder: %s',
        (_label, rule, asked) => {
          const { repo, sha } = makeRepo({
            '.gitignore': '*.md\n',
            [`${rule}/.gitignore`]: '!x.md\n',
          });

          expect(() => ask(repo, sha, [`${asked}/x.md`])).toThrow(
            /only in letter case/,
          );
        },
      );

      it('refuses it the other way round, and in a nested folder', () => {
        const { repo, sha } = makeRepo({
          '.gitignore': '*.md\n',
          'docs/.gitignore': '!x.md\n',
          'a/Lib/.gitignore': '!y.md\n',
        });

        expect(() => ask(repo, sha, ['Docs/x.md'])).toThrow(
          /only in letter case/,
        );
        expect(() => ask(repo, sha, ['a/lib/y.md'])).toThrow(
          /only in letter case/,
        );
      });

      it('refuses the whole call when only one of the asked paths is under the twin', () => {
        const { repo, sha } = makeRepo(RULES);

        expect(() => ask(repo, sha, ['src/a.ts', 'docs/x.md'])).toThrow(
          /only in letter case/,
        );
      });

      it('still answers a path in the rule folder as written', () => {
        const { repo, sha } = makeRepo(RULES);

        expect(ask(repo, sha, ['Docs/x.md', 'Docs/y.md'])).toEqual([
          hit('Docs/y.md', '*.md', false),
        ]);
      });

      it('still answers a folder whose name only starts like the rule folder', () => {
        const { repo, sha } = makeRepo(RULES);

        expect(ask(repo, sha, ['docs2/x.md'])).toEqual([
          hit('docs2/x.md', '*.md', false),
        ]);
      });

      it('still answers case twins when no rule file is in either', () => {
        const { repo, sha } = makeRepo({ '.gitignore': '*.md\n' });

        expect(ask(repo, sha, ['Docs/x.md', 'docs/y.md'])).toEqual([
          hit('Docs/x.md', '*.md', false),
          hit('docs/y.md', '*.md', false),
        ]);
      });
    });

    it('reads .gitignore files whose folders differ in more than letter case', () => {
      const { repo, sha } = makeRepoFromObjects({
        'Docs/.gitignore': '*.md\n',
        'docs2/.gitignore': '# no rules here\n',
      });

      expect(ask(repo, sha, ['Docs/x.md', 'docs2/x.md'])).toEqual([
        hit('Docs/x.md', '*.md', false, 'Docs/.gitignore'),
      ]);
    });

    it('refuses a path that leaves its temporary folder, and creates nothing there', () => {
      const { repo, sha } = makeRepo({ '.gitignore': 'docs/tmp/\n' });
      const stray = `ignored-adds-escape-${process.pid}`;
      try {
        expect(() => ask(repo, sha, [`../${stray}/x`])).toThrow(
          /outside its temporary folder/,
        );
        expect(existsSync(path.join(tmpdir(), stray))).toBe(false);
      } finally {
        rmSync(path.join(tmpdir(), stray), { recursive: true, force: true });
      }
    });
  });
});

describe('basePaths', () => {
  it('lists every path the commit holds, in folders too, as written', () => {
    const { repo, sha } = makeRepo({
      a: 'a\n',
      'x/y/b': 'b\n',
      'sp ace/é.md': 'c\n',
      "it's.md": 'd\n',
    });

    expect(basePaths(sha, envFor(repo))).toEqual(
      new Set(['a', 'x/y/b', 'sp ace/é.md', "it's.md"]),
    );
  });

  it('lists a path that a later commit deleted as absent', () => {
    const { repo } = makeRepo({ a: 'a\n', b: 'b\n' });
    git(repo, 'rm', '-q', '--', 'b');
    git(repo, 'commit', '-q', '-m', 'delete b');

    expect(basePaths(git(repo, 'rev-parse', 'HEAD'), envFor(repo))).toEqual(
      new Set(['a']),
    );
  });

  it('answers the empty tree with no paths', () => {
    const { repo } = makeRepo({ a: 'a\n' });

    expect(basePaths(EMPTY_TREE, envFor(repo))).toEqual(new Set());
  });

  it('reads the commit as it is, through no replace ref', () => {
    const { repo, sha } = makeRepo({ a: 'a\n' });
    writeFiles(repo, { b: 'b\n' });
    git(repo, 'add', 'b');
    const twin = git(
      repo,
      'commit-tree',
      git(repo, 'write-tree'),
      '-m',
      'twin',
    );
    git(repo, 'replace', '-f', sha, twin);

    expect(basePaths(sha, envFor(repo))).toEqual(new Set(['a']));
  });

  it('throws the GitError for a commit it cannot read', () => {
    const { repo } = makeRepo({ a: 'a\n' });

    expect(() => basePaths('0'.repeat(40), envFor(repo))).toThrow(GitError);
  });
});

describe('netAddedPaths', () => {
  it('lists the paths the tip has and the base lacks, a rename as an add', () => {
    const { repo, sha: base } = makeRepo({ a: 'a\n', d: 'same text\n' });
    git(repo, 'mv', 'd', 'c');
    const tip = commit(repo, { b: 'b\n' }, 'tip');

    expect(netAddedPaths(base, tip, envFor(repo))).toEqual(['b', 'c']);
  });

  it('returns names with spaces and non-ASCII letters as written', () => {
    const { repo, sha: base } = makeRepo({ a: 'a\n' });
    const tip = commit(repo, { 'sp ace/é.md': 'x\n', "it's.md": 'y\n' }, 'tip');

    expect(netAddedPaths(base, tip, envFor(repo))).toEqual([
      "it's.md",
      'sp ace/é.md',
    ]);
  });

  it('lists every path of the tip against the empty tree', () => {
    const { repo, sha: tip } = makeRepo({ a: 'a\n', 'x/b': 'b\n' });

    expect(netAddedPaths(EMPTY_TREE, tip, envFor(repo))).toEqual(['a', 'x/b']);
  });

  it('sorts the answer, whatever diff.orderFile says', () => {
    const { repo, sha: base } = makeRepo({ a: 'a\n' });
    const tip = commit(repo, { b: 'b\n', c: 'c\n' }, 'tip');
    const order = path.join(makeTempDir('ignored-adds-order-'), 'order.txt');
    writeFileSync(order, 'c\nb\n');
    git(repo, 'config', 'diff.orderFile', order);
    expect(git(repo, 'diff', '--name-only', base, tip)).toBe('c\nb');

    expect(netAddedPaths(base, tip, envFor(repo))).toEqual(['b', 'c']);
  });

  it('reads the commits as they are, through no replace ref', () => {
    const { repo, sha: base } = makeRepo({ a: 'a\n' });
    const tip = commit(repo, { b: 'b\n' }, 'tip');
    const twin = git(
      repo,
      'commit-tree',
      git(repo, 'rev-parse', `${base}^{tree}`),
      '-m',
      'twin',
    );
    git(repo, 'replace', '-f', tip, twin);

    expect(netAddedPaths(base, tip, envFor(repo))).toEqual(['b']);
  });

  it('lists nothing for a tip that adds nothing', () => {
    const { repo, sha: base } = makeRepo({ a: 'a\n' });
    const tip = commit(repo, { a: 'changed\n' }, 'tip');

    expect(netAddedPaths(base, tip, envFor(repo))).toEqual([]);
  });

  it('throws the GitError for a commit it cannot read', () => {
    const { repo, sha } = makeRepo({ a: 'a\n' });

    expect(() => netAddedPaths('0'.repeat(40), sha, envFor(repo))).toThrow(
      GitError,
    );
  });
});

describe('netBase', () => {
  /** A repo with c1 -> c2 on main, and a topic branch cut from c1. */
  function makeForked() {
    const { repo, sha: c1 } = makeRepo({ a: '1\n' });
    git(repo, 'switch', '-q', '-c', 'topic');
    const topic = commit(repo, { t: 't\n' }, 'topic');
    git(repo, 'switch', '-q', 'main');
    const c2 = commit(repo, { b: '2\n' }, 'main moves on');
    return { repo, c1, c2, topic };
  }

  it('returns the remote sha when it is an ancestor of the tip', () => {
    const { repo, sha: c1 } = makeRepo({ a: '1\n' });
    const tip = commit(repo, { b: '2\n' }, 'tip');

    expect(netBase('origin', tip, c1, envFor(repo))).toBe(c1);
  });

  it('returns the merge base, not the remote sha, when the remote moved on', () => {
    const { repo, c1, c2, topic } = makeForked();

    expect(netBase('origin', topic, c2, envFor(repo))).toBe(c1);
  });

  it("falls back to the merge base with the remote's main when no remote sha is given", () => {
    const { repo, c1, c2, topic } = makeForked();
    git(repo, 'update-ref', 'refs/remotes/origin/main', c2);

    expect(netBase('origin', topic, null, envFor(repo))).toBe(c1);
  });

  it('answers the empty tree when the histories share nothing', () => {
    const { repo, c2 } = makeForked();
    git(repo, 'update-ref', 'refs/remotes/origin/main', c2);
    const orphan = git(
      repo,
      'commit-tree',
      git(repo, 'rev-parse', `${c2}^{tree}`),
      '-m',
      'orphan',
    );

    expect(netBase('origin', orphan, null, envFor(repo))).toBe(EMPTY_TREE);
    expect(netBase('origin', orphan, c2, envFor(repo))).toBe(EMPTY_TREE);
  });

  it('throws the GitError when the remote has no main here', () => {
    const { repo, topic } = makeForked();

    expect(() => netBase('origin', topic, null, envFor(repo))).toThrow(
      GitError,
    );
  });

  it('throws the GitError for a remote sha this clone lacks', () => {
    const { repo, topic } = makeForked();

    expect(() =>
      netBase('origin', topic, 'f'.repeat(40), envFor(repo)),
    ).toThrow(GitError);
  });

  it('reads the commits as they are, through no replace ref', () => {
    const { repo, c1, c2, topic } = makeForked();
    // Read through the ref, the tip would sit on top of c2: the base would be c2.
    const onC2 = git(
      repo,
      'commit-tree',
      git(repo, 'rev-parse', `${topic}^{tree}`),
      '-p',
      c2,
      '-m',
      'twin',
    );
    git(repo, 'replace', '-f', topic, onC2);

    expect(netBase('origin', topic, c2, envFor(repo))).toBe(c1);
  });
});
