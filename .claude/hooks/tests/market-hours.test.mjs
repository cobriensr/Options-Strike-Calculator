// Case table for market-hours.sh (the UserPromptSubmit market-status line).
// It reads holidays and half days from src/data/marketHours.ts, the app's own
// calendar, so this file pins the hook's reading of it on known dates, and
// its refusal to guess when the file is missing or in a shape it can't read.
// MARKET_HOURS_NOW fixes the clock. The hook once had no calendar and said
// "OPEN (26m to close)" on Thanksgiving.
// Run (Git Bash; from PowerShell `bash` resolves to WSL): node --test .claude/hooks/tests/market-hours.test.mjs
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hook = join(here, '..', 'market-hours.sh');
const repo = join(here, '..', '..', '..');
const calendar = readFileSync(
  join(repo, 'src', 'data', 'marketHours.ts'),
  'utf8',
);
const scratch = mkdtempSync(join(tmpdir(), 'mh-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function run(now, projectDir = repo) {
  const r = spawnSync('bash', [hook], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MARKET_HOURS_NOW: now,
      CLAUDE_PROJECT_DIR: projectDir,
    },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

/** A project folder whose calendar is the real one with `from` replaced by `to`. */
function mutant(name, from, to) {
  const text = calendar.replace(from, to);
  assert.notEqual(
    text,
    calendar,
    `mutant ${name}: '${from}' not found in marketHours.ts`,
  );
  const dir = join(scratch, name);
  mkdirSync(join(dir, 'src', 'data'), { recursive: true });
  writeFileSync(join(dir, 'src', 'data', 'marketHours.ts'), text);
  return dir;
}

function expectLine(now, want, projectDir) {
  const { code, out, err } = run(now, projectDir);
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.equal(out, want);
}

// [name, now (CT offset), expected line]
const cases = [
  [
    'Thanksgiving',
    '2026-11-26T13:52:00-06:00',
    'Market: CLOSED (holiday) — 1:52 PM CT, Thursday',
  ],
  [
    'half day, open',
    '2026-11-27T10:00:00-06:00',
    'Market: OPEN (120m to close, half day: closes 12:00 PM CT) — 10:00 AM CT, Friday',
  ],
  [
    'half day, last minute',
    '2026-11-27T11:59:00-06:00',
    'Market: OPEN (1m to close, half day: closes 12:00 PM CT) — 11:59 AM CT, Friday',
  ],
  [
    'half day, pre-market',
    '2026-11-27T07:00:00-06:00',
    'Market: PRE-MARKET (90m to open, half day: closes 12:00 PM CT) — 7:00 AM CT, Friday',
  ],
  [
    'half day, after the 12:00 CT close',
    '2026-11-27T12:30:00-06:00',
    'Market: AFTER HOURS — 12:30 PM CT, Friday',
  ],
  [
    'weekend',
    '2026-11-28T10:00:00-06:00',
    'Market: CLOSED (weekend) — 10:00 AM CT, Saturday',
  ],
  [
    'normal day, open',
    '2026-11-30T14:00:00-06:00',
    'Market: OPEN (60m to close) — 2:00 PM CT, Monday',
  ],
  [
    'normal day, after hours',
    '2026-11-30T15:00:00-06:00',
    'Market: AFTER HOURS — 3:00 PM CT, Monday',
  ],
  [
    'UTC clock input',
    '2026-11-26T19:52:00Z',
    'Market: CLOSED (holiday) — 1:52 PM CT, Thursday',
  ],
  // 23:00-24:00 CT the ET date is already tomorrow; the hook keys on the CT date.
  [
    'the night before a holiday',
    '2026-11-25T23:30:00-06:00',
    'Market: AFTER HOURS — 11:30 PM CT, Wednesday',
  ],
  [
    'the holiday night',
    '2026-11-26T23:30:00-06:00',
    'Market: CLOSED (holiday) — 11:30 PM CT, Thursday',
  ],
];

for (const [name, now, want] of cases) {
  test(name, () => expectLine(now, want));
}

test('a missing calendar says so instead of guessing', () => {
  expectLine(
    '2026-11-26T13:52:00-06:00',
    'Market: OPEN (68m to close; holiday calendar unavailable) — 1:52 PM CT, Thursday',
    join(scratch, 'none'),
  );
});

test('a date past the calendar says the calendar ended', () => {
  const { code, out, err } = run('2099-03-02T10:00:00-06:00');
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.match(
    out,
    /^Market: OPEN \(300m to close; holiday calendar ends \d{4}\) — 10:00 AM CT, Monday$/,
  );
});

test('a "])" in a comment inside the set does not cut the calendar short', () => {
  const dir = mutant(
    'comment',
    '= new Set([',
    '= new Set([\n  // see foo([1]) note',
  );
  expectLine(
    '2026-11-26T13:52:00-06:00',
    'Market: CLOSED (holiday) — 1:52 PM CT, Thursday',
    dir,
  );
});

// Each entry here is one the hook cannot read. Skipping it would report that
// holiday or half day as an ordinary session, so the whole calendar is refused.
// [name, text in marketHours.ts, its replacement]
const unreadable = [
  ['a fractional hour', "['2026-12-24', 13]", "['2026-12-24', 12.5]"],
  ['a named hour', "['2026-12-24', 13]", "['2026-12-24', EARLY_HOUR]"],
  [
    'a named date in the Map',
    "['2026-12-24', 13],",
    "['2026-12-24', 13],\n  [BLACK_FRIDAY_2029, 13],",
  ],
  [
    'a named date in the Set',
    "'2026-12-25',",
    "'2026-12-25',\n  GOOD_FRIDAY_2029,",
  ],
  ['a spread', "'2026-12-25',", "'2026-12-25',\n  ...CLOSED_2029,"],
];

for (const [name, from, to] of unreadable) {
  test(`${name} makes the hook refuse the calendar`, () => {
    expectLine(
      '2026-11-26T13:52:00-06:00',
      'Market: OPEN (68m to close; holiday calendar unavailable) — 1:52 PM CT, Thursday',
      mutant(name.replaceAll(' ', '-'), from, to),
    );
  });
}

test('a reshaped declaration makes it refuse the calendar', () => {
  const dir = mutant(
    'reshaped',
    'ReadonlySet<string> = new Set([',
    'ReadonlySet<string> = new Set<string>([',
  );
  expectLine(
    '2026-11-26T13:52:00-06:00',
    'Market: OPEN (68m to close; holiday calendar unavailable) — 1:52 PM CT, Thursday',
    dir,
  );
});
