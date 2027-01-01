// Tests for .claude/scripts/follow-ups.mjs, run as a child process, the way it is used.
// Every run works on a temp folder of made-up checks: never on the real list.
// Run: node --test .claude/scripts/tests/follow-ups.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'follow-ups.mjs');
const HOUR = 3_600_000;

/** 2027-03-01 12:00 in Central time (CST). */
const NOW = '2027-03-01T18:00:00Z';

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'follow-ups-test-'));
  scratch.push(dir);
  return dir;
}

function put(dir, name, text) {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** A made-up check file. `window: null` leaves the Window line out. */
function check({ window = 'any time', missed, claimed, tail = '' } = {}) {
  const lines = [
    '# Count the made-up rows',
    ...(claimed ? [`Claimed: ${claimed}`] : []),
    ...(window === null ? [] : [`Window: ${window}`]),
    ...(missed ? [`If missed: ${missed}`] : []),
    'Blocker: the rows are not written yet',
    '',
    '## Steps',
    '',
    '1. Count them.',
    '',
  ];
  return lines.join('\n') + tail;
}

/** A list folder holding the named files. */
function list(files = {}) {
  const dir = temp();
  for (const [name, text] of Object.entries(files)) put(dir, name, text);
  return dir;
}

/** Every file under a folder as { path: text }, and every empty folder as { path/: '' }. */
function snapshot(root) {
  const out = {};
  const walk = (folder) => {
    const entries = readdirSync(folder, { withFileTypes: true });
    if (folder !== root && entries.length === 0)
      out[`${relative(root, folder).replaceAll('\\', '/')}/`] = '';
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else
        out[relative(root, path).replaceAll('\\', '/')] = readFileSync(
          path,
          'utf8',
        );
    }
  };
  walk(root);
  return out;
}

const node = (args, file = script) =>
  spawnSync(process.execPath, [file, ...args], { encoding: 'utf8' });

/**
 * Runs `remind` and returns what it printed. It must exit 0 with nothing on stderr,
 * whatever it finds. `now: null` uses the real clock, the only way .reminded is written.
 */
function remind(dir, { event = 'start', now = NOW, file = script } = {}) {
  const args = ['remind', '--event', event];
  if (dir !== null) args.push('--dir', dir);
  if (now !== null) args.push('--now', now);
  const r = node(args, file);
  assert.equal(r.status, 0, `remind exit code: ${r.stderr}`);
  assert.equal(r.stderr, '', 'remind writes nothing to stderr');
  return r.stdout;
}

const move = (dir, ...args) => node([...args, '--dir', dir, '--now', NOW]);

function done(r) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
}

