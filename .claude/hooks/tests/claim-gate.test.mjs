// Tests for claim-gate.mjs, run the way Claude Code runs a hook: the real file through Node, a JSON payload on stdin.
// Each case builds a temp tree in the shape of a real session: <session>.jsonl, and beside it
// <session>/subagents/agent-<agent_id>.jsonl (the agent's own transcript) and agent-<agent_id>.meta.json. The rows
// copy the shape of real ones (assistant row with one tool_use block, user row with its tool_result, the
// api-request-blob rows that repeat both, attachments); no real content is used.
// Run: node --test .claude/hooks/tests/claim-gate.test.mjs
// Spec: docs/superpowers/specs/2026-12-10-brief-claim-gate-design.md (Phases, "1. The hook": one test or more per table row).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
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
import { fileURLToPath } from 'node:url';

const hook = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'claim-gate.mjs',
);
const root = mkdtempSync(join(tmpdir(), 'claim-gate-'));
after(() => rmSync(root, { recursive: true, force: true }));

const REPO = 'F:\\dev\\strike-calculator';
const SRC_FILE = `${REPO}\\src\\a.ts`; // an edit target that no exemption covers
const CLAIMS_FILE = `${REPO}\\.worktrees\\x\\task-1-claims.md`; // not under .superpowers/ or the temp folder
const WIDGET = `${REPO}\\api\\_lib\\widget.ts`; // a file the fixture agent can read
const GADGET = `${REPO}\\api\\_lib\\gadget.ts`;

// --- fixture transcripts -----------------------------------------------------------------------------------------
let seq = 0;
const envelope = (agentId, type) => ({
  parentUuid: null,
  isSidechain: true,
  agentId,
  type,
  uuid: `uuid-${seq++}`,
  timestamp: '2026-12-10T08:00:00.000Z',
  userType: 'external',
  sessionId: 'sess',
  gitBranch: 'x',
});
const promptRow = (agentId) => ({
  ...envelope(agentId, 'user'),
  promptId: 'p',
  message: { role: 'user', content: 'Do the task.' },
});
const useRow = (agentId, id, name, input) => ({
  ...envelope(agentId, 'assistant'),
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id, name, input, caller: { type: 'direct' } },
    ],
  },
});
// A success has no is_error on a Read and is_error: false on a shell call, as in real rows; a failure has is_error: true.
const resultRow = (agentId, id, name, ok) => ({
  ...envelope(agentId, 'user'),
  message: {
    role: 'user',
    content: [
      {
        tool_use_id: id,
        type: 'tool_result',
        content: ok ? 'fine' : 'File does not exist.',
        ...(ok
          ? name === 'Read'
            ? {}
            : { is_error: false }
          : { is_error: true }),
      },
    ],
  },
});
const blobRow = (agentId, role, content) => ({
  type: 'api-request-blob',
  sessionId: 'sess',
  agentId,
  hash: 'h',
  message: { role, content },
});
const attachmentRow = (agentId) => ({
  ...envelope(agentId, 'attachment'),
  attachment: { type: 'x' },
});
const lines = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

// The steps are { name, input, ok }. Each becomes an assistant row, its user result row, and the noise rows real transcripts hold.
const rowsFor = (agentId, steps) => {
  const rows = [promptRow(agentId), attachmentRow(agentId)];
  steps.forEach((step, i) => {
    const id = `toolu_${i}`;
    const ok = step.ok !== false;
    const use = useRow(agentId, id, step.name, step.input);
    const result = resultRow(agentId, id, step.name, ok);
    rows.push(
      blobRow(agentId, 'assistant', use.message.content),
      use,
      attachmentRow(agentId),
      blobRow(agentId, 'user', result.message.content),
      result,
    );
  });
  return rows;
};

const read = (file_path, ok) => ({ name: 'Read', input: { file_path }, ok });
const grep = (pattern, path, ok) => ({
  name: 'Grep',
  input: {
    pattern,
    ...(path ? { path } : {}),
    output_mode: 'content',
    '-n': true,
  },
  ok,
});
const sh = (command, ok) => ({
  name: 'Bash',
  input: { command, description: 'x' },
  ok,
});
const ps = (command, ok) => ({
  name: 'PowerShell',
  input: { command, description: 'x' },
  ok,
});
const claims = (content, file_path = CLAIMS_FILE, ok) => ({
  name: 'Write',
  input: { file_path, content },
  ok,
});
const edit = (file_path, ok) => ({
  name: 'Edit',
  input: { file_path, old_string: 'a', new_string: 'b' },
  ok,
});

let folders = 0;
/** A session folder with one agent's transcript and meta. transcript / meta: undefined = the default, null = no file, a string = that text. */
function world({
  agentId = 'a1b2c3d4e5f60718',
  meta,
  transcript,
  steps = [],
  rows,
} = {}) {
  const session = join(root, `s${folders++}`);
  mkdirSync(join(session, 'subagents'), { recursive: true });
  const base = join(session, 'subagents', `agent-${agentId}`);
  if (transcript !== null)
    writeFileSync(
      `${base}.jsonl`,
      transcript ?? lines(rows ?? rowsFor(agentId, steps)),
    );
  const metaText = meta === undefined ? { agentType: 'implementer' } : meta;
  if (metaText !== null)
    writeFileSync(
      `${base}.meta.json`,
      typeof metaText === 'string' ? metaText : JSON.stringify(metaText),
    );
  return { agentId, transcriptPath: `${session}.jsonl` };
}

// --- running the hook -------------------------------------------------------------------------------------------
const run = (input) =>
  spawnSync(process.execPath, [hook], {
    input,
    encoding: 'utf8',
    timeout: 60_000,
  });
const payloadOf = (
  w,
  {
    tool = 'Edit',
    file = SRC_FILE,
    content = 'x',
    type = 'implementer',
    agent = true,
    input,
  } = {},
) =>
  JSON.stringify({
    session_id: 'sess',
    transcript_path: w.transcriptPath,
    cwd: REPO,
    permission_mode: 'default',
    ...(agent ? { agent_id: w.agentId } : {}),
    ...(type ? { agent_type: type } : {}),
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input:
      input ??
      (tool === 'Write'
        ? { file_path: file, content }
        : { file_path: file, old_string: 'a', new_string: 'b' }),
    tool_use_id: 'toolu_now',
  });
const gate = (w, opts) => run(payloadOf(w, opts));
/** The hook's answer to Write-ing `content` to a claims.md, in a run that did `steps`. */
const list = (content, steps = [], opts = {}) =>
  gate(world({ steps }), {
    tool: 'Write',
    file: CLAIMS_FILE,
    content,
    ...opts,
  });
