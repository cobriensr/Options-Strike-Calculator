// @vitest-environment node

/**
 * Tests for the syntax check of the Claude Code tooling (tooling-syntax.mjs and
 * its command, scripts/check-tooling-syntax.mjs). Spec:
 * docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md, Design 2.
 *
 * Each case that checks real files runs the real tools (bash, node, python3)
 * over made-up files in a fresh temp folder that is a `git init` repo, with the
 * files committed unless the case is about a file git does not hold. Three cases
 * stand in for the OS: two mock `child_process` (a child killed at its limit,
 * and an EPIPE on a child's stdin), and one empties PATH. "The real tree passes"
 * is no case here: it is a run of the command on this repo, which `npm run
 * review` makes as a step of its chain.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { chainShell } from './chain-shell.mjs';
import { TOOLING_PATTERNS } from './gate-plan.mjs';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';
import { SLOW_CHILD_TIMEOUT, spawnChild } from './spawn-timeout.fixtures.mjs';
import {
  FILE_CHECK_TIMEOUT_MS,
  checkFile,
  checkTooling,
  checkerFor,
  formatReport,
  listToolingFiles,
  toolingFiles,
} from './tooling-syntax.mjs';

setupScratchGit();

// vitest runs from the repo root (same convention as coverage-thresholds.test.mjs).
const ROOT = process.cwd();
const CLI = path.join(ROOT, 'scripts', 'check-tooling-syntax.mjs');
const SHELL = chainShell();

const GOOD_SH = '#!/bin/bash\necho ok\n';
const GOOD_MJS = 'export const a = 1;\n';
const GOOD_PY = 'x = 1\n';
const GOOD_JSON = '{"a": 1}\n';

/** Write `files` ({ relative path: text or bytes }) under `dir`. */
function writeTree(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
}

