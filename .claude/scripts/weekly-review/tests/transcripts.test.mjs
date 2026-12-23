import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cut,
  discoverTranscripts,
  loadRuns,
  readTranscript,
  scanRuns,
  tryReadTranscript,
} from '../lib/transcripts.mjs';
import {
  Transcript,
  call,
  iso,
  ms,
  loadFixture,
  USER_OK,
  T0,
} from './helpers.mjs';
import { AWS_KEY_ID } from './secret-shapes.mjs';

test('a malformed line and an unknown record type are counted, not fatal', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1 });
  tx.raw('{ this is not json');
  tx.raw(
    JSON.stringify({ type: 'brand-new-record', timestamp: iso(2), payload: 1 }),
  );
  tx.raw('{"type":"brand-new-record","timestamp":"x"}');
  tx.raw(JSON.stringify({ type: 'mode', mode: 'auto' }));
  tx.raw(
    JSON.stringify({
      type: 'api-request-blob',
      hash: 'h',
      message: {
        content: [{ type: 'tool_use', id: 'dup', name: 'Bash', input: {} }],
      },
    }),
  );
  call(tx, { id: 'b', startMin: 3, endMin: 4 });
  const { runs, counters } = await loadFixture({ 's.jsonl': tx });
  assert.equal(counters.malformed, 1);
  assert.deepEqual(counters.unknownTypes, { 'brand-new-record': 2 });
  assert.equal(counters.ignored.mode, 1);
  assert.equal(counters.ignored['api-request-blob'], 1);
  const uses = runs[0].events.filter((e) => e.kind === 'use').map((e) => e.id);
  assert.deepEqual(
    uses,
    ['a', 'b'],
    'records around the bad ones still load, and blob copies of tool calls are not read',
  );
});

test('an unknown content block type is counted and its record still loads', async () => {
  const tx = new Transcript();
  tx.raw(
    JSON.stringify({
      type: 'assistant',
      uuid: 'u1',
      timestamp: iso(0),
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        stop_reason: 'tool_use',
        content: [
          { type: 'hologram', data: 1 },
          { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    }),
  );
  const { runs, counters } = await loadFixture({ 's.jsonl': tx });
  assert.deepEqual(counters.unknownBlocks, { hologram: 1 });
  assert.equal(runs[0].events.filter((e) => e.kind === 'use').length, 1);
});

test('records with no message or no timestamp are counted and skipped', async () => {
  const tx = new Transcript();
  tx.raw(JSON.stringify({ type: 'assistant', timestamp: iso(0) }));
  tx.raw(
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
  );
  tx.raw('42');
  call(tx, { id: 'a', startMin: 1, endMin: 2 });
  const { counters } = await loadFixture({ 's.jsonl': tx });
  assert.equal(counters.badShape, 2);
  assert.equal(counters.noTimestamp, 1);
});

test('tool results carry the permission decision and the background flag', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1, pd: USER_OK });
  call(tx, { id: 'b', startMin: 2, endMin: 3, bgTask: true });
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const results = run.events.filter((e) => e.kind === 'result');
  assert.equal(results[0].pd.source, 'user_temporary');
  assert.equal(results[0].bgTask, false);
  assert.equal(results[1].pd, null);
  assert.equal(results[1].bgTask, true);
});

test('long tool output is cut to head and tail', async () => {
  const tx = new Transcript();
  const words = 'word '.repeat(4_000);
  const text = `HEAD ${words}TAIL`;
  call(tx, { id: 'a', startMin: 0, endMin: 1, text });
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const kept = run.events.find((e) => e.kind === 'result').text;
  assert.ok(kept.startsWith('HEAD') && kept.endsWith('TAIL'));
  assert.ok(kept.length < 9_000);
});