/** The hook's answer to an Edit of src, in a run that did `steps`. */
const editAfter = (steps, opts = {}) => gate(world({ steps }), opts);

const allowed = (r, what) => {
  assert.equal(r.status, 0, `${what}: exit 0`);
  assert.equal(r.stderr, '', `${what}: nothing on stderr`);
  assert.equal(
    r.stdout,
    '',
    `${what}: no decision and no message on stdout (${r.stdout})`,
  );
};
const denied = (r, what) => {
  assert.equal(
    r.status,
    0,
    `${what}: a deny is exit 0, with the decision on stdout`,
  );
  assert.equal(r.stderr, '', `${what}: nothing on stderr`);
  assert.ok(
    r.stdout.endsWith('\n') && r.stdout.indexOf('\n') === r.stdout.length - 1,
    `${what}: one line of JSON`,
  );
  const out = JSON.parse(r.stdout);
  assert.deepEqual(
    Object.keys(out),
    ['hookSpecificOutput'],
    `${what}: only a decision (${r.stdout})`,
  );
  assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), [
    'hookEventName',
    'permissionDecision',
    'permissionDecisionReason',
  ]);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(
    out.hookSpecificOutput.permissionDecision,
    'deny',
    `${what}: ${out.hookSpecificOutput.permissionDecisionReason}`,
  );
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.ok(
    reason.startsWith('claim-gate: '),
    `${what}: the reason starts with the hook name: ${reason}`,
  );
  return reason;
};
const allowedWithNotice = (r, what) => {
  assert.equal(r.status, 0, `${what}: exit 0`);
  assert.equal(r.stderr, '', `${what}: nothing on stderr`);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(
    Object.keys(out),
    ['systemMessage'],
    `${what}: a message and no decision (${r.stdout})`,
  );
  assert.match(out.systemMessage, /^claim-gate is off/, what);
  return out.systemMessage;
};

// --- who the hook acts on ---------------------------------------------------------------------------------------
test('allowed: the main session, a code-reviewer, and a named agent whose .meta.json says code-reviewer', () => {
  allowed(
    gate(world(), { agent: false, type: null }),
    'no agent_type and no agent_id (the main session)',
  );
  allowed(
    gate(world(), { agent: false, type: 'code-reviewer' }),
    'an agent_type but no agent_id',
  );
  allowed(
    gate(world({ meta: { agentType: 'code-reviewer' } }), {
      type: 'code-reviewer',
    }),
    'a code-reviewer',
  );
  allowed(
    gate(
      world({
        agentId: 'ar1-5555555555555555',
        meta: {
          agentType: 'r1',
          name: 'r1',
          spawnedAgentType: 'code-reviewer',
        },
      }),
      { type: 'r1' },
    ),
    'a named code-reviewer',
  );
  allowed(
    gate(world({ meta: { agentType: 'general-purpose' } }), { type: null }),
    'an agent_id with no agent_type, meta says general-purpose',
  );
});

test('denied: an implementer with no list, unnamed; and a named one whose type is in spawnedAgentType or in agentType', () => {
  const reason = denied(gate(world()), 'unnamed implementer');
  assert.match(reason, /no claims list/);
  denied(
    gate(
      world({
        agentId: 'ai1-0123456789abcdef',
        meta: { agentType: 'i1', name: 'i1', spawnedAgentType: 'implementer' },
      }),
      { type: 'i1' },
    ),
    'named, type in spawnedAgentType',
  );
  denied(
    gate(
      world({
        agentId: 'ai2-0123456789abcdef',
        meta: { agentType: 'implementer', name: 'i2' },
      }),
      { type: 'i2' },
    ),
    'named, type in agentType',
  );
  denied(
    gate(world({ meta: { agentType: 'implementer' } }), { type: null }),
    'implementer by meta alone, no agent_type',
  );
  denied(
    gate(world({ meta: { agentType: 'general-purpose' } }), {
      type: 'implementer',
    }),
    'implementer by agent_type, whatever the meta says',
  );
});

test('allowed: a tool the hook does not cover, even from an implementer with no list', () => {
  const w = world();
  for (const tool of ['Read', 'Bash', 'MultiEdit', 'NotebookEdit', 'Grep'])
    allowed(
      gate(w, { tool, input: { file_path: SRC_FILE, command: 'ls' } }),
      tool,
    );
});

// --- the edit rule ----------------------------------------------------------------------------------------------
test('allowed: an edit with no list under the temp folder, .superpowers/ or docs/tmp/', () => {
  const tmp = tmpdir();
  const exempt = [
    join(tmp, 'claude', 'scratchpad', 'notes.txt'),
    `${tmp.replaceAll('\\', '/')}/x/progress.log`,
    `${tmp.toUpperCase()}\\Y\\z.txt`,
    `${REPO}\\.worktrees\\w\\.superpowers\\sdd\\2026-12-10-brief\\task-1-progress.log`,
    `${REPO}/.worktrees/w/.superpowers/sdd/b/task-1-report.md`,
    `${REPO}\\docs\\tmp\\scratch.md`,
    `${REPO}/docs/tmp/deep/er/scratch.md`,
  ];
  const w = world();
  for (const file of exempt) {
    allowed(gate(w, { file }), `Edit ${file}`);
    allowed(gate(w, { tool: 'Write', file }), `Write ${file}`);
  }
});

test('denied: an edit with no list outside those folders, including paths that only look like them', () => {
  const tmp = tmpdir();
  const others = [
    SRC_FILE,
    `${REPO}\\docs\\superpowers\\specs\\a.md`,
    `${REPO}\\docs\\tmpfoo\\a.md`, // not a docs/tmp/ folder
    `${REPO}\\x.superpowers\\a.md`, // not a .superpowers/ folder
    `${REPO}\\superpowers\\a.md`,
    `${tmp}\\..\\src\\a.ts`, // climbs out of the temp folder
    `${tmp}-other\\a.ts`, // a sibling that shares the prefix
  ];
  const w = world();
  for (const file of others) denied(gate(w, { file }), file);
});