/** A move that was turned down: exit 1, a reason on stderr, nothing on stdout. */
function refused(r, reason) {
  assert.equal(r.status, 1, `expected a refusal, got: ${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^follow-ups: /);
  assert.match(r.stderr, reason);
  assert.equal(r.stderr.trimEnd().split('\n').length, 1, 'one line, no trace');
}

const setAge = (path, ms) => utimesSync(path, new Date(ms), new Date(ms));

/** The refusal for a taken name, anchored on ".md" so Node's own "file already exists" text can't pass. */
const TAKEN = /\.md already exists\n$/;

/** The lines that name a check, under any heading. */
const listed = (stdout) =>
  stdout.split('\n').filter((l) => /^- \S+\.md\b/.test(l));

// ---- remind: what is due ----------------------------------------------------

test('no folder, an empty one, or nothing due, stuck or misnamed: nothing is printed', () => {
  assert.equal(remind(join(temp(), 'does-not-exist')), '');
  assert.equal(remind(list()), '');
  const quiet = list({
    '2027-03-02-tomorrow.md': check(),
    'running/2027-03-01-claimed-an-hour-ago.md': check({
      claimed: '2027-03-01 11:00 CT',
    }),
    'done/2027-01-01-finished.md': check(),
    'done/no-date-but-finished.md': check(),
    'notes.txt': 'not a check',
  });
  assert.equal(remind(quiet), '');
  assert.equal(remind(quiet, { event: 'prompt' }), '');
});

test('a check dated today: the whole text, with its window and how to claim it', () => {
  const dir = list({
    '2027-03-01-count-rows.md': check({
      window: 'after 15:00 CT',
      missed: 'run it anyway',
    }),
  });
  assert.equal(
    remind(dir),
    [
      'Follow-up list reminder for the owner: mention it once, near the start, and offer to run what is due; do not start it unasked.',
      'Due:',
      '- 2027-03-01-count-rows.md | Window: after 15:00 CT',
      `Folder: ${dir}`,
      'Claim a check before its first step: node .claude/scripts/follow-ups.mjs claim <file>',
      'Before claiming, compare its window with the time now:',
      '- Due today, window not open yet: leave it waiting and tell the owner when it opens.',
      '- Due today, window open: offer to run it.',
      '- Window closed, or the date has passed: follow "If missed:", even when the time of day is inside the window.',
      '',
    ].join('\n'),
  );
});

test('a date that has passed is overdue since then, with If missed: when the file has it', () => {
  const dir = list({
    '2027-02-28-with.md': check({ missed: 'same window, next trading day' }),
    '2027-02-28-without.md': check(),
  });
  assert.deepEqual(listed(remind(dir)), [
    '- 2027-02-28-with.md | Window: any time | overdue since 2027-02-28 | If missed: same window, next trading day',
    '- 2027-02-28-without.md | Window: any time | overdue since 2027-02-28',
  ]);
});

test('the day is the Central one: at 23:30 CT it is still that day, though UTC has moved on', () => {
  const dir = list({
    '2027-03-01-today.md': check(),
    '2027-03-02-tomorrow.md': check(),
  });
  // 05:30 UTC on 03-02 is 23:30 CST on 03-01.
  assert.deepEqual(listed(remind(dir, { now: '2027-03-02T05:30:00Z' })), [
    '- 2027-03-01-today.md | Window: any time',
  ]);
  // Half an hour later it is 03-02 in Central time too.
  assert.deepEqual(listed(remind(dir, { now: '2027-03-02T06:00:00Z' })), [
    '- 2027-03-01-today.md | Window: any time | overdue since 2027-03-01',
    '- 2027-03-02-tomorrow.md | Window: any time',
  ]);
});

test('due checks are listed oldest first, 10 at most, then how many more', () => {
  const days = [13, 2, 7, 1, 11, 4, 9, 3, 12, 6, 10, 5, 8];
  const dir = list(
    Object.fromEntries(
      days.map((d) => [
        `2027-02-${String(d).padStart(2, '0')}-check.md`,
        check(),
      ]),
    ),
  );
  const out = remind(dir);
  assert.deepEqual(
    listed(out).map((l) => l.slice(2, 12)),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(
      (d) => `2027-02-${String(d).padStart(2, '0')}`,
    ),
  );
  assert.match(out, /\n- and 3 more\nFolder: /);
  // Exactly 10 has no such line.
  const ten = list(
    Object.fromEntries(
      days.slice(0, 10).map((d) => [`2027-01-${10 + d}-check.md`, check()]),
    ),
  );
  assert.equal(listed(remind(ten)).length, 10);
  assert.doesNotMatch(remind(ten), / more\n/);
});

test('a name that starts with no real date is listed as misnamed, not as due', () => {
  const dir = list({
    '2027-02-30-no-such-day.md': check(),
    '2027-13-01-no-such-month.md': check(),
    'count-rows.md': check(),
    'count-rows-2027-01-01.md': check(),
  });
  const out = remind(dir);
  assert.doesNotMatch(out, /\nDue:\n/);
  assert.match(
    out,
    /\nMisnamed \(the name starts with no real date, so it never comes due\):\n- 2027-02-30-no-such-day\.md\n- 2027-13-01-no-such-month\.md\n- count-rows-2027-01-01\.md\n- count-rows\.md\nFolder: /,
  );
});

test('a due file with no Window: line, an empty one, or that cannot be read is still listed', () => {
  const dir = list({
    '2027-03-01-a.md': check({ window: null }),
    '2027-03-01-b.md': check({ window: '' }),
  });
  mkdirSync(join(dir, '2027-03-01-c.md')); // a folder cannot be read as a file
  assert.deepEqual(listed(remind(dir)), [
    '- 2027-03-01-a.md | window not given',
    '- 2027-03-01-b.md | window not given',
    '- 2027-03-01-c.md | window not given',
  ]);
});

test('a file with Windows line endings reads the same', () => {
  const dir = list({
    '2027-02-28-crlf.md': check({
      window: '09:00 to 10:00 CT',
      missed: 'the data is gone, close it',
    }).replaceAll('\n', '\r\n'),
  });
  const out = remind(dir);
  assert.doesNotMatch(out, /\r/);
  assert.deepEqual(listed(out), [
    '- 2027-02-28-crlf.md | Window: 09:00 to 10:00 CT | overdue since 2027-02-28 | If missed: the data is gone, close it',
  ]);
});

// ---- remind: stuck ----------------------------------------------------------

test('a claim over 24 hours old is stuck; 23 or exactly 24 hours is not', () => {
  const dir = list({
    'running/2027-02-20-old.md': check({ claimed: '2027-02-28 11:00 CT' }), // 25 h
    'running/2027-02-20-day.md': check({ claimed: '2027-02-28 12:00 CT' }), // 24 h
    'running/2027-02-20-new.md': check({ claimed: '2027-02-28 13:00 CT' }), // 23 h
  });
  const out = remind(dir);
  assert.deepEqual(listed(out), [
    '- 2027-02-20-old.md | claimed 2027-02-28 11:00 CT',
  ]);
  assert.match(
    out,
    /\nStuck in running\/ \(the session may have died; see "Follow-up list" in \.claude\/README\.md before touching one\):\n- /,
  );
  assert.doesNotMatch(out, /\nDue:\n/);
});

test('a file in running/ with no readable Claimed: line is listed as claim time unknown', () => {
  const dir = list({
    'running/2027-03-01-none.md': check(),
    'running/2027-03-01-words.md': check({ claimed: 'this morning' }),
  });
  assert.deepEqual(listed(remind(dir)), [
    '- 2027-03-01-none.md | claim time unknown',
    '- 2027-03-01-words.md | claim time unknown',
  ]);
});

test('a check written days ago and claimed just now is not stuck', () => {
  const dir = list({ '2027-02-01-old-file.md': check() });
  setAge(join(dir, '2027-02-01-old-file.md'), Date.parse(NOW) - 30 * 24 * HOUR);
  done(move(dir, 'claim', '2027-02-01-old-file.md'));
  assert.equal(remind(dir), '');
});

// ---- remind: the 3-hour limit ----------------------------------------------

/** A list with one check that is due on any real clock. */
const dueList = () => list({ '2020-01-01-long-due.md': check() });

test('a second prompt within 3 hours prints nothing; a session start always prints', () => {
  const dir = dueList();
  assert.match(remind(dir, { event: 'prompt', now: null }), /long-due/);
  const marker = join(dir, '.reminded');
  assert.equal(statSync(marker).size, 0, '.reminded is an empty file');
  assert.equal(remind(dir, { event: 'prompt', now: null }), '');
  assert.match(remind(dir, { event: 'start', now: null }), /long-due/);
});

test('a prompt prints again from 3 hours after the last reminder, and not before', () => {
  const dir = dueList();
  const marker = put(dir, '.reminded', '');
  const at = Date.parse(NOW);
  setAge(marker, at - 3 * HOUR + 1000);
  assert.equal(remind(dir, { event: 'prompt' }), '');
  setAge(marker, at - 3 * HOUR);
  assert.match(remind(dir, { event: 'prompt' }), /long-due/);
});

test('both events refresh .reminded when they print', () => {
  for (const event of ['start', 'prompt']) {
    const dir = dueList();
    const marker = put(dir, '.reminded', '');
    const old = Date.now() - 5 * HOUR;
    setAge(marker, old);
    assert.match(remind(dir, { event, now: null }), /long-due/);
    assert.ok(statSync(marker).mtimeMs > old + 4 * HOUR, `${event} refreshed`);
  }
});

test('a .reminded dated in the future does not silence a prompt', () => {
  const dir = dueList();
  const marker = put(dir, '.reminded', '');
  setAge(marker, Date.now() + 30 * 24 * HOUR);
  assert.match(remind(dir, { event: 'prompt', now: null }), /long-due/);
  assert.ok(statSync(marker).mtimeMs < Date.now() + HOUR, 'back to now');
});

test('nothing due writes no .reminded', () => {
  const dir = list({ '2999-01-01-far-off.md': check() });
  assert.equal(remind(dir, { now: null }), '');
  assert.equal(remind(dir, { event: 'prompt', now: null }), '');
  assert.equal(existsSync(join(dir, '.reminded')), false);
});

test('a run with --now reads .reminded and never changes it', () => {
  const dir = dueList();
  const marker = join(dir, '.reminded');
  assert.match(remind(dir), /long-due/);
  assert.equal(existsSync(marker), false, 'not created');
  put(dir, '.reminded', '');
  const old = Date.parse('2027-01-01T00:00:00Z');
  setAge(marker, old);
  assert.match(remind(dir), /long-due/);
  assert.match(remind(dir, { event: 'prompt' }), /long-due/);
  assert.equal(statSync(marker).mtimeMs, old, 'not touched');
});

test('a .reminded that cannot be written does not stop the reminder', () => {
  const dir = dueList();
  mkdirSync(join(dir, '.reminded')); // a folder where the file goes
  assert.match(remind(dir, { event: 'prompt', now: null }), /long-due/);
  assert.match(remind(dir, { event: 'prompt', now: null }), /long-due/);
});

// ---- remind: what cannot be read -------------------------------------------

const UNREAD =
  /^Follow-up list reminder for the owner: the list could not be read \([^\n]+\)\. Mention it once\.\n$/;

test('a folder that exists but cannot be read: one line, on every prompt when the limit cannot be written', () => {
  const file = put(temp(), 'a-file-not-a-folder', 'x');
  assert.match(remind(file, { now: null }), UNREAD);
  assert.match(remind(file, { event: 'prompt', now: null }), UNREAD);
  assert.match(remind(file, { event: 'prompt', now: null }), UNREAD);
});

test('where the limit can be written, the could-not-read line is held to it too', () => {
  const dir = list({ running: 'a file where the running/ folder goes' });
  assert.match(remind(dir, { event: 'prompt', now: null }), UNREAD);
  assert.equal(remind(dir, { event: 'prompt', now: null }), '');
  assert.match(remind(dir, { event: 'start', now: null }), UNREAD);
});

test('wrong arguments to remind exit 0 and print nothing', () => {
  for (const args of [
    ['remind', '--no-such-flag'],
    ['remind', '--dir'],
  ]) {
    const r = node(args);
    assert.equal(r.status, 0, args.join(' '));
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  }
});

// ---- the main checkout -----------------------------------------------------

/** A folder holding a copy of the script where the real one sits: it finds its checkout from there. */
function checkout(root = temp()) {
  const file = join(root, '.claude', 'scripts', 'follow-ups.mjs');
  mkdirSync(dirname(file), { recursive: true });
  copyFileSync(script, file);
  return { root, file };
}

/** A main checkout with one due check, and the admin folder of a linked worktree. */
function mainWithList() {
  const main = temp();
  mkdirSync(join(main, '.git', 'worktrees', 'side'), { recursive: true });
  put(
    main,
    'docs/tmp/follow-ups/2027-03-01-in-main.md',
    check({ window: 'any time' }),
  );
  return main;
}

const fromCheckout = (file, event = 'start') => remind(null, { event, file });

test('where .git is a folder, that checkout is the main one', () => {
  const main = mainWithList();
  const { file } = checkout(main);
  const out = fromCheckout(file);
  assert.match(out, /- 2027-03-01-in-main\.md/);
  assert.ok(out.includes(`Folder: ${join(main, 'docs', 'tmp', 'follow-ups')}`));
});

test("a worktree's .git file leads to the main checkout, by an absolute or a relative path", () => {
  const main = mainWithList();
  const absolute = checkout();
  const gitDir = join(main, '.git', 'worktrees', 'side').replaceAll('\\', '/');
  put(absolute.root, '.git', `gitdir: ${gitDir}\n`);
  assert.match(fromCheckout(absolute.file), /- 2027-03-01-in-main\.md/);

  const inside = checkout(join(main, '.worktrees', 'side'));
  put(inside.root, '.git', 'gitdir: ../../.git/worktrees/side\n');
  assert.match(fromCheckout(inside.file), /- 2027-03-01-in-main\.md/);
});

test('a .git that leads nowhere: one line saying the list could not be read', () => {
  const main = mainWithList();
  mkdirSync(join(main, '.git', 'modules', 'side'), { recursive: true });
  const url = (...parts) => join(main, ...parts).replaceAll('\\', '/');
  const cases = {
    'no gitdir: line': 'not a gitdir file\n',
    'an empty gitdir:': 'gitdir:\n',
    'a folder that is gone': `gitdir: ${url('.git', 'worktrees', 'gone')}\n`,
    'not a worktree folder': `gitdir: ${url('.git', 'modules', 'side')}\n`,
    'no .git at all': null,
  };
  for (const [why, text] of Object.entries(cases)) {
    const { root, file } = checkout();
    if (text !== null) put(root, '.git', text);
    for (const event of ['start', 'prompt', 'prompt']) {
      const out = fromCheckout(file, event);
      assert.match(out, UNREAD, why);
      assert.match(out, /main checkout was not found/, why);
    }
    const r = node(['claim', '2027-03-01-in-main.md'], file);
    refused(r, /main checkout was not found/);
  }
});

// ---- the moves --------------------------------------------------------------

test('claim moves a check into running/, creating it, and writes Claimed: under the title', () => {
  const dir = list({ '2027-03-01-a.md': check() });
  const r = move(dir, 'claim', '2027-03-01-a.md');
  done(r);
  assert.equal(r.stdout, `claim: ${join(dir, 'running', '2027-03-01-a.md')}\n`);
  assert.deepEqual(snapshot(dir), {
    'running/2027-03-01-a.md': check({ claimed: '2027-03-01 12:00 CT' }),
  });
});

test('claim keeps Windows line endings, and copes with no title line', () => {
  const dir = list({
    'crlf.md': check().replaceAll('\n', '\r\n'),
    'bare.md': 'Window: any time\n',
    'one-line.md': '# Only a title',
  });
  for (const name of ['crlf.md', 'bare.md', 'one-line.md'])
    done(move(dir, 'claim', name));
  assert.deepEqual(snapshot(dir), {
    'running/crlf.md': check({ claimed: '2027-03-01 12:00 CT' }).replaceAll(
      '\n',
      '\r\n',
    ),
    'running/bare.md': 'Claimed: 2027-03-01 12:00 CT\nWindow: any time\n',
    'running/one-line.md': '# Only a title\nClaimed: 2027-03-01 12:00 CT\n',
  });
});

test('without --now, claim stamps the Central time of the real clock', () => {
  const dir = list({ '2020-01-01-a.md': check() });
  done(node(['claim', '2020-01-01-a.md', '--dir', dir]));
  assert.match(
    snapshot(dir)['running/2020-01-01-a.md'],
    /\nClaimed: \d{4}-\d{2}-\d{2} \d{2}:\d{2} CT\n/,
  );
  assert.equal(remind(dir, { now: null }), '', 'just claimed, so not stuck');
});

test('a second claim of the same file exits 1 and changes nothing', () => {
  const dir = list({ '2027-03-01-a.md': check() });
  done(move(dir, 'claim', '2027-03-01-a.md'));
  const before = snapshot(dir);
  refused(move(dir, 'claim', '2027-03-01-a.md'), /there is no /);
  assert.deepEqual(snapshot(dir), before);
});

test('a move of a file that is not there creates no folder', () => {
  const dir = list();
  refused(move(dir, 'claim', 'nothing.md'), /there is no /);
  refused(move(dir, 'finish', 'nothing.md'), /there is no /);
  refused(move(dir, 'release', 'nothing.md', '2027-03-05'), /there is no /);
  assert.deepEqual(readdirSync(dir), []);
  const noList = join(temp(), 'no-list-folder');
  refused(move(noList, 'claim', 'nothing.md'), /there is no /);
  assert.equal(existsSync(noList), false);
});

test('finish moves a claimed check to done/, creating it, once it has a ## Result', () => {
  const dir = list({ 'running/2027-03-01-a.md': check() });
  for (const tail of ['', '\n## Results\n', '\nsee the ## Result below\n']) {
    writeFileSync(join(dir, 'running', '2027-03-01-a.md'), check({ tail }));
    const before = snapshot(dir);
    refused(move(dir, 'finish', '2027-03-01-a.md'), /## Result/);
    assert.deepEqual(snapshot(dir), before);
  }
  const text = check({ tail: '\n## Result\n\nAll 12 rows are there.\n' });
  writeFileSync(join(dir, 'running', '2027-03-01-a.md'), text);
  const r = move(dir, 'finish', '2027-03-01-a.md');
  done(r);
  assert.equal(r.stdout, `finish: ${join(dir, 'done', '2027-03-01-a.md')}\n`);
  assert.deepEqual(snapshot(dir), {
    'done/2027-03-01-a.md': text,
    'running/': '',
  });
});

test('release moves a claimed check back under the new date, with its Claimed: line removed', () => {
  const dir = list({ '2027-03-01-a.md': check() });
  done(move(dir, 'claim', '2027-03-01-a.md'));
  const r = move(dir, 'release', '2027-03-01-a.md', '2027-03-05');
  done(r);
  assert.equal(r.stdout, `release: ${join(dir, '2027-03-05-a.md')}\n`);
  assert.deepEqual(snapshot(dir), {
    '2027-03-05-a.md': check(),
    'running/': '',
  });
});

test('release gives a misnamed check a date, and takes CRLF lines out whole', () => {
  const dir = list({
    'running/no-date.md': check({ claimed: '2027-03-01 12:00 CT' }).replaceAll(
      '\n',
      '\r\n',
    ),
    'running/2027-02-30-bad-date.md': check(),
  });
  done(move(dir, 'release', 'no-date.md', '2027-03-05'));
  done(move(dir, 'release', '2027-02-30-bad-date.md', '2027-03-05'));
  assert.deepEqual(snapshot(dir), {
    '2027-03-05-no-date.md': check().replaceAll('\n', '\r\n'),
    '2027-03-05-bad-date.md': check(),
    'running/': '',
  });
});

test('release refuses a date that is not a real YYYY-MM-DD one', () => {
  const dir = list({ 'running/2027-03-01-a.md': check() });
  const before = snapshot(dir);
  for (const date of [
    '2027-02-30',
    '2027-13-01',
    '2027-3-5',
    'tomorrow',
    '2027-03-05-x',
    '../2027-03-05',
  ]) {
    refused(move(dir, 'release', '2027-03-01-a.md', date), /real date/);
  }
  assert.deepEqual(snapshot(dir), before);
});

test('a taken name is refused in all three moves, and both files survive', () => {
  const result = '\n## Result\n\nDone.\n';
  const cases = [
    [
      ['claim', '2027-03-01-a.md'],
      '2027-03-01-a.md',
      'running/2027-03-01-a.md',
    ],
    [
      ['finish', '2027-03-01-a.md'],
      'running/2027-03-01-a.md',
      'done/2027-03-01-a.md',
    ],
    [
      ['release', '2027-03-01-a.md', '2027-03-05'],
      'running/2027-03-01-a.md',
      '2027-03-05-a.md',
    ],
  ];
  for (const [args, source, target] of cases) {
    const dir = list({
      [source]: check({ tail: result }),
      [target]: 'the one already there',
    });
    const before = snapshot(dir);
    refused(move(dir, ...args), TAKEN);
    assert.deepEqual(snapshot(dir), before, args[0]);
  }
});

test('a released check can be claimed again, and is not stuck', () => {
  const dir = list({ '2027-02-01-a.md': check() });
  done(
    node([
      'claim',
      '2027-02-01-a.md',
      '--dir',
      dir,
      '--now',
      '2027-02-01T18:00:00Z',
    ]),
  );
  assert.match(remind(dir), /2027-02-01-a\.md \| claimed 2027-02-01 12:00 CT/);
  done(move(dir, 'release', '2027-02-01-a.md', '2027-03-01'));
  done(move(dir, 'claim', '2027-03-01-a.md'));
  assert.equal(remind(dir), '');
  assert.deepEqual(snapshot(dir), {
    'running/2027-03-01-a.md': check({ claimed: '2027-03-01 12:00 CT' }),
  });
});

test('a file name with a path in it is refused by all three moves', () => {
  const dir = list({
    'list/2027-03-01-a.md': check(),
    'list/running/2027-03-01-b.md': check({ tail: '\n## Result\n' }),
    '2027-03-01-outside.md': check(),
  });
  const inner = join(dir, 'list');
  const before = snapshot(dir);
  for (const name of [
    '../2027-03-01-outside.md',
    '..\\2027-03-01-outside.md',
    'running/2027-03-01-b.md',
    'running\\2027-03-01-b.md',
    'C:2027-03-01-a.md',
    join(inner, '2027-03-01-a.md'),
  ]) {
    for (const args of [
      ['claim', name],
      ['finish', name],
      ['release', name, '2027-03-05'],
    ])
      refused(move(inner, ...args), /the file name only, not a path/);
  }
  assert.deepEqual(snapshot(dir), before);
});

test('a Claimed: line that cannot be written: exit 1, and the file stays in running/', () => {
  const dir = list({ '2027-03-01-a.md': check() });
  chmodSync(join(dir, '2027-03-01-a.md'), 0o444); // renames, but cannot be written
  const target = join(dir, 'running', '2027-03-01-a.md');
  try {
    refused(
      move(dir, 'claim', '2027-03-01-a.md'),
      /in running\/, but the Claimed: line could not be written/,
    );
    assert.deepEqual(snapshot(dir), { 'running/2027-03-01-a.md': check() });
    assert.match(remind(dir), /2027-03-01-a\.md \| claim time unknown/);
  } finally {
    if (existsSync(target)) chmodSync(target, 0o666);
  }
});

/**
 * Holds a file open from PowerShell the way an editor can: others may read and write it, but
 * not move or delete it, which Node can't ask Windows for. Resolves once the file is held,
 * with the function that ends the holder.
 */
async function hold(path) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$file = [IO.File]::Open($env:HELD, 'Open', 'Read', 'ReadWrite')",
    "[Console]::Out.WriteLine('held')",
    '[Console]::In.ReadLine() | Out-Null', // until stdin closes
    '$file.Close()',
  ].join('; ');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    // The timeout is a last resort: closing stdin is what ends it.
    { env: { ...process.env, HELD: path }, timeout: 60_000 },
  );
  let why = '';
  child.stderr.setEncoding('utf8').on('data', (d) => (why += d));
  const ended = new Promise((done) => {
    child.on('close', () => done(false));
    child.on('error', () => done(false));
  });
  const held = new Promise((yes) => child.stdout.once('data', () => yes(true)));
  if (!(await Promise.race([held, ended])))
    throw new Error(`the holder ended before it held ${path}: ${why}`);
  return () => {
    child.stdin.end();
    return ended;
  };
}

test(
  'a check another program holds open is not claimed: a plain reason, and it stays put',
  { skip: process.platform !== 'win32' }, // only Windows refuses such a move
  async () => {
    const dir = list({ '2027-03-01-a.md': check() });
    const release = await hold(join(dir, '2027-03-01-a.md'));
    try {
      const r = move(dir, 'claim', '2027-03-01-a.md');
      // running/ is made before the move is tried, so it is there, empty.
      assert.deepEqual(snapshot(dir), {
        '2027-03-01-a.md': check(),
        'running/': '',
      });
      refused(r, /2027-03-01-a\.md could not be moved \(E[A-Z]+\)/);
    } finally {
      await release();
    }
  },
);

test('an unknown command or the wrong number of arguments exits 1 with the usage', () => {
  const dir = list({ '2027-03-01-a.md': check() });
  const before = snapshot(dir);
  for (const args of [
    [],
    ['unclaim', '2027-03-01-a.md'],
    ['constructor', '2027-03-01-a.md'],
    ['claim'],
    ['claim', '2027-03-01-a.md', 'another.md'],
    ['finish'],
    ['release', '2027-03-01-a.md'],
  ]) {
    refused(move(dir, ...args), /usage: follow-ups\.mjs /);
  }
  refused(move(dir, 'claim', '2027-03-01-a.md', '--force'), /--force/);
  assert.deepEqual(snapshot(dir), before);
});

// ---- two moves at once ------------------------------------------------------

const ROUNDS = 20;

/** The one line a move may give when another one got there first. */
const BEATEN =
  /^follow-ups: (another move is under way[^\n]*|there is no [^\n]*|[^\n]*\.md already exists)\n$/;

/**
 * Preloaded before the script: says so on fd 3, then waits for stdin to close. Starting two
 * Node processes takes long enough, and varies enough, that they would seldom meet.
 */
const GATE = `data:text/javascript,${encodeURIComponent(
  "import { readFileSync, writeSync } from 'node:fs'; writeSync(3, '.'); readFileSync(0);",
)}`;

/** Runs the script without waiting for it; it holds at the gate until `go` is called. */
function start(args) {
  const child = spawn(process.execPath, ['--import', GATE, script, ...args], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr'])
    child[stream].setEncoding('utf8').on('data', (d) => (out[stream] += d));
  return {
    atGate: new Promise((there) => child.stdio[3].once('data', there)),
    go: () => child.stdin.end(),
    result: new Promise((done) =>
      child.on('close', (status) => done({ status, ...out })),
    ),
  };
}

/**
 * Starts two moves together on a fresh list, ROUNDS times over. A round is good when one
 * move exits 0, the other is turned down in plain words and `holds` likes what is left.
 */
async function race(files, moves, holds) {
  const bad = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const dir = list(files);
    const runs = moves.map((args) =>
      start([...args, '--dir', dir, '--now', NOW]),
    );
    await Promise.all(runs.map((run) => run.atGate));
    for (const run of runs) run.go();
    const results = await Promise.all(runs.map((run) => run.result));
    const [won, lost] = results.sort((a, b) => a.status - b.status);
    const after = snapshot(dir);
    const good =
      won.status === 0 &&
      lost.status === 1 &&
      BEATEN.test(lost.stderr) &&
      holds(after);
    if (!good) bad.push({ round, results, after });
  }
  assert.equal(
    bad.length,
    0,
    `${bad.length} of ${ROUNDS} rounds went wrong, the first: ${JSON.stringify(bad[0])}`,
  );
}

/** True when the list holds one check and no second copy of it. */
const oneCheck = (after, name, text) => {
  const names = Object.keys(after).filter((n) => n.endsWith('.md'));
  return names.length === 1 && name.test(names[0]) && after[names[0]] === text;
};

test('two claims started together: one wins, with one Claimed: line', async () => {
  const claim = ['claim', '2027-03-01-a.md'];
  const claimed = {
    'running/2027-03-01-a.md': check({ claimed: '2027-03-01 12:00 CT' }),
  };
  await race({ '2027-03-01-a.md': check() }, [claim, claim], (after) =>
    isDeepStrictEqual(after, claimed),
  );
});

test('two releases to different dates started together: one check comes back', async () => {
  const release = (date) => ['release', '2027-03-01-a.md', date];
  await race(
    { 'running/2027-03-01-a.md': check({ claimed: '2027-03-01 09:00 CT' }) },
    [release('2027-03-05'), release('2027-03-06')],
    (after) => oneCheck(after, /^2027-03-0[56]-a\.md$/, check()),
  );
});

test('a finish and a release started together: done or back, never both', async () => {
  const text = check({ tail: '\n## Result\n' });
  await race(
    { 'running/2027-03-01-a.md': text },
    [
      ['finish', '2027-03-01-a.md'],
      ['release', '2027-03-01-a.md', '2027-03-05'],
    ],
    (after) => oneCheck(after, /^(done\/2027-03-01|2027-03-05)-a\.md$/, text),
  );
});

// ---- a move that stopped halfway ---------------------------------------------

test('the lock a stopped move leaves behind refuses every move until it is deleted', () => {
  const dir = list({
    '2027-03-01-a.md': check(),
    'running/2027-03-01-b.md': check({ tail: '\n## Result\n' }),
    '.moving': '',
  });
  const before = snapshot(dir);
  for (const args of [
    ['claim', '2027-03-01-a.md'],
    ['finish', '2027-03-01-b.md'],
    ['release', '2027-03-01-b.md', '2027-03-05'],
  ]) {
    // Two moves at one moment are normal, so the retry comes before the delete.
    refused(
      move(dir, ...args),
      /another move is under way.*\(EEXIST\): run the command again; if it still refuses.*delete .*\.moving/,
    );
  }
  assert.deepEqual(snapshot(dir), before);
});

// ---- how it is run ----------------------------------------------------------

test('it uses Node built-ins only and starts no other program', () => {
  const source = readFileSync(script, 'utf8');
  const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  assert.ok(
    imports.every((m) => m.startsWith('node:')),
    `${imports}`,
  );
  assert.doesNotMatch(source, /child_process|\bimport\(/);
});

test('settings.json runs remind at session start and on prompts', () => {
  const settings = JSON.parse(
    readFileSync(join(here, '..', '..', 'settings.json'), 'utf8'),
  );
  const command = (event) =>
    `node "$CLAUDE_PROJECT_DIR/.claude/scripts/follow-ups.mjs" remind --event ${event}`;
  const groups = (hookEvent) =>
    settings.hooks[hookEvent].filter((g) =>
      g.hooks.some((h) => h.command.includes('follow-ups.mjs')),
    );
  assert.deepEqual(groups('SessionStart'), [
    {
      matcher: 'startup|resume|clear|fork',
      hooks: [{ type: 'command', command: command('start'), timeout: 10 }],
    },
  ]);
  assert.deepEqual(groups('UserPromptSubmit'), [
    { hooks: [{ type: 'command', command: command('prompt'), timeout: 5 }] },
  ]);
});
