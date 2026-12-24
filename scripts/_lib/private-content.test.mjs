// @vitest-environment node

/**
 * The private-content guard (scripts/_lib/private-content.mjs), run by
 * .githooks/pre-commit: Rule A (the current user's home-folder path) and
 * Rule B (a Claude Code session or agent id that names a transcript on this
 * machine).
 *
 * The pure parts run on diff text and file text the tests give them. The
 * modules the guard reaches out to are mocked at their module boundary:
 * `node:os` (the user name and the home folder), `node:child_process` (the git
 * calls), `./ignored-adds.mjs` (what rule C asks git about the ignore rules:
 * its own cases are in ignored-adds.test.mjs) and, as a call counter that
 * still reads the real files, `node:fs` (`readdirSync`, to show when the
 * transcript folder is read; `readFileSync`, which answers file descriptor 0,
 * git's stdin of `--push`, with the text a test gives it). Nothing here starts
 * git: the real hook, git config and git's own diff output are in
 * private-content.hook.test.mjs, which is why this file stays in scripts-main.
 *
 * Every user name and id below is made up. A path-shaped fixture is built from
 * the mocked user name at run time, so no real name sits in this file.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { GitError } from './git-run.mjs';
import {
  basePaths,
  ignoredPaths,
  netAddedPaths,
  netBase,
} from './ignored-adds.mjs';
import {
  createScanner,
  main,
  parseAddedLines,
  parsePushLog,
  parsePushNames,
  parsePushRefs,
  pushedNames,
  ruleCFindings,
  scanDiff,
  scanFiles,
  scanPaths,
  scanPush,
  scanStaged,
} from './private-content.mjs';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal()),
  homedir: vi.fn(),
  userInfo: vi.fn(),
}));
vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
vi.mock('./ignored-adds.mjs');
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

/** The real readFileSync, which the mocked one falls back to for every file. */
const { readFileSync: realReadFileSync } = await vi.importActual('node:fs');

/** The mocked user name, and the folder name the mocked home ends in. */
const NAME = 'quill-tester';
/** Made-up ids. SESSION_* and AGENT_* are put on disk, UNUSED_* are not. */
const SESSION_FILE_ID = '5b0e1c2a-7d3f-4a69-8c10-0a1b2c3d4e5f';
const SESSION_DIR_ID = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
const AGENT_ID = 'a0123456789abcdef';
const NAMED_AGENT_ID = 'azzfake-t0-0f1e2d3c4b5a6978';
const UNUSED_SESSION_ID = '11111111-2222-4333-8444-555555555555';
const UNUSED_AGENT_ID = 'afedcba987654321f';
/** The 16 hex digits that end the named agent id on disk. */
const NAMED_AGENT_TAIL = NAMED_AGENT_ID.slice(-16);
/** 16 hex digits that name no agent file. */
const UNUSED_TAIL = '1122334455667788';
/** A 40-hex commit id with NAMED_AGENT_TAIL in the middle of it. */
const SHA_AROUND_TAIL = `1234567890ab${NAMED_AGENT_TAIL}1234567890ab`;