test('an edit after a successful list is allowed; after a denied one only, a different Write, or an Edit of the list, it is denied', () => {
  allowed(
    editAfter([claims('- none: comment only')]),
    'a successful list, then Edit',
  );
  allowed(
    editAfter([claims('- none: comment only')], { tool: 'Write' }),
    'a successful list, then Write',
  );
  allowed(
    editAfter([
      read(WIDGET),
      claims('- none: x', 'F:\\elsewhere\\notes\\claims.md'),
    ]),
    'the list may be anywhere',
  );
  denied(
    editAfter([claims('- none: x', CLAIMS_FILE, false)]),
    'only a denied list (its result has is_error: true)',
  );
  denied(
    editAfter([claims('- none: x', `${REPO}\\report.md`)]),
    'a successful Write of some other file',
  );
  denied(
    editAfter([edit(CLAIMS_FILE)]),
    'a successful Edit of a claims.md is not a list',
  );
  denied(
    editAfter([claims('- none: x', `${REPO}\\claims.txt`)]),
    'claims.txt does not end in claims.md',
  );
  denied(
    editAfter([claims('- none: x', `${REPO}\\claims.md.bak`)]),
    'claims.md.bak does not end in claims.md',
  );
  // An Edit of the list file is any other Edit: it needs a list first, and the list may be that same file.
  assert.match(
    denied(
      editAfter([], { file: CLAIMS_FILE }),
      'an Edit of a claims.md, no list yet',
    ),
    /no claims list/,
  );
  allowed(
    editAfter([claims('- none: x')], { file: CLAIMS_FILE }),
    'an Edit of the list itself, once it exists',
  );
});

// --- the list: what is accepted ---------------------------------------------------------------------------------
const OPENED = [
  read(WIDGET),
  read(GADGET),
  grep('frobnicate', `${REPO}\\api\\_lib\\gizmo.ts`),
  sh('cat F:/dev/strike-calculator/api/_lib/sprocket.ts'),
  ps('Get-Content -Path .\\api\\_lib\\doohickey.ts'),
  grep('detectWidgets|detectGadgets', null),
  sh('rg -n "needle one" api/ src/'),
  grep('alpha|beta', `${REPO}\\api`),
];

test('allowed: a list with every form in order, and `none` alone', () => {
  const content = [
    '# Claims',
    '',
    'Prose, ignored: it has a | pipe and says - true: nothing | here.',
    '1. a numbered line is not a bullet',
    '',
    '- true: widget defaults x to null | api/_lib/widget.ts',
    '- false: both gadgets cool down for 5 minutes | F:\\dev\\strike-calculator\\api\\_lib\\gadget.ts, api/_lib/widget.ts',
    '- true: gizmo is read by nothing else | api/_lib/gizmo.ts',
    '- true: sprocket exports twice | sprocket.ts',
    '- true: doohickey is private | doohickey.ts',
    '* true: star bullets are bullets | api/_lib/widget.ts',
    '    - true: so are indented ones | gadget.ts',
    '- true: nothing else calls detectWidgets | ran: detectWidgets, over api/ scripts/ src/',
    '- true: only one place spells it | ran: needle one, over api/ src/',
    '- true: neither name is used | ran: alpha|beta, over api/',
    '- unverified: 12 rows are mislabeled | needs a production query',
    '',
  ].join('\n');
  allowed(list(content, OPENED), 'every form');
  allowed(list('- none: the task only adds a comment', []), 'none alone');
  allowed(
    list(
      'Intro text.\n\n- none: nothing in the brief is about current code\n\nMore prose.\n',
      [],
    ),
    'none alone, with prose around it',
  );
});

test('a list is checked even where an edit would be exempt, and any claims.md name counts', () => {
  const exemptClaims = `${REPO}\\.worktrees\\w\\.superpowers\\sdd\\b\\task-1-claims.md`;
  denied(
    list('no bullets here', [], { file: exemptClaims }),
    'an invalid list under .superpowers/',
  );
  allowed(
    list('- none: x', [], { file: exemptClaims }),
    'a valid list under .superpowers/',
  );
  for (const file of [
    'claims.md',
    `${REPO}\\task-3-claims.md`,
    `${REPO}\\TASK-3-CLAIMS.MD`,
    `${tmpdir()}\\scratch\\claims.md`,
  ]) {
    denied(list('no bullets here', [], { file }), `invalid list at ${file}`);
    allowed(list('- none: x', [], { file }), `valid list at ${file}`);
  }
  // claims.txt is not a list: it is any other Write, so outside the exempt folders it needs a list, and inside them it is free.
  allowed(
    list('no bullets here', [], { file: `${REPO}\\docs\\tmp\\claims.txt` }),
    'claims.txt under docs/tmp/',
  );
});

// --- the list: what is refused -----------------------------------------------------------------------------------
test('denied: an empty list, an unknown verdict, a missing part after |, and none beside a claim', () => {
  const steps = [read(WIDGET)];
  assert.match(denied(list('', steps), 'empty content'), /no bullet/i);
  assert.match(
    denied(
      list('# Claims\n\nNothing yet.\n1. not a bullet\n', steps),
      'prose only',
    ),
    /no bullet/i,
  );
  assert.match(
    denied(
      gate(world({ steps }), {
        tool: 'Write',
        input: { file_path: CLAIMS_FILE },
      }),
      'no content at all',
    ),
    /no bullet/i,
  );
  assert.match(
    denied(
      gate(world({ steps }), {
        tool: 'Write',
        input: { file_path: CLAIMS_FILE, content: 5 },
      }),
      'content that is not text',
    ),
    /no bullet/i,
  );
  assert.match(
    denied(
      list('- maybe: widget is public | api/_lib/widget.ts', steps),
      'unknown verdict',
    ),
    /maybe/,
  );
  assert.match(
    denied(
      list('- plausible widget is public | api/_lib/widget.ts', steps),
      'no verdict',
    ),
    /verdict/,
  );
  assert.match(
    denied(
      list('- true widget is public | api/_lib/widget.ts', steps),
      'a verdict with no colon',
    ),
    /verdict is missing/,
  );
  // A star bullet and an indented one are bullets, so a bad one is refused.
  const good = '- true: x | api/_lib/widget.ts';
  denied(
    list(`${good}\n* true: x | api/_lib/gadget.ts`, steps),
    'a star bullet naming a file never opened',
  );
  denied(
    list(`${good}\n    - true: x | api/_lib/gadget.ts`, steps),
    'an indented bullet naming a file never opened',
  );
  denied(
    list(`${good}\n\t- true: x | api/_lib/gadget.ts`, steps),
    'a tab-indented bullet naming a file never opened',
  );
  assert.match(
    denied(
      list('- **true**: widget is public | api/_lib/widget.ts', steps),
      'a verdict in bold',
    ),
    /verdict/,
  );
  denied(
    list('- true: x | RAN: widget, over api/', [
      ...steps,
      grep('widget', null),
    ]),
    'RAN: is no marker, so the evidence is a name that was never opened',
  );
  denied(list('- true: widget is public', steps), 'true without |');
  denied(
    list('- true: widget is public |', steps),
    'true with an empty evidence',
  );
  denied(
    list('- false: widget is public |    ', steps),
    'false with blank evidence',
  );
  denied(
    list('- unverified: 12 rows are mislabeled', steps),
    'unverified without |',
  );
  denied(
    list('- unverified: 12 rows are mislabeled |', steps),
    'unverified with no why',
  );
  denied(list('- true: x | ran:', steps), 'a ran: with no text');
  assert.match(
    denied(
      list(
        '- none: nothing\n- true: widget is public | api/_lib/widget.ts',
        steps,
      ),
      'none before a claim',
    ),
    /none/,
  );
  denied(
    list(
      '- true: widget is public | api/_lib/widget.ts\n- none: nothing',
      steps,
    ),
    'none after a claim',
  );
  denied(list('- none: one\n- none: two', steps), 'two nones');
  denied(
    list(
      '- true: widget is public | api/_lib/widget.ts\n- maybe: x | y',
      steps,
    ),
    'one good bullet does not cover a bad one',
  );
});

