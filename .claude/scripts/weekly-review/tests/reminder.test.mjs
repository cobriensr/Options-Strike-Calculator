import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reminder = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'reminder.mjs',
);
const NOW = Date.parse('2026-11-06T18:00:00Z');
const DAY = 86_400_000;
const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-review-reminder-'));
  scratch.push(dir);
  return dir;
};

/**
 * A temporary checkout holding a copy of reminder.mjs where the real one sits
 * (.claude/scripts/weekly-review/), because the script finds its checkout from its own
 * location. With `skill`, the checkout also holds the weekly-review skill's SKILL.md, the
 * file whose presence makes the reminder speak. Returns the checkout and the script's path.
 */
function checkout({ skill }) {
  const root = temp();
  const dir = join(root, '.claude', 'scripts', 'weekly-review');
  mkdirSync(dir, { recursive: true });
  const script = join(dir, 'reminder.mjs');
  copyFileSync(reminder, script);
  if (skill) {
    const skillDir = join(root, '.claude', 'skills', 'weekly-review');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: weekly-review\n---\n',
    );
  }
  return { root, script };
}

/** The reminder as it runs in the owner's checkout, where the skill exists. */
const withSkill = checkout({ skill: true }).script;

/** A weekly-review folder holding `<date>/report.md` files whose modification times are set to `ageMs` before NOW. */
function reviewsDir(reports) {
  const dir = temp();
  for (const [date, ageMs] of Object.entries(reports)) {
    mkdirSync(join(dir, date), { recursive: true });
    const file = join(dir, date, 'report.md');
    writeFileSync(file, '# report\n');
    utimesSync(file, new Date(NOW - ageMs), new Date(NOW - ageMs));
  }
  return dir;
}

const run = (dir, extra = [], script = withSkill) =>
  spawnSync(
    process.execPath,
    [script, '--dir', dir, '--now', new Date(NOW).toISOString(), ...extra],
    { encoding: 'utf8' },
  );

function silent(r, why) {
  assert.equal(r.status, 0, `${why}: exit code`);
  assert.equal(r.stdout, '', `${why}: prints nothing`);
  assert.equal(r.stderr, '', `${why}: nothing on stderr`);
}

test('a report 6 days old: nothing is printed and the exit code is 0', () => {
  silent(run(reviewsDir({ '2026-10-31': 6 * DAY })), '6 days');
});

test('the line is printed from the moment a report is over 7 days old, and not before: exactly 7 days is still fresh', () => {
  silent(run(reviewsDir({ '2026-10-30': 7 * DAY })), 'exactly 7 days');
  const over = run(reviewsDir({ '2026-10-30': 7 * DAY + 1000 }));
  assert.equal(over.status, 0);
  assert.match(over.stdout, /the last report is 7 days old/);
  silent(
    run(reviewsDir({ '2026-10-30': 7 * DAY - 1000 })),
    'a second under 7 days',
  );
});

