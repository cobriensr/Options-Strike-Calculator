import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ruleDate } from '../lib/rule-dates.mjs';

// All content here is invented. Dates are CT days.
const memoryRule = (file, extra = {}) => ({
  id: 'r',
  source: { kind: 'memory', file },
  ...extra,
});

function withDirs(fn) {
  const memoryDir = mkdtempSync(join(tmpdir(), 'weekly-review-mem-'));
  const repoDir = mkdtempSync(join(tmpdir(), 'weekly-review-repo-'));
  try {
    return fn({ memoryDir, repoDir });
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
}

const frontmatter = (lines) =>
  `---\n${lines.join('\n')}\n---\n\nBody of the memory.\n`;

function git(repoDir, args, env = {}) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd: repoDir,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    },
  );
}

function commit(repoDir, text, isoDate, message) {
  writeFileSync(join(repoDir, 'CLAUDE.md'), text);
  git(repoDir, ['add', '--', 'CLAUDE.md']);
  git(repoDir, ['commit', '-m', message], {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  });
}

test('a memory file takes its date from the modified frontmatter, top level or under metadata', () => {
  withDirs(({ memoryDir }) => {
    writeFileSync(
      join(memoryDir, 'top.md'),
      frontmatter([
        'name: a',
        'type: feedback',
        'modified: 2026-10-26T04:03:31.832Z',
      ]),
    );
    writeFileSync(
      join(memoryDir, 'nested.md'),
      frontmatter([
        'name: b',
        'metadata:',
        '  type: feedback',
        '  modified: 2026-11-04T20:14:00.310Z',
      ]),
    );
    const top = ruleDate(memoryRule('top.md'), { memoryDir });
    assert.deepEqual(
      [top.day, top.source, top.fallback],
      ['2026-10-25', 'frontmatter', false],
      '04:03Z is the evening before in CT',
    );
    const nested = ruleDate(memoryRule('nested.md'), { memoryDir });
    assert.deepEqual(
      [nested.day, nested.source, nested.fallback],
      ['2026-11-04', 'frontmatter', false],
    );
  });
});

test('no modified frontmatter falls back to the file mtime and says so', () => {
  withDirs(({ memoryDir }) => {
    const file = join(memoryDir, 'plain.md');
    writeFileSync(file, frontmatter(['name: c', 'type: feedback']));
    const when = new Date('2026-10-20T15:00:00Z');
    utimesSync(file, when, when);
    const d = ruleDate(memoryRule('plain.md'), { memoryDir });
    assert.deepEqual(
      [d.day, d.source, d.fallback],
      ['2026-10-20', 'mtime', true],
    );
    assert.match(d.note, /fallback/i);
    writeFileSync(join(memoryDir, 'bare.md'), 'no frontmatter at all\n');
    utimesSync(join(memoryDir, 'bare.md'), when, when);
    assert.equal(
      ruleDate(memoryRule('bare.md'), { memoryDir }).source,
      'mtime',
    );
  });
});

test('an unreadable modified value is not trusted: the mtime is used', () => {
  withDirs(({ memoryDir }) => {
    const file = join(memoryDir, 'bad.md');
    writeFileSync(file, frontmatter(['name: d', 'modified: not-a-date']));
    const when = new Date('2026-10-22T15:00:00Z');
    utimesSync(file, when, when);
    const d = ruleDate(memoryRule('bad.md'), { memoryDir });
    assert.deepEqual(
      [d.day, d.source, d.fallback],
      ['2026-10-22', 'mtime', true],
    );
  });
});

test('a memory file that does not exist leaves the rule with no date', () => {
  withDirs(({ memoryDir }) => {
    const d = ruleDate(memoryRule('gone.md'), { memoryDir });
    assert.equal(d.day, null);
    assert.equal(d.source, 'none');
    assert.match(d.note, /gone\.md/);
    assert.equal(
      ruleDate(memoryRule('gone.md'), {
        memoryDir: join(memoryDir, 'no-such-folder'),
      }).day,
      null,
      'a missing folder too',
    );
    assert.equal(
      ruleDate(memoryRule('gone.md'), {}).day,
      null,
      'and no folder given',
    );
  });
});

test('a date set in the data file wins over the file, and carries its reason', () => {
  withDirs(({ memoryDir }) => {
    writeFileSync(
      join(memoryDir, 'many.md'),
      frontmatter(['name: e', 'modified: 2026-11-06T16:32:03.429Z']),
    );
    const rule = memoryRule('many.md', {
      date: {
        value: '2026-10-29',
        why: 'item 5 was written after the 10-29 hit',
      },
    });
    const d = ruleDate(rule, { memoryDir });
    assert.deepEqual(
      [d.day, d.source, d.fallback],
      ['2026-10-29', 'data-file', false],
    );
    assert.match(d.note, /item 5 was written/);
    assert.equal(
      ruleDate(
        { ...rule, source: { kind: 'memory', file: 'gone.md' } },
        { memoryDir },
      ).day,
      '2026-10-29',
      'it does not need the file',
    );
  });
});