let root;
let home;
/** The transcript folder under the mocked home. */
let projects;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'private-content-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** A fresh mocked home (`<root>/<n>/<NAME>`), user name and empty git mock. */
let homeSeq = 0;
beforeEach(() => {
  homeSeq += 1;
  home = path.join(root, String(homeSeq), NAME);
  projects = path.join(home, '.claude', 'projects');
  mkdirSync(home, { recursive: true });
  homedir.mockReturnValue(home);
  userInfo.mockReturnValue({ username: NAME });
  spawnSync.mockReset();
  // Rule C's answers: no ignore rule matches, nothing is net-added, the base
  // holds no path, and the push starts from BASE (also what the remedy resets
  // to). A case that needs another answer sets it.
  ignoredPaths.mockReset().mockReturnValue([]);
  netAddedPaths.mockReset().mockReturnValue([]);
  basePaths.mockReset().mockReturnValue(new Set());
  netBase.mockReset().mockReturnValue(BASE);
  readdirSync.mockClear();
  readFileSync.mockReset();
  // The one fd 0 a test may read is the stdin it gave (setStdin below): a real
  // read would wait on the test runner's own stdin.
  readFileSync.mockImplementation((target, ...rest) => {
    if (target === 0) throw new Error('stdin was read');
    return realReadFileSync(target, ...rest);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Put the made-up transcripts on disk, in the layout Claude Code writes. */
function addTranscripts() {
  const slug = path.join(projects, '-fake-project-slug');
  mkdirSync(path.join(slug, SESSION_DIR_ID, 'subagents'), { recursive: true });
  writeFileSync(path.join(slug, `${SESSION_FILE_ID}.jsonl`), '{}\n');
  for (const id of [AGENT_ID, NAMED_AGENT_ID]) {
    writeFileSync(
      path.join(slug, SESSION_DIR_ID, 'subagents', `agent-${id}.jsonl`),
      '{}\n',
    );
  }
}

/** The rules a line breaks, in order. */
const rulesOf = (line) =>
  createScanner()
    .scanLine(line)
    .map((finding) => finding.rule);

describe('Rule A: the home-folder path', () => {
  it.each([
    ['a Windows path with backslashes', `C:\\Users\\${NAME}\\proj\\a.ts`],
    ['a Windows path with slashes', `C:/Users/${NAME}/proj/a.ts`],
    [
      'a Windows path with doubled backslashes, as JSON writes it',
      `"C:\\\\Users\\\\${NAME}\\\\proj"`,
    ],
    ['a Git Bash path', `/c/Users/${NAME}/proj`],
    ["Claude Code's Windows project-folder slug", `C--Users-${NAME}-proj`],
    ["Claude Code's macOS project-folder slug", `-Users-${NAME}-proj`],
    ["Claude Code's Linux project-folder slug", `-home-${NAME}-proj`],
    ['a slug in a path, in other letter case', `projects/-HOME-${NAME}-proj`],
    [
      'the split form, `Users` and the name in separate strings',
      `path.join('C:', 'Users', '${NAME}', 'proj')`,
    ],
    ['the split form with a comma and a space', `["Users", "${NAME}"]`],
    ['a macOS path', `/Users/${NAME}/proj`],
    ['a Linux path', `/home/${NAME}/proj`],
    ['a path in other letter case', `c:\\USERS\\${NAME.toUpperCase()}\\proj`],
    ['a path with the name last on the line', `cd /home/${NAME}`],
  ])('blocks %s', (_label, line) => {
    expect(rulesOf(line)).toEqual(['A']);
  });

  it.each([
    ['another user', `C:\\Users\\someone-else\\proj`],
    ['another user on Linux', '/home/someone-else/proj'],
    ['a name that only starts like the user', `C:\\Users\\${NAME}x\\proj`],
    ['a slug of a name that only starts like the user', `C--Users-${NAME}x`],
    ['a macOS slug of another user', '-Users-someone-else-proj'],
    ['a Linux slug of a name that only starts like the user', `-home-${NAME}x`],
    ['a slug with no dash before Users or home', `Users-${NAME}-proj`],
    ['the name with no folder path around it', `${NAME} wrote this`],
    ['a Users folder with no name', 'C:\\Users\\Public\\Documents'],
    ['a home folder with no name', '/home/runner/work'],
  ])('passes %s', (_label, line) => {
    expect(rulesOf(line)).toEqual([]);
  });

  it('takes up to 6 separator characters between Users and the name, not 7', () => {
    expect(rulesOf(`Users${'/'.repeat(6)}${NAME}`)).toEqual(['A']);
    expect(rulesOf(`Users${'/'.repeat(7)}${NAME}`)).toEqual([]);
    expect(rulesOf(`Users${NAME}`)).toEqual([]);
  });

  it('blocks the name from os.homedir() as well as os.userInfo()', () => {
    userInfo.mockReturnValue({ username: 'login-name' });
    homedir.mockReturnValue(path.join(root, 'elsewhere', 'folder-name'));

    expect(rulesOf('/home/login-name/x')).toEqual(['A']);
    expect(rulesOf('/home/folder-name/x')).toEqual(['A']);
    expect(rulesOf(`/home/${NAME}/x`)).toEqual([]);
  });

  it('reads the names when the scanner is made, not when the module loads', () => {
    userInfo.mockReturnValue({ username: 'changed-name' });
    homedir.mockReturnValue(path.join(root, 'changed-home'));

    expect(rulesOf('/home/changed-name/x')).toEqual(['A']);
    expect(rulesOf(`/home/${NAME}/x`)).toEqual([]);
  });

  it('matches a name that holds a dot literally, in a path and in the slug', () => {
    userInfo.mockReturnValue({ username: 'quill.tester' });
    homedir.mockReturnValue(path.join(root, 'quill.tester'));

    expect(rulesOf('C:\\Users\\quill.tester\\x')).toEqual(['A']);
    expect(rulesOf('C--Users-quill-tester-x')).toEqual(['A']);
    expect(rulesOf('-Users-quill-tester-x')).toEqual(['A']);
    expect(rulesOf('-home-quill-tester-x')).toEqual(['A']);
    expect(rulesOf('C:\\Users\\quillXtester\\x')).toEqual([]);
  });

  it('still checks the home folder name when os.userInfo() throws', () => {
    userInfo.mockImplementation(() => {
      throw new Error('no passwd entry');
    });

    expect(rulesOf(`/home/${NAME}/x`)).toEqual(['A']);
  });

  it('fails closed when neither the user name nor the home folder can be read', () => {
    userInfo.mockImplementation(() => {
      throw new Error('no passwd entry');
    });
    homedir.mockImplementation(() => {
      throw new Error('no home');
    });

    expect(() => createScanner()).toThrow(/user name/);
  });

  it('masks the name in what it reports, and never repeats the line', () => {
    const [finding] = createScanner().scanLine(
      `secret prefix C:\\Users\\${NAME}\\proj`,
    );

    expect(finding.masked).toBe('Users\\q***');
    expect(JSON.stringify(finding)).not.toContain(NAME);
    expect(JSON.stringify(finding)).not.toContain('secret prefix');
  });

  it('masks the name in a macOS or Linux slug too, keeping the folder word', () => {
    const masked = (text) => createScanner().scanLine(text)[0].masked;

    expect(masked(`-Users-${NAME}-proj`)).toBe('-Users-q***');
    expect(masked(`-home-${NAME}-proj`)).toBe('-home-q***');
  });
});

describe('Rule B: a real transcript id', () => {
  beforeEach(addTranscripts);

  it.each([
    ['a UUID that names a session file', SESSION_FILE_ID],
    ['a UUID that names a session folder', SESSION_DIR_ID],
    ['agent-<id> for a subagent file', `agent-${AGENT_ID}`],
    ['a bare agent id (a and 16 hex)', AGENT_ID],
    ['agent-<id> for a named agent', `agent-${NAMED_AGENT_ID}`],
    ['a named agent id written bare', NAMED_AGENT_ID],
    ['a named agent id followed by -word', `agent-${NAMED_AGENT_ID}-notes`],
    ['a named agent id followed by _word', `agent-${NAMED_AGENT_ID}_x`],
    ['a bare agent id followed by _word', `agent-${AGENT_ID}_notes`],
    ['the 16 hex digits of a named agent id, alone', NAMED_AGENT_TAIL],
    ['a named agent id in upper case', NAMED_AGENT_ID.toUpperCase()],
    ['a UUID in upper case', SESSION_FILE_ID.toUpperCase()],
    ['a UUID inside a path and a quote', `"/x/${SESSION_FILE_ID}.jsonl"`],
  ])('blocks %s', (_label, text) => {
    expect(rulesOf(`see ${text} for the run`)).toEqual(['B']);
  });

  it.each([
    ['a UUID that is not on disk', UNUSED_SESSION_ID],
    ['agent-<id> that is not on disk', `agent-${UNUSED_AGENT_ID}`],
    ['a bare agent id that is not on disk', UNUSED_AGENT_ID],
    ['a UUID-shaped string of the wrong lengths', '5b0e1c2a-7d3f-4a69-8c10'],
    ['a named agent id that is not on disk', `agent-aother-t1-${UNUSED_TAIL}`],
    ['16 hex digits that name no agent file', UNUSED_TAIL],
    ['a word that follows agent- but names no file', 'agent-based design'],
    ['a longer hex run, a digit before a real id', `0${SESSION_FILE_ID}`],
    ['a longer hex run, a digit after a real id', `${SESSION_FILE_ID}0`],
    ['a longer bare agent id', `${AGENT_ID}0`],
    [
      'the 16 hex digits of an agent id inside a 40-hex commit id',
      `commit ${SHA_AROUND_TAIL}`,
    ],
    [
      'the same 16 hex digits with a hex digit before them',
      `0${NAMED_AGENT_TAIL}`,
    ],
    [
      'the same 16 hex digits with a hex digit after them',
      `${NAMED_AGENT_TAIL}0`,
    ],
  ])('passes %s', (_label, text) => {
    expect(rulesOf(`see ${text} for the run`)).toEqual([]);
  });

  it('reports one finding for agent-<id>, with or without a word after it', () => {
    expect(createScanner().scanLine(`agent-${AGENT_ID}`)).toHaveLength(1);
    expect(createScanner().scanLine(`agent-${AGENT_ID}-notes`)).toHaveLength(1);
    expect(
      createScanner().scanLine(`agent-${NAMED_AGENT_ID}-notes`),
    ).toHaveLength(1);
  });

  it('masks the 16 hex digits of a named agent id in what it reports', () => {
    const [finding] = createScanner().scanLine(
      `see agent-${NAMED_AGENT_ID}-notes`,
    );

    expect(finding.masked).toBe('0f1e…');
    expect(JSON.stringify(finding)).not.toContain(NAMED_AGENT_TAIL);
  });

  it('masks a named agent id in the path of a file, and keeps the real one apart', () => {
    const [finding] = scanPaths(
      [`docs/agent-${NAMED_AGENT_ID}_x.md`],
      createScanner(),
    );

    expect(finding).toMatchObject({
      file: `docs/agent-${NAMED_AGENT_ID}_x.md`,
      shown: 'docs/agent-azzfake-t0-0f1e…_x.md',
      rule: 'B',
    });
    expect(finding.shown).not.toContain(NAMED_AGENT_TAIL);
  });

  it('reads past a subagents file that is no agent file, or whose id does not end in 16 hex digits', () => {
    const subagents = path.join(
      projects,
      '-fake-project-slug',
      SESSION_DIR_ID,
      'subagents',
    );
    writeFileSync(path.join(subagents, 'agent-compact-summary.jsonl'), '{}\n');
    writeFileSync(path.join(subagents, 'notes.txt'), 'not an agent file\n');

    expect(rulesOf(`see ${AGENT_ID}`)).toEqual(['B']);
    expect(rulesOf(`see ${NAMED_AGENT_ID}`)).toEqual(['B']);
  });

  it('reports a line that repeats an id once', () => {
    const diff = [
      'diff --git a/n.md b/n.md',
      '--- a/n.md',
      '+++ b/n.md',
      '@@ -0,0 +1 @@',
      `+${SESSION_FILE_ID} and again ${SESSION_FILE_ID}`,
    ].join('\n');

    expect(scanDiff(diff, createScanner())).toHaveLength(1);
  });

  it('masks the id in what it reports', () => {
    const [finding] = createScanner().scanLine(SESSION_FILE_ID);

    expect(finding.masked).toBe('5b0e…');
    expect(finding.masked).not.toContain(SESSION_FILE_ID);
  });

  it('passes when the machine has no transcript folder', () => {
    rmSync(projects, { recursive: true, force: true, maxRetries: 5 });

    expect(rulesOf(SESSION_FILE_ID)).toEqual([]);
  });

  it('fails closed when the transcript folder cannot be read', () => {
    readdirSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    });

    expect(() => createScanner().scanLine(SESSION_FILE_ID)).toThrow(
      /access denied/,
    );
  });

  it('reads the transcript folder only when a candidate shows up, and once', () => {
    const scanner = createScanner();
    const underProjects = () =>
      readdirSync.mock.calls.filter(([dir]) => String(dir).startsWith(projects))
        .length;

    scanner.scanLine('nothing that looks like an id');
    scanner.scanLine(`C:\\Users\\${NAME}`);
    expect(underProjects()).toBe(0);

    scanner.scanLine(SESSION_FILE_ID);
    const afterFirst = underProjects();
    expect(afterFirst).toBeGreaterThan(0);

    scanner.scanLine(`agent-${AGENT_ID}`);
    scanner.scanLine(UNUSED_SESSION_ID);
    expect(underProjects()).toBe(afterFirst);
  });
});

describe('parseAddedLines', () => {
  const header = (file) => [
    `diff --git a/${file} b/${file}`,
    'index 1111111..2222222 100644',
    `--- a/${file}`,
    `+++ b/${file}`,
  ];

  it('gives each added line its file and its new line number', () => {
    const diff = [
      ...header('src/a.ts'),
      '@@ -2 +2 @@ context',
      '-old two',
      '+new two',
      '@@ -5,0 +6,2 @@ more context',
      '+first added',
      '+second added',
      ...header('docs/b.md'),
      '@@ -0,0 +1 @@',
      '+only line',
    ].join('\n');

    expect(parseAddedLines(diff)).toEqual([
      { file: 'src/a.ts', line: 2, text: 'new two' },
      { file: 'src/a.ts', line: 6, text: 'first added' },
      { file: 'src/a.ts', line: 7, text: 'second added' },
      { file: 'docs/b.md', line: 1, text: 'only line' },
    ]);
  });

  it('does not count removed lines, and a deletion adds nothing', () => {
    const diff = [
      ...header('src/a.ts'),
      '@@ -4,2 +3,0 @@ context',
      '-removed one',
      '-removed two',
    ].join('\n');

    expect(parseAddedLines(diff)).toEqual([]);
  });

  it('keeps an added line whose text starts with ++ or --, which looks like a header', () => {
    const diff = [
      ...header('notes.txt'),
      '@@ -0,0 +1,3 @@',
      '++++ added with plus signs',
      '+--- added with minus signs',
      '+plain',
    ].join('\n');

    expect(parseAddedLines(diff).map((added) => added.text)).toEqual([
      '+++ added with plus signs',
      '--- added with minus signs',
      'plain',
    ]);
  });

  it('skips context lines, which git prints when GIT_DIFF_OPTS widens -U0', () => {
    const diff = [
      ...header('src/a.ts'),
      '@@ -3,3 +3,4 @@',
      ' context before',
      '+added in the middle',
      ' context after',
      ' context last',
    ].join('\n');

    expect(parseAddedLines(diff)).toEqual([
      { file: 'src/a.ts', line: 4, text: 'added in the middle' },
    ]);
  });

  it('steps over the no-newline marker, a binary file and a pure rename', () => {
    const diff = [
      'diff --git a/pic.png b/pic.png',
      'new file mode 100644',
      'index 0000000..3333333',
      'Binary files /dev/null and b/pic.png differ',
      'diff --git a/old.ts b/new.ts',
      'similarity index 100%',
      'rename from old.ts',
      'rename to new.ts',
      ...header('last.txt'),
      '@@ -0,0 +1 @@',
      '+no newline at the end',
      '\\ No newline at end of file',
    ].join('\n');

    expect(parseAddedLines(diff)).toEqual([
      { file: 'last.txt', line: 1, text: 'no newline at the end' },
    ]);
  });

  it('reads a name with a space, which git ends with a tab', () => {
    const diff = [
      'diff --git a/my notes.txt b/my notes.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/my notes.txt\t',
      '@@ -0,0 +1 @@',
      '+text',
    ].join('\n');

    expect(parseAddedLines(diff)).toEqual([
      { file: 'my notes.txt', line: 1, text: 'text' },
    ]);
  });

  it('stops a hunk that has fewer lines than its header says at the next file, and files the leak after it under that file', () => {
    // The header of short.txt promises five added lines and holds one. Without
    // the reset the next file's `+++` line would be read as one of the missing
    // five, and its leak would be filed under short.txt.
    const diff = [
      ...header('short.txt'),
      '@@ -0,0 +1,5 @@',
      '+the only line there is',
      ...header('leak.txt'),
      '@@ -0,0 +1 @@',
      `+const dir = '/home/${NAME}/proj';`,
    ].join('\n');

    expect(parseAddedLines(diff)).toEqual([
      { file: 'short.txt', line: 1, text: 'the only line there is' },
      { file: 'leak.txt', line: 1, text: `const dir = '/home/${NAME}/proj';` },
    ]);
    expect(scanDiff(diff, createScanner())).toMatchObject([
      { file: 'leak.txt', line: 1, rule: 'A' },
    ]);
  });

  it('keeps a carriage return that belongs to the line, and handles an empty diff', () => {
    const diff = [...header('crlf.txt'), '@@ -0,0 +1 @@', '+windows\r'].join(
      '\n',
    );

    expect(parseAddedLines(diff)).toEqual([
      { file: 'crlf.txt', line: 1, text: 'windows\r' },
    ]);
    expect(parseAddedLines('')).toEqual([]);
  });
});

describe('scanDiff', () => {
  it('reports file, line and rule for an added line, and nothing for a removed one', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      `-const old = '/home/${NAME}/x';`,
      `+const fresh = '/home/${NAME}/y';`,
    ].join('\n');

    expect(scanDiff(diff, createScanner())).toEqual([
      {
        file: 'src/a.ts',
        shown: 'src/a.ts',
        line: 1,
        rule: 'A',
        masked: expect.any(String),
      },
    ]);
  });

  it('gives a file whose name holds a real id a masked name to print, and keeps the real one apart', () => {
    addTranscripts();
    const diff = [
      `diff --git a/docs/${SESSION_FILE_ID}.md b/docs/${SESSION_FILE_ID}.md`,
      `--- a/docs/${SESSION_FILE_ID}.md`,
      `+++ b/docs/${SESSION_FILE_ID}.md`,
      '@@ -0,0 +1 @@',
      `+const dir = '/home/${NAME}/proj';`,
    ].join('\n');

    const [finding, ...rest] = scanDiff(diff, createScanner());

    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      file: `docs/${SESSION_FILE_ID}.md`,
      shown: 'docs/5b0e….md',
      line: 1,
      rule: 'A',
    });
  });

  it('finds an id that names a transcript, and passes one that does not', () => {
    addTranscripts();
    const diff = [
      'diff --git a/n.md b/n.md',
      '--- a/n.md',
      '+++ b/n.md',
      '@@ -0,0 +1,2 @@',
      `+real ${SESSION_FILE_ID}`,
      `+made up ${UNUSED_SESSION_ID}`,
    ].join('\n');

    expect(scanDiff(diff, createScanner())).toEqual([
      { file: 'n.md', shown: 'n.md', line: 1, rule: 'B', masked: '5b0e…' },
    ]);
  });
});

describe('scanPaths', () => {
  it('blocks a file named after a real id or holding the home path, and passes others', () => {
    addTranscripts();

    expect(
      scanPaths(
        [
          `docs/${SESSION_FILE_ID}.md`,
          `C--Users-${NAME}-proj.md`,
          `docs/${UNUSED_SESSION_ID}.md`,
          'src/plain.ts',
        ],
        createScanner(),
      ).map(({ file, line, rule }) => ({ file, line, rule })),
    ).toEqual([
      { file: `docs/${SESSION_FILE_ID}.md`, line: null, rule: 'B' },
      { file: `C--Users-${NAME}-proj.md`, line: null, rule: 'A' },
    ]);
  });
});

