// @vitest-environment node

/**
 * The private-content guard (scripts/_lib/private-content.mjs), run by
 * .githooks/pre-commit: Rule A (the current user's home-folder path) and
 * Rule B (a Claude Code session or agent id that names a transcript on this
 * machine).
 *
 * The pure parts run on diff text and file text the tests give them. The
 * three modules the guard reaches out to are mocked at their module boundary:
 * `node:os` (the user name and the home folder), `node:child_process` (the git
 * calls) and, as a call counter that still reads the real files, `node:fs`
 * (`readdirSync`, to show when the transcript folder is read). Nothing here
 * starts git: the real hook, git config and git's own diff output are in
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
import {
  createScanner,
  main,
  parseAddedLines,
  scanDiff,
  scanFiles,
  scanPaths,
  scanStaged,
} from './private-content.mjs';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal()),
  homedir: vi.fn(),
  userInfo: vi.fn(),
}));
vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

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
  readdirSync.mockClear();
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
    ])('refuses %s, printing usage', (_label, argv) => {
      expect(main(argv)).toBe(1);
      expect(written()).toContain('usage:');
      expect(spawnSync).not.toHaveBeenCalled();
    });
  });
});