test('a report 8 days old prints one line saying how old it is, which folder, and that /weekly-review is only offered', () => {
  const r = run(reviewsDir({ '2026-10-29': 8 * DAY }));
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(
    r.stdout,
    'Weekly review reminder for the owner: the last report is 8 days old (folder 2026-10-29). Mention it once, near the start, and offer /weekly-review; do not start it unasked.\n',
  );
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

test('the age is counted in whole days, rounded down', () => {
  assert.match(
    run(reviewsDir({ '2026-10-28': 8.6 * DAY })).stdout,
    /the last report is 8 days old/,
  );
  assert.match(
    run(reviewsDir({ '2026-10-28': 7.9 * DAY })).stdout,
    /the last report is 7 days old/,
  );
});

test('no folder at all, an empty folder, or folders with no report in them: one line saying there is no report yet', () => {
  const none = join(temp(), 'does-not-exist');
  const missing = run(none);
  assert.equal(missing.status, 0);
  assert.equal(
    missing.stdout,
    'Weekly review reminder for the owner: no report exists yet. Mention it once and offer /weekly-review; do not start it unasked.\n',
  );
  const empty = run(temp());
  assert.equal(empty.stdout, missing.stdout);
  const noReport = temp();
  mkdirSync(join(noReport, '2026-11-05'));
  mkdirSync(join(noReport, 'notes'));
  writeFileSync(join(noReport, 'stray.md'), 'x');
  assert.equal(run(noReport).stdout, missing.stdout);
  // A report.md in a folder that is not named for a date is not one of the weekly reports.
  const stray = join(noReport, 'notes', 'report.md');
  writeFileSync(stray, 'x');
  utimesSync(stray, new Date(NOW - 3600_000), new Date(NOW - 3600_000));
  assert.equal(run(noReport).stdout, missing.stdout);
});

test('the newest dated folder that has a report decides; a newer folder without one is passed over', () => {
  const dir = reviewsDir({ '2026-10-20': 17 * DAY, '2026-11-02': 4 * DAY });
  mkdirSync(join(dir, '2026-11-05'));
  silent(run(dir), 'newest folder has no report, the one before is 4 days old');
  const old = reviewsDir({ '2026-10-20': 17 * DAY, '2026-10-25': 12 * DAY });
  assert.match(
    run(old).stdout,
    /the last report is 12 days old \(folder 2026-10-25\)/,
  );
});

test("the age is the report file's date, not its folder name: a re-run into an old folder is fresh", () => {
  silent(
    run(reviewsDir({ '2026-10-01': 1 * DAY })),
    'old folder name, report rewritten yesterday',
  );
});

test('the newest report is the one with the newest date across every dated folder, not the one in the newest folder name', () => {
  // 2026-11-06 holds a report from 14 days ago; 2026-10-01 was re-run yesterday.
  silent(
    run(reviewsDir({ '2026-11-06': 14 * DAY, '2026-10-01': 1 * DAY })),
    'a re-run into an older folder is the newest report',
  );
  // When every report is stale the message names the folder of the newest one, wherever its name sorts.
  const stale = reviewsDir({
    '2026-10-20': 20 * DAY,
    '2026-10-05': 9 * DAY,
    '2026-10-28': 12 * DAY,
  });
  assert.match(
    run(stale).stdout,
    /the last report is 9 days old \(folder 2026-10-05\)/,
  );
  // The folder that is listed first is not the newest report either.
  const listedFirst = reviewsDir({
    '2026-10-05': 20 * DAY,
    '2026-10-20': 9 * DAY,
  });
  assert.match(
    run(listedFirst).stdout,
    /the last report is 9 days old \(folder 2026-10-20\)/,
  );
});

test('a folder name has to be a whole real date: 2026-99-99, 2026-13-01, 2026-02-30 and 2026-11-05-rerun do not count', () => {
  for (const name of [
    '2026-99-99',
    '2026-13-01',
    '2026-02-30',
    '2026-00-10',
    '2026-11-05-rerun',
    'v2026-11-05',
    '2026-11-5',
  ]) {
    const dir = reviewsDir({ '2026-10-20': 17 * DAY, [name]: 1 * DAY });
    assert.match(
      run(dir).stdout,
      /the last report is 17 days old \(folder 2026-10-20\)/,
      `${name} is not a dated folder`,
    );
  }
  assert.match(
    run(reviewsDir({ '2028-02-29': 10 * DAY })).stdout,
    /10 days old \(folder 2028-02-29\)/,
    'a real leap day does',
  );
});

test('a report.md that is a directory is not a report', () => {
  const absent =
    'Weekly review reminder for the owner: no report exists yet. Mention it once and offer /weekly-review; do not start it unasked.\n';
  const dir = temp();
  mkdirSync(join(dir, '2026-11-05', 'report.md'), { recursive: true });
  assert.equal(run(dir).stdout, absent);
  const withOlder = reviewsDir({ '2026-10-20': 17 * DAY });
  mkdirSync(join(withOlder, '2026-11-05', 'report.md'), { recursive: true });
  assert.match(run(withOlder).stdout, /17 days old \(folder 2026-10-20\)/);
});

test('it exits 0 and prints nothing when the folder cannot be read, or the arguments are wrong', () => {
  const file = join(temp(), 'a-file-not-a-folder');
  writeFileSync(file, 'x');
  silent(run(file), 'the path is a file, so listing it fails');
  silent(
    spawnSync(
      process.execPath,
      [withSkill, '--dir', file, '--no-such-flag', '--now'],
      { encoding: 'utf8' },
    ),
    'unknown flag and a flag with no value',
  );
  // A --now it cannot read falls back to the real clock: a report 30 days older than the fixture's NOW is stale then.
  const badNow = spawnSync(
    process.execPath,
    [
      withSkill,
      '--dir',
      reviewsDir({ '2026-10-07': 30 * DAY }),
      '--now',
      'not a date',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(badNow.status, 0);
  assert.equal(badNow.stderr, '');
  assert.match(
    badNow.stdout,
    /the last report is \d+ days old \(folder 2026-10-07\)/,
  );
});

test('a checkout with no weekly-review skill prints nothing: the line offers /weekly-review, which would not be there', () => {
  const bare = checkout({ skill: false }).script;
  const folders = {
    'no report folder': join(temp(), 'does-not-exist'),
    'a report 30 days old': reviewsDir({ '2026-10-07': 30 * DAY }),
  };
  for (const [why, dir] of Object.entries(folders)) {
    silent(run(dir, [], bare), `no skill, ${why}`);
    // The same folder does print where the skill exists, so the silence is the missing skill's doing.
    assert.match(run(dir).stdout, /^Weekly review reminder for the owner: /);
  }
});

test('only a SKILL.md file counts as the skill: a folder of that name, or an empty skill folder, does not', () => {
  const { root, script } = checkout({ skill: false });
  const dir = reviewsDir({ '2026-10-07': 30 * DAY });
  const skillDir = join(root, '.claude', 'skills', 'weekly-review');
  mkdirSync(skillDir, { recursive: true });
  silent(run(dir, [], script), 'an empty skill folder');
  mkdirSync(join(skillDir, 'SKILL.md'));
  silent(run(dir, [], script), 'SKILL.md is a folder');
});

test('with no --dir it reads docs/tmp/weekly-review in the checkout the script sits in, and the skill is looked up there too', () => {
  const now = new Date(NOW).toISOString();
  const bare = (script) =>
    spawnSync(process.execPath, [script, '--now', now], { encoding: 'utf8' });
  const { root, script } = checkout({ skill: true });
  assert.match(bare(script).stdout, /no report exists yet/);
  const folder = join(root, 'docs', 'tmp', 'weekly-review', '2026-11-05');
  mkdirSync(folder, { recursive: true });
  const report = join(folder, 'report.md');
  writeFileSync(report, '# report\n');
  utimesSync(report, new Date(NOW - DAY), new Date(NOW - DAY));
  silent(bare(script), 'a report from yesterday in the default folder');
  silent(
    bare(checkout({ skill: false }).script),
    'no skill and no report folder in the default place',
  );
});

test('a report dated in the future (a skewed clock) is not stale', () => {
  silent(run(reviewsDir({ '2026-11-07': -2 * DAY })), 'future report');
  silent(
    run(reviewsDir({ '2026-11-15': -9 * DAY })),
    'a report dated more than a week ahead is still not stale',
  );
});

test("it reads a folder listing, each report's date and whether the skill file exists, and nothing else: no transcripts, no other modules", () => {
  const source = readFileSync(reminder, 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map(
    (m) => m[1],
  );
  assert.ok(imports.length > 0);
  assert.ok(
    imports.every((m) => m.startsWith('node:')),
    `only built-in modules, so it starts fast: ${imports}`,
  );
  const code = source
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  assert.doesNotMatch(
    code,
    /\.jsonl|\.claude[\\/]projects|projects['"`]|transcript|readFileSync|createReadStream|writeFileSync|appendFile|mkdirSync|\bunlink|\brename/i,
  );
  assert.match(code, /readdirSync/);
  assert.match(code, /statSync/);
});
