// Case table for env-shell-guard.sh: which shell commands must ask (they
// write a .env secrets file), which must stay silent, and which get the
// "could not read the command" ask.
// Run: node .claude/hooks/tests/env-shell-guard.test.mjs [path/to/env-shell-guard.sh]
// Pass a copy of an older hook to check that a change keeps every decision.
// It spawns the hook from Node, as Claude Code does: Git Bash behaves
// differently there (no /dev/stdin), so don't swap in a bash-to-bash pipe.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook =
  process.argv[2] ??
  join(dirname(fileURLToPath(import.meta.url)), '..', 'env-shell-guard.sh');
const cwd = 'F:/dev/strike-calculator';
const big = 'x'.repeat(100 * 1024);

// [name, tool, command, want]; tool null = empty payload, command null = no command
const cases = [
  ['plain git', 'Bash', 'git rev-parse HEAD', 'silent'],
  ['empty payload', null, null, 'silent'],
  ['append to secret', 'Bash', 'echo X >> .env.local', 'ask'],
  ['upper-case secret', 'Bash', 'echo X > .ENV.LOCAL', 'ask'],
  ['tee to secret', 'Bash', 'echo X | tee -a .env.local', 'ask'],
  ['nested bash -c', 'Bash', 'bash -c "echo X > .env.local"', 'ask'],
  ['vercel env pull', 'Bash', 'vercel env pull', 'ask'],
  ['secret onto template', 'Bash', 'cp .env.local .env.example', 'ask'],
  [
    'python writes secret',
    'Bash',
    `python3 -c "open('.env.local','w').write('x')"`,
    'ask',
  ],
  ['write template', 'Bash', 'echo X > .env.example', 'silent'],
  ['read secret', 'Bash', 'cat .env.local', 'silent'],
  ['read template', 'Bash', 'cat .env.example', 'silent'],
  [
    'heredoc body names secret',
    'Bash',
    "cat <<'EOF' > notes.txt\nsee .env.local\nEOF",
    'silent',
  ],
  [
    '100 KB heredoc, no .env',
    'Bash',
    `cat <<'EOF' > notes.txt\n${big}\nEOF`,
    'silent',
  ],
  [
    '100 KB heredoc into secret',
    'Bash',
    `cat <<'EOF' > .env.local\n${big}\nEOF`,
    'ask',
  ],
  ['PowerShell write secret', 'PowerShell', 'Set-Content .env.local x', 'ask'],
  ['PowerShell read secret', 'PowerShell', 'Get-Content .env.local', 'silent'],
  ['no command, names .env', 'Bash', null, 'unreadable'],
];

function payload(tool, command, withId = true) {
  if (tool === null) return '';
  const p = { session_id: 'test', tool_name: tool, cwd };
  if (withId) p.tool_use_id = 'toolu_test';
  p.tool_input =
    command === null
      ? { description: 'see .env.local' }
      : { command, description: 'test' };
  return JSON.stringify(p);
}

function decide(hookPath, input) {
  const r = spawnSync('bash', [hookPath], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (r.status !== 0) return `exit ${r.status}`;
  if (r.stderr.trim()) return 'stderr';
  if (/could not read the command/.test(r.stdout)) return 'unreadable';
  if (/writes a \.env secrets file/.test(r.stdout)) return 'ask';
  return r.stdout.trim() ? 'other' : 'silent';
}

let failed = 0;
const check = (name, want, got) => {
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: want ${want}, got ${got}`);
};

for (const [name, tool, command, want] of cases) {
  check(name, want, decide(hook, payload(tool, command)));
}
// The decision must not depend on the timing log's inputs.
check(
  'append to secret, no tool_use_id',
  'ask',
  decide(hook, payload('Bash', 'echo X >> .env.local', false)),
);
const bare = mkdtempSync(join(tmpdir(), 'esg-'));
try {
  for (const f of [
    'env-shell-guard.sh',
    'env-shell-guard.py',
    '_hook-lib.sh',
  ]) {
    copyFileSync(join(dirname(hook), f), join(bare, f));
  }
  const copy = join(bare, 'env-shell-guard.sh');
  check(
    'no logs/ dir: plain git',
    'silent',
    decide(copy, payload('Bash', 'git status')),
  );
  check(
    'no logs/ dir: append to secret',
    'ask',
    decide(copy, payload('Bash', 'echo X >> .env.local')),
  );
} finally {
  rmSync(bare, { recursive: true, force: true });
}

const total = cases.length + 3;
console.log(failed ? `${failed} of ${total} failed` : `all ${total} passed`);
process.exit(failed ? 1 : 0);