test('the deny for a bad list says which bullet failed and why, then shows the format with an example', () => {
  const reason = denied(
    list('- true: fine | api/_lib/widget.ts\n- true: second | gadget.ts', [
      read(WIDGET),
    ]),
    'second bullet',
  );
  assert.match(reason, /bullet 2/);
  assert.match(reason, /gadget\.ts/);
  assert.doesNotMatch(reason, /bullet 1/);
  assert.match(reason, /claims\.md/);
  assert.match(reason, /- true: .* \| /, 'an example bullet');
  assert.match(reason, /ran:/);
  assert.match(reason, /unverified/);
  assert.match(reason, /- none:/);
  const none = denied(editAfter([]), 'no list yet');
  assert.match(none, /no claims list/);
  assert.match(none, /claims\.md/);
  assert.match(
    none,
    /- true: .* \| /,
    'the example, in the no-list message too',
  );
  // Both messages say when the calls have to happen and what a bulleted line means.
  for (const text of [reason, none]) {
    assert.match(text, /earlier turn than the list/);
    assert.match(text, /earlier turn than your first edit/);
    assert.match(text, /Every bulleted line .* is read as a claim/);
    assert.match(text, /plain prose/);
  }
});

test('the example bullet in the deny text is the one in agents/implementer.md, so the help and the agent text agree', () => {
  const example = /^ {2}e\.g\. (- true: .*)$/m.exec(
    denied(editAfter([]), 'no list yet'),
  )?.[1];
  assert.ok(example, 'the deny text has an e.g. bullet');
  const agent = readFileSync(
    join(dirname(hook), '..', 'agents', 'implementer.md'),
    'utf8',
  );
  assert.ok(
    agent.includes(example),
    `agents/implementer.md holds the bullet: ${example}`,
  );
});

test('a verdict may be in any letter case', () => {
  const steps = [read(WIDGET), grep('detectWidgets', null)];
  for (const verdict of ['True', 'TRUE', 'tRuE', 'False', 'FALSE'])
    allowed(list(`- ${verdict}: x | api/_lib/widget.ts`, steps), verdict);
  allowed(
    list('- Unverified: x | needs a production query', steps),
    'Unverified',
  );
  allowed(list('- NONE: the task only adds a comment', []), 'NONE');
  allowed(
    list('- True: x | ran: detectWidgets, over api/', steps),
    'True with a ran: search',
  );
  // The checks still apply to a capitalised verdict.
  denied(
    list('- True: x | api/_lib/gadget.ts', steps),
    'True, file never opened',
  );
  denied(list('- Unverified: x', steps), 'Unverified with no why');
  denied(
    list('- NONE: one\n- True: x | api/_lib/widget.ts', steps),
    'NONE beside a claim',
  );
  assert.match(
    denied(
      list('- Maybe: x | api/_lib/widget.ts', steps),
      'an unknown verdict in capitals',
    ),
    /"maybe" is unknown/,
  );
});

// --- the files a true or false bullet names ---------------------------------------------------------------------
test('a true bullet whose file was read, was the path of a search, or was named in a command is allowed; never opened is denied', () => {
  allowed(list('- true: x | api/_lib/widget.ts', [read(WIDGET)]), 'read');
  allowed(
    list('- true: x | api/_lib/widget.ts', [grep('x', WIDGET)]),
    'the path of a Grep',
  );
  allowed(
    list('- true: x | api/_lib/widget.ts', [
      sh('sed -n 1,40p api/_lib/widget.ts'),
    ]),
    'named in a Bash command',
  );
  allowed(
    list('- true: x | api/_lib/widget.ts', [
      ps('Get-Content api\\_lib\\widget.ts | Select -First 5'),
    ]),
    'named in a PowerShell command',
  );
  allowed(
    list('- true: x | api/_lib/widget.ts', [
      ps('Get-Content .\\API\\_LIB\\WIDGET.TS'),
    ]),
    'a command that spells the name in another case',
  );
  allowed(
    list('- false: x | api/_lib/widget.ts', [read(WIDGET)]),
    'a false bullet is held to the same rule',
  );
  denied(
    list('- true: x | api/_lib/widget.ts', [
      read(GADGET),
      grep('x', GADGET),
      sh('ls api/_lib'),
    ]),
    'never opened',
  );
  denied(
    list('- false: x | api/_lib/widget.ts', []),
    'a false bullet, never opened',
  );
  denied(
    list('- true: x | api/_lib/widget.ts', [
      grep('widget.ts', `${REPO}\\api\\_lib`),
    ]),
    'a Grep whose path is the folder, not the file; the pattern is not a file name check',
  );
  denied(
    list('- true: x | api/_lib/widget.ts', [
      { name: 'Glob', input: { pattern: '**/widget.ts' } },
    ]),
    'a Glob does not open a file',
  );
});

test('a path may use backslashes or another drive-letter case; be a bare name; sit in backticks, carry :142 or be followed by a symbol', () => {
  const steps = [read(WIDGET)];
  const forms = [
    'api\\_lib\\widget.ts',
    'F:\\dev\\strike-calculator\\api\\_lib\\widget.ts',
    'f:\\dev\\strike-calculator\\api\\_lib\\widget.ts',
    'F:/dev/strike-calculator/api/_lib/widget.ts',
    'f:/DEV/Strike-Calculator/API/_LIB/Widget.TS',
    'widget.ts',
    '_lib/widget.ts',
    '`api/_lib/widget.ts`',
    '`widget.ts`',
    'api/_lib/widget.ts:142',
    'api/_lib/widget.ts:142-160',
    'api/_lib/widget.ts:142:7',
    '`api/_lib/widget.ts:142`',
    'api/_lib/widget.ts detectWidgets',
    'widget.ts detectWidgets (line 142)',
    '`widget.ts` detectWidgets',
    'F:\\dev\\strike-calculator\\api\\_lib\\widget.ts:12 detectWidgets',
    '  api/_lib/widget.ts  ',
  ];
  for (const form of forms) allowed(list(`- true: x | ${form}`, steps), form);
  // The Read may be of a relative or bare path too: one ends with the other.
  allowed(
    list('- true: x | F:/dev/strike-calculator/api/_lib/widget.ts', [
      read('api/_lib/widget.ts'),
    ]),
    'a relative Read against a full path',
  );
  // A match is at a folder boundary.
  for (const form of [
    'idget.ts',
    'other/widget.ts',
    'api/_lib/widget.tsx',
    'api/_lib/widget',
    'ib/widget.ts',
    'api/lib/widget.ts',
  ])
    denied(list(`- true: x | ${form}`, steps), form);
});

