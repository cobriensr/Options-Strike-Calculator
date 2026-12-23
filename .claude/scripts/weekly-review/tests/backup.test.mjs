import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  NOT_REQUESTED,
  NOT_RUN,
  backupProblemOf,
  failureOf,
  fetchBackupStatus,
  inKeepClearWindow,
  readStatus,
  renderBackups,
  resultFromOutput,
  statusCommand,
} from '../lib/backup.mjs';
import { runReview } from '../lib/review.mjs';
import { EXIT_SIGNAL_FAILED, publish } from '../lib/output.mjs';
import { Transcript, call, USER_OK } from './helpers.mjs';

// The check runs the backup script's read-only `status` command. NO test here may start that script, reach the
// database or R2: every process below is a stub (a node script that prints canned text, or a Python stub in a
// temp folder), and the default command is only ever looked at, never run against the real script. The last
// test fails if a test spawns the CLI without saying so.

const here = dirname(fileURLToPath(import.meta.url));
const toolDir = join(here, '..');
const runMjs = join(toolDir, 'run.mjs');
const mainCheckout = resolve(toolDir, '..', '..', '..'); // the same step run.mjs takes: .claude/scripts/weekly-review -> checkout root
const NOW = Date.parse('2026-11-05T12:00:00Z'); // a Thursday, 12:00 UTC: before the 13:00 UTC keep-clear window opens
const PROJECT = 'F--dev-strike-calculator';