/** A fresh `git init` repo holding `files`, committed. Its path. */
function makeRepo(files) {
  const dir = makeTempDir('tooling-syntax-');
  git(dir, 'init', '-q', '-b', 'main');
  writeTree(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

/** checkTooling over every file listToolingFiles finds, as the command runs it. */
const checkAll = (root) =>
  checkTooling({ root, shell: SHELL, files: listToolingFiles(root) });

/** The repo's root as git prints it: the form the command puts in its messages. */
function topLevel(dir) {
  return git(dir, 'rev-parse', '--show-toplevel');
}

/**
 * The command in `cwd`, to the end: `{ status, stdout, stderr }`. A name in
 * `extraEnv` replaces the inherited one in any letter case: npm sets
 * npm_config_script_shell, and a vitest worker on Windows sees it upper-cased,
 * which would shadow the lower-case one a test sets.
 */
function runCli(cwd, extraEnv = {}) {
  return spawnChild(process.execPath, [CLI], {
    cwd,
    env: cleanEnv(extraEnv, Object.keys(extraEnv)),
    encoding: 'utf8',
    timeout: SLOW_CHILD_TIMEOUT,
    windowsHide: true,
  });
}

const linesOf = (text) => text.trimEnd().split(/\r?\n/);

describe('TOOLING_PATTERNS', () => {
  it('is the three patterns, frozen', () => {
    expect(TOOLING_PATTERNS).toEqual([
      '.claude/hooks/**',
      '.claude/scripts/**',
      '.claude/settings.json',
    ]);
    expect(Object.isFrozen(TOOLING_PATTERNS)).toBe(true);
  });
});

describe('checkerFor', () => {
  it.each([
    ['.claude/hooks/a.sh', 'bash'],
    ['.claude/hooks/a.mjs', 'node'],
    ['.claude/hooks/a.js', 'node'],
    ['.claude/hooks/a.cjs', 'node'],
    ['.claude/hooks/a.py', 'python'],
    ['.claude/settings.json', 'json'],
    ['.claude/hooks/README.md', null],
    ['.claude/hooks/notes.txt', null],
    ['.claude/hooks/UPPER.SH', null],
    ['.claude/hooks/no-extension', null],
  ])('%s is %s', (filePath, kind) => {
    expect(checkerFor(filePath)).toBe(kind);
  });

  it('maps .sh, .mjs, .js, .cjs, .py, .json and nothing else', () => {
    const kinds = ['sh', 'mjs', 'js', 'cjs', 'py', 'json'].map((ext) =>
      checkerFor(`x.${ext}`),
    );
    expect(kinds).toEqual(['bash', 'node', 'node', 'node', 'python', 'json']);
    for (const ext of ['md', 'txt', 'SH', 'ts', 'yml']) {
      expect(checkerFor(`x.${ext}`), ext).toBeNull();
    }
  });
});

describe('toolingFiles', () => {
  it('keeps the three patterns and drops tests/ and unchecked kinds', () => {
    expect(
      toolingFiles([
        '.claude/hooks/a.sh',
        '.claude/hooks/tests/b.test.mjs',
        '.claude/hooks/tests/fixtures/c.json',
        '.claude/scripts/weekly-review/lib/d.mjs',
        '.claude/settings.json',
        '.claude/settings.local.json',
        '.claude/launch.json',
        '.claude/hooks/README.md',
        'src/x.mjs',
      ]),
    ).toEqual([
      '.claude/hooks/a.sh',
      '.claude/scripts/weekly-review/lib/d.mjs',
      '.claude/settings.json',
    ]);
  });

  it('keeps a folder named like tests only when it is not a path segment', () => {
    expect(
      toolingFiles([
        '.claude/hooks/tests.mjs',
        '.claude/hooks/latests/a.mjs',
        '.claude/scripts/tests/a.mjs',
      ]),
    ).toEqual(['.claude/hooks/tests.mjs', '.claude/hooks/latests/a.mjs']);
  });
});

describe('formatReport', () => {
  it('puts a clean total on stdout and nothing on stderr', () => {
    expect(formatReport({ checked: 3, failures: [] })).toEqual({
      out: ['tooling syntax: 3 files, 0 failed'],
      err: [],
    });
  });

  it('puts one line per failing file, then the total, on stderr', () => {
    expect(
      formatReport({
        checked: 3,
        failures: [
          { file: '.claude/hooks/a.sh', message: 'syntax error' },
          { file: '.claude/settings.json', message: 'bad json' },
        ],
      }),
    ).toEqual({
      out: [],
      err: [
        'tooling syntax: .claude/hooks/a.sh: syntax error',
        'tooling syntax: .claude/settings.json: bad json',
        'tooling syntax: 3 files, 2 failed',
      ],
    });
  });
});

describe('checkTooling', () => {
  it('a good file of each kind passes', () => {
    const root = makeRepo({
      '.claude/hooks/good.sh': GOOD_SH,
      '.claude/hooks/good.mjs': GOOD_MJS,
      '.claude/hooks/good.py': GOOD_PY,
      '.claude/hooks/good.json': GOOD_JSON,
    });
    expect(checkAll(root)).toEqual({
      checked: 4,
      failures: [],
    });
  });

  it.each([
    ['.sh', 'fi\n', /\S/],
    ['.mjs', 'const = ;\n', /SyntaxError.* \(line 1\)$/],
    ['.py', 'def (:\n', /^SyntaxError: .+ \(line 1\)$/],
    ['.json', '{,}\n', /\S/],
  ])('a broken %s file fails with its name', (ext, body, message) => {
    const file = `.claude/hooks/broken${ext}`;
    const root = makeRepo({
      [file]: body,
      '.claude/hooks/good.sh': GOOD_SH,
    });
    const { checked, failures } = checkAll(root);
    expect(checked).toBe(2);
    expect(failures).toHaveLength(1);
    expect(failures[0].file).toBe(file);
    expect(failures[0].message).toMatch(message);
  });

  it('an early error Prettier accepts fails node --check', () => {
    const root = makeRepo({ '.claude/hooks/early.mjs': 'let a; let a;\n' });
    const { failures } = checkAll(root);
    expect(failures).toHaveLength(1);
    expect(failures[0].file).toBe('.claude/hooks/early.mjs');
    expect(failures[0].message).toMatch(/SyntaxError/);
    expect(failures[0].message).toMatch(/already been declared/);
  });

  it('a broken file under tests/ is skipped', () => {
    const root = makeRepo({
      '.claude/hooks/good.sh': GOOD_SH,
      '.claude/hooks/tests/broken.sh': 'fi\n',
      '.claude/hooks/tests/fixtures/broken.json': '{,}\n',
    });
    expect(checkAll(root)).toEqual({
      checked: 1,
      failures: [],
    });
  });

  it('non-ASCII text in a .py and a .json file passes', () => {
    const root = makeRepo({
      '.claude/hooks/accents.py': '# é —\nx = 1\n',
      '.claude/hooks/accents.json': '{"a": "é"}\n',
    });
    expect(checkAll(root)).toEqual({
      checked: 2,
      failures: [],
    });
  });

  it('a .py that starts with a UTF-8 BOM passes, as Python itself accepts it', () => {
    const root = makeRepo({
      '.claude/hooks/bom.py': Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('x = 1\n'),
      ]),
    });
    expect(checkAll(root)).toEqual({
      checked: 1,
      failures: [],
    });
  });

  it('a file whose name has a space and a non-ASCII letter is checked', () => {
    const root = makeRepo({
      '.claude/hooks/my hook é.sh': GOOD_SH,
      '.claude/hooks/my hook é.py': GOOD_PY,
      '.claude/hooks/my broken hook é.sh': 'fi\n',
    });
    const { checked, failures } = checkAll(root);
    expect(checked).toBe(3);
    expect(failures.map(({ file }) => file)).toEqual([
      '.claude/hooks/my broken hook é.sh',
    ]);
  });

  it('a new file not yet added is checked, and an ignored one is not', () => {
    const root = makeRepo({
      '.claude/hooks/good.sh': GOOD_SH,
      '.gitignore': '.claude/hooks/skip.sh\n',
    });
    writeTree(root, {
      '.claude/hooks/new.sh': 'fi\n',
      '.claude/hooks/skip.sh': 'fi\n',
    });
    const { checked, failures } = checkAll(root);
    expect(checked).toBe(2);
    expect(failures.map(({ file }) => file)).toEqual(['.claude/hooks/new.sh']);
  });

  it('a tracked file deleted from the working tree is not checked', () => {
    const root = makeRepo({
      '.claude/hooks/gone.sh': GOOD_SH,
      '.claude/hooks/kept.mjs': GOOD_MJS,
    });
    rmSync(path.join(root, '.claude/hooks/gone.sh'));
    expect(listToolingFiles(root)).toEqual(['.claude/hooks/kept.mjs']);
    expect(checkAll(root)).toEqual({
      checked: 1,
      failures: [],
    });
  });

  it('a file with a merge conflict is listed once', () => {
    const root = makeRepo({ '.claude/hooks/x.sh': GOOD_SH });
    git(root, 'switch', '-q', '-c', 'other');
    writeTree(root, { '.claude/hooks/x.sh': '#!/bin/bash\necho theirs\n' });
    git(root, 'commit', '-q', '-a', '-m', 'theirs');
    git(root, 'switch', '-q', 'main');
    writeTree(root, { '.claude/hooks/x.sh': '#!/bin/bash\necho ours\n' });
    git(root, 'commit', '-q', '-a', '-m', 'ours');
    expect(() => git(root, 'merge', '-q', 'other')).toThrow();
    // Three index entries, one per stage, and git lists the path for each.
    expect(git(root, 'ls-files', '-u').split('\n')).toHaveLength(3);

    expect(listToolingFiles(root)).toEqual(['.claude/hooks/x.sh']);
  });

  it('every message is one line', () => {
    const root = makeRepo({
      '.claude/hooks/multi.json': '{\n"a": tru\n}\n',
      '.claude/hooks/bytes.py': Buffer.from([0xff, 0xfe]),
    });
    const { failures } = checkAll(root);
    expect(failures).toHaveLength(2);
    for (const { message } of failures) {
      expect(message).not.toMatch(/[\r\n]/);
    }
    const byFile = Object.fromEntries(
      failures.map(({ file, message }) => [file, message]),
    );
    expect(byFile['.claude/hooks/multi.json']).toContain('is not valid JSON');
    expect(byFile['.claude/hooks/bytes.py']).toMatch(/^SyntaxError: /);
  });
});