test('a run keeps capped raw tool input and assistant text for rule matchers, and no attachments', async () => {
  const tx = new Transcript();
  const filler = 'abcd '.repeat(10_000);
  tx.use({
    ts: iso(0),
    id: 'w',
    name: 'Write',
    input: { file_path: '/a/b.md', content: filler },
  });
  tx.result({ ts: iso(1), id: 'w' });
  tx.endTurn(iso(2), { text: filler });
  tx.attachment(iso(3), {
    type: 'hook_success',
    hookName: 'PreToolUse:Bash',
    content: filler,
  });
  tx.attachment(iso(4), { type: 'skill_listing', content: 'a long listing' });
  tx.attachment(iso(5), {
    type: 'queued_command',
    prompt: 'a notice',
    origin: { kind: 'task-notification' },
    source_uuid: 's-1',
  });
  tx.raw(
    JSON.stringify({
      type: 'attachment',
      timestamp: iso(6),
      uuid: 'u-bad',
      attachment: { noType: true },
    }),
  );
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const use = run.events.find((e) => e.kind === 'use');
  assert.ok(
    use.raw.length <= 2000 && use.raw.length >= 1990,
    `the raw input is capped at 2000 (${use.raw.length})`,
  );
  assert.ok(
    use.raw.includes('/a/b.md'),
    'the raw input starts with the real fields',
  );
  assert.equal(run.texts.length, 1);
  assert.ok(
    run.texts[0].text.length <= 1000 && run.texts[0].text.length >= 990,
  );
  assert.equal(
    run.attachments,
    undefined,
    'nothing reads an attachment, so a run does not carry them',
  );
  assert.ok(
    run.events.every((e) =>
      ['use', 'result', 'assistant', 'user'].includes(e.kind),
    ),
    'events stay the lists the signals read',
  );
  assert.equal(
    run.events.filter((e) => e.kind === 'user').length,
    0,
    'a queued notice that is not from the owner is not a message',
  );
});

test('a cap that lands inside a token drops the token, so no half of a secret is kept', async () => {
  const secret = `sk-ant-api03-${'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'}`;
  const lead = 'ab '.repeat(662); // 1,986 characters, so the cap at 2,000 falls inside the token that follows
  const tx = new Transcript();
  tx.use({
    ts: iso(0),
    id: 'c',
    name: 'Bash',
    input: {
      command: `${lead}${secret} tail`,
      description: `${'d'.repeat(195)} ${secret}`,
    },
  });
  tx.endTurn(iso(1), { text: `${'t '.repeat(497)}${secret}` });
  tx.user(iso(2), `${'u '.repeat(995)}${secret}`);
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const use = run.events.find((e) => e.kind === 'use');
  assert.equal(use.input.command, lead, 'the cut fragment of the key is gone');
  assert.ok(
    use.input.description.length <= 200 &&
      !use.input.description.includes('sk-'),
  );
  assert.ok(
    !run.texts[0].text.includes('sk-') &&
      !run.events.find((e) => e.kind === 'user').text.includes('sk-'),
  );
  assert.ok(
    !/sk/.test(use.raw),
    'the raw input is cut the same way: not even the "sk" at its cap is left',
  );
  assert.ok(use.raw.length < 2000 && use.raw.length > 1990);
});

test('a long tool result is cut to a head and a tail, and neither end keeps a piece of a token', async () => {
  const token = `sk-ant-api03-${'AbCdEfGhIjKlMn'}`; // 27 characters
  // The tail is the last 4,000 characters. The suffix is 3,990, so the cut falls 10 characters before the end of the token.
  const suffix = ' z'.repeat(1995);
  const head = `HEAD ${'p '.repeat(2500)}`;
  const text = `${head}${'q '.repeat(1500)}${token}${suffix}`;
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1, text });
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const kept = run.events.find((e) => e.kind === 'result').text;
  const [first, second] = kept.split('\n…\n');
  assert.ok(
    second.startsWith(' z'),
    `the tail starts after the token fragment: "${second.slice(0, 12)}"`,
  );
  assert.ok(!kept.includes('AbCdEfGhIjKlMn'.slice(4)), 'no piece of the token');
  // A head cut inside a token drops it the same way.
  const headTail = `${'h '.repeat(1996)}sk-ant-api03-${'AbCdEfGh'}${' t'.repeat(3000)}`; // the head cap (4,000) falls inside the token
  const tx2 = new Transcript();
  call(tx2, { id: 'b', startMin: 0, endMin: 1, text: headTail });
  const kept2 = (await loadFixture({ 's.jsonl': tx2 })).runs[0].events.find(
    (e) => e.kind === 'result',
  ).text;
  assert.ok(
    !kept2.split('\n…\n')[0].includes('sk-'),
    'the head fragment of the token is gone',
  );
});

