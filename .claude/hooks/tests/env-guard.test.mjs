// Case table for env-guard.sh (the Edit/Write guard): which file paths must
// ask (a .env secrets file), which must stay silent, and which get the
// "could not read the file path" ask. Also pins the two causes of its 10-29
// timeouts: python start-up and a timeout below the shell guard's.
// Run: node .claude/hooks/tests/env-guard.test.mjs [path/to/env-guard.sh]
// A copy must sit in a folder laid out like .claude/ (hooks/ + settings.json).
// It spawns the hook from Node, as Claude Code does. Windows paths are built
// with BS so no shell or JS escaping can drop a backslash: a mangled
// "F:devx.env.example" has no "/" and reads as a secret, which is how a
// 10-29 hand repro wrongly blamed the classifier.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook =
  process.argv[2] ??
  join(dirname(fileURLToPath(import.meta.url)), '..', 'env-guard.sh');
const BS = String.fromCharCode(92);
const win = (...parts) => ['F:', 'dev', 'strike-calculator', ...parts].join(BS);
const fwd = (...parts) =>
  ['F:', 'dev', 'strike-calculator', ...parts].join('/');

// [name, file_path, want]; file_path null = tool_input has no file_path
const cases = [
  ['Windows template', win('.env.example'), 'silent'],
  [
    'Windows template in a worktree',
    win('.worktrees', 'plugin-gap', '.env.example'),
    'silent',
  ],
  ['template', fwd('.env.template'), 'silent'],
  ['sample', fwd('.env.sample'), 'silent'],
  ['Windows secret', win('.env.local'), 'ask'],
  ['secret', fwd('.env'), 'ask'],
  ['upper-case Windows secret', win('.ENV.LOCAL'), 'ask'],
  ['prefixed secret', fwd('prod.env.local'), 'ask'],
  ['envrc', fwd('.envrc'), 'ask'],
  ['Windows code file', win('src', 'process.env.ts'), 'silent'],
  ['doc file', fwd('docs', 'foo.env.md'), 'silent'],
  ['no file_path', null, 'unreadable'],
];

function payload(filePath) {
  const input =
    filePath === null
      ? { content: 'x' }
      : { file_path: filePath, content: 'x' };
  return JSON.stringify({
    session_id: 'test',
    tool_use_id: 'toolu_test',
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    cwd: 'F:/dev/strike-calculator',
    tool_input: input,
  });
}

function decide(input) {
  const r = spawnSync('bash', [hook], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (r.status !== 0) return `exit ${r.status}`;
  if (r.stderr.trim()) return 'stderr';
  if (/could not read the file path/.test(r.stdout)) return 'unreadable';
  if (/this is a \.env secrets file/.test(r.stdout)) return 'ask';
  return r.stdout.trim() ? 'other' : 'silent';
}

let failed = 0;
let total = 0;
const check = (name, want, got) => {
  total++;
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: want ${want}, got ${got}`);
};

for (const [name, filePath, want] of cases)
  check(name, want, decide(payload(filePath)));
check('empty payload', 'unreadable', decide(''));
check('malformed JSON', 'unreadable', decide('{"tool_input": {"file_path": '));

// -I still runs the .pth files in the global site-packages; on this box
// pip_system_certs.pth alone costs ~450 ms per start. -S skips them, in
// every hook but market-hours.sh, whose zoneinfo needs tzdata from there.
const hooksDir = dirname(hook);
const pyCalls = (f) =>
  readFileSync(join(hooksDir, f), 'utf8')
    .split('\n')
    .filter((l) => /^[^#]*\bpython3?\s/.test(l));
check(
  '_hook-lib.sh runs python3 at least once',
  true,
  pyCalls('_hook-lib.sh').length > 0,
);
for (const f of readdirSync(hooksDir).filter((n) => n.endsWith('.sh'))) {
  const want =
    f === 'market-hours.sh'
      ? /python3 -I -X utf8\b/
      : /python3 -I -S -X utf8\b/;
  for (const l of pyCalls(f))
    check(`${f} python3 flags: ${l.trim()}`, true, want.test(l));
}
// market-hours.sh swallows its own errors and prints nothing, so a missing
// tzdata would only show as a silently absent status line.
const market = spawnSync('bash', [join(hooksDir, 'market-hours.sh')], {
  input: '',
  encoding: 'utf8',
  timeout: 30_000,
});
check(
  'market-hours.sh prints its status line',
  true,
  /^Market: /.test(market.stdout),
);

// Both guards stall the same way when the machine is busy, so env-guard gets
// the shell guard's timeout. Reads the settings.json one level above hooks/.
const settings = JSON.parse(
  readFileSync(join(dirname(hook), '..', 'settings.json'), 'utf8'),
);
const timeouts = (script) =>
  (settings.hooks?.PreToolUse ?? [])
    .flatMap((g) => g.hooks ?? [])
    .filter((h) => h.command?.includes(`/hooks/${script}`))
    .map((h) => h.timeout);
const shellTimeout = timeouts('env-shell-guard.sh')[0];
const guardTimeouts = timeouts('env-guard.sh');
check('env-guard is configured for Edit and Write', 2, guardTimeouts.length);
for (const t of guardTimeouts) {
  check('env-guard timeout matches env-shell-guard', shellTimeout, t);
  check('env-guard timeout is at least 30 s', true, t >= 30);
}

console.log(failed ? `${failed} of ${total} failed` : `all ${total} passed`);
process.exit(failed ? 1 : 0);