describe('checkFile', () => {
  it('a file gone between the listing and the check fails without throwing', () => {
    const root = makeRepo({ '.claude/hooks/kept.sh': GOOD_SH });
    const sh = checkFile(root, '.claude/hooks/gone.sh', SHELL);
    expect(sh.file).toBe('.claude/hooks/gone.sh');
    expect(sh.message).toMatch(/gone\.sh/);
    expect(sh.message).not.toMatch(/^bash not found/);
    const json = checkFile(root, '.claude/hooks/gone.json', SHELL);
    expect(json.file).toBe('.claude/hooks/gone.json');
    expect(json.message).toMatch(/ENOENT/);
    const mjs = checkFile(root, '.claude/hooks/gone.mjs', SHELL);
    expect(mjs.message).toMatch(/Cannot find module/);
    expect(mjs.message).not.toMatch(/\(line /);
    const py = checkFile(root, '.claude/hooks/gone.py', SHELL);
    expect(py.message).toMatch(/^FileNotFoundError: /);
  });

  it('a file with no checker is not checked', () => {
    const root = makeRepo({ '.claude/hooks/README.md': '# notes\n' });
    expect(checkFile(root, '.claude/hooks/README.md', SHELL)).toEqual({
      file: '.claude/hooks/README.md',
      message: null,
    });
  });

  // Bash starts its line with the path it was given, and formatReport puts the
  // path in front of every message, so it would be printed twice.
  it("a broken .sh message starts at bash's line number, not the path", () => {
    const file = '.claude/hooks/broken.sh';
    const root = makeRepo({ [file]: '#!/bin/bash\nif true; then\n' });
    expect(checkFile(root, file, SHELL).message).toMatch(
      /^line \d+: syntax error/,
    );
  });

  // Only an exact leading `<path>: ` goes. Any other line stays as bash wrote
  // it, such as the one for a script that is gone, which starts with bash.
  it.each([
    ['.claude/hooks/x.sh: line 4: broken', 'line 4: broken'],
    [
      './.claude/hooks/x.sh: line 4: broken',
      './.claude/hooks/x.sh: line 4: broken',
    ],
    [
      '/usr/bin/bash: .claude/hooks/x.sh: No such file or directory',
      '/usr/bin/bash: .claude/hooks/x.sh: No such file or directory',
    ],
  ])('a .sh complaint "%s" gives "%s"', async (stderr, message) => {
    const file = '.claude/hooks/x.sh';
    const spawnSync = vi.fn(() => ({ status: 2, stdout: '', stderr }));
    vi.resetModules();
    vi.doMock('node:child_process', () => ({ spawnSync }));
    try {
      const fresh = await import('./tooling-syntax.mjs');
      expect(fresh.checkFile('/repo', file, SHELL)).toEqual({ file, message });
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it.each([
    ['.sh', (file) => [SHELL, ['-n', file]]],
    ['.mjs', (file) => [process.execPath, ['--check', file]]],
    [
      '.py',
      (file) => [SHELL, ['-c', 'python3 -I -S -X utf8 - "$1"', '_', file]],
    ],
  ])(
    'a child killed at its limit fails by name (%s)',
    async (ext, expectedCall) => {
      const file = `.claude/hooks/slow${ext}`;
      const spawnSync = vi.fn(() => ({
        status: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawnSync ETIMEDOUT'), {
          code: 'ETIMEDOUT',
        }),
      }));
      vi.resetModules();
      vi.doMock('node:child_process', () => ({ spawnSync }));
      try {
        const fresh = await import('./tooling-syntax.mjs');
        expect(fresh.checkFile('/repo', file, SHELL)).toEqual({
          file,
          message: 'timed out after 60 s',
        });
        const [command, args] = expectedCall(file);
        expect(spawnSync).toHaveBeenCalledWith(
          command,
          args,
          expect.objectContaining({
            cwd: '/repo',
            timeout: FILE_CHECK_TIMEOUT_MS,
          }),
        );
      } finally {
        vi.doUnmock('node:child_process');
        vi.resetModules();
      }
    },
  );

  it('keeps the per-file limit at 60 s, the repo limit for one child', () => {
    expect(FILE_CHECK_TIMEOUT_MS).toBe(60_000);
  });

  it('a missing python3 fails the .py file by name', () => {
    const root = makeRepo({ '.claude/hooks/ok.py': GOOD_PY });
    const file = '.claude/hooks/ok.py';
    // the same file passes with the real PATH, so the failure below is PATH's
    expect(checkFile(root, file, SHELL)).toEqual({ file, message: null });
    const empty = makeTempDir('tooling-syntax-nopath-');
    const saved = process.env.PATH;
    vi.stubEnv('PATH', empty);
    try {
      expect(checkFile(root, file, SHELL)).toEqual({
        file,
        message: 'python3 not found',
      });
    } finally {
      vi.stubEnv('PATH', saved);
    }
  });

  // With python3 off PATH, bash exits 127 without reading the compile step on
  // its stdin, so the write can fail beside that exit status: EPIPE on Linux
  // (CI hit it on ubuntu), EOF on Windows. Pinned here, not left to the race.
  it.each([
    ['EPIPE', 127, 'python3 not found'],
    ['EOF', 127, 'python3 not found'],
    ['EPIPE', null, 'spawnSync /bin/bash EPIPE'],
    ['EOF', null, 'spawnSync /bin/bash EOF'],
  ])(
    'a stdin write failing with %s, exit status %s, gives "%s"',
    async (code, status, message) => {
      const file = '.claude/hooks/ok.py';
      const spawnSync = vi.fn(() => ({
        status,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error(`spawnSync /bin/bash ${code}`), {
          code,
        }),
      }));
      vi.resetModules();
      vi.doMock('node:child_process', () => ({ spawnSync }));
      try {
        const fresh = await import('./tooling-syntax.mjs');
        expect(fresh.checkFile('/repo', file, SHELL)).toEqual({
          file,
          message,
        });
      } finally {
        vi.doUnmock('node:child_process');
        vi.resetModules();
      }
    },
  );

  it('a missing shell fails a .sh and a .py file by name', () => {
    const root = makeRepo({
      '.claude/hooks/ok.sh': GOOD_SH,
      '.claude/hooks/ok.py': GOOD_PY,
    });
    const missing = path.join(root, 'no-such-dir', 'no-bash');
    for (const file of ['.claude/hooks/ok.sh', '.claude/hooks/ok.py']) {
      expect(checkFile(root, file, missing)).toEqual({
        file,
        message: `bash not found at ${missing}`,
      });
    }
  });
});

describe('the command', () => {
  const CLEAN = {
    '.claude/hooks/good.sh': GOOD_SH,
    '.claude/hooks/good.mjs': GOOD_MJS,
    '.claude/hooks/good.py': GOOD_PY,
    '.claude/settings.json': GOOD_JSON,
    '.claude/hooks/README.md': '# notes\n',
    'src/x.mjs': GOOD_MJS,
  };

  it('prints the report and exits 0 on a clean tree', () => {
    const root = makeRepo(CLEAN);
    const result = runCli(root);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const lines = linesOf(result.stdout);
    expect(lines[0]).toBe('tooling syntax: checking 4 files');
    expect(lines.at(-1)).toBe('tooling syntax: 4 files, 0 failed');
    expect(lines).toHaveLength(2);
  });

  it('exits 1 and names each failing file, with the total on stderr', () => {
    const root = makeRepo({
      ...CLEAN,
      '.claude/hooks/broken.sh': 'fi\n',
      '.claude/hooks/broken.json': '{,}\n',
    });
    const result = runCli(root);
    expect(result.status).toBe(1);
    expect(linesOf(result.stdout)).toEqual([
      'tooling syntax: checking 6 files',
    ]);
    const errLines = linesOf(result.stderr);
    expect(errLines).toHaveLength(3);
    expect(errLines[0]).toMatch(
      /^tooling syntax: \.claude\/hooks\/broken\.json: \S/,
    );
    expect(errLines[1]).toMatch(
      /^tooling syntax: \.claude\/hooks\/broken\.sh: \S/,
    );
    expect(errLines[2]).toBe('tooling syntax: 6 files, 2 failed');
  });

  it('run from a subfolder checks the whole repo', () => {
    const root = makeRepo(CLEAN);
    const fromRoot = runCli(root);
    const fromSub = runCli(path.join(root, '.claude', 'hooks'));
    expect(fromSub.status).toBe(0);
    expect(fromSub.stdout).toBe(fromRoot.stdout);
    expect(linesOf(fromSub.stdout)[0]).toBe('tooling syntax: checking 4 files');
  });

  it('fails when it finds no tooling file', () => {
    const root = makeRepo({ 'src/x.mjs': GOOD_MJS });
    const result = runCli(root);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(linesOf(result.stderr)).toEqual([
      `tooling syntax: no tooling files found under ${topLevel(root)}`,
    ]);
  });

  it('reports a failed listing in one line', () => {
    const notARepo = makeTempDir('tooling-syntax-norepo-');
    const result = runCli(notARepo);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    const errLines = linesOf(result.stderr);
    expect(errLines).toHaveLength(1);
    expect(errLines[0]).toMatch(/^tooling syntax: git rev-parse/);
    // no stack frame, which is a line that starts "at " after its indent
    expect(
      linesOf(result.stderr).filter((line) =>
        line.trimStart().startsWith('at '),
      ),
    ).toEqual([]);
  });

  it('a missing shell fails the files that need it and exits 1', () => {
    const root = makeRepo(CLEAN);
    const missing = path.join(root, 'no-such-dir', 'no-bash');
    const result = runCli(root, { npm_config_script_shell: missing });
    expect(result.status).toBe(1);
    const errLines = linesOf(result.stderr);
    expect(errLines).toEqual([
      `tooling syntax: .claude/hooks/good.py: bash not found at ${missing}`,
      `tooling syntax: .claude/hooks/good.sh: bash not found at ${missing}`,
      'tooling syntax: 4 files, 2 failed',
    ]);
  });
});
