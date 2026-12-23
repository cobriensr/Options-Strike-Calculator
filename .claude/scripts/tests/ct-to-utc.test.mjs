// Tests for .claude/scripts/ct-to-utc.mjs, run as a child process, the way it is used.
// Run: node --test .claude/scripts/tests/ct-to-utc.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'ct-to-utc.mjs',
);

const run = (args, preload = []) =>
  spawnSync(process.execPath, [...preload, script, ...args], {
    encoding: 'utf8',
  });

/** Node flags that pin Date.now() to an instant, so a no-date run does not depend on the clock. */
const clockAt = (iso) => [
  '--import',
  `data:text/javascript,${encodeURIComponent(`Date.now = () => ${Date.parse(iso)};`)}`,
];

const line = (time, day, utc, utcDay, zone, offset) =>
  `${time} CT ${day} = ${utc} UTC ${utcDay} (${zone}, UTC-${offset})`;

test('the offset comes from the date: CDT is 5 hours, CST is 6', () => {
  const cases = [
    [
      '09:50',
      '2026-11-06',
      line('09:50', '2026-11-06', '15:50', '2026-11-06', 'CST', 6),
    ],
    [
      '09:50',
      '2026-10-30',
      line('09:50', '2026-10-30', '14:50', '2026-10-30', 'CDT', 5),
    ],
    [
      '09:50',
      '2026-07-15',
      line('09:50', '2026-07-15', '14:50', '2026-07-15', 'CDT', 5),
    ],
    [
      '08:36',
      '2026-11-04',
      line('08:36', '2026-11-04', '14:36', '2026-11-04', 'CST', 6),
    ],
    [
      '9:50',
      '2026-11-06',
      line('09:50', '2026-11-06', '15:50', '2026-11-06', 'CST', 6),
    ],
  ];
  for (const [time, day, want] of cases) {
    const r = run([time, day]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${want}\n`, `${time} ${day}`);
    assert.equal(r.stderr, '');
  }
});

test('an evening Central time lands on the next UTC day', () => {
  const r = run(['20:00', '2026-11-06']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    `${line('20:00', '2026-11-06', '02:00', '2026-11-07', 'CST', 6)}\n`,
  );
});

test('both sides of a clock change are right, on the day itself', () => {
  const cases = [
    // 2026-11-01: 02:00 CDT becomes 01:00 CST (07:00 UTC).
    ['00:30', '2026-11-01', '0530', 'CDT'],
    ['08:00', '2026-11-01', '1400', 'CST'],
    // 2026-03-08: 02:00 CST becomes 03:00 CDT (08:00 UTC).
    ['01:59', '2026-03-08', '0759', 'CST'],
    ['03:00', '2026-03-08', '0800', 'CDT'],
    ['09:00', '2026-03-08', '1400', 'CDT'],
  ];
  for (const [time, day, hhmm, zone] of cases) {
    assert.equal(
      run([time, day, '--hhmm']).stdout,
      `${hhmm}\n`,
      `${time} ${day}`,
    );
    assert.match(
      run([time, day]).stdout,
      new RegExp(`\\(${zone}, UTC-`),
      `${time} ${day} is ${zone}`,
    );
  }
});

test('the hour that happens twice gets CST', () => {
  const r = run(['01:30', '2026-11-01']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    `${line('01:30', '2026-11-01', '07:30', '2026-11-01', 'CST', 6)}\n`,
  );
});

test('a time that does not exist comes out an hour later, as 03:30 CDT', () => {
  const r = run(['02:30', '2026-03-08']);
  assert.equal(r.status, 0, r.stderr);
  // 08:30 UTC is 03:30 CDT; the output keeps the 02:30 that was asked for.
  assert.equal(
    r.stdout,
    `${line('02:30', '2026-03-08', '08:30', '2026-03-08', 'CDT', 5)}\n`,
  );
});

test('--hhmm prints the UTC HHMM and nothing else, wherever the flag sits', () => {
  for (const args of [
    ['09:50', '2026-11-06', '--hhmm'],
    ['09:50', '--hhmm', '2026-11-06'],
    ['--hhmm', '09:50', '2026-11-06'],
  ]) {
    const r = run(args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '1550\n', args.join(' '));
    assert.equal(r.stderr, '');
  }
  assert.equal(run(['09:50', '2026-10-30', '--hhmm']).stdout, '1450\n');
});

test('--hhmm on a day where UTC is already the next one still prints HHMM alone, and says so on stderr', () => {
  const r = run(['20:00', '2026-11-06', '--hhmm']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '0200\n', 'stdout is the HHMM and nothing else');
  assert.equal(
    r.stderr,
    'ct-to-utc: 0200 is on 2026-11-07 UTC, not 2026-11-06; HHMM alone does not say which day\n',
  );
  // Same UTC day: nothing on stderr.
  assert.equal(run(['09:50', '2026-11-06', '--hhmm']).stderr, '');
  // The long form carries the date, so it needs no warning.
  assert.equal(run(['20:00', '2026-11-06']).stderr, '');
});

test('a bad time, date or flag exits 2 with the usage on stderr and nothing on stdout', () => {
  const bad = [
    ['25:00'],
    ['24:00'],
    ['9:99'],
    ['09:60'],
    ['9'],
    ['0950'],
    [],
    ['--hhmm'],
    ['09:50', '2026-13-01'],
    ['09:50', '2026-00-10'],
    ['09:50', '2026-11-00'],
    ['09:50', '2026-02-30'], // would roll over to 2026-03-02 and print a wrong answer that looks right
    ['09:50', '2026-02-29'], // not a leap year
    ['09:50', '2026-04-31'],
    ['09:50', '11-06'],
    ['09:50', '11/06/2026'],
    ['09:50', '2026-11-06T00:00'],
    ['09:50', '--hhm'],
    ['09:50', '2026-11-06', '2026-11-07'], // a third argument would be dropped, and the answer is for something else
    ['09:50', '2026-11-06', '--foo'],
    ['09:50', '2026-11-06', 'junk'],
    ['09:50', '1850-01-01'], // the database holds local mean time there, UTC-5.85
    ['09:50', '1969-12-31'],
    ['09:50', '2100-01-01'],
    ['09:50', '9999-12-31'],
  ];
  for (const args of bad) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')} is refused`);
    assert.match(
      r.stderr,
      /usage: node ct-to-utc\.mjs HH:MM \[YYYY-MM-DD\] \[--hhmm\]/,
    );
    assert.equal(r.stdout, '', `${args.join(' ')} prints no answer`);
  }
});

test('a real leap day is accepted, and so are the first and last days of the years it answers for', () => {
  const r = run(['09:00', '2028-02-29', '--hhmm']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '1500\n');
  assert.equal(run(['09:50', '1970-01-01', '--hhmm']).stdout, '1550\n');
  assert.equal(run(['09:50', '2099-12-31', '--hhmm']).stdout, '1550\n');
});

// A time-zone database that gave a half-hour offset (here by shifting every instant it is asked about)
// must be refused, not printed as UTC-6.5.
const halfHourOff = [
  '--import',
  `data:text/javascript,${encodeURIComponent('const f = Intl.DateTimeFormat.prototype.formatToParts; Intl.DateTimeFormat.prototype.formatToParts = function (ms) { return f.call(this, ms - 1_800_000); };')}`,
];

test('an answer whose offset is not a whole 5 or 6 hours is refused', () => {
  for (const args of [
    ['09:50', '2026-11-06'],
    ['09:50', '2026-11-06', '--hhmm'],
    ['09:50', '2026-07-15'],
  ]) {
    const r = run(args, halfHourOff);
    assert.equal(r.status, 2, `${args.join(' ')} is refused`);
    assert.match(r.stderr, /usage: node ct-to-utc\.mjs/);
    assert.equal(r.stdout, '');
  }
  // The preload only matters through the offset: without it the same call answers.
  assert.equal(run(['09:50', '2026-11-06', '--hhmm']).stdout, '1550\n');
});

test('with no date it uses today in Central time, not in UTC', () => {
  // 2030-01-16 04:30 UTC is 22:30 CST on 01-15: the CT date is a day behind the UTC date.
  const r = run(['09:50'], clockAt('2030-01-16T04:30:00Z'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    `${line('09:50', '2030-01-15', '15:50', '2030-01-15', 'CST', 6)}\n`,
  );
  // The same in daylight time: 2030-07-16 04:30 UTC is 23:30 CDT on 07-15.
  const s = run(['09:50'], clockAt('2030-07-16T04:30:00Z'));
  assert.equal(s.status, 0, s.stderr);
  assert.equal(
    s.stdout,
    `${line('09:50', '2030-07-15', '14:50', '2030-07-15', 'CDT', 5)}\n`,
  );
});

test('the Central date turns over at Central midnight, in both seasons', () => {
  const cases = [
    ['2030-01-16T05:59:59Z', '2030-01-15'], // 23:59:59 CST
    ['2030-01-16T06:00:00Z', '2030-01-16'], // 00:00:00 CST
    ['2030-07-16T04:59:59Z', '2030-07-15'], // 23:59:59 CDT
    ['2030-07-16T05:00:00Z', '2030-07-16'], // 00:00:00 CDT
  ];
  for (const [now, day] of cases) {
    const r = run(['12:00'], clockAt(now));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^12:00 CT ${day} = `), now);
  }
});

test('with no date and the real clock it still answers in the usual shape', () => {
  const r = run(['12:00']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    /^12:00 CT \d{4}-\d{2}-\d{2} = \d{2}:00 UTC \d{4}-\d{2}-\d{2} \((?:CDT, UTC-5|CST, UTC-6)\)\n$/,
  );
});