describe('scanFiles', () => {
  let dir;

  beforeEach(() => {
    dir = path.join(root, `files-${homeSeq}`);
    mkdirSync(dir, { recursive: true });
  });

  const put = (name, body) => {
    const file = path.join(dir, name);
    writeFileSync(file, body);
    return file;
  };

  it('scans every line of every file, with its line number', () => {
    addTranscripts();
    const first = put(
      'first.txt',
      ['clean', `/home/${NAME}/a`, 'clean', `id ${SESSION_FILE_ID}`].join('\n'),
    );
    const second = put('second.txt', `\n\n/Users/${NAME}\n`);

    expect(
      scanFiles([first, second], createScanner()).map(
        ({ file, line, rule }) => ({ file, line, rule }),
      ),
    ).toEqual([
      { file: first, line: 2, rule: 'A' },
      { file: first, line: 4, rule: 'B' },
      { file: second, line: 3, rule: 'A' },
    ]);
  });

  it('counts lines the same way for CRLF files', () => {
    const file = put('crlf.txt', `one\r\ntwo\r\n/home/${NAME}/x\r\n`);

    expect(scanFiles([file], createScanner())).toMatchObject([{ line: 3 }]);
  });

  it('also checks the path of each file', () => {
    const file = put(`C--Users-${NAME}-x.txt`, 'clean\n');

    expect(scanFiles([file], createScanner())).toMatchObject([
      { file, line: null, rule: 'A' },
    ]);
  });

  it('scans the path of each file once', () => {
    const file = put('once.txt', `clean\n/home/${NAME}/a\n`);
    const scanner = createScanner();
    const scanLine = vi.spyOn(scanner, 'scanLine');

    scanFiles([file], scanner);

    expect(scanLine.mock.calls.filter(([text]) => text === file)).toHaveLength(
      1,
    );
  });

  it('skips the contents of a binary file', () => {
    const file = put('blob.bin', Buffer.from(`\0 /home/${NAME}/x \0`));

    expect(scanFiles([file], createScanner())).toEqual([]);
  });

  it('skips the contents of UTF-16 text, whose bytes hold NULs (a documented limit)', () => {
    const file = put('wide.txt', Buffer.from(`/home/${NAME}/x\n`, 'utf16le'));

    expect(scanFiles([file], createScanner())).toEqual([]);
  });

  it('throws, naming the file, for a file it cannot read', () => {
    expect(() =>
      scanFiles([path.join(dir, 'missing.txt')], createScanner()),
    ).toThrow(/missing\.txt/);
    expect(() => scanFiles([dir], createScanner())).toThrow(path.basename(dir));
  });
});

describe('scanStaged and main, with the git calls mocked', () => {
  let gitDir;
  let stderr;

  const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });

  /** The git calls, answered by what each one asks for. */
  function answerGit({ diff = '', names = [], gitDirOut = gitDir } = {}) {
    spawnSync.mockImplementation((_command, args) => {
      if (args.includes('rev-parse')) return done(`${gitDirOut}\n`);
      if (args.includes('--name-only')) {
        return done(names.map((name) => `${name}\0`).join(''));
      }
      return done(diff);
    });
  }

  const diffCall = () =>
    spawnSync.mock.calls.find(
      ([, args]) => args.includes('--cached') && !args.includes('--name-only'),
    );
  const written = () => stderr.mock.calls.map(([text]) => text).join('');

  const leakDiff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -0,0 +1 @@',
    `+const home = '/home/${NAME}/proj';`,
  ].join('\n');

  beforeEach(() => {
    gitDir = path.join(root, `gitdir-${homeSeq}`);
    mkdirSync(gitDir, { recursive: true });
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  it('asks git for the added lines with options that ignore the user config', () => {
    answerGit();

    scanStaged(createScanner());

    expect(diffCall()[0]).toBe('git');
    expect(diffCall()[1]).toEqual([
      '-c',
      'core.quotePath=false',
      'diff',
      '--cached',
      '-U0',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
    ]);
  });

  it('asks git for the added, copied and renamed file names, NUL separated', () => {
    answerGit();

    scanStaged(createScanner());

    const namesCall = spawnSync.mock.calls.find(([, args]) =>
      args.includes('--name-only'),
    );
    expect(namesCall[1]).toEqual(
      expect.arrayContaining([
        '-c',
        'core.quotePath=false',
        '--cached',
        '--name-only',
        '-z',
        '--diff-filter=ACR',
      ]),
    );
  });

  it('keeps GIT_INDEX_FILE for git, and allows a diff past the 1 MB default', () => {
    vi.stubEnv('GIT_INDEX_FILE', path.join(gitDir, 'next-index'));
    answerGit();

    scanStaged(createScanner());

    expect(spawnSync.mock.calls.length).toBeGreaterThan(0);
    for (const [, , options] of spawnSync.mock.calls) {
      expect(options.env.GIT_INDEX_FILE).toBe(path.join(gitDir, 'next-index'));
      expect(options.maxBuffer).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    }
  });

  it('returns the findings of the added lines and of the added file names', () => {
    answerGit({ diff: leakDiff, names: [`C--Users-${NAME}-x.txt`] });

    expect(
      scanStaged(createScanner()).map(({ file, line, rule }) => ({
        file,
        line,
        rule,
      })),
    ).toEqual([
      { file: 'src/a.ts', line: 1, rule: 'A' },
      { file: `C--Users-${NAME}-x.txt`, line: null, rule: 'A' },
    ]);
  });

  it.each([
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
  ])(
    'skips, without asking for the diff, while %s is in the git dir',
    (marker) => {
      answerGit({ diff: leakDiff });
      const target = path.join(gitDir, marker);
      if (marker.startsWith('rebase')) mkdirSync(target);
      else writeFileSync(target, 'abc\n');

      expect(scanStaged(createScanner())).toEqual([]);
      expect(diffCall()).toBeUndefined();
    },
  );

  it('reads a relative git dir against the current folder', () => {
    answerGit({
      diff: leakDiff,
      gitDirOut: path.relative(process.cwd(), gitDir),
    });
    writeFileSync(path.join(gitDir, 'MERGE_HEAD'), 'abc\n');

    expect(scanStaged(createScanner())).toEqual([]);
  });

  describe('main', () => {
    it('passes a clean commit and prints nothing', () => {
      answerGit({
        diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+clean',
      });

      expect(main([])).toBe(0);
      expect(written()).toBe('');
    });

    it('blocks a commit with a finding, naming file, line and rule, with the name masked', () => {
      answerGit({ diff: leakDiff });

      expect(main([])).toBe(1);
      expect(written()).toContain('private-content: commit blocked');
      expect(written()).toContain('src/a.ts:1');
      expect(written()).toContain('rule A');
      expect(written()).toContain('/home/q***');
      expect(written()).not.toContain(NAME);
      expect(written()).not.toContain('const home');
    });

    it('masks the real id in the name of a file whose contents also leak', () => {
      addTranscripts();
      answerGit({
        diff: [
          `diff --git a/docs/${SESSION_FILE_ID}.md b/docs/${SESSION_FILE_ID}.md`,
          `--- a/docs/${SESSION_FILE_ID}.md`,
          `+++ b/docs/${SESSION_FILE_ID}.md`,
          '@@ -0,0 +1 @@',
          `+const dir = '/home/${NAME}/proj';`,
        ].join('\n'),
        names: [`docs/${SESSION_FILE_ID}.md`],
      });

      expect(main([])).toBe(1);
      expect(written()).toContain('docs/5b0e….md:1');
      expect(written()).toContain('docs/5b0e….md  rule B');
      expect(written()).not.toContain(SESSION_FILE_ID);
      expect(written()).not.toContain(NAME);
    });

    it('masks the name in the path of a file that --files scans, in a line finding too', () => {
      const file = path.join(root, `C--Users-${NAME}-leak-${homeSeq}.txt`);
      writeFileSync(file, `clean\n/home/${NAME}/x\n`);

      expect(main(['--files', file])).toBe(1);
      expect(written()).toContain(`C--Users-q***-leak-${homeSeq}.txt:2`);
      expect(written()).toContain(`C--Users-q***-leak-${homeSeq}.txt  rule A`);
      expect(written()).not.toContain(NAME);
    });

    it('names a file-name finding with no line number, the name in the file name masked', () => {
      answerGit({ names: [`docs/C--Users-${NAME}-x.txt`] });

      expect(main([])).toBe(1);
      expect(written()).toContain('docs/C--Users-q***-x.txt');
      expect(written()).toContain('in the file name');
      expect(written()).not.toContain(NAME);
    });

    it('lists at most 50 findings and says how many more there were', () => {
      const lines = Array.from(
        { length: 60 },
        (_, index) => `+/home/${NAME}/${index}`,
      );
      answerGit({
        diff: [
          'diff --git a/a b/a',
          '--- a/a',
          '+++ b/a',
          '@@ -0,0 +1,60 @@',
          ...lines,
        ].join('\n'),
      });

      expect(main([])).toBe(1);
      expect(written().match(/rule A/g)).toHaveLength(50);
      expect(written()).toContain('10 more');
    });

    it('blocks and says why when git cannot list the diff', () => {
      spawnSync.mockImplementation((_command, args) =>
        args.includes('rev-parse')
          ? done(`${gitDir}\n`)
          : { status: 128, stdout: '', stderr: 'fatal: bad object HEAD\n' },
      );

      expect(main([])).toBe(1);
      expect(written()).toContain(
        'private-content: commit blocked, the check failed',
      );
      expect(written()).toContain('fatal: bad object HEAD');
    });

    it('blocks and says why when git cannot list the file names', () => {
      spawnSync.mockImplementation((_command, args) => {
        if (args.includes('rev-parse')) return done(`${gitDir}\n`);
        if (args.includes('--name-only')) {
          return { status: 129, stdout: '', stderr: 'error: unknown option\n' };
        }
        return done('');
      });

      expect(main([])).toBe(1);
      expect(written()).toContain('error: unknown option');
    });

    it('blocks and says why when git cannot name its dir', () => {
      spawnSync.mockReturnValue({
        status: 128,
        stdout: '',
        stderr: 'fatal: not a git repository\n',
      });

      expect(main([])).toBe(1);
      expect(written()).toContain('fatal: not a git repository');
    });

    it('blocks and says why when git cannot start, or its output outgrows the buffer', () => {
      spawnSync.mockReturnValue({
        error: Object.assign(new Error('spawnSync git ENOBUFS'), {
          code: 'ENOBUFS',
        }),
        status: null,
        stdout: '',
        stderr: '',
      });

      expect(main([])).toBe(1);
      expect(written()).toContain('ENOBUFS');
    });

    it('blocks and says why on any exception while scanning', () => {
      userInfo.mockImplementation(() => {
        throw new Error('no passwd entry');
      });
      homedir.mockImplementation(() => {
        throw new Error('no home');
      });

      expect(main([])).toBe(1);
      expect(written()).toContain(
        'private-content: commit blocked, the check failed',
      );
      expect(written()).toContain('user name');
    });

    it('scans whole files with --files, and never calls git', () => {
      const file = path.join(root, `files-main-${homeSeq}.txt`);
      writeFileSync(file, `clean\n/home/${NAME}/x\n`);

      expect(main(['--files', file])).toBe(1);
      expect(written()).toContain(`${file}:2`);
      expect(spawnSync).not.toHaveBeenCalled();
    });

    it('passes --files on clean files and prints nothing', () => {
      const file = path.join(root, `files-clean-${homeSeq}.txt`);
      writeFileSync(file, 'clean\n');

      expect(main(['--files', file])).toBe(0);
      expect(written()).toBe('');
    });

    it('blocks --files on a missing file, naming it', () => {
      expect(main(['--files', path.join(root, 'nowhere.txt')])).toBe(1);
      expect(written()).toContain('nowhere.txt');
    });

    it.each([
      ['--files with no path', ['--files']],
      ['an option it does not know', ['--bogus']],
      ['a stray argument', ['somefile.txt']],
      ['--push with no remote', ['--push']],
      ['--push with an empty remote', ['--push', '']],
      ['--push with a second remote', ['--push', 'origin', 'upstream']],
    ])('refuses %s, printing usage', (_label, argv) => {
      expect(main(argv)).toBe(1);
      expect(written()).toContain('usage:');
      expect(spawnSync).not.toHaveBeenCalled();
    });
  });
});

// --- The push scan (--push <remote>) ----------------------------------------

const ZERO_ID = '0'.repeat(40);
const sha = (digit) => digit.repeat(40);
/** The pushed tip, the remote's old tip, a shared base and three more parents. */
const TIP = sha('1');
const REMOTE_OLD = sha('2');
const BASE = sha('3');
const PARENT_A = sha('4');
const PARENT_B = sha('5');
const PARENT_C = sha('6');
/** git's id for the empty tree: what `netBase` answers when nothing is shared. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const refLine = (localRef, localSha, remoteRef, remoteSha) =>
  `${localRef} ${localSha} ${remoteRef} ${remoteSha}`;
/** The one ref line most tests push: an update of main. */
const UPDATE_MAIN = `${refLine('refs/heads/main', TIP, 'refs/heads/main', REMOTE_OLD)}\n`;
const NEW_BRANCH = `${refLine('refs/heads/topic', TIP, 'refs/heads/topic', ZERO_ID)}\n`;

/** What `git log` prints for one commit: NUL, id, NUL, message, NUL, newline, a blank line, the diff. */
const logRecord = (id, message, diff = '') => {
  const body = diff === '' ? '' : `\n${diff}`;
  return `\0${id}\0${message}\0\n${body}`;
};

/** What `git log --name-only -z` prints for one commit with names. */
const nameRecord = (id, ...names) => {
  const list = names.map((name, index) => {
    const newline = index === 0 ? '\n' : '';
    return `${newline}${name}\0`;
  });
  return `\u0001${id}\0${list.join('')}`;
};

