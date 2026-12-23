// Tests for pipe-exit-guard.sh (the bash fast exit) and pipe-exit-guard.mjs (the matcher call), run the way
// Claude Code runs a hook: the real .sh through bash, a JSON payload on stdin.
// Run: node --test .claude/hooks/tests/pipe-exit-guard.test.mjs
// It spawns the hook from Node, as env-shell-guard.test.mjs does: Git Bash behaves differently there.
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = dirname(fileURLToPath(import.meta.url));
const hooksDir = join(testsDir, '..');
const hook = join(hooksDir, 'pipe-exit-guard.sh');
const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pipe-exit-guard-'));
  scratch.push(dir);
  return dir;
};

const payload = (command) =>
  JSON.stringify({
    session_id: 'test',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command, description: 'test' },
  });
const run = (input, { script = hook, cwd = testsDir } = {}) =>
  spawnSync('bash', [script], {
    input,
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });

const denied = (r, what) => {
  assert.equal(
    r.status,
    0,
    `${what}: a deny is exit 0, with the decision on stdout`,
  );
  assert.equal(r.stderr, '', what);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse', what);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', what);
  assert.match(
    out.hookSpecificOutput.permissionDecisionReason,
    /^pipe-exit-guard: .*hides the step's exit code/,
    what,
  );
};
const silent = (r, what) => {
  assert.equal(r.status, 0, `${what}: always exits 0`);
  assert.equal(r.stdout, '', `${what}: no decision on stdout`);
  assert.equal(r.stderr, '', `${what}: nothing on stderr`);
};

test('a piped git or gate step before && is denied, with the reason in the JSON', () => {
  for (const command of [
    'git rebase --continue | tail -2 && git add x',
    'npm run review | tail -3 && git commit -m x',
    'git push origin HEAD:main 2>&1 | tail -3 && git log -1',
    'git branch -D x | tail -1 && echo ok', // a subcommand that looks in one form and writes in another
  ]) {
    denied(run(payload(command)), command);
  }
});

test('the reason says how to fix it', () => {
  const out = JSON.parse(
    run(payload('npm run review | tail -3 && git commit -m x')).stdout,
  );
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.match(
    reason,
    /Run the step bare, or use set -o pipefail, or check \$\{PIPESTATUS\[0\]\}/,
  );
});

test('commands the matcher accepts, with or without a pipe, print nothing', () => {
  for (const command of [
    'git log --oneline | head -3 && git status', // a look-only git step: its exit code is not the point
    'npm run review | tail -3; echo done', // `;` ends the chain
    'set -o pipefail; npm run review | tail -3 && git commit -m x',
    'git commit -m "a | b" && git push', // the pipe is inside quotes
    'npm run review || echo failed && git status', // `||` is not a pipe
    'ls | wc -l',
    'echo hi',
    'git branch -a | tail -3 && echo ok', // the look-only form of the same subcommand
  ]) {
    silent(run(payload(command)), command);
  }
});

test('a pipe with nothing after it to chain on, and an && before the pipe, both pass the matcher', () => {
  silent(run(payload('npm run review | tail -3')), 'pipe, no &&');
  silent(
    run(payload('cd x && npm run review | tail -3')),
    '&& before the pipe, none after',
  );
});

test('it fails open: malformed JSON, no command, an empty payload', () => {
  silent(run(''), 'empty stdin');
  silent(run('not json'), 'no pipe, no &&');
  // These reach Node, because the raw text holds a pipe and then &&, and the JSON parse or the shape check lets them through.
  silent(
    run(
      '{ "tool_input": { "command": "npm run review | tail -3 && git commit" ',
    ),
    'truncated JSON that holds a pipe and &&',
  );
  silent(
    run('npm run review | tail -3 && git commit -m x'),
    'bare text, not JSON, that holds a pipe and &&',
  );
  silent(
    run(
      JSON.stringify({
        tool_input: { description: 'npm run review | tail -3 && git commit' },
      }),
    ),
    'no command',
  );
  silent(
    run(
      JSON.stringify({
        tool_input: { command: ['npm run review | tail -3 && git commit'] },
      }),
    ),
    'a command that is not a string',
  );
  silent(run(JSON.stringify(null)), 'null');
});