test('a path may end in a period, sit in parentheses or bold, carry a #L12 anchor, or be one of several joined by ; or , with a trailing note', () => {
  const steps = [read(WIDGET), read(GADGET)];
  const forms = [
    'api/_lib/widget.ts.',
    '`api/_lib/widget.ts`.',
    '`api/_lib/widget.ts.`',
    'api/_lib/widget.ts,',
    'api/_lib/widget.ts;',
    '(api/_lib/widget.ts)',
    '(api/_lib/widget.ts).',
    '**api/_lib/widget.ts**',
    '**`api/_lib/widget.ts`**',
    '**api/_lib/widget.ts:12**',
    '(`widget.ts`)',
    '"api/_lib/widget.ts"',
    'api/_lib/widget.ts#L12',
    'api/_lib/widget.ts#L12-L20',
    'api/_lib/widget.ts#L12-20',
    '`api/_lib/widget.ts#L12`.',
    'api/_lib/widget.ts:12.',
    'api/_lib/widget.ts:',
    'api/_lib/widget.ts: the default',
    'api/_lib/widget.ts; api/_lib/gadget.ts',
    'widget.ts;gadget.ts',
    'widget.ts; gadget.ts.',
    'widget.ts, gadget.ts; widget.ts#L3',
    'api/_lib/widget.ts, lines 10-40',
    'api/_lib/widget.ts, lines 10-40.',
    'widget.ts, gadget.ts, see the tests',
    'widget.ts; lines 10-40; gadget.ts',
    'lines 10-40, widget.ts',
    '(widget.ts), **gadget.ts**.',
  ];
  for (const form of forms) allowed(list(`- true: x | ${form}`, steps), form);
  // Every part that looks like a file still has to have been opened.
  const gadgetOnly = [read(GADGET)];
  for (const form of [
    'api/_lib/widget.ts.',
    '(api/_lib/widget.ts)',
    '**widget.ts**',
    'widget.ts#L12',
    'widget.ts; gadget.ts',
    'gadget.ts; widget.ts',
    'gadget.ts, widget.ts, lines 10-40',
    'gadget.ts, widget.ts.',
    'widget.ts, v1.2',
  ]) {
    denied(
      list(`- true: x | ${form}`, gadgetOnly),
      `${form}: widget.ts was never opened`,
    );
  }
  // A part with a dot or a slash is a file name, so a note with one is not skipped.
  assert.match(
    denied(list('- true: x | widget.ts, v1.2', steps), 'a note with a dot'),
    /v1\.2/,
  );
  assert.match(
    denied(
      list('- true: x | widget.ts, api/other', steps),
      'a part with a slash and no dot',
    ),
    /api\/other/,
  );
  // A part is a note only when it holds whitespace and its first word is not a file name; with only notes, they are all checked.
  denied(list('- true: x | lines 10-40', steps), 'only a note');
  denied(
    list('- true: x | trust me; lines 10-40', steps),
    'only notes, joined by ;',
  );
  denied(list('- true: x | ., ;', steps), 'only punctuation');
});