test('cut: unchanged when it fits, and otherwise without the unbroken run at the cut', () => {
  assert.equal(cut('short text', 10), 'short text');
  assert.equal(cut(`echo hello ${AWS_KEY_ID}`, 22), 'echo hello ');
  assert.equal(cut('echo hello world', 13), 'echo hello ');
  assert.equal(
    cut('x'.repeat(50), 20),
    '',
    'one unbroken run is dropped whole',
  );
  assert.equal(
    cut('a b c d', 4),
    'a b ',
    'a cut on a space keeps the text before it',
  );
  assert.equal(
    cut('{"command":"echo key=abc123def456', 28),
    '{"command":"echo ',
    'in compact JSON the run is dropped back to the quote or space',
  );
});

test('an attachment without a type is counted as a bad record', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1 });
  tx.raw(
    JSON.stringify({
      type: 'attachment',
      timestamp: iso(2),
      uuid: 'u-bad',
      attachment: { noType: true },
    }),
  );
  const { counters } = await loadFixture({ 's.jsonl': tx });
  assert.equal(counters.badShape, 1);
});

test('the same assistant text in a copied file is kept once', async () => {
  const first = new Transcript('a');
  first.endTurn(iso(0), { msgId: 'm-1', text: 'hello' });
  first.attachment(iso(1), { type: 'hook_success', content: 'hook output' });
  const copy = new Transcript('b');
  copy.lines.push(...first.lines);
  copy.use({ ts: iso(5), id: 'fresh' });
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const dir = join(root, 'F--dev-strike-calculator');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.jsonl'), first.toString());
    writeFileSync(join(dir, 'b.jsonl'), copy.toString());
    utimesSync(
      join(dir, 'a.jsonl'),
      new Date('2026-11-04T00:00:00Z'),
      new Date('2026-11-04T00:00:00Z'),
    );
    utimesSync(
      join(dir, 'b.jsonl'),
      new Date('2026-11-04T01:00:00Z'),
      new Date('2026-11-04T01:00:00Z'),
    );
    const { runs } = await loadRuns({
      root,
      projectName: 'F--dev-strike-calculator',
      fromMs: T0 - 86_400_000,
      toMs: T0 + 86_400_000,
    });
    assert.equal(runs.flatMap((r) => r.texts).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a human queued command becomes an owner message; the same command twice is one', async () => {
  const tx = new Transcript();
  const queued = {
    type: 'queued_command',
    prompt: 'stop that',
    source_uuid: 'q-1',
    origin: { kind: 'human' },
  };
  tx.attachment(iso(0), queued);
  tx.attachment(iso(1), queued);
  tx.attachment(iso(2), {
    type: 'queued_command',
    prompt: [{ type: 'image', source: {} }],
    source_uuid: 'q-2',
    origin: { kind: 'human' },
  });
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const users = run.events.filter((e) => e.kind === 'user');
  assert.equal(users.length, 1);
  assert.deepEqual(
    [users[0].origin, users[0].source, users[0].text],
    ['human', 'queued', 'stop that'],
  );
});

test('a transcript that vanishes or is locked mid-run is counted and skipped; other errors still stop the run', async () => {
  const gone = await tryReadTranscript(
    join(tmpdir(), 'weekly-review-vanished', 'x.jsonl'),
    {},
  );
  assert.deepEqual(gone.events, []);
  assert.equal(gone.counters.unreadable, 1);
  await assert.rejects(
    tryReadTranscript(tmpdir(), {}),
    (err) => err.code === 'EISDIR',
  );
});

test('the reader counts tool results and how many carry a permission decision, so a renamed field shows as zero', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1, pd: USER_OK });
  call(tx, { id: 'b', startMin: 2, endMin: 3 });
  call(tx, { id: 'c', startMin: 4, endMin: 5, pd: USER_OK });
  const { counters } = await loadFixture({ 's.jsonl': tx });
  assert.equal(counters.toolResults, 3);
  assert.equal(counters.toolResultsWithDecision, 2);
  const renamed = new Transcript();
  renamed.use({ ts: iso(0), id: 'r' });
  renamed.lines.push(
    JSON.stringify({
      type: 'user',
      uuid: 'u-r',
      timestamp: iso(1),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'r', content: 'ok' }],
      },
      permission_decision: { source: 'user_temporary' },
    }),
  );
  const again = await loadFixture({ 's.jsonl': renamed });
  assert.deepEqual(
    [again.counters.toolResults, again.counters.toolResultsWithDecision],
    [1, 0],
  );
});