const scratch = mkdtempSync(join(tmpdir(), 'weekly-review-backup-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
const fresh = (label) => {
  const dir = join(scratch, `${label}-${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** What `status` prints, with any line replaced. `missing` and `stale` are the text after the colon. */
function statusText({
  counting = 'counting: every day (status)',
  db = 'database days: 100 (2026-01-05 to 2026-11-11)',
  exported = 'exported days: 100',
  missing = '0',
  stale = '0',
  hw = 'high-water id: 1000000',
  eol = '\n',
} = {}) {
  return (
    [counting, db, exported, `missing: ${missing}`, `stale: ${stale}`, hw]
      .filter((l) => l !== null)
      .join(eol) + eol
  );
}

/** A node script that behaves like `status` would: prints canned text, exits with a code, may hang, and may leave a mark that it ran. */
function stub({
  stdout = '',
  stdoutBytes = null,
  flood = false,
  stderr = '',
  exit = 0,
  hang = false,
  marker = null,
} = {}) {
  const file = join(fresh('stub'), 'stub.mjs');
  const lines = [
    "import { appendFileSync } from 'node:fs';",
    marker ? `appendFileSync(${JSON.stringify(marker)}, 'ran\\n');` : '',
    // stdoutBytes: raw bytes (a Buffer), for output that is not UTF-8. flood: more than the 1 MiB the check will hold.
    flood ? "process.stdout.write('x'.repeat(2 * 1024 * 1024));" : '',
    stdoutBytes
      ? `process.stdout.write(Buffer.from(${JSON.stringify(stdoutBytes.toString('hex'))}, 'hex'));`
      : `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.stderr.write(${JSON.stringify(stderr)});`,
    `process.exitCode = ${exit};`,
    hang ? 'setTimeout(() => {}, 60000);' : '',
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

const run = (spec, opts = {}) =>
  fetchBackupStatus({
    cwd: scratch,
    now: NOW,
    command: process.execPath,
    args: [stub(spec)],
    ...opts,
  });

// ---- reading what `status` prints -------------------------------------------------------------------------

test('a clean status is ok, and every figure is read from it', () => {
  const r = resultFromOutput(statusText(), 61.5);
  assert.equal(r.verdict, 'ok');
  assert.equal(r.reason, null);
  assert.equal(r.seconds, 61.5);
  assert.deepEqual(r.status, {
    counting: 'every day (status)',
    databaseDays: 100,
    firstDay: '2026-01-05',
    lastDay: '2026-11-11',
    exportedDays: 100,
    missing: { count: 0, dates: [], elided: false },
    stale: { count: 0, dates: [], elided: false },
    highWaterId: 1000000,
  });
  assert.equal(r.pendingDay, null);
});

test('a table with no days and no files is ok: nothing to back up', () => {
  const r = resultFromOutput(
    statusText({
      db: 'database days: 0',
      exported: 'exported days: 0',
      hw: 'high-water id: 0',
    }),
    1,
  );
  assert.equal(r.verdict, 'ok');
  assert.equal(r.status.databaseDays, 0);
  assert.equal(r.status.firstDay, null);
});

test('a table with no days while R2 holds files is a failure: an emptied table, or the wrong database, is not "nothing missing"', () => {
  const r = resultFromOutput(
    statusText({
      db: 'database days: 0',
      exported: 'exported days: 5',
      hw: 'high-water id: 0',
    }),
    1,
  );
  assert.equal(r.verdict, 'failed');
  assert.equal(r.reason, 'the table is empty but R2 holds 5 backup files');
  const one = resultFromOutput(
    statusText({
      db: 'database days: 0',
      exported: 'exported days: 1',
      hw: 'high-water id: 0',
    }),
    1,
  );
  assert.equal(one.reason, 'the table is empty but R2 holds 1 backup file');
  assert.ok(
    backupProblemOf(r).includes(
      'the table is empty but R2 holds 5 backup files',
    ),
  );
});

test('the only missing day being the newest database day is pending, and still ok', () => {
  const r = resultFromOutput(
    statusText({ exported: 'exported days: 99', missing: '1 (2026-11-11)' }),
    60,
  );
  assert.equal(r.verdict, 'pending');
  assert.equal(r.pendingDay, '2026-11-11');
  assert.equal(r.reason, null);
  assert.deepEqual(r.status.missing, {
    count: 1,
    dates: ['2026-11-11'],
    elided: false,
  });
  assert.equal(backupProblemOf(r), null, 'pending is not a problem');
});

test('one missing day that is not the newest is a failure, and names the date', () => {
  const r = resultFromOutput(
    statusText({ exported: 'exported days: 99', missing: '1 (2026-11-05)' }),
    60,
  );
  assert.equal(r.verdict, 'failed');
  assert.match(
    r.reason,
    /1 database day has no backup file in R2 \(2026-11-05\)/,
  );
  assert.equal(r.pendingDay, null);
});

test('the newest day plus an older one missing is a failure that names both: the grace is for one day only', () => {
  const r = resultFromOutput(
    statusText({
      exported: 'exported days: 98',
      missing: '2 (2026-11-10, 2026-11-11)',
    }),
    60,
  );
  assert.equal(r.verdict, 'failed');
  assert.match(
    r.reason,
    /2 database days have no backup file in R2 \(2026-11-10, 2026-11-11\)/,
  );
  assert.equal(r.pendingDay, null);
});

test('a missing day before the newest, found when the newest is also missing, is not pending either', () => {
  const r = resultFromOutput(
    statusText({
      exported: 'exported days: 98',
      missing: '2 (2026-11-03, 2026-11-11)',
    }),
    60,
  );
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /2026-11-03, 2026-11-11/);
});

test('a stale day is a failure, even when nothing is missing, and names the date', () => {
  const r = resultFromOutput(statusText({ stale: '1 (2026-11-03)' }), 60);
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /1 backup file is stale \(2026-11-03\)/);
  assert.deepEqual(r.status.stale, {
    count: 1,
    dates: ['2026-11-03'],
    elided: false,
  });
});

test('a stale day is a failure even beside a pending one, and both are reported', () => {
  const r = resultFromOutput(
    statusText({
      exported: 'exported days: 99',
      missing: '1 (2026-11-11)',
      stale: '2 (2026-11-02, 2026-11-03)',
    }),
    60,
  );
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /2 backup files are stale \(2026-11-02, 2026-11-03\)/);
  assert.doesNotMatch(
    r.reason,
    /no backup file/,
    'the pending day is not what failed',
  );
  assert.equal(r.pendingDay, '2026-11-11', 'it is still said to be pending');
});

test('a missing and a stale problem together are both in the reason', () => {
  const r = resultFromOutput(
    statusText({
      exported: 'exported days: 99',
      missing: '1 (2026-11-05)',
      stale: '1 (2026-11-03)',
    }),
    60,
  );
  assert.equal(r.verdict, 'failed');
  assert.match(
    r.reason,
    /1 database day has no backup file in R2 \(2026-11-05\); 1 backup file is stale \(2026-11-03\)/,
  );
});

test('a long list: the script prints only the first and last three dates around an ellipsis, so the count is read and the reason says what is shown', () => {
  const list =
    '12 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12, 2026-08-13, 2026-08-14)';
  const r = resultFromOutput(
    statusText({ exported: 'exported days: 88', missing: list }),
    60,
  );
  assert.equal(r.verdict, 'failed');
  assert.equal(r.status.missing.count, 12);
  assert.equal(r.status.missing.elided, true);
  assert.deepEqual(r.status.missing.dates, [
    '2026-08-03',
    '2026-08-04',
    '2026-08-05',
    '2026-08-12',
    '2026-08-13',
    '2026-08-14',
  ]);
  assert.match(
    r.reason,
    /12 database days have no backup file in R2 \(first and last three shown: 2026-08-03, 2026-08-04, 2026-08-05 \.\.\. 2026-08-12, 2026-08-13, 2026-08-14\)/,
  );
});

test('the ellipsis is U+2026 and nothing else: the script is started with -X utf8, so any other mark means the encoding was lost and the check fails loudly', () => {
  const list = (mark) =>
    `12 (2026-08-03, 2026-08-04, 2026-08-05 ${mark} 2026-08-12, 2026-08-13, 2026-08-14)`;
  const ok = resultFromOutput(
    statusText({ stale: list('…'), exported: 'exported days: 100' }),
    60,
  );
  assert.equal(
    ok.verdict,
    'failed',
    'stale days fail the check, but the list itself was read',
  );
  assert.equal(ok.status.stale.elided, true);
  assert.equal(ok.status.stale.dates.length, 6);
  // U+FFFD is what a Windows code-page byte becomes when read as UTF-8; U+0085 is the same byte read as Latin-1.
  for (const mark of ['�', '\u0085', '...']) {
    const r = resultFromOutput(
      statusText({ stale: list(mark), exported: 'exported days: 100' }),
      60,
    );
    assert.equal(r.verdict, 'failed', JSON.stringify(mark));
    assert.equal(
      r.status,
      null,
      `${JSON.stringify(mark)}: nothing is taken from output in the wrong encoding`,
    );
    assert.match(
      r.reason,
      /^status printed output this check cannot read: .*not a date/,
      JSON.stringify(mark),
    );
  }
});

test('a child that writes the ellipsis as the Windows code-page byte (0x85) is refused, not guessed at', () => {
  const list =
    '12 (2026-08-03, 2026-08-04, 2026-08-05 \u0085 2026-08-12, 2026-08-13, 2026-08-14)';
  const bytes = Buffer.from(
    statusText({ exported: 'exported days: 88', missing: list }),
    'latin1',
  );
  assert.ok(
    bytes.includes(0x85) && !bytes.includes(Buffer.from('…')),
    'the fixture holds the code-page byte, not UTF-8',
  );
  const r = run({ stdoutBytes: bytes });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /^status printed output this check cannot read: /);
  assert.equal(r.status, null);
});

test('a child that writes the ellipsis as UTF-8 (U+2026) is read', () => {
  const list =
    '12 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12, 2026-08-13, 2026-08-14)';
  const r = run({
    stdoutBytes: Buffer.from(
      statusText({ exported: 'exported days: 88', missing: list }),
      'utf8',
    ),
  });
  assert.equal(r.status.missing.count, 12);
  assert.equal(r.status.missing.elided, true);
});

test('Windows line endings, an unknown extra line and a delta counting line are all read', () => {
  const crlf = resultFromOutput(statusText({ eol: '\r\n' }), 1);
  assert.equal(crlf.verdict, 'ok');
  const delta = resultFromOutput(
    `warming up\n${statusText({ counting: 'counting: delta' })}`,
    1,
  );
  assert.equal(delta.verdict, 'ok');
  assert.equal(
    delta.status.counting,
    'delta',
    'the counting line is kept so the report can show how the days were counted',
  );
  const none = resultFromOutput(statusText({ counting: null }), 1);
  assert.equal(none.verdict, 'ok');
  assert.equal(none.status.counting, null);
});

const unreadable = [
  ['empty output', ''],
  [
    'text that is not the status at all',
    'Traceback (most recent call last):\n  File "x.py", line 1\n',
  ],
  ['a missing line', statusText({ hw: null })],
  ['a missing database line', statusText({ db: null })],
  ['a repeated line', `${statusText()}missing: 0\n`],
  ['a count that is not a number', statusText({ missing: 'many' })],
  [
    'a count with a list that does not add up',
    statusText({ missing: '2 (2026-11-05)' }),
  ],
  [
    'a list with no count in front of it',
    statusText({ missing: '(2026-11-05)' }),
  ],
  ['a zero count with a list', statusText({ missing: '0 (2026-11-05)' })],
  [
    'a list shape the script does not print (a range)',
    statusText({ missing: '3 (2026-11-03 to 2026-11-05)' }),
  ],
  [
    'a list with a word in it',
    statusText({ missing: '1 (2026-11-05, probably)' }),
  ],
  [
    'an ellipsis at the start of a list',
    statusText({
      missing:
        '12 (… 2026-08-03, 2026-08-04, 2026-08-05, 2026-08-12, 2026-08-13, 2026-08-14)',
    }),
  ],
  [
    'an ellipsis at the end of a list',
    statusText({
      missing:
        '12 (2026-08-03, 2026-08-04, 2026-08-05, 2026-08-12, 2026-08-13, 2026-08-14 …)',
    }),
  ],
  [
    'an ellipsis with two dates before it and four after',
    statusText({
      missing:
        '12 (2026-08-03, 2026-08-04 … 2026-08-05, 2026-08-12, 2026-08-13, 2026-08-14)',
    }),
  ],
  [
    'an ellipsis with four dates before it and two after',
    statusText({
      missing:
        '12 (2026-08-03, 2026-08-04, 2026-08-05, 2026-08-06 … 2026-08-13, 2026-08-14)',
    }),
  ],
  [
    'two ellipses',
    statusText({
      missing:
        '12 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12 … 2026-08-13, 2026-08-14)',
    }),
  ],
  [
    'an ellipsis and no dates after it',
    statusText({ missing: '12 (2026-08-03, 2026-08-04, 2026-08-05 …)' }),
  ],
  ['a lone ellipsis', statusText({ missing: '12 (…)' })],
  // format_dates lists up to 6 dates in full and elides only past 6, so a plain list of 7 or more is a shape it never prints
  [
    'a plain list of 7 dates, one past what the script lists in full',
    statusText({
      exported: 'exported days: 93',
      missing:
        '7 (2026-08-03, 2026-08-04, 2026-08-05, 2026-08-06, 2026-08-07, 2026-08-08, 2026-08-09)',
    }),
  ],
  [
    'a plain list of 12 dates',
    statusText({
      exported: 'exported days: 88',
      missing:
        '12 (2026-08-03, 2026-08-04, 2026-08-05, 2026-08-06, 2026-08-07, 2026-08-10, 2026-08-11, 2026-08-12, 2026-08-13, 2026-08-14, 2026-08-17, 2026-08-18)',
    }),
  ],
  // and the reverse: the elided shape is only for more than 6, so a count of 6 or fewer around an ellipsis is not one it prints
  [
    'an elided list with a count of 6, the most the script lists in full',
    statusText({
      exported: 'exported days: 94',
      missing:
        '6 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12, 2026-08-13, 2026-08-14)',
    }),
  ],
  [
    'an elided list with a count of 3',
    statusText({
      exported: 'exported days: 97',
      stale:
        '3 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12, 2026-08-13, 2026-08-14)',
    }),
  ],
  [
    'a date that is not a calendar day',
    statusText({ missing: '1 (2026-13-45)' }),
  ],
  [
    'a missing day outside the days in the database',
    statusText({ missing: '1 (2025-12-31)', exported: 'exported days: 99' }),
  ],
  [
    'more missing days than database days',
    statusText({
      db: 'database days: 1 (2026-11-11 to 2026-11-11)',
      exported: 'exported days: 0',
      missing: '2 (2026-11-10, 2026-11-11)',
    }),
  ],
  [
    'days in the database but no span',
    statusText({ db: 'database days: 100' }),
  ],
  [
    'a span that runs backwards',
    statusText({ db: 'database days: 100 (2026-11-11 to 2026-01-05)' }),
  ],
  [
    'a high-water id that is not a number',
    statusText({ hw: 'high-water id: abc' }),
  ],
  [
    'a database count that is not a number',
    statusText({ db: 'database days: lots (2026-01-05 to 2026-11-11)' }),
  ],
];

for (const [label, text] of unreadable) {
  test(`output the check cannot read is a failure with the reason, never a guess: ${label}`, () => {
    const r = resultFromOutput(text, 3);
    assert.equal(r.verdict, 'failed');
    assert.match(r.reason, /^status printed output this check cannot read: /);
    assert.equal(r.status, null);
    assert.ok(
      backupProblemOf(r)?.includes('cannot read'),
      'and the run is told',
    );
  });
}

test('the boundary at six: 6 dates are read in full, 7 only around an ellipsis, and the two shapes are not interchangeable', () => {
  const six =
    '6 (2026-08-03, 2026-08-04, 2026-08-05, 2026-08-06, 2026-08-07, 2026-08-10)';
  const plain = readStatus(
    statusText({ exported: 'exported days: 94', missing: six }),
  ).missing;
  assert.deepEqual(plain, {
    count: 6,
    dates: [
      '2026-08-03',
      '2026-08-04',
      '2026-08-05',
      '2026-08-06',
      '2026-08-07',
      '2026-08-10',
    ],
    elided: false,
  });
  const seven =
    '7 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-07, 2026-08-10, 2026-08-11)';
  const elided = readStatus(
    statusText({ exported: 'exported days: 93', missing: seven }),
  ).missing;
  assert.deepEqual(elided, {
    count: 7,
    dates: [
      '2026-08-03',
      '2026-08-04',
      '2026-08-05',
      '2026-08-07',
      '2026-08-10',
      '2026-08-11',
    ],
    elided: true,
  });
  // The messages tell the two wrong shapes apart.
  const seven7 =
    '7 (2026-08-03, 2026-08-04, 2026-08-05, 2026-08-06, 2026-08-07, 2026-08-08, 2026-08-09)';
  assert.throws(
    () => readStatus(statusText({ missing: seven7 })),
    /missing line counts 7 and lists every date, but the script lists in full only up to 6/,
  );
  const six6 =
    '6 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12, 2026-08-13, 2026-08-14)';
  assert.throws(
    () => readStatus(statusText({ missing: six6 })),
    /missing line counts 6 and lists 6 dates around an ellipsis, but the script elides only past 6/,
  );
});

test('readStatus throws on what it cannot read, and the message says which line', () => {
  assert.throws(
    () => readStatus(statusText({ missing: 'many' })),
    /missing: many/,
  );
  assert.throws(() => readStatus('hello'), /no database days line/);
});

// ---- running it -------------------------------------------------------------------------------------------

test('a stub that prints a clean status and exits 0 is ok', () => {
  const r = run({ stdout: statusText() });
  assert.equal(r.verdict, 'ok');
  assert.equal(r.status.databaseDays, 100);
  assert.ok(Number.isFinite(r.seconds));
});

test('a non-zero exit is a failure, even when it printed a clean status, and the first stderr line says why', () => {
  const r = run({
    stdout: statusText(),
    stderr: 'FAILED status: OperationalError\nsecond line\n',
    exit: 1,
  });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /^status exited 1: FAILED status: OperationalError$/);
  assert.equal(
    r.status,
    null,
    'nothing is taken from the output of a run that failed',
  );
  assert.ok(
    backupProblemOf(r).startsWith('The backup check failed: status exited 1'),
  );
});

test("exit 2 (bad config) is a failure that carries the script's own line about it", () => {
  const r = run({
    stderr:
      'missing environment variable(s): DATABASE_URL, R2_BUCKET_FULLTAPE\n',
    exit: 2,
  });
  assert.equal(r.verdict, 'failed');
  assert.match(
    r.reason,
    /^status exited 2: missing environment variable\(s\): DATABASE_URL, R2_BUCKET_FULLTAPE$/,
  );
});

test('a non-zero exit with nothing on stderr still says the code', () => {
  const r = run({ exit: 7 });
  assert.equal(r.reason, 'status exited 7');
});

test('a run that does not finish in the time allowed is a failure, stopped, and the check returns', () => {
  const t0 = Date.now();
  const r = run({ stdout: statusText(), hang: true }, { timeoutMs: 500 });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /^status took longer than 0\.5s and was stopped$/);
  assert.equal(r.status, null);
  assert.ok(
    Date.now() - t0 < 20_000,
    'it did not wait for the hanging process',
  );
});

test('a program that cannot be found is a failure that names it', () => {
  const missing = join(scratch, 'no-such-python.exe');
  const r = fetchBackupStatus({
    cwd: scratch,
    now: NOW,
    command: missing,
    args: [],
  });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /was not found/);
  assert.ok(r.reason.includes('no-such-python'));
});

test('a folder that does not exist is a failure, not a throw', () => {
  const r = fetchBackupStatus({
    cwd: join(scratch, 'no-such-folder'),
    now: NOW,
    command: process.execPath,
    args: [stub({ stdout: statusText() })],
  });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /was not found/);
});

test('exit 0 with output it cannot read is a failure', () => {
  const r = run({ stdout: 'all good\n' });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /cannot read/);
});

test('the check never throws, whatever it is handed', () => {
  for (const opts of [
    { command: 42 },
    { command: process.execPath, args: 'not a list' },
    { command: process.execPath, args: [stub({})], timeoutMs: 'soon' },
  ]) {
    let r;
    assert.doesNotThrow(() => {
      r = fetchBackupStatus({ cwd: scratch, now: NOW, ...opts });
    }, JSON.stringify(opts));
    assert.equal(r.verdict, 'failed');
    assert.equal(typeof r.reason, 'string');
    assert.doesNotMatch(r.reason, /no clock/, 'it got as far as trying to run');
  }
});

test('what the script printed to stderr is masked before it is kept', () => {
  const r = run({
    stderr: 'FAILED token=FAKEBACKUPSECRET123456 broke\n',
    exit: 1,
  });
  assert.ok(!JSON.stringify(r).includes('FAKEBACKUPSECRET123456'));
  assert.match(r.reason, /token=<redacted>/);
  assert.ok(!backupProblemOf(r).includes('FAKEBACKUPSECRET123456'));
});

test('a long stderr line is cut', () => {
  const r = run({ stderr: `${'word '.repeat(200)}\n`, exit: 1 });
  assert.ok(r.reason.length < 220, `got ${r.reason.length}`);
});

const HOST = 'ep-example-123.region.aws.neon.tech';

test('a Python traceback: the useful line is the last one, and a missing module is kept whole', () => {
  const stderr = [
    'Traceback (most recent call last):',
    '  File "scripts/strike_exposures_backup.py", line 96, in <module>',
    '    from _cli_paths import format_dates, load_env_file',
    "ModuleNotFoundError: No module named '_cli_paths'",
    '',
  ].join('\n');
  const r = run({ stderr, exit: 1 });
  assert.equal(
    r.reason,
    "status exited 1: ModuleNotFoundError: No module named '_cli_paths'",
  );
  const imp = run({
    stderr:
      "Traceback (most recent call last):\n  File \"x.py\", line 1, in <module>\nImportError: cannot import name 'x' from 'y'\n",
    exit: 1,
  });
  assert.equal(
    imp.reason,
    "status exited 1: ImportError: cannot import name 'x' from 'y'",
  );
});

test('a Python traceback from the database driver keeps only the exception class: the message can carry the host', () => {
  const stderr = [
    'Traceback (most recent call last):',
    '  File "scripts/strike_exposures_backup.py", line 1372, in main',
    '    conn = connect_with_retry(',
    `psycopg2.OperationalError: connection to server at "${HOST}" (10.0.0.1), port 5432 failed: timeout expired`,
    '',
  ].join('\n');
  const r = run({ stderr, exit: 1 });
  assert.equal(r.reason, 'status exited 1: psycopg2.OperationalError');
  assert.ok(
    !JSON.stringify(r).includes(HOST) &&
      !JSON.stringify(r).includes('10.0.0.1'),
  );
  assert.ok(!backupProblemOf(r).includes(HOST));
});

test('a traceback whose message runs over several lines never shows the continuation: it may hold the host', () => {
  const stderr = [
    'Traceback (most recent call last):',
    '  File "x.py", line 1, in <module>',
    `psycopg2.OperationalError: connection to server at "${HOST}" failed`,
    `\tIs the server running on that host and accepting TCP/IP connections to ${HOST}?`,
    '',
  ].join('\n');
  const r = run({ stderr, exit: 1 });
  assert.equal(
    r.reason,
    'status exited 1: a Python traceback ending in a line this check does not recognise',
  );
  assert.ok(!JSON.stringify(r).includes(HOST));
});

test('a last line shaped like a host or a bare word is not taken for an exception class', () => {
  const tail = (line) =>
    [
      'Traceback (most recent call last):',
      '  File "x.py", line 1, in <module>',
      line,
      '',
    ].join('\n');
  const phrase =
    'status exited 1: a Python traceback ending in a line this check does not recognise';
  for (const line of [
    'db.example.com:5432',
    'localhost',
    'host.internal',
    `${HOST}:5432`,
    'ep-example-123',
    '10.0.0.1:5432',
  ]) {
    const r = run({ stderr: tail(line), exit: 1 });
    assert.equal(r.reason, phrase, line);
    assert.ok(
      !JSON.stringify(r).includes('example.com') &&
        !JSON.stringify(r).includes(HOST),
      line,
    );
  }
  // and the exception-shaped ones still come through as the class alone
  for (const [line, cls] of [
    [
      'psycopg2.OperationalError: connection to server failed',
      'psycopg2.OperationalError',
    ],
    ['KeyError', 'KeyError'],
    ['SystemExit: 1', 'SystemExit'],
    [
      'botocore.exceptions.EndpointConnectionError: Could not connect',
      'botocore.exceptions.EndpointConnectionError',
    ],
  ]) {
    assert.equal(
      run({ stderr: tail(line), exit: 1 }).reason,
      `status exited 1: ${cls}`,
      line,
    );
  }
});

test('stderr that is not a traceback keeps its first line when it has no FAILED line', () => {
  const r = run({
    stderr: 'missing environment variable(s): DATABASE_URL\nsecond line\n',
    exit: 2,
  });
  assert.equal(
    r.reason,
    'status exited 2: missing environment variable(s): DATABASE_URL',
  );
});

test('the retry lines before the final FAILED line are not the reason: the run gave up, it is not still retrying', () => {
  // The text _pipeline_retry.py prints (error_detail=False, as the backup script asks), then _log_failure's line.
  const stderr = [
    '[retry] psycopg2.connect attempt 1/6 failed (OperationalError); retrying in 1s',
    '[retry] psycopg2.connect attempt 2/6 failed (OperationalError); retrying in 2s',
    'FAILED database connection: OperationalError',
    '',
  ].join('\n');
  const r = run({ stderr, exit: 1 });
  assert.equal(
    r.reason,
    'status exited 1: FAILED database connection: OperationalError',
  );
  assert.ok(!r.reason.includes('retry'));
  assert.ok(
    backupProblemOf(r).includes(
      'FAILED database connection: OperationalError. Do not read',
    ),
  );
});

test('with several FAILED lines the last is the reason, and a retry line that carries a host is never shown', () => {
  const stderr = [
    `[retry] psycopg2.connect attempt 1/6 failed (OperationalError: connection to server at "${HOST}" failed); retrying in 1s`,
    'FAILED 2026-11-10: OperationalError',
    'FAILED state: BackupError (state not written)',
    '',
  ].join('\n');
  const r = run({ stderr, exit: 1 });
  assert.equal(
    r.reason,
    'status exited 1: FAILED state: BackupError (state not written)',
  );
  assert.ok(!JSON.stringify(r).includes(HOST));
});

test('a reason never ends in a stray full stop, and the sentences built from it carry exactly one', () => {
  const r = run({
    stderr: 'missing environment variable(s): DATABASE_URL.\n',
    exit: 2,
  });
  assert.equal(
    r.reason,
    'status exited 2: missing environment variable(s): DATABASE_URL',
  );
  assert.ok(
    backupProblemOf(r).includes(
      'DATABASE_URL. Do not read this as a quiet week.',
    ),
  );
  assert.ok(!backupProblemOf(r).includes('..'));
  const dotted = { ...r, reason: 'status exited 2: ends with a dot.' };
  assert.ok(
    backupProblemOf(dotted).includes('ends with a dot. Do not read') &&
      !backupProblemOf(dotted).includes('..'),
  );
  assert.ok(!renderBackups(dotted).includes('..'));
});

// ---- what a finished process means -----------------------------------------------------------------------

test('a process that ends on a signal is a failure that names the signal (a Windows child cannot produce one, so the mapping is tested on its own)', () => {
  const opts = { label: 'ml/.venv/bin/python', timeoutMs: 180_000 };
  assert.equal(
    failureOf(
      { status: null, signal: 'SIGKILL', stdout: '', stderr: '' },
      opts,
    ),
    'status was stopped by SIGKILL',
  );
  assert.equal(
    failureOf({ status: null, signal: null, stdout: '', stderr: '' }, opts),
    'status was stopped by a signal',
  );
  // and the rest of the mapping, in one place
  assert.equal(
    failureOf(
      { error: { code: 'ETIMEDOUT' }, status: null, signal: 'SIGTERM' },
      opts,
    ),
    'status took longer than 180s and was stopped',
  );
  assert.match(
    failureOf({ error: { code: 'ENOENT' } }, opts),
    /^ml\/\.venv\/bin\/python was not found/,
  );
  assert.equal(
    failureOf({ error: { code: 'EACCES' } }, opts),
    'status could not be run (EACCES)',
  );
  assert.equal(
    failureOf(
      { error: { code: 'ENOBUFS' }, status: null, signal: 'SIGTERM' },
      opts,
    ),
    'status printed more than 1 MiB and was stopped',
    'the process did run; it printed too much',
  );
  assert.equal(
    failureOf({ status: 3, stderr: 'FAILED x: Y\n' }, opts),
    'status exited 3: FAILED x: Y',
  );
  assert.equal(
    failureOf({ status: 0, stdout: statusText(), stderr: '' }, opts),
    null,
    'an exit 0 is not a failure',
  );
});

test('a process that prints more than the check will hold is a failure, stopped, with the reason', () => {
  const r = run({ flood: true });
  assert.equal(r.verdict, 'failed');
  assert.equal(r.reason, 'status printed more than 1 MiB and was stopped');
  assert.equal(r.status, null);
});

test('without a clock the check does not run: it cannot know whether production reads are allowed', () => {
  const mark = join(fresh('mark'), 'ran.txt');
  const r = fetchBackupStatus({
    cwd: scratch,
    command: process.execPath,
    args: [stub({ stdout: statusText(), marker: mark })],
  });
  assert.equal(r.verdict, 'failed');
  assert.match(r.reason, /given no clock/);
  assert.equal(existsSync(mark), false);
});

// ---- the keep-clear window --------------------------------------------------------------------------------

const at = (iso) => Date.parse(iso);

test('weekdays 13:00 to 23:00 UTC are kept clear of production reads: the boundaries, a weekend, and the days either side', () => {
  const cases = [
    ['Thursday 12:59:59 UTC, the minute before', '2026-11-05T12:59:59Z', false],
    ['Thursday 13:00 UTC, the start', '2026-11-05T13:00:00Z', true],
    ['Thursday 15:00 UTC, the middle', '2026-11-05T15:00:00Z', true],
    ['Thursday 22:20 UTC, inside the rollup', '2026-11-05T22:20:00Z', true],
    ['Thursday 22:59:59 UTC, the last second', '2026-11-05T22:59:59Z', true],
    ['Thursday 23:00 UTC, the end', '2026-11-05T23:00:00Z', false],
    ['Friday 13:00 UTC', '2026-11-13T13:00:00Z', true],
    ['Friday 23:30 UTC', '2026-11-13T23:30:00Z', false],
    ['Saturday 15:00 UTC', '2026-11-07T15:00:00Z', false],
    ['Sunday 15:00 UTC', '2026-11-08T15:00:00Z', false],
    ['Monday 15:00 UTC', '2026-11-09T15:00:00Z', true],
    ['Monday 03:00 UTC', '2026-11-09T03:00:00Z', false],
    ['Saturday 03:00 UTC', '2026-11-07T03:00:00Z', false],
    ['Friday 22:59 UTC, the last weekday minute', '2026-11-13T22:59:00Z', true],
    [
      'Sunday 13:00 UTC, the window hour on a Sunday',
      '2026-11-08T13:00:00Z',
      false,
    ],
    [
      'Saturday 22:59 UTC, the window hour on a Saturday',
      '2026-11-07T22:59:00Z',
      false,
    ],
  ];
  for (const [label, iso, inside] of cases)
    assert.equal(inKeepClearWindow(at(iso)), inside, label);
});

test('inside the window the check does not start the process, and says it was not run; outside it, it does', () => {
  for (const [iso, started] of [
    ['2026-11-05T12:59:00Z', true],
    ['2026-11-05T13:00:00Z', false],
    ['2026-11-05T22:59:00Z', false],
    ['2026-11-05T23:00:00Z', true],
    ['2026-11-07T15:00:00Z', true],
    ['2026-11-09T15:00:00Z', false],
  ]) {
    const mark = join(fresh('mark'), 'ran.txt');
    const r = run({ stdout: statusText(), marker: mark }, { now: at(iso) });
    assert.equal(
      existsSync(mark),
      started,
      `${iso}: ${started ? 'started' : 'never started'}`,
    );
    if (started) assert.equal(r.verdict, 'ok', iso);
    else assert.deepEqual(r, NOT_RUN, iso);
  }
});

test('not run is neither ok nor failed: no problem sentence, and its own label', () => {
  assert.equal(NOT_RUN.verdict, 'not-run');
  assert.equal(NOT_RUN.checked, false);
  assert.equal(backupProblemOf(NOT_RUN), null);
  assert.ok(
    Object.isFrozen(NOT_RUN) && Object.isFrozen(NOT_REQUESTED),
    'a shared result cannot be edited by a caller',
  );
  assert.ok(
    renderBackups(NOT_RUN).startsWith(
      'Backup check not run: weekdays 13:00–23:00 UTC are kept clear of production reads. Re-run the review after 23:00 UTC or on a weekend.',
    ),
  );
  assert.match(
    renderBackups(NOT_RUN),
    /Nothing was checked, so this says nothing about whether `strike_exposures` is backed up\.\n$/,
  );
});

// ---- the command it would run in real life, looked at and never started ------------------------------------

test('the default command is the read-only status of the backup script: the venv python, UTF-8 output, no isolated mode', () => {
  const { command, args } = statusCommand();
  assert.equal(
    command,
    process.platform === 'win32'
      ? 'ml/.venv/Scripts/python.exe'
      : 'ml/.venv/bin/python',
  );
  // -E and -s keep the environment and user site out; -X utf8 makes the ellipsis U+2026 on a Windows pipe. Not -I: it
  // implies -P, which drops the script's folder from sys.path, so `from _cli_paths import ...` fails.
  assert.deepEqual(args, [
    '-E',
    '-s',
    '-X',
    'utf8',
    'scripts/strike_exposures_backup.py',
    'status',
  ]);
  assert.ok(!args.includes('-I') && !args.includes('-P'));
  assert.equal(
    args.at(-1),
    'status',
    'the only command of the script it ever runs',
  );
});

// The stub script of a temp repo: it imports _cli_paths the way the real script does, takes the same `status`
// argument, and prints what the real one prints, with its missing list built by the real format_dates.
const STUB_SCRIPT = [
  'import sys',
  'from _cli_paths import format_dates',
  "if sys.argv[1:] != ['status']:",
  '    sys.exit(2)',
  "days = [f'2026-08-{d:02d}' for d in range(3, 10)]",
  "print('counting: every day (status)')",
  "print('database days: 100 (2026-01-05 to 2026-11-11)')",
  "print('exported days: 93')",
  "print(f'missing: {len(days)} ({format_dates(days)})')",
  "print('stale: 0')",
  "print('high-water id: 1000000')",
  '',
].join('\n');

test('the real venv interpreter, given the default arguments, imports _cli_paths and writes U+2026 (a stub script in a temp repo; the real script is never started)', () => {
  const { command, args } = statusCommand();
  const python = resolve(mainCheckout, command);
  // No skip: a missing interpreter is a failure, because a skipped version of this test is how the -I flag got through.
  assert.ok(
    existsSync(python),
    `the venv interpreter ${command} must exist in ${mainCheckout}`,
  );
  const realHelper = join(mainCheckout, 'scripts', '_cli_paths.py');
  assert.ok(
    existsSync(realHelper),
    'scripts/_cli_paths.py (a pure helper) must exist to copy',
  );
  const repo = fresh('repo');
  mkdirSync(join(repo, 'scripts'));
  copyFileSync(realHelper, join(repo, 'scripts', '_cli_paths.py')); // byte for byte; no junction, no link to the real tree
  writeFileSync(
    join(repo, 'scripts', 'strike_exposures_backup.py'),
    STUB_SCRIPT,
  );
  assert.ok(
    args.includes('scripts/strike_exposures_backup.py'),
    'the script is named relative to the folder it runs in, which is the temp repo',
  );
  const r = fetchBackupStatus({ cwd: repo, now: NOW, command: python, args });
  assert.ok(
    r.status,
    `the stub exited 0 and its output was read (got: ${r.reason})`,
  );
  assert.equal(r.verdict, 'failed', '7 older days are missing');
  assert.equal(r.status.missing.count, 7);
  assert.equal(r.status.missing.elided, true, 'the ellipsis arrived as U+2026');
  assert.deepEqual(r.status.missing.dates, [
    '2026-08-03',
    '2026-08-04',
    '2026-08-05',
    '2026-08-07',
    '2026-08-08',
    '2026-08-09',
  ]);
});

test('the check source never reads an env file or an environment value, and never names a command that writes', () => {
  const src = readFileSync(join(toolDir, 'lib', 'backup.mjs'), 'utf8')
    .split('\n')
    .filter(
      (line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'),
    )
    .join('\n');
  assert.doesNotMatch(
    src,
    /\.env|process\.env|readFile|readdir|createReadStream/,
    'the script loads its own .env.local; this tool does not',
  );
  assert.doesNotMatch(
    src,
    /'export'|'restore'|'verify'|--apply/,
    'only status',
  );
});

// ---- the report, the exit code, the files ------------------------------------------------------------------

function withProject(fn) {
  const root = fresh('root');
  const out = fresh('out');
  const tx = new Transcript('main-1');
  call(tx, { id: 'a', startMin: 0, endMin: 30, pd: USER_OK });
  mkdirSync(join(root, PROJECT), { recursive: true });
  writeFileSync(join(root, PROJECT, 'main-1.jsonl'), tx.toString());
  return fn({ root, out });
}

const read = (out, name) => readFileSync(join(out, name), 'utf8');

async function reviewWith(backup) {
  return withProject(async ({ root, out }) => {
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      backup,
    });
    // Exit 3 must come from the backup and nothing else: the fixture week has a session in it, and the signals run.
    assert.equal(review.readProblem, null);
    const published = publish(review, out);
    return { review, published, out };
  });
}

test('ok: a Backups section with the numbers, exit 0, the figures in signals.json, nothing in proposals.md', async () => {
  const { published, out } = await reviewWith(
    resultFromOutput(statusText(), 61.5),
  );
  assert.equal(published.exitCode, 0, published.err.join('\n'));
  const report = read(out, 'report.md');
  assert.match(
    report,
    /\n## Backups\n\n\*\*Ok\.\*\* Every database day has a backup file in R2\./,
  );
  assert.match(report, /- Database days: 100 \(2026-01-05 to 2026-11-11\)/);
  assert.match(report, /- Exported days: 100/);
  assert.match(report, /- Missing: 0/);
  assert.match(report, /- Stale: 0/);
  assert.match(report, /- High-water id: 1000000/);
  assert.match(report, /took 61\.5s/);
  assert.ok(
    report.indexOf('## Backups') > report.indexOf('## 7. Skill use') &&
      report.indexOf('## Backups') < report.indexOf('## Reading notes'),
    'after the signals, before the reading notes',
  );
  const json = JSON.parse(read(out, 'signals.json'));
  assert.equal(json.backup.verdict, 'ok');
  assert.equal(json.backup.status.databaseDays, 100);
  assert.equal(json.backup.status.missing.count, 0);
  assert.doesNotMatch(read(out, 'proposals.md'), /backup check failed/);
  assert.ok(published.out.includes('backups ok'), published.out.join(' / '));
});

test("pending: ok, exit 0, the day is named and tonight's export is said to cover it", async () => {
  const { published, out } = await reviewWith(
    resultFromOutput(
      statusText({ exported: 'exported days: 99', missing: '1 (2026-11-11)' }),
      60,
    ),
  );
  assert.equal(published.exitCode, 0, published.err.join('\n'));
  const report = read(out, 'report.md');
  assert.match(
    report,
    /\*\*Ok, one day pending: 2026-11-11\.\*\* It is the newest database day and has no backup file yet; tonight's export covers it\./,
  );
  assert.match(report, /- Missing: 1 \(2026-11-11\)/);
  assert.doesNotMatch(report, /backup check failed/);
  assert.ok(published.out.includes('backups pending'));
  assert.equal(JSON.parse(read(out, 'signals.json')).backup.verdict, 'pending');
});

test('failed (an older day missing): exit 3, every file written, and report, proposals and console all name the date', async () => {
  const { published, out } = await reviewWith(
    resultFromOutput(
      statusText({ exported: 'exported days: 99', missing: '1 (2026-11-05)' }),
      60,
    ),
  );
  assert.equal(published.exitCode, EXIT_SIGNAL_FAILED);
  const problem =
    'The backup check failed: 1 database day has no backup file in R2 (2026-11-05). Do not read this as a quiet week.';
  assert.ok(published.err.includes(problem), published.err.join(' / '));
  const report = read(out, 'report.md');
  assert.ok(report.includes(`**${problem}**`), 'the report opens with it');
  assert.match(
    report,
    /\n## Backups\n\n\*\*Failed\.\*\* 1 database day has no backup file in R2 \(2026-11-05\)/,
  );
  assert.match(
    report,
    /- Missing: 1 \(2026-11-05\)/,
    'the numbers are still there',
  );
  assert.ok(
    read(out, 'proposals.md').includes(`**${problem}**`),
    'and so does the proposals file',
  );
  const json = JSON.parse(read(out, 'signals.json'));
  assert.equal(json.backup.verdict, 'failed');
  assert.equal(json.backup.status.missing.dates[0], '2026-11-05');
  assert.deepEqual(json.failures, [], 'it is not a failed signal');
  assert.ok(published.out.includes('backups FAILED'));
  assert.match(report, /## 1\. Subagent stalls/, 'the signals are intact');
});

test('failed (a stale day): exit 3 and the date is named', async () => {
  const { published, out } = await reviewWith(
    resultFromOutput(statusText({ stale: '1 (2026-11-03)' }), 60),
  );
  assert.equal(published.exitCode, EXIT_SIGNAL_FAILED);
  assert.ok(
    published.err.some((l) =>
      l.includes('1 backup file is stale (2026-11-03)'),
    ),
    published.err.join(' / '),
  );
  assert.match(
    read(out, 'report.md'),
    /\*\*Failed\.\*\* 1 backup file is stale \(2026-11-03\)/,
  );
});

test('failed (the status run itself): exit 3, the reason is the exit code, and the report says the state is unknown', async () => {
  const { published, out } = await reviewWith(
    run({ stderr: 'FAILED status: OperationalError\n', exit: 1 }),
  );
  assert.equal(published.exitCode, EXIT_SIGNAL_FAILED);
  const report = read(out, 'report.md');
  assert.match(
    report,
    /\*\*Failed\.\*\* status exited 1: FAILED status: OperationalError\./,
  );
  assert.match(
    report,
    /Nothing was read from it, so whether the days are backed up is not known\./,
  );
  assert.doesNotMatch(report, /- Database days:/, 'no figures are invented');
  assert.equal(JSON.parse(read(out, 'signals.json')).backup.status, null);
});

test('failed with no proposals and a failed backup: proposals.md does not claim a quiet week', async () => {
  const { out } = await reviewWith(resultFromOutput('', 1));
  const md = read(out, 'proposals.md');
  assert.match(
    md,
    /The backup check failed: status printed output this check cannot read/,
  );
  assert.match(md, /Do not read this as a quiet week\./);
});

test('not requested (the library default, and --no-backup): the section says nothing was checked, exit 0', async () => {
  const { published, out, review } = await reviewWith(null);
  assert.equal(review.backup.checked, false);
  assert.equal(published.exitCode, 0, published.err.join('\n'));
  const report = read(out, 'report.md');
  assert.match(
    report,
    /\n## Backups\n\nBackup check was not requested \(`--no-backup`\)\. Nothing was checked, so this says nothing about whether `strike_exposures` is backed up\./,
  );
  assert.equal(JSON.parse(read(out, 'signals.json')).backup.checked, false);
  assert.ok(published.out.includes('backups not requested'));
  assert.deepEqual(NOT_REQUESTED, review.backup);
});

test('not run (inside the keep-clear window): exit 0, the report says why and when to re-run, the console label names market hours', async () => {
  const { published, out, review } = await reviewWith(NOT_RUN);
  assert.equal(review.backupProblem, null);
  assert.equal(published.exitCode, 0, published.err.join('\n'));
  const report = read(out, 'report.md');
  assert.match(
    report,
    /\n## Backups\n\nBackup check not run: weekdays 13:00–23:00 UTC are kept clear of production reads\. Re-run the review after 23:00 UTC or on a weekend\. Nothing was checked, so this says nothing about whether `strike_exposures` is backed up\./,
  );
  assert.doesNotMatch(report, /backup check failed/);
  const json = JSON.parse(read(out, 'signals.json'));
  assert.equal(json.backup.verdict, 'not-run');
  assert.equal(json.backup.checked, false);
  assert.ok(
    published.out.includes('backups not run (market hours)'),
    published.out.join(' / '),
  );
});

test('a long date list in the report says that only the ends are shown, in the same words as the failure sentence', async () => {
  const list =
    '12 (2026-08-03, 2026-08-04, 2026-08-05 … 2026-08-12, 2026-08-13, 2026-08-14)';
  const result = resultFromOutput(
    statusText({ exported: 'exported days: 88', missing: list }),
    60,
  );
  const shown =
    'first and last three shown: 2026-08-03, 2026-08-04, 2026-08-05 ... 2026-08-12, 2026-08-13, 2026-08-14';
  assert.ok(
    renderBackups(result).includes(`- Missing: 12 (${shown})`),
    renderBackups(result),
  );
  assert.ok(result.reason.includes(`(${shown})`));
});

test('a secret the status run printed to stderr reaches no output file and no console line', async () => {
  const { published, out } = await reviewWith(
    run({ stderr: 'FAILED token=FAKEBACKUPSECRET123456\n', exit: 1 }),
  );
  const everything = [
    ...['report.md', 'proposals.md', 'signals.json'].map((f) => read(out, f)),
    ...published.out,
    ...published.err,
  ].join('\n');
  assert.ok(!everything.includes('FAKEBACKUPSECRET123456'));
  assert.match(everything, /status exited 1: FAILED token=<redacted>/);
});

// ---- the command line --------------------------------------------------------------------------------------

const NO_REPO = fresh('no-repo');
const CLAUDE_ROOT = fresh('claude-root');
mkdirSync(join(CLAUDE_ROOT, '.claude', 'skills', 'demo'), { recursive: true });
writeFileSync(
  join(CLAUDE_ROOT, '.claude', 'skills', 'demo', 'SKILL.md'),
  '---\nname: demo\n---\nbody\n',
);

/** `now: null` leaves --now off, so run.mjs reads the clock itself; `preload` is a module node loads first (a fake clock). */
function cli({
  stubFile = null,
  off = false,
  now = '2026-11-05T12:00:00Z',
  preload = null,
}) {
  // The only ways a test here can run the CLI: with a stub standing in, or with the check switched off.
  assert.ok(
    off || stubFile,
    'a CLI test must not start the real status command',
  );
  const backupFlags = [
    ...(off ? ['--no-backup'] : []),
    ...(stubFile ? ['--backup-stub', stubFile] : []),
  ];
  const nodeFlags = preload ? ['--import', pathToFileURL(preload).href] : [];
  const nowFlags = now ? ['--now', now] : [];
  return withProject(({ root, out }) => {
    const r = spawnSync(
      process.execPath,
      [
        ...nodeFlags,
        runMjs,
        '--root',
        root,
        '--project',
        PROJECT,
        '--out',
        out,
        '--no-ci',
        ...nowFlags,
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
        ...backupFlags,
      ],
      { encoding: 'utf8' },
    );
    return { r, out };
  });
}

/**
 * A module for `node --import` that replaces Date.now: the first reading returns `first` (and records its stack, so a
 * test can see whose reading it was), every later one returns `late`. No wall clock is involved.
 */
function fakeClock({ first, late, record }) {
  const file = join(fresh('clock'), 'fake-clock.mjs');
  const lines = [
    "import { writeFileSync } from 'node:fs';",
    'let calls = 0;',
    'Date.now = () => {',
    '  calls += 1;',
    `  if (calls === 1) writeFileSync(${JSON.stringify(record)}, new Error().stack ?? '');`,
    `  return calls === 1 ? ${first} : ${late};`,
    '};',
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

test('the CLI runs the check by default (here a stub stands in) and prints the Backups section', () => {
  const mark = join(fresh('mark'), 'ran.txt');
  const { r, out } = cli({
    stubFile: stub({ stdout: statusText(), marker: mark }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(mark), true, 'the stub ran');
  assert.match(
    read(out, 'report.md'),
    /\*\*Ok\.\*\* Every database day has a backup file in R2\./,
  );
  assert.match(r.stdout, /backups ok/);
});

test('the CLI exits 3 when the check fails, and says why on stderr', () => {
  const { r, out } = cli({
    stubFile: stub({
      stdout: statusText({
        exported: 'exported days: 99',
        missing: '1 (2026-11-05)',
      }),
    }),
  });
  assert.equal(r.status, EXIT_SIGNAL_FAILED, r.stderr);
  assert.match(
    r.stderr,
    /The backup check failed: 1 database day has no backup file in R2 \(2026-11-05\)/,
  );
  assert.equal(
    existsSync(join(out, 'report.md')) &&
      existsSync(join(out, 'signals.json')) &&
      existsSync(join(out, 'proposals.md')),
    true,
    'all three files are written',
  );
});

test('the CLI exits 3 when the status process fails', () => {
  const { r } = cli({
    stubFile: stub({ stderr: 'FAILED status: OperationalError\n', exit: 1 }),
  });
  assert.equal(r.status, EXIT_SIGNAL_FAILED, r.stderr);
  assert.match(r.stderr, /status exited 1/);
});

test('--no-backup starts nothing: the stub is not run, the report says so, and the run exits 0', () => {
  const mark = join(fresh('mark'), 'ran.txt');
  const { r, out } = cli({
    off: true,
    stubFile: stub({ stdout: 'garbage', exit: 1, marker: mark }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(mark), false, 'the process was never started');
  assert.match(
    read(out, 'report.md'),
    /Backup check was not requested \(`--no-backup`\)/,
  );
  assert.match(r.stdout, /backups not requested/);
});

test('the CLI inside the keep-clear window starts nothing, says not run, and exits 0; one minute either side it behaves as usual', () => {
  const run1 = (now) => {
    const mark = join(fresh('mark'), 'ran.txt');
    const { r, out } = cli({
      stubFile: stub({ stdout: statusText(), marker: mark }),
      now,
    });
    return { r, out, started: existsSync(mark) };
  };
  const inside = run1('2026-11-05T15:00:00Z');
  assert.equal(inside.started, false, 'the stub was never started');
  assert.equal(inside.r.status, 0, inside.r.stderr);
  assert.match(
    read(inside.out, 'report.md'),
    /Backup check not run: weekdays 13:00–23:00 UTC are kept clear of production reads\./,
  );
  assert.match(inside.r.stdout, /backups not run \(market hours\)/);
  const weekend = run1('2026-11-07T15:00:00Z');
  assert.equal(
    weekend.started,
    true,
    'a Saturday at 15:00 UTC is outside the window',
  );
  assert.match(weekend.r.stdout, /backups ok/);
  assert.equal(run1('2026-11-05T22:59:00Z').started, false);
  assert.equal(run1('2026-11-05T23:00:00Z').started, true);
});

test('the window is judged when the check starts, not at startup: a CI fetch of up to 60 s can carry a 12:59:45 start past 13:00', () => {
  const first = Date.parse('2026-11-05T12:59:45Z'); // what run.mjs reads at startup
  const attempt = (late) => {
    const record = join(fresh('clock'), 'first-call.txt');
    const mark = join(fresh('mark'), 'ran.txt');
    const res = cli({
      stubFile: stub({ stdout: statusText(), marker: mark }),
      now: null,
      preload: fakeClock({ first, late, record }),
    });
    // The reading the mock stood in for first must be run.mjs capturing its start time: if a module ever reads the
    // clock earlier, this fails with that, instead of the test quietly measuring something else.
    assert.match(
      readFileSync(record, 'utf8'),
      /run\.mjs/,
      'the first clock reading in the process is run.mjs capturing its start time',
    );
    return { ...res, started: existsSync(mark) };
  };
  const drifted = attempt(Date.parse('2026-11-05T13:00:30Z')); // the check starts 45 s later, inside the window
  assert.equal(
    drifted.started,
    false,
    'the stub was never started: the clock read when the check starts is inside the window',
  );
  assert.equal(drifted.r.status, 0, drifted.r.stderr);
  assert.match(read(drifted.out, 'report.md'), /Backup check not run/);
  // Control: a clock that does not move starts the same run, so the mock alone is not what held it back.
  const steady = attempt(first);
  assert.equal(
    steady.started,
    true,
    'with a clock that did not move, the same start runs the check',
  );
  assert.match(steady.r.stdout, /backups ok/);
});

test('the README quotes the not-run text exactly as the report prints it (same dash, one unbroken line)', () => {
  const readme = readFileSync(join(toolDir, 'README.md'), 'utf8');
  assert.ok(
    readme.includes(`${NOT_RUN.note}.`),
    `README.md must contain: ${NOT_RUN.note}.`,
  );
});

// ---- no test starts the real script ------------------------------------------------------------------------

/** The text of the array literal that opens at `open`: brackets matched, quoted strings skipped (no escapes in these arrays). */
function arrayAt(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = src.indexOf(ch, i + 1);
      if (i < 0) break;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return src.slice(open);
}

const SPAWN_FLAG = /'--no-backup'|'--backup-stub'/;
// A call that starts a process, up to its first argument. Each takes the program or module first and an arguments array second.
const SPAWN_CALL = /\b(spawnSync|spawn|execFileSync|execFile|fork)\(\s*/g;
// The file name spelled out as the end of a quoted path: 'run.mjs', './run.mjs', 'tools/run.mjs'; not 'rerun.mjs'.
const RUN_FILE = /(?<![\w-])run\.mjs['"`]/;

/** Where the argument that starts at `start` ends: at the first comma or closing bracket outside any nesting and any quoted string. */
function argumentEnd(src, start) {
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = src.indexOf(ch, i + 1);
      if (i < 0) break;
    } else if ('([{'.includes(ch)) {
      depth += 1;
    } else if (depth === 0 && (ch === ',' || ')]}'.includes(ch))) {
      return i;
    } else if (')]}'.includes(ch)) {
      depth -= 1;
    }
  }
  return src.length;
}

/**
 * The spawn sites of run.mjs in one test file's source, and the arrays among them that carry neither flag. A site is
 * either an array literal that starts with a constant holding the path of run.mjs (wherever it is written), or the
 * inline array literal that is the second argument of spawnSync, spawn, execFileSync, execFile or fork, whatever the
 * first argument is (a call, or one with commas in it), when the array or that first argument names run.mjs.
 * An array held in a variable and passed by name is not followed, so a call that takes one is not a site.
 */
function spawnSitesOf(src) {
  // The constants that hold the path of run.mjs; a site names run.mjs by one of them or by spelling the file name out.
  const names = [
    ...src.matchAll(/(?:const|let)\s+(\w+)\s*=[^;]*'run\.mjs'/g),
  ].map(([, name]) => name);
  const namesRun = (text) =>
    RUN_FILE.test(text) ||
    names.some((name) => new RegExp(`\\b${name}\\b`).test(text));
  const opens = new Set();
  for (const name of names)
    for (const m of src.matchAll(new RegExp(`\\[\\s*${name}\\b`, 'g')))
      opens.add(m.index);
  for (const m of src.matchAll(SPAWN_CALL)) {
    const start = m.index + m[0].length;
    const end = argumentEnd(src, start);
    const second = /,\s*\[/y; // the second argument, when it is an array literal written in the call
    second.lastIndex = end;
    if (
      second.test(src) &&
      (namesRun(src.slice(start, end)) ||
        namesRun(arrayAt(src, second.lastIndex - 1)))
    )
      opens.add(second.lastIndex - 1);
  }
  const offenders = [];
  for (const open of opens) {
    const array = arrayAt(src, open);
    // A spread names an array defined in the file (const x = [...]) or a ternary of them; its statement is looked at too.
    const spread = [...array.matchAll(/\.\.\.(\w+)/g)].map(
      ([, id]) =>
        new RegExp(`(?:const|let)\\s+${id}\\s*=([^;]*);`).exec(src)?.[1] ?? '',
    );
    if (
      !SPAWN_FLAG.test(array) &&
      !spread.some((statement) => SPAWN_FLAG.test(statement))
    )
      offenders.push(array.slice(0, 90));
  }
  return { sites: opens.size, offenders };
}

test('every inline args array of a spawn-family call (spawnSync, spawn, execFileSync, execFile, fork) that names run.mjs, and every array that starts with its path constant, passes --no-backup or --backup-stub, directly or through a spread array; an args array held in a variable is not followed', () => {
  const offenders = [];
  let sites = 0;
  for (const file of readdirSync(here).filter((f) => f.endsWith('.test.mjs'))) {
    const found = spawnSitesOf(readFileSync(join(here, file), 'utf8'));
    sites += found.sites;
    offenders.push(...found.offenders.map((array) => `${file}: ${array}`));
  }
  assert.ok(
    sites >= 18,
    `the scan sees the spawn sites it is meant to guard (saw ${sites})`,
  );
  assert.deepEqual(offenders, []);
});

test('the spawn scan reads the inline args array of a spawn-family call whatever its first argument is, follows a spread, and does not follow an args array held in a variable', () => {
  // Each call is built from parts, so this file never holds a call that the scan above would read as a site of its own.
  const runHead = "const runMjs = join(toolDir, 'run.mjs');";
  const callOf = (fn, first, second, before = '') =>
    `${runHead}\n${before}${fn}(${first}, ${second}, { encoding: 'utf8' });`;
  const inline = (items) => `[${items}]`;
  const bare = "'--root', root, '--no-ci'";
  const cases = [
    // [what it is, source, sites, offenders]
    [
      'spawnSync, the array starts with the path constant',
      callOf('spawnSync', 'process.execPath', inline(`runMjs, ${bare}`)),
      1,
      1,
    ],
    [
      'spawnSync, the same with --no-backup',
      callOf(
        'spawnSync',
        'process.execPath',
        inline(`runMjs, ${bare}, '--no-backup'`),
      ),
      1,
      0,
    ],
    // The first argument is not always a bare name: a call, or an expression with commas in it. And run.mjs need not be the
    // first element of the array, so the array is not caught by starting with the path constant.
    ...['spawnSync', 'spawn', 'execFileSync', 'execFile'].flatMap((fn) => [
      [
        `${fn}, the first argument is a call and the array holds the path constant after another element`,
        callOf(fn, 'nodeBin()', inline(`'--no-warnings', runMjs, ${bare}`)),
        1,
        1,
      ],
      [
        `${fn}, the first argument is a call and the array spells run.mjs out`,
        callOf(fn, 'nodeBin()', inline(`join(toolDir, 'run.mjs'), ${bare}`)),
        1,
        1,
      ],
      [
        `${fn}, the first argument has a comma in it`,
        callOf(
          fn,
          "join(binDir, 'node')",
          inline(`'--no-warnings', runMjs, ${bare}`),
        ),
        1,
        1,
      ],
      [
        `${fn}, the same with --no-backup`,
        callOf(
          fn,
          "join(binDir, 'node')",
          inline(`'--no-warnings', runMjs, ${bare}, '--no-backup'`),
        ),
        1,
        0,
      ],
      [
        `${fn}, the same with --backup-stub`,
        callOf(
          fn,
          'nodeBin()',
          inline(`'--no-warnings', runMjs, ${bare}, '--backup-stub', stubFile`),
        ),
        1,
        0,
      ],
      [
        `${fn} of another script is not a site`,
        callOf(
          fn,
          'nodeBin()',
          inline(`join(toolDir, 'reminder.mjs'), ${bare}`),
        ),
        0,
        0,
      ],
    ]),
    [
      'fork, the path constant is the first argument',
      callOf('fork', 'runMjs', inline(bare)),
      1,
      1,
    ],
    [
      'fork, the first argument is join(dir, run.mjs)',
      callOf('fork', "join(toolDir, 'run.mjs')", inline(bare)),
      1,
      1,
    ],
    [
      'fork, the first argument spells the file out',
      callOf('fork', "'./run.mjs'", inline(bare)),
      1,
      1,
    ],
    [
      'fork, with --no-backup',
      callOf('fork', 'runMjs', inline(`${bare}, '--no-backup'`)),
      1,
      0,
    ],
    [
      'fork, with --backup-stub',
      callOf(
        'fork',
        "join(toolDir, 'run.mjs')",
        inline(`${bare}, '--backup-stub', stubFile`),
      ),
      1,
      0,
    ],
    [
      'fork of another module is not a site',
      callOf('fork', "join(toolDir, 'reminder.mjs')", inline(bare)),
      0,
      0,
    ],
    [
      'fork of a module whose name only ends like run.mjs is not a site',
      callOf('fork', "join(toolDir, 'rerun.mjs')", inline(bare)),
      0,
      0,
    ],
    [
      'fork, a spread array that holds the flag',
      callOf(
        'fork',
        'runMjs',
        inline('...flags'),
        "const flags = ['--no-backup'];\n",
      ),
      1,
      0,
    ],
    [
      'fork, a spread array that does not',
      callOf(
        'fork',
        'runMjs',
        inline('...flags'),
        "const flags = ['--no-ci'];\n",
      ),
      1,
      1,
    ],
    // The gap, written down: an array held in a variable is not followed to the call that uses it.
    [
      'fork, the args array is a variable that does not start with the path constant',
      callOf('fork', 'runMjs', 'args', `const args = [${bare}];\n`),
      0,
      0,
    ],
    [
      'spawnSync, the same',
      callOf(
        'spawnSync',
        'process.execPath',
        'args',
        `const args = [...extra, runMjs, ${bare}];\n`,
      ),
      0,
      0,
    ],
    // An array literal that starts with the path constant is a site wherever it is written, so this one is caught where it is declared.
    [
      'an array that starts with the path constant is caught as a declaration',
      `${runHead}\nconst args = ${inline(`runMjs, ${bare}`)};`,
      1,
      1,
    ],
  ];
  for (const [label, src, sites, offenders] of cases) {
    const found = spawnSitesOf(src);
    assert.deepEqual(
      { sites: found.sites, offenders: found.offenders.length },
      { sites, offenders },
      label,
    );
  }
});