test('a CLAUDE.md rule takes the date of the last commit that touched its lines', () => {
  withDirs(({ repoDir }) => {
    git(repoDir, ['init', '-q']);
    commit(
      repoDir,
      'Intro\n\n- Alpha rule: do the first thing\n- Beta rule: do the second thing\n',
      '2026-10-20T12:00:00-05:00',
      'add both rules',
    );
    commit(
      repoDir,
      'Intro line changed\n\n- Alpha rule: do the first thing\n- Beta rule: do the second thing\n',
      '2026-10-27T12:00:00-05:00',
      'edit the intro only',
    );
    commit(
      repoDir,
      'Intro line changed\n\n- Alpha rule: do the first thing\n- Beta rule: do the second thing, twice\n',
      '2026-11-02T22:30:00-06:00',
      'reword beta',
    );
    const alpha = ruleDate(
      {
        id: 'a',
        source: { kind: 'claude-md', anchor: 'Alpha rule', lines: 1 },
      },
      { repoDir },
    );
    assert.deepEqual(
      [alpha.day, alpha.source, alpha.fallback],
      ['2026-10-20', 'git-log', false],
      'the intro and beta edits do not move it',
    );
    const beta = ruleDate(
      { id: 'b', source: { kind: 'claude-md', anchor: 'Beta rule', lines: 1 } },
      { repoDir },
    );
    assert.equal(
      beta.day,
      '2026-11-02',
      'the reword is the last change, dated in CT',
    );
  });
});

test('a CLAUDE.md anchor git cannot find falls back to the file mtime and says so', () => {
  withDirs(({ repoDir }) => {
    git(repoDir, ['init', '-q']);
    commit(repoDir, '- Alpha rule\n', '2026-10-20T12:00:00-05:00', 'add');
    const when = new Date('2026-10-30T15:00:00Z');
    utimesSync(join(repoDir, 'CLAUDE.md'), when, when);
    const d = ruleDate(
      {
        id: 'x',
        source: {
          kind: 'claude-md',
          anchor: 'Rule that was deleted',
          lines: 1,
        },
      },
      { repoDir },
    );
    assert.deepEqual(
      [d.day, d.source, d.fallback],
      ['2026-10-30', 'mtime', true],
    );
    assert.match(d.note, /fallback/i);
  });
});

test('a CLAUDE.md rule with no repository, or a repository without the file, has no date', () => {
  withDirs(({ repoDir }) => {
    const rule = {
      id: 'x',
      source: { kind: 'claude-md', anchor: 'Alpha rule', lines: 1 },
    };
    assert.equal(ruleDate(rule, {}).day, null, 'no repository given');
    assert.equal(
      ruleDate(rule, { repoDir }).day,
      null,
      'an empty folder that is not a repository',
    );
    mkdirSync(join(repoDir, 'sub'));
    assert.equal(
      ruleDate(rule, { repoDir: join(repoDir, 'sub') }).source,
      'none',
    );
  });
});

test('an unknown source kind has no date rather than throwing', () => {
  const d = ruleDate({ id: 'x', source: { kind: 'wiki' } }, {});
  assert.equal(d.day, null);
  assert.match(d.note, /wiki/);
});

test('a git log that fails says so in the note, apart from an anchor git could not find', () => {
  withDirs(({ repoDir }) => {
    // Not a repository at all: git itself fails.
    writeFileSync(join(repoDir, 'CLAUDE.md'), '- Alpha rule\n');
    const when = new Date('2026-10-30T15:00:00Z');
    utimesSync(join(repoDir, 'CLAUDE.md'), when, when);
    const failed = ruleDate(
      {
        id: 'x',
        source: { kind: 'claude-md', anchor: 'Alpha rule', lines: 1 },
      },
      { repoDir },
    );
    assert.deepEqual(
      [failed.day, failed.source, failed.fallback],
      ['2026-10-30', 'mtime', true],
    );
    assert.match(failed.note, /git log -L failed \(/);
    assert.doesNotMatch(failed.note, /no match/i);

    // A repository where the anchor is simply not there.
    git(repoDir, ['init', '-q']);
    commit(repoDir, '- Alpha rule\n', '2026-10-20T12:00:00-05:00', 'add');
    utimesSync(join(repoDir, 'CLAUDE.md'), when, when);
    const noMatch = ruleDate(
      {
        id: 'x',
        source: {
          kind: 'claude-md',
          anchor: 'Rule that was deleted',
          lines: 1,
        },
      },
      { repoDir },
    );
    assert.equal(noMatch.source, 'mtime');
    assert.match(noMatch.note, /found no match/);
    assert.doesNotMatch(noMatch.note, /failed/);
  });
});

test('a failed git log and no CLAUDE.md file says both', () => {
  withDirs(({ repoDir }) => {
    const d = ruleDate(
      {
        id: 'x',
        source: { kind: 'claude-md', anchor: 'Alpha rule', lines: 1 },
      },
      { repoDir },
    );
    assert.equal(d.day, null);
    assert.match(d.note, /CLAUDE\.md was not found/);
  });
});

test('a rule whose date cannot be read has no date, with the reason, and does not throw', () => {
  withDirs(({ memoryDir }) => {
    mkdirSync(join(memoryDir, 'folder.md')); // exists, but reading it as a file fails
    const unreadable = ruleDate(memoryRule('folder.md'), { memoryDir });
    assert.deepEqual(
      [unreadable.day, unreadable.source, unreadable.fallback],
      [null, 'none', false],
    );
    assert.match(unreadable.note, /could not read the date/);
    const malformed = ruleDate(
      { id: 'x', source: { kind: 'memory', file: 42 } },
      { memoryDir },
    );
    assert.equal(malformed.day, null);
    assert.match(malformed.note, /could not read the date/);
    assert.equal(
      ruleDate(
        memoryRule('folder.md', {
          date: { value: '2026-10-29', why: 'set by hand' },
        }),
        { memoryDir },
      ).day,
      '2026-10-29',
      'a set date does not read the file',
    );
  });
});