test('only events inside the requested range are kept', async () => {
  const tx = new Transcript();
  call(tx, { id: 'old', startMin: -3000, endMin: -2999 });
  call(tx, { id: 'new', startMin: 0, endMin: 1 });
  const { runs } = await loadFixture(
    { 's.jsonl': tx },
    { fromMs: ms(-60), toMs: ms(60) },
  );
  assert.deepEqual(
    runs[0].events.filter((e) => e.kind === 'use').map((e) => e.id),
    ['new'],
  );
});

test('subagent runs take their type and name from the meta file; worktree siblings are read, other projects are not', async () => {
  const main = new Transcript('main-1');
  call(main, { id: 'm', startMin: 0, endMin: 1 });
  const sub = new Transcript('main-1');
  call(sub, { id: 's', startMin: 0, endMin: 1 });
  const wt = new Transcript('wt-1');
  call(wt, { id: 'w', startMin: 0, endMin: 1 });
  const other = new Transcript('other-1');
  call(other, { id: 'o', startMin: 0, endMin: 1 });

  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const put = (rel, body) => {
      const p = join(root, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
    };
    put('F--dev-strike-calculator/main-1.jsonl', main.toString());
    put(
      'F--dev-strike-calculator/main-1/subagents/agent-abc.jsonl',
      sub.toString(),
    );
    put('F--dev-strike-calculator/main-1/subagents/agent-abc.meta.json', {
      agentType: 'impl-t9',
      customAgentType: 'implementer',
      name: 'impl-t9',
      model: 'sonnet',
    });
    put(
      'F--dev-strike-calculator--worktrees-plugin-gap/wt-1.jsonl',
      wt.toString(),
    );
    put('F--dev-strike-calculator-other/o.jsonl', other.toString());
    put('C--Users-someone/c.jsonl', other.toString());

    const { runs } = await loadRuns({
      root,
      projectName: 'F--dev-strike-calculator',
      fromMs: T0 - 86_400_000,
      toMs: T0 + 86_400_000,
    });
    const byId = Object.fromEntries(runs.map((r) => [r.id, r]));
    assert.deepEqual(Object.keys(byId).sort(), [
      'F--dev-strike-calculator--worktrees-plugin-gap/wt-1.jsonl',
      'F--dev-strike-calculator/main-1.jsonl',
      'F--dev-strike-calculator/main-1/subagents/agent-abc.jsonl',
    ]);
    const subRun =
      byId['F--dev-strike-calculator/main-1/subagents/agent-abc.jsonl'];
    assert.equal(subRun.kind, 'subagent');
    assert.equal(subRun.agentType, 'implementer');
    assert.equal(subRun.name, 'impl-t9');
    assert.equal(subRun.sessionId, 'main-1');
    assert.equal(
      byId['F--dev-strike-calculator/main-1.jsonl'].agentType,
      'main',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('files not written since the cutoff are not opened', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const dir = join(root, 'F--dev-strike-calculator');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'old.jsonl'), '{}\n');
    writeFileSync(join(dir, 'new.jsonl'), '{}\n');
    utimesSync(
      join(dir, 'old.jsonl'),
      new Date('2026-01-01'),
      new Date('2026-01-01'),
    );
    const found = discoverTranscripts({
      root,
      projectName: 'F--dev-strike-calculator',
      sinceMs: Date.parse('2026-06-01'),
    });
    assert.deepEqual(
      found.map((f) => f.sessionId),
      ['new'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('history copied into a newer file is counted once', async () => {
  const first = new Transcript('a');
  call(first, { id: 'shared', startMin: 0, endMin: 1, msgId: 'msg-shared' });
  first.user(iso(2), 'hello there', 'human');
  const copy = new Transcript('b');
  copy.lines.push(...first.lines);
  call(copy, { id: 'fresh', startMin: 5, endMin: 6 });

  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const dir = join(root, 'F--dev-strike-calculator');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.jsonl'), first.toString());
    writeFileSync(join(dir, 'b.jsonl'), copy.toString());
    utimesSync(
      join(dir, 'a.jsonl'),
      new Date('2026-11-04T00:00:00Z'),
      new Date('2026-11-04T00:00:00Z'),
    );
    utimesSync(
      join(dir, 'b.jsonl'),
      new Date('2026-11-04T01:00:00Z'),
      new Date('2026-11-04T01:00:00Z'),
    );
    const { runs } = await loadRuns({
      root,
      projectName: 'F--dev-strike-calculator',
      fromMs: T0 - 86_400_000,
      toMs: T0 + 86_400_000,
    });
    const uses = runs.flatMap((r) =>
      r.events.filter((e) => e.kind === 'use').map((e) => e.id),
    );
    assert.deepEqual(uses.sort(), ['fresh', 'shared']);
    const humans = runs.flatMap((r) =>
      r.events.filter((e) => e.kind === 'user'),
    );
    assert.equal(humans.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reading never modifies the transcript', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1 });
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const file = join(root, 's.jsonl');
    writeFileSync(file, tx.toString());
    const before = readFileSync(file, 'utf8');
    await readTranscript(file, {});
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing projects folder yields no runs rather than an error', async () => {
  const { runs, counters } = await loadRuns({
    root: join(tmpdir(), 'weekly-review-does-not-exist'),
    projectName: 'F--dev-strike-calculator',
    fromMs: 0,
    toMs: Date.now(),
  });
  assert.deepEqual(runs, []);
  assert.equal(counters.files, 0);
});

test('scanRuns hands each run to the visitor one at a time and keeps none; loadRuns returns the same runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const a = new Transcript('s-1');
    call(a, { id: 'a', startMin: 0, endMin: 1 });
    const b = new Transcript('s-2');
    call(b, { id: 'b', startMin: 5, endMin: 6 });
    const dir = join(root, 'F--dev-strike-calculator');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 's-1.jsonl'), a.toString());
    writeFileSync(join(dir, 's-2.jsonl'), b.toString());
    const range = {
      root,
      projectName: 'F--dev-strike-calculator',
      fromMs: T0 - 86_400_000,
      toMs: T0 + 86_400_000,
    };
    const seen = [];
    const counters = await scanRuns(range, (run) => seen.push(run.id));
    assert.deepEqual(seen.sort(), [
      'F--dev-strike-calculator/s-1.jsonl',
      'F--dev-strike-calculator/s-2.jsonl',
    ]);
    assert.equal(counters.files, 2);
    const loaded = await loadRuns(range);
    assert.deepEqual(loaded.runs.map((r) => r.id).sort(), seen);
    assert.equal(loaded.counters.files, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scanRuns drops history copied into a newer file, as loadRuns does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const dir = join(root, 'F--dev-strike-calculator');
    mkdirSync(dir, { recursive: true });
    const older = new Transcript('s-old');
    call(older, { id: 'shared', startMin: 0, endMin: 1, msgId: 'm-shared' });
    writeFileSync(join(dir, 's-old.jsonl'), older.toString());
    utimesSync(
      join(dir, 's-old.jsonl'),
      new Date(T0 - 5000),
      new Date(T0 - 5000),
    );
    const newer = new Transcript('s-new');
    call(newer, { id: 'shared', startMin: 0, endMin: 1, msgId: 'm-shared' });
    call(newer, { id: 'fresh', startMin: 2, endMin: 3 });
    writeFileSync(join(dir, 's-new.jsonl'), newer.toString());
    const uses = [];
    await scanRuns(
      {
        root,
        projectName: 'F--dev-strike-calculator',
        fromMs: T0 - 86_400_000,
        toMs: T0 + 86_400_000,
      },
      (run) => {
        for (const e of run.events) if (e.kind === 'use') uses.push(e.id);
      },
    );
    assert.deepEqual(
      uses.sort(),
      ['fresh', 'shared'],
      'the shared call is visited once',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a tool call keeps the directory it ran in, and a text block keeps how its message stopped', async () => {
  const tx = new Transcript();
  tx.use({
    ts: iso(0),
    id: 'a',
    input: { command: 'ls' },
    cwd: 'C:\\invented\\repo',
  });
  tx.use({ ts: iso(1), id: 'b', input: { command: 'pwd' } });
  tx.assistant(iso(2), { stop: 'tool_use' });
  tx.endTurn(iso(3), { text: 'all done' });
  const [run] = (await loadFixture({ 's.jsonl': tx })).runs;
  const uses = run.events.filter((e) => e.kind === 'use');
  assert.equal(uses[0].cwd, 'C:\\invented\\repo');
  assert.equal(
    uses[1].cwd,
    null,
    'a record without a cwd gives null, not undefined',
  );
  assert.deepEqual(
    run.texts.map((t) => [t.text, t.stopReason]),
    [
      ['thinking', 'tool_use'],
      ['all done', 'end_turn'],
    ],
  );
});