/** The diff of a new file that holds `lines`. */
const addedFile = (file, ...lines) =>
  [
    `diff --git a/${file} b/${file}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    '',
  ].join('\n');

describe('parsePushRefs', () => {
  it('reads an update, a new ref and a delete', () => {
    expect(
      parsePushRefs(
        [
          refLine('refs/heads/main', TIP, 'refs/heads/main', REMOTE_OLD),
          refLine('refs/heads/topic', TIP, 'refs/heads/topic', ZERO_ID),
          refLine('(delete)', ZERO_ID, 'refs/heads/old', REMOTE_OLD),
          '',
        ].join('\n'),
      ),
    ).toEqual([
      {
        localRef: 'refs/heads/main',
        localSha: TIP,
        remoteRef: 'refs/heads/main',
        remoteSha: REMOTE_OLD,
      },
      {
        localRef: 'refs/heads/topic',
        localSha: TIP,
        remoteRef: 'refs/heads/topic',
        remoteSha: ZERO_ID,
      },
      {
        localRef: '(delete)',
        localSha: ZERO_ID,
        remoteRef: 'refs/heads/old',
        remoteSha: REMOTE_OLD,
      },
    ]);
  });

  it('takes the last three fields and keeps a local ref that holds spaces whole', () => {
    expect(
      parsePushRefs(
        refLine('main@{2 hours ago}', TIP, 'refs/heads/main', REMOTE_OLD),
      ),
    ).toEqual([
      {
        localRef: 'main@{2 hours ago}',
        localSha: TIP,
        remoteRef: 'refs/heads/main',
        remoteSha: REMOTE_OLD,
      },
    ]);
  });

  it('reads CRLF line ends, skips blank lines, and reads no lines as none', () => {
    expect(
      parsePushRefs(`\r\n${UPDATE_MAIN.trimEnd()}\r\n\r\n`).map(
        ({ remoteRef }) => remoteRef,
      ),
    ).toEqual(['refs/heads/main']);
    expect(parsePushRefs('')).toEqual([]);
  });

  it.each([
    ['too few fields', `refs/heads/main ${TIP} refs/heads/main`],
    ['one field', 'refs/heads/main'],
    ['no local ref', `${TIP} refs/heads/main ${REMOTE_OLD}`],
    [
      'a local id that is too short',
      refLine('refs/heads/main', TIP.slice(1), 'refs/heads/main', REMOTE_OLD),
    ],
    [
      'a remote id that is not hex',
      refLine('refs/heads/main', TIP, 'refs/heads/main', 'g'.repeat(40)),
    ],
    [
      'an id in capitals',
      refLine('refs/heads/main', TIP, 'refs/heads/main', 'A'.repeat(40)),
    ],
    [
      'a line with a good line before it',
      `${UPDATE_MAIN}refs/heads/x ${TIP} refs/heads/x\n`,
    ],
  ])('throws on a line with %s', (_label, text) => {
    expect(() => parsePushRefs(text)).toThrow('unexpected pre-push line');
  });
});

describe('parsePushLog', () => {
  const ADDED = addedFile('src/a.ts', 'one', 'two');

  it('reads the id, message and diff of each commit', () => {
    const text =
      logRecord(sha('a'), 'first\n\nbody\n', ADDED) +
      logRecord(sha('b'), 'second\n');

    expect(parsePushLog(text)).toEqual([
      { sha: sha('a'), message: 'first\n\nbody\n', diff: `\n\n${ADDED}` },
      { sha: sha('b'), message: 'second\n', diff: '\n' },
    ]);
    expect(parsePushLog('')).toEqual([]);
  });

  it('does not let a message line that looks like a diff header end the message or start a diff', () => {
    const message = `fix\n\ndiff --git a/x b/x\n+++ b/evil\n@@ -0,0 +1 @@\n+/home/${NAME}/x\n`;
    const [commit] = parsePushLog(logRecord(sha('a'), message, ADDED));

    expect(commit.message).toBe(message);
    expect(parseAddedLines(commit.diff).map(({ file }) => file)).toEqual([
      'src/a.ts',
      'src/a.ts',
    ]);
  });

  it("gives a merge's remerge diff to parseAddedLines, the removed conflict markers not counted", () => {
    const remerge = [
      'diff --git a/a.txt b/a.txt',
      'remerge CONFLICT (content): Merge conflict in a.txt',
      'index ed02c90..326fb09 100644',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,5 +1 @@',
      '-<<<<<<< e3fdc0f (main change)',
      '-main',
      '-=======',
      '-side',
      '->>>>>>> e212260 (side change)',
      '+resolved',
      '',
    ].join('\n');
    const [commit] = parsePushLog(logRecord(sha('a'), 'merge\n', remerge));

    expect(parseAddedLines(commit.diff)).toEqual([
      { file: 'a.txt', line: 1, text: 'resolved' },
    ]);
  });

  it('reads a root commit, whose diff is all additions', () => {
    const [commit] = parsePushLog(logRecord(sha('a'), 'base\n', ADDED));

    expect(parseAddedLines(commit.diff)).toHaveLength(2);
  });

  it.each([
    ['text before the first NUL', `x${logRecord(sha('a'), 'm\n')}`],
    ['an id that is too short', logRecord(sha('a').slice(1), 'm\n')],
    ['an id that is not hex', logRecord('z'.repeat(40), 'm\n')],
    ['an id in capitals', logRecord('A'.repeat(40), 'm\n')],
    [
      'a NUL late in a file that leaves the fields short',
      logRecord(sha('a'), 'm\n', `${ADDED}+text\0more\n`),
    ],
    [
      'three NULs late in a file, with another commit after, which line the fields up in threes with an id that is no id',
      logRecord(sha('a'), 'm\n', `${ADDED}+t\0x\0y\0z\n`) +
        logRecord(sha('b'), 'n\n'),
    ],
    ['a record that stops after the id', `\0${sha('a')}`],
  ])('throws on %s', (_label, text) => {
    expect(() => parsePushLog(text)).toThrow('git log');
  });

  // git reads a file as text from its first 8000 bytes, so a NUL after them
  // lands in the diff: nobody could act on "the fields do not group", so the
  // error says which file to mark.
  const NUL_ADVICE =
    'A file in the push probably holds a NUL byte past its first 8000 bytes: mark it `binary` (or `-diff`) in .gitattributes, then push again.';

  it.each([
    [
      'fields that do not group in threes',
      logRecord(sha('a'), 'm\n', `${ADDED}+text\0more\n`),
    ],
    [
      'an id field that is no id',
      logRecord(sha('a'), 'm\n', `${ADDED}+t\0x\0y\0z\n`) +
        logRecord(sha('b'), 'n\n'),
    ],
  ])('says what to do about %s, a NUL in a file', (_label, text) => {
    expect(() => parsePushLog(text)).toThrow(NUL_ADVICE);
  });

  it('gives no such advice for text before the first record, which no file causes', () => {
    let message = '';
    try {
      parsePushLog(`x${logRecord(sha('a'), 'm\n')}`);
    } catch (error) {
      message = error.message;
    }

    expect(message).toContain('text before the first commit');
    expect(message).not.toContain('.gitattributes');
  });
});

describe('parsePushNames', () => {
  it('lists the names of each commit, the first one after the newline git prints after the id', () => {
    const text =
      nameRecord(sha('a'), 'src/a.ts', 'docs/b.md') +
      nameRecord(sha('b'), 'c.txt');

    expect(parsePushNames(text)).toEqual(
      new Map([
        [sha('a'), ['src/a.ts', 'docs/b.md']],
        [sha('b'), ['c.txt']],
      ]),
    );
    expect(parsePushNames('')).toEqual(new Map());
  });

  it('keeps a name that ends in 40 hex digits, which is no commit marker without the SOH', () => {
    const text = nameRecord(sha('a'), 'first.txt', `z${sha('b')}`);

    expect(parsePushNames(text)).toEqual(
      new Map([[sha('a'), ['first.txt', `z${sha('b')}`]]]),
    );
  });

  it('leaves out a commit with no names, and keeps a name with a space or a leading newline whole', () => {
    const text =
      nameRecord(sha('a')) +
      nameRecord(sha('b'), 'with space.txt', '\nodd.txt');

    expect(parsePushNames(text)).toEqual(
      new Map([[sha('b'), ['with space.txt', '\nodd.txt']]]),
    );
  });

  it.each([
    ['a name before any commit', 'src/a.ts\0'],
    ['a first name with no newline before it', `\u0001${sha('a')}\0src/a.ts\0`],
  ])('throws on %s', (_label, text) => {
    expect(() => parsePushNames(text)).toThrow('git log');
  });
});

describe('scanPush and main --push, with the git calls mocked', () => {
  let stderr;

  const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const written = () => stderr.mock.calls.map(([text]) => text).join('');
  const setStdin = (text) =>
    readFileSync.mockImplementation((target, ...rest) =>
      target === 0 ? text : realReadFileSync(target, ...rest),
    );

  /**
   * The git calls of a push scan, answered by what each one asks for. `log`
   * defaults to a clean commit for each commit `listed` names.
   */
  function answerGit({
    remotes = 'origin\n',
    tracking = 'refs/remotes/origin/main\n',
    remoteHere = true,
    listed = [[TIP, PARENT_A]],
    log = listed.map(([id]) => logRecord(id, 'clean\n')).join(''),
    names = '',
    checkedOut = 'refs/heads/main',
    symbolicRefBroken = false,
    notCommits = [],
  } = {}) {
    spawnSync.mockImplementation((_command, args) => {
      if (args[0] === 'remote') return done(remotes);
      if (args[0] === 'for-each-ref') return done(tracking);
      if (args[0] === 'symbolic-ref') {
        // `checkedOut: null` is a detached HEAD, which `--quiet` exits 1 for.
        if (symbolicRefBroken) {
          return {
            status: 128,
            stdout: '',
            stderr: 'fatal: not a git repository',
          };
        }
        return checkedOut === null
          ? { status: 1, stdout: '', stderr: '' }
          : done(`${checkedOut}\n`);
      }
      if (subcommand(args) === 'rev-parse') {
        // `rev-parse --verify --quiet <id>^{commit}`: the id when it is a
        // commit here, exit 1 when it is not (or is not here at all).
        const asked = args.at(-1).replace('^{commit}', '');
        const isCommit =
          asked === REMOTE_OLD ? remoteHere : !notCommits.includes(asked);
        return isCommit
          ? done(`${asked}\n`)
          : { status: 1, stdout: '', stderr: '' };
      }
      if (args.includes('rev-list')) {
        return done(listed.map((ids) => `${ids.join(' ')}\n`).join(''));
      }
      if (args.includes('--name-only')) return done(names);
      if (args.includes('log')) return done(log);
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });
  }

  /**
   * The arguments of every git call of the subcommand `word`: the first
   * argument that is no option and no `-c` value (the scan puts global options
   * before it).
   */
  const subcommand = (args) =>
    args.find((arg, at) => !arg.startsWith('-') && args[at - 1] !== '-c');
  const callsTo = (word) =>
    spawnSync.mock.calls
      .map(([, args]) => args)
      .filter((args) => subcommand(args) === word);
  const logCalls = () =>
    spawnSync.mock.calls
      .map(([, args]) => args)
      .filter((args) => args.includes('log'));

  beforeEach(() => {
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  describe('which commits it scans', () => {
    it('leaves out what the remote has: the remote commit before --not, then the remote-tracking refs', () => {
      answerGit();

      scanPush('origin', UPDATE_MAIN, createScanner());

      const range = [TIP, `^${REMOTE_OLD}`, '--not', '--remotes=origin', '--'];
      // --no-replace-objects: pack-objects sends the objects as they are, so
      // the scan must not read a replacement for them.
      expect(callsTo('rev-list')).toEqual([
        [
          '--no-replace-objects',
          'rev-list',
          '--topo-order',
          '--parents',
          ...range,
        ],
      ]);
    });

    it('asks for the log and the file names over that same range', () => {
      answerGit({
        log: logRecord(TIP, 'm\n'),
        names: nameRecord(TIP),
      });

      scanPush('origin', UPDATE_MAIN, createScanner());

      const range = [TIP, `^${REMOTE_OLD}`, '--not', '--remotes=origin', '--'];
      expect(logCalls()).toHaveLength(2);
      for (const args of logCalls()) expect(args.slice(-5)).toEqual(range);
    });

    it('leaves ^<remote sha> out when the remote commit is not in this clone', () => {
      answerGit({ remoteHere: false });

      scanPush('origin', UPDATE_MAIN, createScanner());

      expect(callsTo('rev-list')[0].slice(-4)).toEqual([
        TIP,
        '--not',
        '--remotes=origin',
        '--',
      ]);
    });

    it('asks nothing about the remote commit of a new ref, and leaves ^ out', () => {
      answerGit();

      scanPush('origin', NEW_BRANCH, createScanner());

      // Only the pushed commit is asked about (that it is a commit).
      expect(callsTo('rev-parse')).toEqual([
        [
          '--no-replace-objects',
          'rev-parse',
          '--verify',
          '--quiet',
          `${TIP}^{commit}`,
        ],
      ]);
      expect(callsTo('rev-list')[0].slice(-4)).toEqual([
        TIP,
        '--not',
        '--remotes=origin',
        '--',
      ]);
    });

    it('scans the remote of the name it was given, not just origin', () => {
      answerGit({
        remotes: 'origin\nfork\n',
        tracking: 'refs/remotes/fork/main\n',
      });

      scanPush('fork', NEW_BRANCH, createScanner());

      expect(callsTo('for-each-ref')[0].at(-1)).toBe('refs/remotes/fork');
      expect(callsTo('rev-list')[0]).toContain('--remotes=fork');
    });

    it('skips a delete without asking git anything, whatever the remote is', () => {
      answerGit();
      const line = refLine('(delete)', ZERO_ID, 'refs/heads/old', REMOTE_OLD);

      expect(
        scanPush('https://example.invalid/r.git', line, createScanner()),
      ).toEqual([]);
      expect(spawnSync).not.toHaveBeenCalled();
    });

    it('scans nothing for a commit set that is empty, and passes', () => {
      answerGit({ listed: [] });

      expect(scanPush('origin', UPDATE_MAIN, createScanner())).toEqual([]);
      expect(logCalls()).toHaveLength(0);
    });
  });

  describe('what it blocks without scanning', () => {
    it('blocks a push to a URL, a name that is no configured remote, and says to push through a remote', () => {
      answerGit();

      const [block] = scanPush(
        'https://user:secret@example.invalid/r.git',
        UPDATE_MAIN,
        createScanner(),
      );

      expect(block.kind).toBe('problem');
      expect(block.reason).toContain('not a configured remote');
      expect(block.remedy).toContain('configured remote');
      expect(JSON.stringify(block)).not.toContain('secret');
      expect(callsTo('rev-list')).toHaveLength(0);
    });

    it('blocks a push to a remote with no remote-tracking branch (never fetched, or empty), and says to fetch it first', () => {
      answerGit({ tracking: '' });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.kind).toBe('problem');
      expect(block.reason).toContain('no remote-tracking branch');
      expect(block.remedy).toContain('git fetch origin');
      expect(callsTo('rev-list')).toHaveLength(0);
    });

    it('blocks an octopus merge, which the remerge diff cannot show, and names the ref', () => {
      answerGit({
        listed: [
          [TIP, PARENT_A, PARENT_B, PARENT_C],
          [PARENT_A, BASE],
        ],
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.kind).toBe('problem');
      expect(block.ref).toBe('refs/heads/main');
      expect(block.reason).toContain('octopus');
      expect(logCalls()).toHaveLength(0);
    });

    it('blocks a ref that points at no commit (a tree, a blob, or a tag on one), which rev-list would pass in silence', () => {
      answerGit({ notCommits: [TIP] });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block).toEqual({
        kind: 'problem',
        ref: 'refs/heads/main',
        reason:
          'refs/heads/main would send an object that is not a commit (a tree or a blob, or a tag on one), which the scan cannot read.',
        remedy: 'Push a commit, or a tag on a commit.',
      });
      expect(callsTo('rev-parse')).toContainEqual([
        '--no-replace-objects',
        'rev-parse',
        '--verify',
        '--quiet',
        `${TIP}^{commit}`,
      ]);
      expect(callsTo('rev-list')).toHaveLength(0);
      expect(logCalls()).toHaveLength(0);
    });

    it('reads the pushed commit and the remote commit as they are, without replace refs', () => {
      answerGit();

      scanPush('origin', UPDATE_MAIN, createScanner());

      expect(callsTo('rev-parse')).toEqual([
        [
          '--no-replace-objects',
          'rev-parse',
          '--verify',
          '--quiet',
          `${TIP}^{commit}`,
        ],
        [
          '--no-replace-objects',
          'rev-parse',
          '--verify',
          '--quiet',
          `${REMOTE_OLD}^{commit}`,
        ],
      ]);
    });

    it('checks every ref of the push for that, and scans the others', () => {
      const BLOB = sha('7');
      answerGit({
        notCommits: [BLOB],
        log: logRecord(TIP, `leak /home/${NAME}/x\n`),
      });
      const stdin = `${refLine('refs/heads/topic', TIP, 'refs/heads/topic', ZERO_ID)}\n${refLine('refs/tags/t', BLOB, 'refs/tags/t', ZERO_ID)}\n`;

      const blocks = scanPush('origin', stdin, createScanner());

      expect(blocks.map(({ kind, ref }) => [kind, ref])).toEqual([
        ['findings', 'refs/heads/topic'],
        ['problem', 'refs/tags/t'],
      ]);
      expect(callsTo('rev-list')).toHaveLength(1);
    });

    it('lets a two-parent merge through to the scan', () => {
      answerGit({
        listed: [[TIP, PARENT_A, PARENT_B]],
        log: logRecord(TIP, 'merge\n'),
      });

      expect(scanPush('origin', UPDATE_MAIN, createScanner())).toEqual([]);
      expect(logCalls()).toHaveLength(2);
    });

    it('blocks when the log names other commits than the range lists, and says what a NUL in a file does', () => {
      answerGit({ log: logRecord(sha('9'), 'm\n') });

      expect(() => scanPush('origin', UPDATE_MAIN, createScanner())).toThrow(
        'not the commits git rev-list named. A file in the push probably holds a NUL byte past its first 8000 bytes: mark it `binary` (or `-diff`) in .gitattributes, then push again.',
      );
    });

    it('blocks when the log names fewer commits than the range lists', () => {
      answerGit({
        listed: [
          [TIP, PARENT_A],
          [PARENT_A, BASE],
        ],
        log: logRecord(TIP, 'm\n'),
      });

      expect(() => scanPush('origin', UPDATE_MAIN, createScanner())).toThrow(
        'not the commits',
      );
    });

    it('blocks when the file names are for a commit that is not in the range', () => {
      answerGit({
        log: logRecord(TIP, 'm\n'),
        names: nameRecord(sha('9'), 'a.txt'),
      });

      expect(() => scanPush('origin', UPDATE_MAIN, createScanner())).toThrow(
        'not the commits',
      );
    });

    it('asks git for the log and for the names with options that ignore the user config', () => {
      answerGit({ log: logRecord(TIP, 'm\n') });

      scanPush('origin', UPDATE_MAIN, createScanner());

      const [diffArgs, nameArgs] = logCalls();
      expect(diffArgs.slice(0, -5)).toEqual([
        '--no-replace-objects',
        '-c',
        'core.quotePath=false',
        '-c',
        'log.showRoot=true',
        'log',
        '--no-show-signature',
        '-p',
        '-U0',
        '-M',
        '--irreversible-delete',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--diff-merges=remerge',
        '--format=%x00%H%x00%B%x00',
      ]);
      expect(nameArgs.slice(0, -5)).toEqual([
        '--no-replace-objects',
        '-c',
        'core.quotePath=false',
        '-c',
        'log.showRoot=true',
        'log',
        '--no-show-signature',
        '--name-only',
        '-z',
        '--diff-filter=ACR',
        '-M',
        '--diff-merges=remerge',
        '--format=%x01%H',
      ]);
    });

    it('keeps git away from the hook stdin, and allows output past the 1 MB default', () => {
      answerGit({ log: logRecord(TIP, 'm\n') });

      scanPush('origin', UPDATE_MAIN, createScanner());

      expect(spawnSync.mock.calls.length).toBeGreaterThan(0);
      for (const [, , options] of spawnSync.mock.calls) {
        expect(options.input).toBeUndefined();
        expect(options.maxBuffer).toBeGreaterThanOrEqual(64 * 1024 * 1024);
      }
    });
  });

  describe('what it finds', () => {
    it('finds the added lines, the message and the added file names of each commit, with the id of the commit', () => {
      addTranscripts();
      answerGit({
        listed: [
          [TIP, PARENT_A],
          [PARENT_A, BASE],
        ],
        log:
          logRecord(
            TIP,
            `fix it\nsee ${SESSION_FILE_ID}\n`,
            addedFile('src/a.ts', 'clean', `const dir = '/home/${NAME}/proj';`),
          ) + logRecord(PARENT_A, 'clean\n'),
        names:
          nameRecord(TIP, `docs/C--Users-${NAME}-x.txt`) +
          nameRecord(PARENT_A, 'ok.txt'),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.kind).toBe('findings');
      expect(block.ref).toBe('refs/heads/main');
      expect(
        block.findings.map(({ sha: id, shown, line, rule }) => ({
          id,
          shown,
          line,
          rule,
        })),
      ).toEqual([
        { id: TIP, shown: 'src/a.ts', line: 2, rule: 'A' },
        { id: TIP, shown: 'docs/C--Users-q***-x.txt', line: null, rule: 'A' },
        { id: TIP, shown: '(message)', line: 2, rule: 'B' },
      ]);
    });

    it('reports the message of a commit that changes no file, a line at a time', () => {
      answerGit({
        log: logRecord(TIP, `first\nsecond /home/${NAME}/x\n`),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.findings).toHaveLength(1);
      expect(block.findings[0]).toMatchObject({
        shown: '(message)',
        line: 2,
        rule: 'A',
      });
    });

    it('scans a binary or empty file by its name, and a text file by its lines', () => {
      addTranscripts();
      answerGit({
        log: logRecord(
          TIP,
          'add files\n',
          [
            'diff --git a/blob.bin b/blob.bin',
            'new file mode 100644',
            'index 0000000..87ae6b6',
            `Binary files /dev/null and b/blob.bin differ`,
            '',
          ].join('\n'),
        ),
        names: nameRecord(TIP, `blob-${SESSION_FILE_ID}.bin`),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.findings).toHaveLength(1);
      expect(block.findings[0]).toMatchObject({
        shown: 'blob-5b0e….bin',
        line: null,
        rule: 'B',
      });
    });

    it('returns nothing for a clean push', () => {
      answerGit({
        log: logRecord(TIP, 'clean\n', addedFile('a.ts', 'clean')),
        names: nameRecord(TIP, 'a.ts'),
      });

      expect(scanPush('origin', UPDATE_MAIN, createScanner())).toEqual([]);
    });

    it('scans every ref of the push, and reports only the refs with a finding', () => {
      answerGit({
        log: logRecord(TIP, `leak /home/${NAME}/x\n`),
      });
      const stdin =
        `${refLine('refs/heads/a', TIP, 'refs/heads/a', ZERO_ID)}\n` +
        `${refLine('refs/heads/b', TIP, 'refs/heads/b', ZERO_ID)}\n`;

      const blocks = scanPush('origin', stdin, createScanner());

      expect(blocks.map(({ ref }) => ref)).toEqual([
        'refs/heads/a',
        'refs/heads/b',
      ]);
      expect(callsTo('rev-list')).toHaveLength(2);
    });
  });

  describe('the remedy', () => {
    const LEAK_IN_TIP = logRecord(TIP, `leak /home/${NAME}/x\n`);
    const TWO_COMMITS = [
      [TIP, PARENT_A],
      [PARENT_A, BASE],
    ];

    it('says to amend when only the last commit is affected', () => {
      answerGit({
        listed: TWO_COMMITS,
        log: LEAK_IN_TIP + logRecord(PARENT_A, 'clean\n'),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.remedy).toContain('git commit --amend');
      expect(block.remedy).not.toContain('reset');
    });

    it('says to reset, not to amend, when the last commit and an older one are both affected', () => {
      answerGit({
        listed: TWO_COMMITS,
        log:
          logRecord(TIP, `leak /home/${NAME}/x\n`) +
          logRecord(PARENT_A, `leak /home/${NAME}/y\n`),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.findings).toHaveLength(2);
      expect(block.remedy).toContain(`git reset --soft ${BASE}`);
      expect(block.remedy).not.toContain('git commit --amend');
    });

    it('says to reset to the merge base, by its id, when an older commit is affected', () => {
      answerGit({
        listed: TWO_COMMITS,
        log:
          logRecord(TIP, 'clean\n') +
          logRecord(PARENT_A, `leak /home/${NAME}/x\n`),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.remedy).toContain(`git reset --soft ${BASE}`);
      expect(block.remedy).not.toContain('origin/main');
    });

    // The one base of the push, from `netBase`, serves rule C's net check and
    // the remedy: no second merge-base call (the git mock answers none).
    it.each([
      [
        'an update of a remote ref whose commit is here, or a force push over one',
        UPDATE_MAIN,
        true,
        REMOTE_OLD,
      ],
      [
        'a force push over a remote commit that was never fetched',
        UPDATE_MAIN,
        false,
        null,
      ],
      ['a new ref', NEW_BRANCH, true, null],
    ])(
      'takes the base from netBase for %s',
      (_label, stdin, remoteHere, expectedRemote) => {
        answerGit({
          remoteHere,
          listed: TWO_COMMITS,
          log:
            logRecord(TIP, 'clean\n') +
            logRecord(PARENT_A, `leak /home/${NAME}/x\n`),
        });

        const [block] = scanPush('origin', stdin, createScanner());

        expect(netBase).toHaveBeenCalledTimes(1);
        expect(netBase).toHaveBeenCalledWith(
          'origin',
          TIP,
          expectedRemote,
          process.env,
        );
        expect(callsTo('merge-base')).toHaveLength(0);
        expect(block.remedy).toContain(`git reset --soft ${BASE}`);
      },
    );

    it('still reports the findings, with a remedy that names no id, when the histories share nothing', () => {
      netBase.mockReturnValue(EMPTY_TREE);
      answerGit({
        listed: TWO_COMMITS,
        log:
          logRecord(TIP, 'clean\n') +
          logRecord(PARENT_A, `leak /home/${NAME}/x\n`),
      });

      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

      expect(block.findings).toHaveLength(1);
      expect(block.remedy).toContain('git reset --soft');
      expect(block.remedy).not.toMatch(/[0-9a-f]{40}/);
      expect(block.remedy).not.toContain(EMPTY_TREE);
    });

    it('refuses the push, naming rule C, when netBase fails, though only rule A has a finding', () => {
      netBase.mockImplementation(() => {
        throw new GitError(['merge-base'], 'fatal: Not a valid object name');
      });
      answerGit({ log: LEAK_IN_TIP });
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain('push blocked, the check failed');
      expect(written()).toContain('rule C');
      expect(written()).toContain('Not a valid object name');
      expect(written()).not.toContain('git commit --amend');
    });

    describe('which commits the advice acts on', () => {
      // `git commit --amend` and `git reset --soft` act on the checked-out
      // branch: the remedy says so when the pushed ref is another one.
      const PUSH_TOPIC = `${refLine('refs/heads/topic', TIP, 'refs/heads/topic', REMOTE_OLD)}\n`;
      const AMEND = {
        listed: TWO_COMMITS,
        log: LEAK_IN_TIP + logRecord(PARENT_A, 'clean\n'),
      };
      const RESET = {
        listed: TWO_COMMITS,
        log:
          logRecord(TIP, 'clean\n') +
          logRecord(PARENT_A, `leak /home/${NAME}/x\n`),
      };

      it.each([
        ['amend', AMEND, 'git commit --amend'],
        ['reset', RESET, `git reset --soft ${BASE}`],
      ])(
        'gives no check-out step for the checked-out branch (%s advice)',
        (_label, answers, advice) => {
          answerGit({ ...answers, checkedOut: 'refs/heads/main' });

          const [block] = scanPush('origin', UPDATE_MAIN, createScanner());

          expect(block.remedy).toContain(advice);
          expect(block.remedy).not.toContain('git switch');
          expect(block.remedy).not.toContain('checked-out');
        },
      );

      it.each([
        ['amend', AMEND, 'git commit --amend'],
        ['reset', RESET, `git reset --soft ${BASE}`],
      ])(
        'names the pushed branch and says to check it out first when another branch is checked out (%s advice)',
        (_label, answers, advice) => {
          answerGit({ ...answers, checkedOut: 'refs/heads/main' });

          const [block] = scanPush('origin', PUSH_TOPIC, createScanner());

          expect(block.remedy).toMatch(
            /^These commits are on topic, not on the checked-out branch: run git switch topic first\. /,
          );
          // The advice follows the step, and is still the one for this case.
          expect(block.remedy).toContain(advice);
          expect(block.remedy.indexOf('git switch topic')).toBeLessThan(
            block.remedy.indexOf(advice),
          );
        },
      );

      it('gives the check-out step before the reset advice that has no base id, too', () => {
        netBase.mockReturnValue(EMPTY_TREE);
        answerGit({ ...RESET });

        const [block] = scanPush('origin', PUSH_TOPIC, createScanner());

        expect(block.remedy).toMatch(
          /^These commits are on topic, not on the checked-out branch: run git switch topic first\. Change those commits before pushing: git reset --soft to the last commit/,
        );
      });

      it('says to check the branch out when HEAD is detached, and reads the branch from the ref line', () => {
        answerGit({ ...AMEND, checkedOut: null });

        const [block] = scanPush('origin', PUSH_TOPIC, createScanner());

        expect(block.remedy).toContain('run git switch topic first');
      });

      it('gives no check-out step when the pushed ref is HEAD, detached or not', () => {
        const pushHead = `${refLine('HEAD', TIP, 'refs/heads/fix', REMOTE_OLD)}\n`;
        for (const checkedOut of [null, 'refs/heads/main']) {
          answerGit({ ...AMEND, checkedOut });

          const [block] = scanPush('origin', pushHead, createScanner());

          expect(block.remedy).toContain('git commit --amend');
          expect(block.remedy).not.toContain('git switch');
        }
      });

      it.each([
        ['a commit named by an expression', 'HEAD~2'],
        ['a tag', 'refs/tags/v1'],
      ])(
        'tells %s to be given a branch first, naming the ref and the commit it points at',
        (_label, localRef) => {
          answerGit({ ...AMEND, checkedOut: 'refs/heads/main' });
          const stdin = `${refLine(localRef, TIP, 'refs/heads/fix', REMOTE_OLD)}\n`;

          const [block] = scanPush('origin', stdin, createScanner());

          expect(block.remedy).toContain(
            `These commits are ${localRef}, not a checked-out branch: put a branch on them first (git switch -c <new-branch> ${TIP}). `,
          );
          expect(block.remedy).toContain('git commit --amend');
        },
      );

      it('still gives the advice, with the check-out step, when git cannot tell which branch is checked out', () => {
        answerGit({ ...AMEND, symbolicRefBroken: true });

        const [block] = scanPush('origin', PUSH_TOPIC, createScanner());

        expect(block.findings).toHaveLength(1);
        expect(block.remedy).toContain('run git switch topic first');
        expect(block.remedy).toContain('git commit --amend');
      });

      it('asks git for the checked-out branch once per ref that has findings, and not for a clean ref', () => {
        answerGit({ ...AMEND });
        scanPush('origin', PUSH_TOPIC, createScanner());
        expect(callsTo('symbolic-ref')).toEqual([
          ['symbolic-ref', '--quiet', 'HEAD'],
        ]);

        spawnSync.mockClear();
        answerGit();
        scanPush('origin', PUSH_TOPIC, createScanner());
        expect(callsTo('symbolic-ref')).toHaveLength(0);
      });
    });
  });

  describe('rule C: ignored files', () => {
    const TWO_COMMITS = [
      [TIP, PARENT_A],
      [PARENT_A, BASE],
    ];
    const NAMED = 'docs/tmp/x.md';
    /** What `ignoredPaths` answers for a path that a rule excludes. */
    const ignoredHit = (file, folderRule = true) => ({
      path: file,
      pattern: folderRule ? 'docs/tmp/' : '**/*.parquet',
      source: '.gitignore',
      folderRule,
    });
    /** One commit, TIP, that adds `files`, and a rule that excludes each. */
    const tipAdds = (...files) => {
      answerGit({ names: nameRecord(TIP, ...files) });
      ignoredPaths.mockReturnValue(files.map((file) => ignoredHit(file)));
    };
    /** The one block of a push of main that has a finding. */
    const blockOf = () => {
      const [block] = scanPush('origin', UPDATE_MAIN, createScanner());
      return block;
    };
    const blocks = () => scanPush('origin', UPDATE_MAIN, createScanner());
    const MADE_UP_WORDS = 'with made-up names and ids';
    const RE_INCLUDE = 'add a ! rule for it below the rule that matches it';
    const FOLDER_ADVICE =
      'move the file out of the folder, or rewrite the rules so that no folder above it is excluded. `dir/*` plus `!dir/file` re-includes a file one level down; each level below that needs its own `!dir/sub/` and `dir/sub/*`.';

    it('gets no finding from a push with no new commits, and asks nothing about the rules', () => {
      answerGit({ listed: [] });
      netAddedPaths.mockReturnValue([NAMED]);
      ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

      expect(blocks()).toEqual([]);
      expect(ignoredPaths).not.toHaveBeenCalled();
    });

    it('refuses an added file that a rule excludes, naming the file and the pattern', () => {
      tipAdds(NAMED);

      const block = blockOf();

      expect(block.kind).toBe('findings');
      expect(block.findings).toEqual([
        {
          sha: TIP,
          file: NAMED,
          shown: NAMED,
          line: null,
          rule: 'C',
          masked: 'docs/tmp/',
          source: '.gitignore',
          folderRule: true,
        },
      ]);
    });

    it('asks the rules of the pushed tip, from the base netBase gives, with the real environment', () => {
      tipAdds(NAMED);

      blockOf();

      expect(netBase).toHaveBeenCalledWith(
        'origin',
        TIP,
        REMOTE_OLD,
        process.env,
      );
      expect(netAddedPaths).toHaveBeenCalledWith(BASE, TIP, process.env);
      expect(ignoredPaths).toHaveBeenCalledWith(TIP, [NAMED], process.env);
    });

    it.each([
      ['a remote commit this clone lacks', UPDATE_MAIN, false, null],
      ['a new ref', NEW_BRANCH, true, null],
      ['a remote commit this clone has', UPDATE_MAIN, true, REMOTE_OLD],
    ])(
      'gives netBase the remote commit, or null, for %s',
      (_label, stdin, remoteHere, expected) => {
        answerGit({ remoteHere, names: nameRecord(TIP, NAMED) });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        scanPush('origin', stdin, createScanner());

        expect(netBase).toHaveBeenCalledWith(
          'origin',
          TIP,
          expected,
          process.env,
        );
      },
    );

    it('passes an added file that no rule excludes', () => {
      answerGit({ names: nameRecord(TIP, 'src/a.ts') });
      ignoredPaths.mockReturnValue([]);

      expect(blocks()).toEqual([]);
      expect(ignoredPaths).toHaveBeenCalledWith(TIP, ['src/a.ts'], process.env);
    });

    it('passes a modified ignored file: the name list holds added, copied and renamed files only, so nothing is asked', () => {
      answerGit({ names: '' });

      expect(blocks()).toEqual([]);
      expect(ignoredPaths).not.toHaveBeenCalled();
    });

    it('makes one ignoredPaths call per push, with every path of every commit once', () => {
      answerGit({
        listed: TWO_COMMITS,
        names:
          nameRecord(TIP, 'docs/tmp/a.md', 'src/same.ts') +
          nameRecord(PARENT_A, 'docs/tmp/b.md', 'src/same.ts'),
      });
      netAddedPaths.mockReturnValue(['docs/tmp/a.md', 'docs/tmp/c.md']);
      ignoredPaths.mockReturnValue([
        ignoredHit('docs/tmp/a.md'),
        ignoredHit('docs/tmp/b.md'),
        ignoredHit('docs/tmp/c.md'),
      ]);

      const block = blockOf();

      expect(ignoredPaths).toHaveBeenCalledTimes(1);
      expect(ignoredPaths).toHaveBeenCalledWith(
        TIP,
        ['docs/tmp/a.md', 'src/same.ts', 'docs/tmp/b.md', 'docs/tmp/c.md'],
        process.env,
      );
      expect(block.findings.map(({ sha: id, file }) => [id, file])).toEqual([
        [TIP, 'docs/tmp/a.md'],
        [PARENT_A, 'docs/tmp/b.md'],
        [TIP, 'docs/tmp/c.md'],
      ]);
    });

    // A tracked file under a rule that the push deletes and adds back is not
    // an add: its net change is nothing (or a modification), which rule C
    // passes. The base's paths tell it from a file that is new to the remote.
    describe('a file that the base already holds', () => {
      it('is dropped before the rules are asked, so a tracked file that the push deletes and adds back passes', () => {
        answerGit({ names: nameRecord(TIP, NAMED) });
        basePaths.mockReturnValue(new Set([NAMED]));
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        expect(blocks()).toEqual([]);
        expect(basePaths).toHaveBeenCalledWith(BASE, process.env);
        expect(ignoredPaths).not.toHaveBeenCalled();
      });

      it('leaves the other files of the push to the rules, in the one call', () => {
        answerGit({
          names: nameRecord(TIP, NAMED, 'docs/tmp/y.md', 'src/a.ts'),
        });
        basePaths.mockReturnValue(new Set([NAMED]));
        ignoredPaths.mockReturnValue([ignoredHit('docs/tmp/y.md')]);

        const block = blockOf();

        expect(ignoredPaths).toHaveBeenCalledTimes(1);
        expect(ignoredPaths).toHaveBeenCalledWith(
          TIP,
          ['docs/tmp/y.md', 'src/a.ts'],
          process.env,
        );
        expect(block.findings.map(({ file }) => file)).toEqual([
          'docs/tmp/y.md',
        ]);
      });

      it('still refuses a file that the base lacks, which a commit adds and a later one deletes', () => {
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(PARENT_A, NAMED),
        });
        basePaths.mockReturnValue(new Set(['src/old.ts']));
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const block = blockOf();

        expect(block.findings.map(({ sha: id, file }) => [id, file])).toEqual([
          [PARENT_A, NAMED],
        ]);
      });

      // git() decodes names as UTF-8, so two different invalid names (secret/\xff
      // and secret/\xfe) both read `secret/�.txt`: that the base holds one
      // proves nothing about the other.
      it('keeps a name that holds U+FFFD, which the base holding the same text does not clear', () => {
        const lossy = 'secret/�.txt';
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(PARENT_A, lossy, NAMED),
        });
        basePaths.mockReturnValue(new Set([lossy, NAMED]));
        ignoredPaths.mockReturnValue([ignoredHit(lossy)]);

        const block = blockOf();

        expect(ignoredPaths).toHaveBeenCalledWith(TIP, [lossy], process.env);
        expect(block.findings.map(({ sha: id, file }) => [id, file])).toEqual([
          [PARENT_A, lossy],
        ]);
      });

      it('is read only when a commit adds a file', () => {
        answerGit({ names: '' });
        netAddedPaths.mockReturnValue([NAMED]);
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        expect(blockOf().findings).toHaveLength(1);
        expect(basePaths).not.toHaveBeenCalled();
      });

      it('is not read when nothing is a candidate', () => {
        answerGit({ names: '' });

        expect(blocks()).toEqual([]);
        expect(basePaths).not.toHaveBeenCalled();
      });
    });

    it('reports a path once for each commit that adds it', () => {
      answerGit({
        listed: TWO_COMMITS,
        names: nameRecord(TIP, NAMED) + nameRecord(PARENT_A, NAMED),
      });
      ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

      const block = blockOf();

      expect(ignoredPaths).toHaveBeenCalledWith(TIP, [NAMED], process.env);
      expect(block.findings.map(({ sha: id }) => id)).toEqual([TIP, PARENT_A]);
    });

    it('refuses a net-added ignored file that no commit adds, once, at the tip', () => {
      answerGit({ names: '' });
      netAddedPaths.mockReturnValue([NAMED]);
      ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

      const block = blockOf();

      expect(block.findings).toHaveLength(1);
      expect(block.findings[0]).toMatchObject({
        sha: TIP,
        file: NAMED,
        rule: 'C',
      });
    });

    it('reports the same path from a commit and from the net change once', () => {
      answerGit({
        listed: TWO_COMMITS,
        names: nameRecord(PARENT_A, NAMED),
      });
      netAddedPaths.mockReturnValue([NAMED]);
      ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

      const block = blockOf();

      expect(block.findings.map(({ sha: id, file }) => [id, file])).toEqual([
        [PARENT_A, NAMED],
      ]);
    });

    it('leaves a net-added file that no rule excludes alone, and asks about it', () => {
      answerGit({ names: '' });
      netAddedPaths.mockReturnValue(['src/new.ts']);

      expect(blocks()).toEqual([]);
      expect(ignoredPaths).toHaveBeenCalledWith(
        TIP,
        ['src/new.ts'],
        process.env,
      );
    });

    it('puts rule C findings after the findings of rule A and B', () => {
      answerGit({
        names: nameRecord(TIP, NAMED),
        log: logRecord(TIP, `leak /home/${NAME}/x\n`),
      });
      ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

      expect(blockOf().findings.map(({ rule }) => rule)).toEqual(['A', 'C']);
    });

    describe('a failure refuses the push and names rule C', () => {
      const failures = [
        [
          'a GitError from ignoredPaths',
          () =>
            ignoredPaths.mockImplementation(() => {
              throw new GitError(['check-ignore'], 'fatal: bad object');
            }),
          'fatal: bad object',
        ],
        [
          'a plain Error from ignoredPaths',
          () =>
            ignoredPaths.mockImplementation(() => {
              throw new Error('cannot make a temporary folder: EACCES');
            }),
          'cannot make a temporary folder: EACCES',
        ],
        [
          'a GitError from netBase',
          () =>
            netBase.mockImplementation(() => {
              throw new GitError(['merge-base'], 'fatal: no main here');
            }),
          'fatal: no main here',
        ],
        [
          'a GitError from netAddedPaths',
          () =>
            netAddedPaths.mockImplementation(() => {
              throw new GitError(['diff'], 'fatal: bad revision');
            }),
          'fatal: bad revision',
        ],
        [
          'a GitError from basePaths',
          () =>
            basePaths.mockImplementation(() => {
              throw new GitError(['ls-tree'], 'fatal: not a tree object');
            }),
          'fatal: not a tree object',
        ],
      ];

      it.each(failures)('for %s', (_label, arrange, message) => {
        tipAdds(NAMED);
        arrange();
        setStdin(UPDATE_MAIN);

        expect(main(['--push', 'origin'])).toBe(1);
        expect(written()).toContain('push blocked, the check failed');
        expect(written()).toContain('rule C');
        expect(written()).toContain(message);
        // A line that says why, not a stack trace.
        expect(written()).not.toContain('\n    at ');
      });
    });

    it('prints a path that rule B masks in its masked form, in the line and in the advice', () => {
      addTranscripts();
      const named = `docs/tmp/${SESSION_FILE_ID}.md`;
      answerGit({ names: nameRecord(TIP, named) });
      ignoredPaths.mockReturnValue([ignoredHit(named)]);
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain(
        `  ${TIP.slice(0, 10)} docs/tmp/5b0e….md  rule C: ignored by .gitignore (docs/tmp/)`,
      );
      expect(written()).not.toContain(SESSION_FILE_ID);
    });

    it('masks a pattern that holds an id too', () => {
      addTranscripts();
      answerGit({ names: nameRecord(TIP, NAMED) });
      ignoredPaths.mockReturnValue([
        { ...ignoredHit(NAMED), pattern: `${SESSION_FILE_ID}.md` },
      ]);
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain('(5b0e….md)');
      expect(written()).not.toContain(SESSION_FILE_ID);
    });

    describe('the report', () => {
      it('lists rule C in its own words, and says ignored file, not private value', () => {
        tipAdds(NAMED);
        setStdin(UPDATE_MAIN);

        expect(main(['--push', 'origin'])).toBe(1);
        expect(written()).toContain(
          `push blocked, 1 ignored file found in what it sends to refs/heads/main:`,
        );
        expect(written()).toContain(
          `  ${TIP.slice(0, 10)} docs/tmp/x.md  rule C: ignored by .gitignore (docs/tmp/)`,
        );
        expect(written()).not.toContain('private value');
        expect(written()).not.toContain('in the file name');
      });

      it('names the .gitignore a nested rule comes from', () => {
        answerGit({ names: nameRecord(TIP, 'ml/data/x.csv') });
        ignoredPaths.mockReturnValue([
          {
            path: 'ml/data/x.csv',
            pattern: '*.csv',
            source: 'ml/.gitignore',
            folderRule: false,
          },
        ]);
        setStdin(UPDATE_MAIN);

        expect(main(['--push', 'origin'])).toBe(1);
        expect(written()).toContain(
          'ml/data/x.csv  rule C: ignored by ml/.gitignore (*.csv)',
        );
      });

      it('counts both kinds in the header of a block that has both', () => {
        answerGit({
          names: nameRecord(TIP, NAMED, 'docs/tmp/y.md'),
          log: logRecord(TIP, `leak /home/${NAME}/x\n`),
        });
        ignoredPaths.mockReturnValue([
          ignoredHit(NAMED),
          ignoredHit('docs/tmp/y.md'),
        ]);
        setStdin(UPDATE_MAIN);

        expect(main(['--push', 'origin'])).toBe(1);
        expect(written()).toContain(
          'push blocked, 1 private value and 2 ignored files found in what it sends to',
        );
      });
    });

    describe('the remedy', () => {
      it('amends a tip-only block after removing the file from the index, without the made-up wording', () => {
        tipAdds(NAMED);

        const { remedy } = blockOf();

        expect(remedy).toContain(
          `Only the last commit is affected: git rm --cached ${NAMED}, then git commit --amend --no-edit, then push again.`,
        );
        expect(remedy).not.toContain(MADE_UP_WORDS);
        expect(remedy).not.toContain('reset');
      });

      it('says to reset to the merge base, remove the file from the index and commit again, when an older commit adds it', () => {
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(PARENT_A, NAMED),
        });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const { remedy } = blockOf();

        const reset = remedy.indexOf(`git reset --soft ${BASE}`);
        const remove = remedy.indexOf(`git rm --cached ${NAMED}`);
        const again = remedy.indexOf('commit again');
        expect(reset).toBeGreaterThan(-1);
        expect(remove).toBeGreaterThan(reset);
        expect(again).toBeGreaterThan(remove);
        expect(remedy).not.toContain(MADE_UP_WORDS);
        expect(remedy).not.toContain('git commit --amend');
      });

      it('resets to the merge base, never to the remote tip, when the remote has moved on', () => {
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(PARENT_A, NAMED),
        });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const { remedy } = blockOf();

        expect(netBase).toHaveBeenCalledTimes(1);
        expect(netBase).toHaveBeenCalledWith(
          'origin',
          TIP,
          REMOTE_OLD,
          process.env,
        );
        expect(callsTo('merge-base')).toHaveLength(0);
        expect(remedy).toContain(`git reset --soft ${BASE}`);
        expect(remedy).not.toContain(REMOTE_OLD);
        expect(remedy).not.toContain('origin/main');
      });

      it('tells a file that a later commit deletes again to be left out of the removal, and says a later deletion is not enough', () => {
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(PARENT_A, NAMED),
        });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const { remedy } = blockOf();

        expect(remedy).toContain(
          'leave out a file that the last commit no longer has',
        );
        expect(remedy).toContain(
          'A later commit that deletes the file is not enough: the commit that adds it is still published.',
        );
      });

      it('still advises a reset, naming no id, when the histories share nothing', () => {
        netBase.mockReturnValue(EMPTY_TREE);
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(PARENT_A, NAMED),
        });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const { remedy } = blockOf();

        expect(remedy).toContain(
          `git reset --soft to the last commit the remote already has, then git rm --cached ${NAMED}`,
        );
        expect(remedy).not.toMatch(/[0-9a-f]{40}/);
        expect(remedy).not.toContain(EMPTY_TREE);
      });

      it.each([
        ['a file-pattern rule', false, true, false],
        ['a folder rule', true, false, true],
      ])(
        'gives the advice for %s only',
        (_label, folderRule, bangAdvice, folderAdvice) => {
          answerGit({ names: nameRecord(TIP, NAMED) });
          ignoredPaths.mockReturnValue([ignoredHit(NAMED, folderRule)]);

          const { remedy } = blockOf();

          expect(remedy.includes(RE_INCLUDE)).toBe(bangAdvice);
          expect(remedy.includes(FOLDER_ADVICE)).toBe(folderAdvice);
          // Keeping the file private always comes first.
          expect(remedy.indexOf(`git rm --cached ${NAMED}`)).toBeLessThan(
            remedy.indexOf(bangAdvice ? RE_INCLUDE : FOLDER_ADVICE),
          );
        },
      );

      it('gives the ! rule advice, then the folder advice, when the findings are of both kinds', () => {
        answerGit({ names: nameRecord(TIP, NAMED, 'data/x.parquet') });
        ignoredPaths.mockReturnValue([
          ignoredHit(NAMED, true),
          ignoredHit('data/x.parquet', false),
        ]);

        const { remedy } = blockOf();

        expect(remedy.indexOf(`git rm --cached ${NAMED} data/x.parquet`)).toBe(
          remedy.indexOf('git rm --cached'),
        );
        expect(remedy.indexOf(RE_INCLUDE)).toBeGreaterThan(
          remedy.indexOf('git rm --cached'),
        );
        expect(remedy.indexOf(FOLDER_ADVICE)).toBeGreaterThan(
          remedy.indexOf(RE_INCLUDE),
        );
      });

      it.each([
        ['a space', 'docs/tmp/my notes.md', "'docs/tmp/my notes.md'"],
        ['a single quote', "docs/tmp/it's.md", "'docs/tmp/it'\\''s.md'"],
        // git would read a bare `-x.md` as an option: `./` keeps it a path.
        ['a leading dash', '-x.md', './-x.md'],
        ['a leading dash and a space', '-my notes.md', "'./-my notes.md'"],
        ['a dash inside the path', 'docs/-x.md', 'docs/-x.md'],
      ])(
        'writes a file name with %s so a shell and git read it as one path, and names each file once',
        (_label, file, quoted) => {
          answerGit({
            listed: TWO_COMMITS,
            names: nameRecord(TIP, file) + nameRecord(PARENT_A, file),
          });
          ignoredPaths.mockReturnValue([ignoredHit(file)]);

          const { remedy } = blockOf();

          expect(remedy).toContain(`git rm --cached ${quoted} (leave out`);
          expect(remedy.split('git rm --cached')).toHaveLength(2);
        },
      );

      it('keeps a dash-led file name out of git rm options in the amend form too', () => {
        tipAdds('-x.md');

        const { remedy } = blockOf();

        expect(remedy).toContain(
          'Only the last commit is affected: git rm --cached ./-x.md, then git commit --amend --no-edit',
        );
        expect(remedy).not.toContain('git rm --cached -x.md');
      });

      it('does not list a long run of files, and says how many there are', () => {
        const files = Array.from({ length: 12 }, (_, i) => `docs/tmp/${i}.md`);
        answerGit({ names: nameRecord(TIP, ...files) });
        ignoredPaths.mockReturnValue(files.map((file) => ignoredHit(file)));

        const { remedy } = blockOf();

        expect(remedy).toContain(
          'git rm --cached for each of the 12 ignored files',
        );
        expect(remedy).not.toContain('docs/tmp/5.md');
      });

      it('gives both remedies when a block has rule A and rule C findings, and amends for the tip alone', () => {
        answerGit({
          names: nameRecord(TIP, NAMED),
          log: logRecord(TIP, `leak /home/${NAME}/x\n`),
        });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const { remedy } = blockOf();

        expect(remedy).toContain(
          `Only the last commit is affected: git rm --cached ${NAMED}, then amend it (git commit --amend) ${MADE_UP_WORDS}, then push again.`,
        );
        expect(remedy).toContain(FOLDER_ADVICE);
      });

      it('gives both remedies in one reset when an older commit has the leak and the tip has the ignored file', () => {
        answerGit({
          listed: TWO_COMMITS,
          names: nameRecord(TIP, NAMED),
          log:
            logRecord(TIP, 'clean\n') +
            logRecord(PARENT_A, `leak /home/${NAME}/x\n`),
        });
        ignoredPaths.mockReturnValue([ignoredHit(NAMED)]);

        const { remedy } = blockOf();

        expect(remedy).toContain(
          `Change those commits before pushing: git reset --soft ${BASE}, then git rm --cached ${NAMED}`,
        );
        expect(remedy).toContain(
          `commit again ${MADE_UP_WORDS}, then push again.`,
        );
        expect(remedy).not.toContain('git commit --amend');
      });

      it('puts the check-out step first for a pushed branch that is not checked out', () => {
        tipAdds(NAMED);
        const stdin = `${refLine('refs/heads/topic', TIP, 'refs/heads/topic', REMOTE_OLD)}\n`;

        const [block] = scanPush('origin', stdin, createScanner());

        expect(block.remedy).toMatch(
          /^These commits are on topic, not on the checked-out branch: run git switch topic first\. Only the last commit is affected: git rm --cached /,
        );
      });

      it('leaves the advice for rule A and B as it was when no rule C finding is there', () => {
        answerGit({ log: logRecord(TIP, `leak /home/${NAME}/x\n`) });

        expect(blockOf().remedy).toBe(
          `Only the last commit is affected: amend it (git commit --amend) ${MADE_UP_WORDS}, then push again.`,
        );
      });
    });

    describe('pushedNames and ruleCFindings, which a dry run over old commits calls', () => {
      it('pushedNames reads the names of the range it is given, by commit', () => {
        answerGit({ names: nameRecord(TIP, 'a.ts', 'b.ts') });

        const names = pushedNames([TIP, '--'], process.env);

        expect([...names]).toEqual([[TIP, ['a.ts', 'b.ts']]]);
        expect(logCalls()).toHaveLength(1);
        expect(logCalls()[0].slice(-2)).toEqual([TIP, '--']);
      });

      it('ruleCFindings asks nothing when no commit adds a file and nothing is net-added', () => {
        expect(
          ruleCFindings({
            names: new Map(),
            tip: TIP,
            base: BASE,
            env: process.env,
            scanner: createScanner(),
          }),
        ).toEqual([]);
        expect(ignoredPaths).not.toHaveBeenCalled();
        expect(basePaths).not.toHaveBeenCalled();
      });

      it('ruleCFindings drops a name that the base it is given holds', () => {
        basePaths.mockReturnValue(new Set(['docs/tmp/held.md']));
        ignoredPaths.mockReturnValue([ignoredHit('docs/tmp/new.md')]);

        const findings = ruleCFindings({
          names: new Map([[PARENT_A, ['docs/tmp/held.md', 'docs/tmp/new.md']]]),
          tip: TIP,
          base: BASE,
          env: process.env,
          scanner: createScanner(),
        });

        expect(basePaths).toHaveBeenCalledWith(BASE, process.env);
        expect(ignoredPaths).toHaveBeenCalledWith(
          TIP,
          ['docs/tmp/new.md'],
          process.env,
        );
        expect(findings.map(({ file }) => file)).toEqual(['docs/tmp/new.md']);
      });

      it('ruleCFindings masks the path with the scanner it is given', () => {
        addTranscripts();
        const named = `docs/tmp/${SESSION_FILE_ID}.md`;
        ignoredPaths.mockReturnValue([ignoredHit(named)]);

        const findings = ruleCFindings({
          names: new Map([[PARENT_A, [named]]]),
          tip: TIP,
          base: BASE,
          env: process.env,
          scanner: createScanner(),
        });

        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          sha: PARENT_A,
          file: named,
          shown: 'docs/tmp/5b0e….md',
          rule: 'C',
        });
        expect(netAddedPaths).toHaveBeenCalledWith(BASE, TIP, process.env);
      });
    });
  });

  describe('main --push', () => {
    it('passes a clean push and prints nothing', () => {
      answerGit({
        log: logRecord(TIP, 'clean\n', addedFile('a.ts', 'clean')),
        names: nameRecord(TIP, 'a.ts'),
      });
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(0);
      expect(written()).toBe('');
    });

    it('prints "push blocked", each finding with the short id, file, line and rule, the name masked, then the remedy', () => {
      answerGit({
        log: logRecord(
          TIP,
          'fix\n',
          addedFile('src/a.ts', 'clean', `const dir = '/home/${NAME}/proj';`),
        ),
      });
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain(
        'private-content: push blocked, 1 private value found',
      );
      expect(written()).toContain('refs/heads/main');
      expect(written()).toContain(
        `  ${TIP.slice(0, 10)} src/a.ts:2  rule A: home-folder path (/home/q***)`,
      );
      expect(written()).toContain('git commit --amend');
      expect(written()).not.toContain(NAME);
      expect(written()).not.toContain('const dir');
    });

    it('prints a message finding as <short id> (message):<line>, and a file name finding with no line', () => {
      addTranscripts();
      answerGit({
        log: logRecord(TIP, `a\nsee ${SESSION_FILE_ID}\n`),
        names: nameRecord(TIP, `docs/${SESSION_FILE_ID}.md`),
      });
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain(`  ${TIP.slice(0, 10)} (message):2  rule B`);
      expect(written()).toContain(
        `  ${TIP.slice(0, 10)} docs/5b0e….md  rule B: Claude Code transcript id (5b0e…), in the file name`,
      );
      expect(written()).not.toContain(SESSION_FILE_ID);
    });

    it('lists at most 50 findings of a ref and says how many more there were', () => {
      const lines = Array.from(
        { length: 60 },
        (_, index) => `/home/${NAME}/${index}`,
      );
      answerGit({ log: logRecord(TIP, 'm\n', addedFile('a.ts', ...lines)) });
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written().match(/rule A/g)).toHaveLength(50);
      expect(written()).toContain('10 more');
    });

    it('prints why for a blocked push to a URL, with the remedy, and no finding', () => {
      answerGit();
      setStdin(UPDATE_MAIN);

      expect(main(['--push', '/some/where/remote.git'])).toBe(1);
      expect(written()).toContain('private-content: push blocked, ');
      expect(written()).toContain('not a configured remote');
      expect(written()).toContain('Push through a configured remote');
      expect(written()).not.toContain('/some/where');
    });

    it('blocks and says why when the ref list on stdin has a malformed line', () => {
      answerGit();
      setStdin(`${UPDATE_MAIN}refs/heads/x ${TIP}\n`);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain(
        'private-content: push blocked, the check failed',
      );
      expect(written()).toContain('unexpected pre-push line');
      expect(spawnSync).not.toHaveBeenCalled();
    });

    it('blocks and says why when stdin cannot be read', () => {
      answerGit();
      readFileSync.mockImplementation((target, ...rest) => {
        if (target === 0) throw new Error('EOF: end of file, read');
        return realReadFileSync(target, ...rest);
      });

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain('push blocked, the check failed');
      expect(written()).toContain('EOF');
    });

    it('blocks and says why when git cannot list the log', () => {
      spawnSync.mockImplementation((_command, args) => {
        if (args.includes('log')) {
          return {
            status: 128,
            stdout: '',
            stderr: 'fatal: bad object HEAD\n',
          };
        }
        return done(
          args[0] === 'remote'
            ? 'origin\n'
            : args[0] === 'for-each-ref'
              ? 'refs/remotes/origin/main\n'
              : `${TIP}\n`,
        );
      });
      setStdin(NEW_BRANCH);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain('push blocked, the check failed');
      expect(written()).toContain('fatal: bad object HEAD');
    });

    it('blocks and says why when the output outgrows the buffer', () => {
      spawnSync.mockImplementation((_command, args) => {
        if (args.includes('log')) {
          return {
            error: Object.assign(new Error('spawnSync git ENOBUFS'), {
              code: 'ENOBUFS',
            }),
            status: null,
            stdout: '',
            stderr: '',
          };
        }
        return done(
          args[0] === 'remote'
            ? 'origin\n'
            : args[0] === 'for-each-ref'
              ? 'refs/remotes/origin/main\n'
              : `${TIP}\n`,
        );
      });
      setStdin(NEW_BRANCH);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain('push blocked, the check failed');
      expect(written()).toContain('ENOBUFS');
    });

    it('blocks and says why when the log has text git does not print before its first record', () => {
      answerGit({ log: `junk${logRecord(TIP, 'm\n')}` });
      setStdin(UPDATE_MAIN);

      expect(main(['--push', 'origin'])).toBe(1);
      expect(written()).toContain('push blocked, the check failed');
      expect(written()).toContain('git log');
    });

    it('does not read stdin for --files', () => {
      const file = path.join(root, `no-stdin-${homeSeq}.txt`);
      writeFileSync(file, 'clean\n');

      expect(main(['--files', file])).toBe(0);
      expect(readFileSync).not.toHaveBeenCalledWith(0, expect.anything());
    });
  });
});