test('a lone word with no dot or slash is a file name, not a note: it has to have been opened', () => {
  const steps = [read(WIDGET), read(GADGET)];
  // The review's case: widget.ts was read, Dockerfile never was.
  assert.match(
    denied(
      list('- true: x | api/_lib/widget.ts, Dockerfile', [read(WIDGET)]),
      'a bare name never opened',
    ),
    /Dockerfile/,
  );
  assert.match(
    denied(
      list('- true: x | widget.ts, Dockerfile', steps),
      'Dockerfile never opened',
    ),
    /Dockerfile/,
  );
  assert.match(
    denied(list('- true: x | widget.ts, gadget', steps), 'another bare name'),
    /gadget`/,
  );
  denied(
    list('- true: x | widget.ts; Dockerfile.', steps),
    'a bare name before a period, after ;',
  );
  denied(
    list('- true: x | Dockerfile, widget.ts', steps),
    'the bare name first',
  );
  denied(
    list('- true: x | widget.ts, **Dockerfile**', steps),
    'a bare name in bold',
  );
  // Opened: a Read, a Grep path, a command that names it.
  allowed(
    list('- true: x | widget.ts, Dockerfile', [
      ...steps,
      read(`${REPO}\\Dockerfile`),
    ]),
    'Dockerfile read',
  );
  allowed(
    list('- true: x | widget.ts, Dockerfile', [
      ...steps,
      grep('FROM', `${REPO}\\Dockerfile`),
    ]),
    'Dockerfile the path of a Grep',
  );
  allowed(
    list('- true: x | widget.ts, Dockerfile', [...steps, sh('cat Dockerfile')]),
    'Dockerfile named in a command',
  );
  allowed(
    list('- true: x | widget.ts, Dockerfile.', [
      ...steps,
      read(`${REPO}\\Dockerfile`),
    ]),
    'Dockerfile read, a period after it',
  );
  // A part with whitespace whose first word is a file name is that file, however the rest reads.
  denied(
    list('- true: x | widget.ts, gadget.ts detectWidgets', [read(WIDGET)]),
    'a file name then a symbol, never opened',
  );
  denied(
    list('- true: x | widget.ts, api/other detectWidgets', [read(WIDGET)]),
    'a path then a symbol, never opened',
  );
  allowed(
    list('- true: x | widget.ts, gadget.ts detectWidgets', steps),
    'the same, opened',
  );
  // A note is a part with whitespace and a first word that is no file name. A bare name with a note after it
  // (`Dockerfile (build)`) is still skipped as a note: accepted.
  allowed(list('- true: x | widget.ts, lines 10-40', steps), 'lines 10-40');
  allowed(list('- true: x | widget.ts, see the tests', steps), 'see the tests');
  allowed(
    list('- true: x | widget.ts, done. nothing else', steps),
    'a note whose first word ends a sentence',
  );
  allowed(
    list('- true: x | widget.ts, **note**: lines 10-40', steps),
    'a note whose first word is in bold',
  );
  allowed(
    list('- true: x | `widget.ts`, `lines 10-40`', steps),
    'a note in backticks',
  );
  allowed(
    list('- true: x | widget.ts, Dockerfile (build)', steps),
    'Dockerfile (build), accepted as a note',
  );
});

test('a folder as evidence counts when a Grep took it as its path, or a command names it; a command that names nothing like it does not', () => {
  allowed(
    list('- true: x | api/_lib/', [grep('x', `${REPO}\\api\\_lib`)]),
    'a Grep over the folder',
  );
  allowed(
    list('- true: x | api/_lib/', [grep('x', `${REPO}\\api\\_lib\\`)]),
    'a Grep over the folder, with a trailing slash',
  );
  allowed(
    list('- true: x | api/_lib', [sh('ls api/_lib')]),
    'a command that names the folder',
  );
  denied(
    list('- true: x | api/_lib/', [sh('ls')]),
    'a trailing slash must not turn the command check into "any command"',
  );
  denied(
    list('- true: x | api/_lib/', [read(WIDGET)]),
    'a Read of a file in the folder is not the folder',
  );
});

test('denied: a file whose only Read failed; allowed once a later Read of it succeeded', () => {
  denied(
    list('- true: x | api/_lib/widget.ts', [read(WIDGET, false)]),
    'a failed Read',
  );
  denied(
    list('- true: x | api/_lib/widget.ts', [grep('x', WIDGET, false)]),
    'a failed Grep',
  );
  denied(
    list('- true: x | api/_lib/widget.ts', [
      sh('cat api/_lib/widget.ts', false),
    ]),
    'a failed command',
  );
  allowed(
    list('- true: x | api/_lib/widget.ts', [read(WIDGET, false), read(WIDGET)]),
    'a failed Read, then a good one',
  );
});

test('denied, naming the file: two files, one never opened', () => {
  const reason = denied(
    list('- true: x | api/_lib/widget.ts, api/_lib/gadget.ts', [read(WIDGET)]),
    'gadget never opened',
  );
  assert.match(reason, /gadget\.ts/);
  assert.doesNotMatch(reason, /widget\.ts/);
  const other = denied(
    list('- true: x | api/_lib/widget.ts, api/_lib/gadget.ts', [read(GADGET)]),
    'widget never opened',
  );
  assert.match(other, /widget\.ts/);
  assert.doesNotMatch(other, /gadget\.ts/);
  allowed(
    list('- true: x | api/_lib/widget.ts, api/_lib/gadget.ts', [
      read(WIDGET),
      read(GADGET),
    ]),
    'both opened',
  );
  // A bullet that names no file and has no ran: form gives the hook nothing to check.
  denied(
    list('- true: x | trust me', [read(WIDGET)]),
    'a non-path as evidence',
  );
  denied(list('- true: x | ,,', [read(WIDGET)]), 'only commas');
});

// --- ran: text -----------------------------------------------------------------------------------------------------
test('ran: text that was searched for is allowed, one with a pipe in it too; one that was not searched for, or has 3 characters, is denied', () => {
  allowed(
    list('- true: x | ran: detectWidgets, over api/', [
      grep('detectWidgets|detectGadgets', null),
    ]),
    'part of a Grep pattern',
  );
  allowed(
    list('- true: x | ran: needle one, over api/', [
      sh('rg -n "needle one" api/ src/'),
    ]),
    'part of a Bash command',
  );
  allowed(
    list('- true: x | ran: needle one, over api/', [
      ps('Select-String -Pattern "needle one" -Path api\\*'),
    ]),
    'part of a PowerShell command',
  );
  allowed(
    list('- true: x | ran: foo.bar|baz.qux, over api/ src/', [
      grep('foo.bar|baz.qux', null),
    ]),
    'a pipe in the text',
  );
  allowed(
    list('- true: x | ran: a | b, over api/', [sh('grep "a | b" api/x.ts')]),
    'a pipe with spaces in the text',
  );
  denied(
    list('- true: x | ran: detectWidgets, over api/', [
      grep('somethingElse', null),
      sh('ls'),
    ]),
    'not searched for',
  );
  denied(
    list('- true: x | ran: detectWidgets, over api/', []),
    'no search at all',
  );
  denied(
    list('- true: x | ran: foo.bar|baz.qux, over api/', [
      grep('foo.bar', null),
    ]),
    'only half the piped text was searched',
  );
  denied(
    list('- true: x | ran: abc, over api/', [grep('abcdef', null)]),
    'three characters, though searched for',
  );
  denied(
    list('- true: x | ran: ab, over api/', [sh('grep ab api')]),
    'two characters',
  );
  allowed(
    list('- true: x | ran: abcd, over api/', [grep('abcdef', null)]),
    'four characters is enough',
  );
  denied(
    list('- true: x | ran: detectWidgets, over api/', [
      grep('detectWidgets', null, false),
    ]),
    'a search that failed',
  );
  denied(
    list('- true: x | ran: detectwidgets, over api/', [
      grep('detectWidgets', null),
    ]),
    'the text is case-sensitive',
  );
});

test('the ran: text stops at ", over ", and the claim text before the | is not part of it', () => {
  allowed(
    list('- true: x | ran: detectWidgets, over api/ scripts/ src/', [
      grep('detectWidgets', null),
    ]),
    'folders after ", over "',
  );
  allowed(
    list('- true: x | ran: foo, bar, over api/', [grep('foo, bar', null)]),
    'a comma in the text',
  );
  allowed(
    list('- true: x | ran: detectWidgets', [grep('detectWidgets', null)]),
    'no ", over " at all',
  );
  denied(
    list('- true: nothing calls detectWidgets | ran: otherName, over api/', [
      grep('detectWidgets', null),
    ]),
    'the claim text is not evidence',
  );
  // The cut is at the last ", over ", so text that holds one reads whole (and its length is the whole's, not a prefix's).
  allowed(
    list('- true: x | ran: ab, over x, over api/', [grep('ab, over x', null)]),
    'the text holds ", over "',
  );
  // The evidence starts after the last "| ran:" and, with none, after the last "|".
  allowed(
    list(
      '- true: the form `| ran: x` is how a search is cited | ran: detectWidgets, over api/',
      [grep('detectWidgets', null)],
    ),
    'two | ran: markers in one bullet',
  );
  allowed(
    list('- true: the form is a | b | api/_lib/widget.ts', [read(WIDGET)]),
    'a pipe in the claim text, file evidence',
  );
  denied(
    list('- true: the form is a | b | api/_lib/gadget.ts', [read(WIDGET)]),
    'the same, the last part names a file never opened',
  );
  // A ran: bullet needs no file: the search is the evidence.
  allowed(
    list('- false: x | ran: needle one, over api/', [
      sh('rg "needle one" api/'),
    ]),
    'a false bullet, ran:',
  );
  // The marker is "| ran:" so a claim that mentions ran: reads as a claim.
  allowed(
    list('- true: the job logs ran: ok | api/_lib/widget.ts', [read(WIDGET)]),
    'ran: inside the claim text',
  );
});

test('ran: text may be in backticks or quotes or end with a period, and may be followed by " over" with no comma', () => {
  const searched = [grep('detectWidgets', null)];
  for (const text of [
    '`detectWidgets`',
    '"detectWidgets"',
    "'detectWidgets'",
    'detectWidgets.',
    '`detectWidgets`.',
    '"detectWidgets".',
    '`detectWidgets.`',
    ' `detectWidgets` ',
  ]) {
    allowed(
      list(`- true: x | ran: ${text}, over api/`, searched),
      `${text}, over folders`,
    );
    allowed(
      list(`- true: x | ran: ${text}`, searched),
      `${text}, nothing after`,
    );
  }
  denied(
    list('- true: x | ran: `detectGadgets`, over api/', searched),
    'backticks do not make an unsearched text searched',
  );
  denied(
    list('- true: x | ran: "detectWidgets".', []),
    'quotes with no search at all',
  );
  denied(
    list('- true: x | ran: `abc`, over api/', [grep('abcdef', null)]),
    'the text without its backticks is 3 characters',
  );
  denied(
    list('- true: x | ran: "abc".', [grep('abcdef', null)]),
    'the text without quotes and period is 3 characters',
  );
  // The text as written is tried first, so a search that holds the backticks or the period passes.
  allowed(
    list('- true: x | ran: `abc`, over api/', [grep('`abc`', null)]),
    'backticks searched for literally',
  );
  allowed(
    list('- true: x | ran: a.b., over api/', [grep('a.b.', null)]),
    'a period searched for literally',
  );

  // " over " with no comma: the text as written first, then the part before " over ".
  allowed(
    list('- true: x | ran: detectWidgets over api/', searched),
    'over, no comma',
  );
  allowed(
    list('- true: x | ran: detectWidgets over api/ scripts/ src/', searched),
    'over, no comma, three folders',
  );
  allowed(
    list('- true: x | ran: `detectWidgets` over api/', searched),
    'backticks and over with no comma',
  );
  denied(
    list('- true: x | ran: detectWidgets over api/', []),
    'over, no comma, no search at all',
  );
  denied(
    list('- true: x | ran: detectGadgets over api/', searched),
    'over, no comma, the text not searched for',
  );
  allowed(
    list('- true: x | ran: ab over cd', [grep('ab over cd', null)]),
    'a search that really holds " over " passes as written',
  );
  allowed(
    list('- true: x | ran: passed over budget', [
      sh('rg "passed over budget" api/'),
    ]),
    'a command that holds " over "',
  );
  denied(
    list('- true: x | ran: ab over cd', [grep('ab', null)]),
    'the part before " over " is 2 characters',
  );
  denied(
    list('- true: x | ran: ab over cd', [grep('abcdef', null)]),
    'neither the whole nor the part was searched',
  );
  // A comma before "over" still ends the text there, whatever the search holds.
  denied(
    list('- true: x | ran: ab, over api/', [grep('ab, over api/', null)]),
    'with the comma, the text is "ab"',
  );
});

// --- only assistant and user rows count -------------------------------------------------------------------------
test('a call that only a row other than assistant or user holds does not count', () => {
  const blobOnlyRead = [
    promptRow('a1'),
    blobRow('a1', 'assistant', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'Read',
        input: { file_path: WIDGET },
      },
    ]),
    resultRow('a1', 't1', 'Read', true),
  ];
  denied(
    gate(world({ agentId: 'a1', rows: blobOnlyRead }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'tool_use only in a blob row',
  );
  const blobOnlyResult = [
    promptRow('a2'),
    useRow('a2', 't1', 'Read', { file_path: WIDGET }),
    blobRow('a2', 'user', resultRow('a2', 't1', 'Read', true).message.content),
  ];
  denied(
    gate(world({ agentId: 'a2', rows: blobOnlyResult }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'result only in a blob row',
  );
  const blobOnlyList = [
    promptRow('a3'),
    blobRow('a3', 'assistant', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'Write',
        input: { file_path: CLAIMS_FILE, content: '- none: x' },
      },
    ]),
    resultRow('a3', 't1', 'Write', true),
  ];
  denied(
    gate(world({ agentId: 'a3', rows: blobOnlyList })),
    'a list that only a blob row holds',
  );
  const attachmentOnly = [
    promptRow('a4'),
    {
      ...envelope('a4', 'attachment'),
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Write',
            input: { file_path: CLAIMS_FILE, content: '- none: x' },
          },
        ],
      },
    },
    resultRow('a4', 't1', 'Write', true),
  ];
  denied(
    gate(world({ agentId: 'a4', rows: attachmentOnly })),
    'a list that an attachment row holds',
  );
  // Within the two row types, a call is an assistant row's block and a result is a user row's.
  const userUse = [
    promptRow('a6'),
    {
      ...envelope('a6', 'user'),
      message: {
        role: 'user',
        content: useRow('a6', 't1', 'Read', { file_path: WIDGET }).message
          .content,
      },
    },
    resultRow('a6', 't1', 'Read', true),
  ];
  denied(
    gate(world({ agentId: 'a6', rows: userUse }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'a tool_use block in a user row',
  );
  const assistantResult = [
    promptRow('a7'),
    useRow('a7', 't1', 'Read', { file_path: WIDGET }),
    {
      ...envelope('a7', 'assistant'),
      message: {
        role: 'assistant',
        content: resultRow('a7', 't1', 'Read', true).message.content,
      },
    },
  ];
  denied(
    gate(world({ agentId: 'a7', rows: assistantResult }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'a tool_result block in an assistant row',
  );
  // The same calls in assistant and user rows count.
  const proper = [
    promptRow('a5'),
    useRow('a5', 't1', 'Read', { file_path: WIDGET }),
    resultRow('a5', 't1', 'Read', true),
  ];
  allowed(
    gate(world({ agentId: 'a5', rows: proper }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'assistant and user rows',
  );
});

test('a call with no result yet does not count, and a tool_use id answered by another id does not either', () => {
  const noResult = [
    promptRow('b1'),
    useRow('b1', 't1', 'Read', { file_path: WIDGET }),
  ];
  denied(
    gate(world({ agentId: 'b1', rows: noResult }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'no result',
  );
  const mismatched = [
    promptRow('b2'),
    useRow('b2', 't1', 'Read', { file_path: WIDGET }),
    resultRow('b2', 't2', 'Read', true),
  ];
  denied(
    gate(world({ agentId: 'b2', rows: mismatched }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: '- true: x | api/_lib/widget.ts',
    }),
    'a result for another call',
  );
  const noList = [
    promptRow('b3'),
    useRow('b3', 't1', 'Write', {
      file_path: CLAIMS_FILE,
      content: '- none: x',
    }),
  ];
  denied(
    gate(world({ agentId: 'b3', rows: noList })),
    'a list Write that has no result yet',
  );
});

// --- an unparsable payload, and a missing or unreadable file ---------------------------------------------------------
test('allowed: an unparsable payload', () => {
  for (const [what, input] of [
    ['empty stdin', ''],
    ['not json', 'not json'],
    [
      'truncated json',
      '{"agent_type":"implementer","agent_id":"a1","tool_name":"Edit","tool_input":{"file_path":"x"',
    ],
    ['null', 'null'],
    ['a number', '5'],
    ['an array', '[]'],
    ['a string', '"Edit"'],
  ]) {
    allowed(run(input), what);
  }
  // Nothing to judge without a file_path, so no notice either, though this implementer's transcript is missing.
  const w = world({ transcript: null });
  allowed(
    run(
      JSON.stringify({
        agent_id: w.agentId,
        agent_type: 'implementer',
        transcript_path: w.transcriptPath,
        tool_name: 'Edit',
      }),
    ),
    'no tool_input',
  );
  allowed(
    run(
      JSON.stringify({
        agent_id: w.agentId,
        agent_type: 'implementer',
        transcript_path: w.transcriptPath,
        tool_name: 'Edit',
        tool_input: { file_path: 5 },
      }),
    ),
    'a file_path that is not a string',
  );
});

test('an implementer with a missing or unparsable transcript is allowed, with the systemMessage', () => {
  const msg = allowedWithNotice(
    gate(world({ transcript: null })),
    'no transcript file',
  );
  assert.match(msg, /agent-a1b2c3d4e5f60718\.jsonl/);
  allowedWithNotice(gate(world({ transcript: '' })), 'an empty transcript');
  allowedWithNotice(
    gate(world({ transcript: 'garbage\nmore garbage\n' })),
    'a transcript that is not JSON',
  );
  allowedWithNotice(
    gate(world({ transcript: '{"a":1}\n{"type":"attachment"}\n' })),
    'JSON rows that are none of assistant or user',
  );
  allowedWithNotice(
    gate(world({ transcript: '\u0000\u0001\u0002' })),
    'binary',
  );
  allowedWithNotice(
    gate({ ...world(), transcriptPath: join(root, 'no-such-session.jsonl') }),
    'a transcript_path that leads nowhere',
  );
  allowedWithNotice(
    run(
      JSON.stringify({
        agent_id: 'a1',
        agent_type: 'implementer',
        tool_name: 'Edit',
        tool_input: { file_path: SRC_FILE },
      }),
    ),
    'a payload with no transcript_path',
  );
  allowedWithNotice(
    run(
      JSON.stringify({
        agent_type: 'implementer',
        transcript_path: world().transcriptPath,
        tool_name: 'Edit',
        tool_input: { file_path: SRC_FILE },
      }),
    ),
    'an implementer payload with no agent_id',
  );
  // The same payloads from the main session or a reviewer stay silent: the gate was not due.
  allowed(
    gate(world({ transcript: null, meta: { agentType: 'code-reviewer' } }), {
      type: 'code-reviewer',
    }),
    'a reviewer needs no transcript',
  );
});

test('a .meta.json that is missing or unparsable is allowed with the systemMessage, for any call that has an agent_id', () => {
  const msg = allowedWithNotice(
    gate(world({ meta: null }), { type: 'r1' }),
    'no meta, a name in agent_type',
  );
  assert.match(msg, /meta\.json/);
  allowedWithNotice(
    gate(world({ meta: null })),
    'no meta, agent_type implementer',
  );
  allowedWithNotice(
    gate(world({ meta: null }), { type: null }),
    'no meta, no agent_type',
  );
  allowedWithNotice(
    gate(world({ meta: 'not json' }), { type: 'r1' }),
    'a meta that is not JSON',
  );
  allowedWithNotice(gate(world({ meta: '' }), { type: 'r1' }), 'an empty meta');
  allowedWithNotice(
    gate(world({ meta: '5' }), { type: 'r1' }),
    'a meta that is not an object',
  );
  allowedWithNotice(
    gate(world({ meta: 'null' }), { type: 'r1' }),
    'a meta that is null',
  );
});

test('a half-written last line in the transcript is skipped, so the rows before it still count', () => {
  const rows = rowsFor('a1b2c3d4e5f60718', [claims('- none: x')]);
  const text = `${lines(rows)}{"parentUuid":null,"type":"assist`;
  allowed(gate(world({ transcript: text })), 'a list, then a torn row');
  denied(
    gate(
      world({
        transcript: `${lines(rowsFor('a1b2c3d4e5f60718', []))}{"type":"user","mess`,
      }),
    ),
    'no list, a torn row',
  );
});

test('rows of an unexpected shape are skipped, and the rows around them still count', () => {
  const id = 'c1';
  const odd = [
    promptRow(id),
    envelope(id, 'user'), // no message
    {
      ...envelope(id, 'assistant'),
      message: { role: 'assistant', content: null },
    },
    {
      ...envelope(id, 'assistant'),
      message: {
        role: 'assistant',
        content: [
          null,
          'text',
          { type: 'tool_use', id: 't0', name: 'Read' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 5 } },
        ],
      },
    },
    {
      ...envelope(id, 'user'),
      message: {
        role: 'user',
        content: [
          null,
          { type: 'tool_result', tool_use_id: 't0' },
          { type: 'tool_result', tool_use_id: 't1' },
        ],
      },
    },
    useRow(id, 't2', 'Read', { file_path: WIDGET }),
    resultRow(id, 't2', 'Read', true),
  ];
  const content = (file) => `- true: x | ${file}`;
  allowed(
    gate(world({ agentId: id, rows: odd }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: content('widget.ts'),
    }),
    'the good Read still counts',
  );
  denied(
    gate(world({ agentId: id, rows: odd }), {
      tool: 'Write',
      file: CLAIMS_FILE,
      content: content('gadget.ts'),
    }),
    'a call with no input or a non-string path opens nothing',
  );
});

// --- the hook's own limits -----------------------------------------------------------------------------------------
test('a successful list in a long transcript is found among the noise', () => {
  const steps = [];
  for (let i = 0; i < 60; i++)
    steps.push(
      i % 3 === 0
        ? read(`${REPO}\\f${i}.ts`)
        : i % 3 === 1
          ? grep(`needle${i}`, `${REPO}\\src`)
          : sh(`ls src/${i}`),
    );
  allowed(
    editAfter([...steps, claims('- none: x'), ...steps]),
    'the list is in the middle',
  );
  denied(editAfter(steps), 'no list in the same run');
});
