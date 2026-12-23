import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from '../lib/redact.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ctToUtc = join(root, 'stubs', 'ct-to-utc.mjs');
const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const run = (script, args, input) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', input });

test('ct-to-utc takes the offset from the date: CDT is 5 hours, CST is 6', () => {
  const cases = [
    ['09:50', '2026-10-30', '14:50 UTC 2026-10-30 (CDT, UTC-5)'], // before the clocks went back
    ['09:50', '2026-11-06', '15:50 UTC 2026-11-06 (CST, UTC-6)'], // after: the 11-04 wake-up used 5 hours here
    ['08:36', '2026-11-04', '14:36 UTC 2026-11-04 (CST, UTC-6)'],
    ['09:50', '2026-07-15', '14:50 UTC 2026-07-15 (CDT, UTC-5)'],
    ['19:30', '2026-11-06', '01:30 UTC 2026-11-07 (CST, UTC-6)'], // crosses midnight UTC
  ];
  for (const [time, day, want] of cases) {
    const r = run(ctToUtc, [time, day]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `${time} CT ${day} = ${want}`);
  }
});

test('ct-to-utc is right on both sides of a clock change, on the day itself', () => {
  const hhmm = (time, day) => run(ctToUtc, [time, day, '--hhmm']).stdout.trim();
  // 2026-11-01: 02:00 CDT becomes 01:00 CST (07:00 UTC).
  assert.equal(hhmm('00:30', '2026-11-01'), '0530'); // still CDT
  assert.equal(hhmm('08:00', '2026-11-01'), '1400'); // CST
  // 2026-03-08: 02:00 CST becomes 03:00 CDT (08:00 UTC).
  assert.equal(hhmm('01:00', '2026-03-08'), '0700'); // still CST
  assert.equal(hhmm('09:00', '2026-03-08'), '1400'); // CDT
  // The two odd wall times, as the script's header says: the hour that happens twice gets CST, and a time that does not exist comes out an hour later.
  assert.equal(hhmm('01:30', '2026-11-01'), '0730');
  assert.equal(hhmm('02:30', '2026-03-08'), '0830');
  assert.equal(
    hhmm('09:00', '2028-02-29'),
    '1500',
    'a real leap day is accepted',
  );
});

test('ct-to-utc with no date uses today in Central time, and refuses a bad time or date', () => {
  const today = run(ctToUtc, ['12:00']);
  assert.equal(today.status, 0);
  assert.match(
    today.stdout.trim(),
    /^12:00 CT \d{4}-\d{2}-\d{2} = \d{2}:00 UTC \d{4}-\d{2}-\d{2} \((?:CDT, UTC-5|CST, UTC-6)\)$/,
  );
  for (const bad of [
    ['25:00'],
    ['24:00'],
    ['9'],
    ['09:60'],
    ['09:50', '11/06/2026'],
    ['09:50', '2026-13-01'],
    ['09:50', '2026-02-30'],
    ['09:50', '2026-02-29'],
    ['09:50', '2026-04-31'],
    ['09:50', '2026-00-10'],
    ['09:50', '2026-11-00'],
    [],
  ]) {
    const r = run(ctToUtc, bad);
    assert.equal(r.status, 2, `${bad.join(' ')} is refused`);
    assert.match(r.stderr, /usage/);
  }
});

/** The hook as it is installed: .claude/hooks/pipe-exit-guard.mjs beside .claude/scripts/weekly-review/lib. */
function installGuard() {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-review-stub-'));
  scratch.push(dir);
  const lib = join(dir, '.claude', 'scripts', 'weekly-review', 'lib');
  mkdirSync(lib, { recursive: true });
  mkdirSync(join(dir, '.claude', 'hooks'), { recursive: true });
  for (const f of readdirSync(join(root, 'lib')))
    copyFileSync(join(root, 'lib', f), join(lib, f));
  const hook = join(dir, '.claude', 'hooks', 'pipe-exit-guard.mjs');
  copyFileSync(join(root, 'stubs', 'pipe-exit-guard.mjs'), hook);
  return { hook, dir };
}

const payload = (command) =>
  JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
  });

test('the pipe guard denies a gate piped through a filter before &&, and says why', () => {
  const { hook } = installGuard();
  const r = run(
    hook,
    [],
    payload('npm run review | tail -3 && git commit -m x'),
  );
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    out.hookSpecificOutput.permissionDecisionReason,
    /hides the step's exit code/,
  );
});

test('the pipe guard stays silent for commands that are fine, or that it cannot read', () => {
  const { hook } = installGuard();
  for (const input of [
    payload('npm run review && git commit -m x'),
    payload('set -o pipefail; npm run review | tail -3 && git commit -m x'),
    payload('git log --oneline | head -3 && echo done'),
    payload('echo a | grep a && echo b'),
    payload('ls'),
    JSON.stringify({ tool_input: {} }),
    'not json',
    '',
  ]) {
    const r = run(hook, [], input);
    assert.equal(r.status, 0, 'always exits 0: it fails open');
    assert.equal(r.stdout, '', `no output for ${input.slice(0, 60)}`);
  }
});

test('the pipe guard fails open when the matcher cannot be loaded', () => {
  const { hook, dir } = installGuard();
  rmSync(join(dir, '.claude', 'scripts'), { recursive: true, force: true });
  const r = run(
    hook,
    [],
    payload('npm run review | tail -3 && git commit -m x'),
  );
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('the stubs are not changed by the masker, so they reach the proposals file as written', () => {
  for (const name of ['ct-to-utc.mjs', 'pipe-exit-guard.mjs']) {
    const text = readFileSync(join(root, 'stubs', name), 'utf8');
    assert.equal(
      redact(text),
      text,
      `${name} has nothing the masker would rewrite`,
    );
  }
});
