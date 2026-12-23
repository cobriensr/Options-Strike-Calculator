import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addLineDiff,
  findLine,
  newFileDiff,
  rewriteDiff,
} from '../lib/diff.mjs';

test('a new file is a diff that adds every line', () => {
  assert.equal(
    newFileDiff('.claude/x.sh', 'a\nb\n'),
    ['--- /dev/null', '+++ b/.claude/x.sh', '@@ -0,0 +1,2 @@', '+a', '+b'].join(
      '\n',
    ),
  );
  assert.throws(() => newFileDiff('x', ''), /nothing to add/);
});

test('findLine returns the first matching line with its number, and null for no match or no text', () => {
  const text = 'one\ntwo\r\nthree two\n';
  assert.deepEqual(findLine(text, /two/), { line: 2, text: 'two' });
  assert.equal(findLine(text, /four/), null);
  assert.equal(findLine(null, /two/), null);
});

const FILE = [
  '# Agent',
  '',
  '## Never',
  '',
  '- one',
  '- two',
  '- three',
  '- four',
  '',
  '## Long commands',
  '',
  '- poll',
].join('\n');

test('a line goes after the last item under the heading, with numbered context', () => {
  const { diff, placed } = addLineDiff({
    path: 'a.md',
    text: FILE,
    heading: '## Never',
    line: '- new',
  });
  assert.equal(placed, true);
  // Items two..four are the 3 lines of context before; the blank line and the next heading are the 2 after.
  assert.equal(
    diff,
    [
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -6,5 +6,6 @@',
      ' - two',
      ' - three',
      ' - four',
      '+- new',
      ' ',
      ' ## Long commands',
    ].join('\n'),
  );
});

test('a section that runs to the end of the file takes the line after its last item', () => {
  const { diff, placed } = addLineDiff({
    path: 'a.md',
    text: FILE,
    heading: '## Long commands',
    line: '- more',
  });
  assert.equal(placed, true);
  assert.equal(
    diff,
    [
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -10,3 +10,4 @@',
      ' ## Long commands',
      ' ',
      ' - poll',
      '+- more',
    ].join('\n'),
  );
});

test('trailing blank lines in a section are skipped, and CRLF text is read', () => {
  const text = '## Never\r\n- one\r\n\r\n\r\n## Next\r\n';
  const { diff } = addLineDiff({
    path: 'a.md',
    text,
    heading: '## Never',
    line: '- two',
  });
  assert.match(diff, /@@ -1,4 \+1,5 @@\n ## Never\n - one\n\+- two\n \n /);
});

test('without the text, or without the heading, the diff names the section and is marked not placed', () => {
  const noFile = addLineDiff({
    path: 'a.md',
    text: null,
    heading: '## Never',
    line: '- new',
  });
  assert.equal(noFile.placed, false);
  assert.match(noFile.diff, /file not read, add this under "## Never"/);
  const noHeading = addLineDiff({
    path: 'a.md',
    text: '# Only\n',
    heading: '## Never',
    line: '- new',
  });
  assert.equal(noHeading.placed, false);
  assert.match(noHeading.diff, /no "## Never" section found/);
  assert.ok(noHeading.diff.endsWith('+- new'));
});

test('a rewrite replaces the lines from the first match, with their real numbers', () => {
  const text = 'a\nb\nthe rule starts\nand goes on\nz\n';
  const { diff, placed } = rewriteDiff({
    path: 'C.md',
    text,
    find: /the rule starts/,
    count: 2,
    replacement: 'NEW',
    fallbackContext: 'ctx',
  });
  assert.equal(placed, true);
  assert.equal(
    diff,
    [
      '--- a/C.md',
      '+++ b/C.md',
      '@@ -3,2 +3,1 @@',
      '-the rule starts',
      '-and goes on',
      '+NEW',
    ].join('\n'),
  );
});

test('a rewrite that cannot find the rule, or the file, shows the data file wording and is marked not placed', () => {
  for (const [text, why] of [
    ['nothing here\n', /not found in the file/],
    [null, /file not read/],
  ]) {
    const { diff, placed } = rewriteDiff({
      path: 'C.md',
      text,
      find: /missing/,
      replacement: 'NEW',
      fallbackContext: 'the rule, as stated',
    });
    assert.equal(placed, false);
    assert.match(diff, why);
    assert.ok(diff.endsWith(' the rule, as stated\n+NEW'));
  }
});
