// Case table for spec-review-reminder.sh (PostToolUse on Write): which paths
// get the spec-reviewer reminder, which stay silent, and that settings.json
// wires it to Write only (fixes after a review are Edits and need no new one).
// Run: node .claude/hooks/tests/spec-review-reminder.test.mjs [path/to/hook.sh]
// A copy must sit in a folder laid out like .claude/ (hooks/ + settings.json),
// with _spec-review-lib.sh beside it. The recording of the Write in the review
// log is tested in spec-review-gate.test.mjs.
// Windows paths are built with BS so no escaping can drop a backslash.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook =
  process.argv[2] ??
  join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'spec-review-reminder.sh',
  );
const BS = String.fromCharCode(92);
// The hook records a Write in the review log only when CLAUDE_PROJECT_DIR is
// set. Claude's own Bash tool doesn't set it, so the hook is run without it
// here, and no run of this script can write to the real log.
const env = { ...process.env };
delete env.CLAUDE_PROJECT_DIR;
const win = (...parts) => ['F:', 'dev', 'strike-calculator', ...parts].join(BS);
const fwd = (...parts) =>
  ['F:', 'dev', 'strike-calculator', ...parts].join('/');

// [name, file_path, want]; file_path null = tool_input has no file_path
const cases = [
  [
    'Windows spec',
    win('docs', 'superpowers', 'specs', '2026-11-20-x-design.md'),
    'spec',
  ],
  ['spec', fwd('docs', 'superpowers', 'specs', 'foo-2026-11-20.md'), 'spec'],
  [
    'spec in a worktree',
    win('.worktrees', 'w', 'docs', 'superpowers', 'specs', 'a.md'),
    'spec',
  ],
  [
    'Windows plan',
    win('docs', 'superpowers', 'plans', '2026-11-20-x.md'),
    'plan',
  ],
  [
    'plan in a worktree',
    fwd('.worktrees', 'w', 'docs', 'superpowers', 'plans', 'b.md'),
    'plan',
  ],
  ['scratch report', fwd('docs', 'tmp', 'report.md'), 'silent'],
  ['other superpowers doc', fwd('docs', 'superpowers', 'README.md'), 'silent'],
  [
    'non-markdown in specs',
    fwd('docs', 'superpowers', 'specs', 'data.json'),
    'silent',
  ],
  ['code file', win('src', 'App.tsx'), 'silent'],
  ['no file_path', null, 'silent'],
];

function payload(filePath) {
  const input =
    filePath === null
      ? { content: 'x' }
      : { file_path: filePath, content: 'x' };
  return JSON.stringify({
    session_id: 'test',
    tool_use_id: 'toolu_test',
    hook_event_name: 'PostToolUse',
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
    env,
  });
  if (r.status !== 0) return `exit ${r.status}`;
  if (r.stderr.trim()) return 'stderr';
  if (!r.stdout.trim()) return 'silent';
  let ctx;
  try {
    ctx = JSON.parse(r.stdout).hookSpecificOutput;
  } catch {
    return 'not JSON';
  }
  if (ctx?.hookEventName !== 'PostToolUse') return 'wrong event';
  const msg = ctx.additionalContext ?? '';
  if (!/spec-reviewer agent \(model opus\)/.test(msg)) return 'no agent named';
  if (/^You wrote the plan /.test(msg) && /spec it implements/.test(msg))
    return 'plan';
  if (/^You wrote the spec /.test(msg)) return 'spec';
  return 'other';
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
check('empty payload', 'silent', decide(''));
// The hook reads file_path with a regex over the raw JSON. A file_path key
// inside the written content arrives with escaped quotes and must not match.
const tricky = JSON.stringify({
  tool_name: 'Write',
  tool_input: {
    content: '{"file_path": "F:/x/docs/superpowers/specs/decoy.md"}',
    file_path: win('src', 'App.tsx'),
  },
});
check('file_path key inside the content', 'silent', decide(tricky));
check('malformed JSON', 'silent', decide('{"tool_input": {"file_path": '));

// The reminder's path is relative to the repo, so a worktree spec names its
// own docs/ path rather than the whole absolute path.
const rel = spawnSync('bash', [hook], {
  input: payload(fwd('docs', 'superpowers', 'specs', 'rel.md')),
  encoding: 'utf8',
  timeout: 30_000,
  env,
});
check(
  'names the doc by its path',
  true,
  /docs\/superpowers\/specs\/rel\.md/.test(rel.stdout),
);

// Without CLAUDE_PROJECT_DIR the hook still reminds but records nothing. Run on
// a temp copy laid out like .claude/ with a state/ folder, since a check on the
// real log would race other sessions. The path starts with "/", so a hook that
// read the missing variable as an empty prefix would record it.
const tmp = mkdtempSync(join(tmpdir(), 'srr-'));
try {
  const hooks = join(tmp, '.claude', 'hooks');
  mkdirSync(hooks, { recursive: true });
  mkdirSync(join(tmp, '.claude', 'state'));
  copyFileSync(hook, join(hooks, 'spec-review-reminder.sh'));
  copyFileSync(
    join(dirname(hook), '_spec-review-lib.sh'),
    join(hooks, '_spec-review-lib.sh'),
  );
  const copy = spawnSync('bash', [join(hooks, 'spec-review-reminder.sh')], {
    input: payload('/work/proj/docs/superpowers/specs/nolog.md'),
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  check(
    'writes no log without CLAUDE_PROJECT_DIR: still reminds',
    true,
    /spec-reviewer agent/.test(copy.stdout),
  );
  check(
    'writes no log without CLAUDE_PROJECT_DIR',
    false,
    existsSync(join(tmp, '.claude', 'state', 'spec-reviews.tsv')),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// Wired to Write only, through an `if` that covers docs/superpowers/.
const settings = JSON.parse(
  readFileSync(join(dirname(hook), '..', 'settings.json'), 'utf8'),
);
const groups = (settings.hooks?.PostToolUse ?? []).filter((g) =>
  (g.hooks ?? []).some((h) =>
    h.command?.includes('/hooks/spec-review-reminder.sh'),
  ),
);
check('configured in one PostToolUse group', 1, groups.length);
check('that group matches Write only', 'Write', groups[0]?.matcher);
const entry = groups[0]?.hooks.find((h) =>
  h.command?.includes('/hooks/spec-review-reminder.sh'),
);
check(
  'its if covers docs/superpowers/',
  'Write(//**/docs/superpowers/**)',
  entry?.if,
);
// At 5 s the hook missed most Writes on a busy box (46 bash and 90 node
// processes running); bash start alone outran the limit. Same fix as the env
// guards' 30 s.
check('its timeout is at least 30 s', true, entry?.timeout >= 30);

console.log(failed ? `${failed} of ${total} failed` : `all ${total} passed`);
process.exit(failed ? 1 : 0);