test('it fails open when the matcher is missing, and still denies with it', () => {
  const dir = temp();
  mkdirSync(join(dir, 'hooks'));
  for (const f of ['pipe-exit-guard.sh', 'pipe-exit-guard.mjs'])
    copyFileSync(join(hooksDir, f), join(dir, 'hooks', f));
  const copy = join(dir, 'hooks', 'pipe-exit-guard.sh');
  const command = payload('npm run review | tail -3 && git commit -m x');
  silent(run(command, { script: copy }), 'no ../scripts beside the copy');
  // The same copy with the matcher in place denies, so the silence above is the missing file and not the copy.
  const lib = join(dir, 'scripts', 'weekly-review', 'lib');
  mkdirSync(lib, { recursive: true });
  const realLib = join(hooksDir, '..', 'scripts', 'weekly-review', 'lib');
  for (const f of readdirSync(realLib))
    copyFileSync(join(realLib, f), join(lib, f));
  denied(run(command, { script: copy }), 'matcher present');
});

test('it fails open when node cannot run the .mjs at all (a syntax error in it)', () => {
  const dir = temp();
  copyFileSync(hook, join(dir, 'pipe-exit-guard.sh'));
  writeFileSync(join(dir, 'pipe-exit-guard.mjs'), 'this is not javascript (\n');
  const r = run(payload('npm run review | tail -3 && git commit -m x'), {
    script: join(dir, 'pipe-exit-guard.sh'),
  });
  assert.equal(r.status, 0, 'the wrapper exits 0 whatever node does');
  assert.equal(r.stdout, '');
});

test('Node starts only for a payload that holds a pipe and then &&, and gets the payload unchanged on stdin', () => {
  const dir = temp();
  copyFileSync(hook, join(dir, 'pipe-exit-guard.sh'));
  const seen = join(dir, 'seen.txt');
  // A stand-in for the .mjs that records what it was given, so the test sees whether the wrapper started it.
  writeFileSync(
    join(dir, 'pipe-exit-guard.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(seen)}, readFileSync(0, 'utf8'));\n`,
  );
  const copy = join(dir, 'pipe-exit-guard.sh');
  const started = (command) => {
    rmSync(seen, { force: true });
    const r = run(payload(command), { script: copy });
    assert.equal(r.status, 0, command);
    return existsSync(seen);
  };
  for (const command of [
    'ls',
    'echo hi',
    'ls | wc -l',
    'cd x && npm run review | tail -3',
    'git status && git log',
  ]) {
    assert.equal(started(command), false, `${command} never reaches Node`);
  }
  for (const command of [
    'npm run review | tail -3 && git commit -m x',
    'a || b && c',
  ]) {
    assert.equal(
      started(command),
      true,
      `${command} goes to Node, which decides`,
    );
    assert.equal(
      readFileSync(seen, 'utf8'),
      payload(command),
      'the payload arrives whole, on stdin',
    );
  }
});

test('it works from the repo root, from a subdirectory, and from a folder far away, by relative or absolute path', () => {
  const repoRoot = join(hooksDir, '..', '..');
  const command = payload('npm run review | tail -3 && git commit -m x');
  denied(run(command, { cwd: repoRoot }), 'repo root, absolute path');
  denied(run(command, { cwd: hooksDir }), 'the hooks folder');
  denied(run(command, { cwd: testsDir }), 'a subdirectory');
  denied(
    run(command, {
      cwd: join(hooksDir, '..', 'scripts', 'weekly-review', 'lib'),
    }),
    'a deeper subdirectory',
  );
  denied(run(command, { cwd: tmpdir() }), 'a folder outside the repo');
  denied(
    run(command, { cwd: testsDir, script: join('..', 'pipe-exit-guard.sh') }),
    'relative path from the tests folder',
  );
  denied(
    run(command, { cwd: hooksDir, script: './pipe-exit-guard.sh' }),
    'relative path from the hooks folder',
  );
  denied(
    run(command, { cwd: tmpdir(), script: hook.replaceAll('\\', '/') }),
    'forward-slash absolute path, as settings.json writes it',
  );
});
