import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stalls,
  STALL_MINUTES,
  SHARED_PAUSE_MS,
  SHARED_SPAN_MS,
} from '../signals/stalls.mjs';
import {
  Transcript,
  call,
  iso,
  runsOf,
  USER_OK,
  RULE_OK,
  WINDOW,
  T0,
} from './helpers.mjs';

const NOW = T0 + 6 * 3_600_000;
const run = async (files, opts = {}) =>
  stalls(await runsOf(files), WINDOW, { now: NOW, ...opts });
const classes = (r) => r.all.map((s) => s.class);

test('the threshold is "more than 10 minutes": exactly 10:00 is not a stall, 10:01 is', async () => {
  assert.equal(STALL_MINUTES, 10);
  const edge = new Transcript();
  call(edge, { id: 'a', startMin: 0, endMin: 10, pd: USER_OK });
  assert.equal((await run({ 'e.jsonl': edge })).count, 0, 'exactly 10 minutes');

  const over = new Transcript();
  call(over, { id: 'a', startMin: 0, endMin: 10, endSec: 1, pd: USER_OK });
  assert.equal(
    (await run({ 'o.jsonl': over })).count,
    1,
    'ten minutes and a second',
  );

  const under = new Transcript();
  call(under, { id: 'a', startMin: 0, endMin: 9, endSec: 59, pd: USER_OK });
  assert.equal((await run({ 'u.jsonl': under })).count, 0);
});

test('the same threshold applies to a stretch with no call running: 10:00 is fine, 10:01 is a stall', async () => {
  for (const [sec, want] of [
    [0, 0],
    [1, 1],
  ]) {
    const tx = new Transcript();
    call(tx, { id: 'a', startMin: 0, endMin: 1, pd: RULE_OK });
    tx.assistant(iso(11, sec));
    assert.equal(
      (await run({ 't.jsonl': tx })).count,
      want,
      `${sec}s past ten minutes`,
    );
  }
});

test('releases are clustered by when the results landed, not by when the calls started', async () => {
  // Calls start X, Y, Z in that order. Results land X at 0 s, Z at 10 s, Y at 1000 s.
  // X and Z were released together; Y was released alone, 16 minutes later.
  const make = (id, startMin, endSec) => {
    const tx = new Transcript(`s-${id}`);
    tx.use({ ts: iso(startMin), id });
    tx.result({ ts: iso(60, endSec), id });
    return tx;
  };
  const r = await run({
    'x.jsonl': make('x', 0, 0),
    'y.jsonl': make('y', 1, 1000),
    'z.jsonl': make('z', 2, 10),
  });
  const byRun = Object.fromEntries(
    r.all.map((s) => [s.run.slice(-7, -6), s.class]),
  );
  assert.deepEqual(byRun, {
    x: 'waiting_on_approval',
    z: 'waiting_on_approval',
    y: 'unclassified',
  });
});

test('the threshold is an option', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 4, pd: USER_OK });
  assert.equal((await run({ 't.jsonl': tx })).count, 0);
  assert.equal(
    (await run({ 't.jsonl': tx }, { thresholdMinutes: 3 })).count,
    1,
  );
});

test('an owner decision on the result proves a wait on approval, and the command shape is recorded', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'a',
    startMin: 0,
    endMin: 40,
    pd: USER_OK,
    input: { command: 'rm -rf /tmp/scratch && echo done' },
  });
  const r = await run({ 't.jsonl': tx });
  assert.deepEqual(classes(r), ['waiting_on_approval']);
  const [s] = r.all;
  assert.equal(s.minutes, 40);
  assert.match(s.shape, /ask-rule:rm/);
  assert.equal(s.evidence, 'owner decision recorded (user_temporary)');
  assert.deepEqual(r.approvalShapes, [
    { shape: 'ask-rule:rm', count: 1, minutes: 40 },
  ]);
});

test('a long call auto-approved by a rule is a long command, not an approval wait', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'a',
    startMin: 0,
    endMin: 14,
    pd: RULE_OK,
    input: { command: 'npm run review' },
  });
  call(tx, {
    id: 'b',
    startMin: 20,
    endMin: 31,
    pd: RULE_OK,
    bgTask: true,
    input: { command: 'npm run review' },
  });
  const r = await run({ 't.jsonl': tx });
  assert.deepEqual(classes(r), ['long_command', 'long_command']);
  assert.equal(r.byClass.waiting_on_approval.count, 0);
});

test('runs released at the same moment were waiting on one prompt queue, even with no decision recorded', async () => {
  const a = new Transcript('s1');
  call(a, { id: 'a', startMin: 0, endMin: 120, endSec: 5 });
  const b = new Transcript('s2');
  call(b, { id: 'b', startMin: 10, endMin: 120, endSec: 30 });
  const r = await run({ 'a.jsonl': a, 'b.jsonl': b });
  assert.deepEqual(classes(r).sort(), [
    'waiting_on_approval',
    'waiting_on_approval',
  ]);
  assert.match(r.all[0].evidence, /released together with 1 other run/);
  assert.equal(r.all[0].shared, 2);
});

test('releases further apart than the pause window are not a shared pause', async () => {
  assert.equal(SHARED_PAUSE_MS, 120_000);
  const a = new Transcript('s1');
  call(a, { id: 'a', startMin: 0, endMin: 120 });
  const b = new Transcript('s2');
  call(b, { id: 'b', startMin: 10, endMin: 123 });
  const r = await run({ 'a.jsonl': a, 'b.jsonl': b });
  assert.deepEqual(classes(r), ['unclassified', 'unclassified']);
});

test('a lone slow call with no decision recorded is unclassified, not an approval', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 50 });
  assert.deepEqual(classes(await run({ 't.jsonl': tx })), ['unclassified']);
});

test('a call a rule approved is never an approval wait, even when others were released with it', async () => {
  const a = new Transcript('s1');
  call(a, { id: 'a', startMin: 0, endMin: 60, endSec: 5, pd: RULE_OK });
  const b = new Transcript('s2');
  call(b, { id: 'b', startMin: 0, endMin: 60, endSec: 10, pd: USER_OK });
  const r = await run({ 'a.jsonl': a, 'b.jsonl': b });
  const byRun = Object.fromEntries(
    r.all.map((s) => [s.run.split('/').at(-1), s.class]),
  );
  assert.equal(byRun['a.jsonl'], 'long_command');
  assert.equal(byRun['b.jsonl'], 'waiting_on_approval');
});

test('an owner answering a question counts as release evidence but is not itself a stall', async () => {
  const asker = new Transcript('s1');
  call(asker, {
    id: 'q',
    startMin: 0,
    endMin: 90,
    endSec: 2,
    name: 'AskUserQuestion',
    input: {},
    pd: USER_OK,
  });
  const worker = new Transcript('s2');
  call(worker, { id: 'w', startMin: 5, endMin: 90, endSec: 20 });
  const r = await run({ 'q.jsonl': asker, 'w.jsonl': worker });
  assert.equal(r.excluded.asked_owner, 1);
  assert.deepEqual(classes(r), ['waiting_on_approval']);
  assert.equal(r.count, 1);
});

test('waiting on a foreground child agent is by design and not counted', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'a',
    startMin: 0,
    endMin: 45,
    name: 'Agent',
    input: { subagent_type: 'code-reviewer' },
    pd: RULE_OK,
  });
  const r = await run({ 't.jsonl': tx });
  assert.equal(r.count, 0);
  assert.equal(r.excluded.waiting_by_design, 1);
});

test('parallel calls from one turn come back together and are one stall, keeping the call that was approved', async () => {
  const tx = new Transcript();
  tx.use({ ts: iso(0), id: 'edit', name: 'Edit', input: {}, msgId: 'turn-1' });
  tx.use({
    ts: iso(0),
    id: 'bash',
    name: 'Bash',
    input: { command: 'git checkout -- file.txt' },
    msgId: 'turn-1',
  });
  tx.result({ ts: iso(30), id: 'edit', pd: RULE_OK });
  tx.result({ ts: iso(30), id: 'bash', pd: USER_OK });
  const r = await run({ 't.jsonl': tx });
  assert.equal(r.count, 1);
  assert.equal(r.all[0].tool, 'Bash');
  assert.equal(r.all[0].siblings, 1);
  assert.match(r.all[0].shape, /ask-rule:git/);
});

test('an ask-rule command with no decision recorded is still an approval wait', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'a',
    startMin: 0,
    endMin: 25,
    input: { command: 'git branch -D old-work' },
  });
  const r = await run({ 't.jsonl': tx });
  assert.equal(r.all[0].class, 'waiting_on_approval');
  assert.equal(r.all[0].evidence, 'ask-rule command, no decision recorded');
});

test('a call with no result while the run carried on is "never answered"', async () => {
  const tx = new Transcript();
  tx.use({
    ts: iso(0),
    id: 'lost',
    name: 'Bash',
    input: { command: 'sleep 1' },
  });
  call(tx, { id: 'next', startMin: 30, endMin: 31, pd: RULE_OK });
  const r = await run({ 't.jsonl': tx });
  assert.deepEqual(classes(r), ['never_answered']);
  assert.equal(r.all[0].minutes, 30);
});

test('a call with no result and nothing after it is open, listed apart and never counted', async () => {
  const tx = new Transcript();
  tx.use({
    ts: iso(0),
    id: 'running',
    name: 'Bash',
    input: { command: 'npm run review' },
  });
  const r = await run({ 't.jsonl': tx });
  assert.equal(r.count, 0);
  assert.equal(r.open.length, 1);
  assert.equal(r.open[0].tool, 'Bash');
  assert.equal(r.open[0].ageMinutes, 360);
});

test('a young call with no result is not even listed as open', async () => {
  const tx = new Transcript();
  tx.use({ ts: iso(355), id: 'young', name: 'Bash', input: { command: 'ls' } });
  const r = await run({ 't.jsonl': tx });
  assert.equal(r.open.length, 0);
});

test('a call open for more than 12 hours is an abandoned session, not an open call', async () => {
  const tx = new Transcript();
  tx.use({ ts: iso(0), id: 'old', name: 'Bash', input: { command: 'ls' } });
  const r = await stalls(await runsOf({ 't.jsonl': tx }), WINDOW, {
    now: T0 + 13 * 3_600_000,
  });
  assert.equal(r.open.length, 0);
  assert.equal(r.abandoned.length, 1);
  assert.equal(r.count, 0);
});

test('abandoned entries keep a reference, a tool and how long, so the owner can look', async () => {
  const tx = new Transcript();
  tx.use({
    ts: iso(0),
    id: 'lost',
    name: 'Bash',
    input: { command: 'sleep 1' },
  });
  call(tx, { id: 'next', startMin: 13 * 60, endMin: 13 * 60 + 1, pd: RULE_OK });
  const r = await stalls(await runsOf({ 't.jsonl': tx }), WINDOW, {
    now: T0 + 14 * 3_600_000,
  });
  assert.equal(r.abandoned.length, 1);
  assert.equal(r.abandoned[0].tool, 'Bash');
  assert.equal(r.abandoned[0].minutes, 13 * 60);
  assert.match(r.abandoned[0].ref, /t\.jsonl:\d+$/);
});

test('open entries carry the command shape; an ask-rule command is flagged as probably an unanswered prompt', async () => {
  const tx = new Transcript();
  tx.use({
    ts: iso(0),
    id: 'rm',
    name: 'Bash',
    input: { command: 'rm -rf /tmp/scratch && echo done' },
  });
  const plain = new Transcript('s2');
  plain.use({
    ts: iso(0),
    id: 'build',
    name: 'Bash',
    input: { command: 'npm run build' },
  });
  const r = await run({ 'a.jsonl': tx, 'b.jsonl': plain });
  const byTool = Object.fromEntries(r.open.map((o) => [o.shape, o]));
  assert.equal(byTool['ask-rule:rm+compound'].probablePrompt, true);
  assert.equal(byTool.simple.probablePrompt, false);
  assert.equal(r.count, 0, 'open calls are still never counted');
});

test('a release cluster cannot chain on for longer than its span limit', async () => {
  assert.equal(SHARED_SPAN_MS, 300_000);
  // Eight runs, each released 100 s after the last: every neighbour is inside the 2 minute window,
  // but the chain runs 700 s. Only the first stretch up to the span limit is one release.
  const files = {};
  for (let i = 0; i < 8; i++) {
    const tx = new Transcript(`chain${i}`);
    tx.use({ ts: iso(1), id: `c${i}` });
    tx.result({ ts: iso(60, i * 100), id: `c${i}` });
    files[`c${i}.jsonl`] = tx;
  }
  const r = await run(files);
  const clusters = new Set(r.all.map((s) => s.cluster));
  assert.ok(clusters.size >= 2, 'the chain is cut into more than one cluster');
  assert.ok(
    r.all.every((s) => s.class === 'waiting_on_approval'),
    'each piece still has at least two runs',
  );
});

test('"released together" only counts for tools that can prompt', async () => {
  const mk = (id, name) => {
    const tx = new Transcript(`s-${id}`);
    tx.use({
      ts: iso(0),
      id,
      name,
      input: name === 'Bash' ? { command: 'ls' } : {},
    });
    tx.result({ ts: iso(40, id === 'a' ? 0 : 20), id });
    return tx;
  };
  const r = await run({
    'a.jsonl': mk('a', 'Bash'),
    'b.jsonl': mk('b', 'Read'),
  });
  const byTool = Object.fromEntries(r.all.map((s) => [s.tool, s.class]));
  assert.equal(byTool.Bash, 'waiting_on_approval');
  assert.equal(
    byTool.Read,
    'unclassified',
    'a Read never prompts, so landing with a prompt queue proves nothing',
  );
});

test('the approval figures lead with wall-clock and market hours, and split out the owner being away', async () => {
  // Two runs wait in the same 14:30-15:30 CT hour (30 market minutes); one waits overnight for 7 hours.
  const a = new Transcript('a');
  call(a, { id: 'a1', startMin: 210, endMin: 270, pd: USER_OK });
  const b = new Transcript('b');
  call(b, { id: 'b1', startMin: 225, endMin: 270, pd: USER_OK });
  const night = new Transcript('n');
  call(night, { id: 'n1', startMin: 540, endMin: 540 + 7 * 60, pd: USER_OK });
  const r = await run({ 'a.jsonl': a, 'b.jsonl': b, 'n.jsonl': night });
  const ap = r.approval;
  assert.equal(ap.count, 3);
  assert.equal(
    ap.minutes,
    60 + 45 + 420,
    'agent time adds the two runs that waited together',
  );
  assert.equal(ap.wallMinutes, 60 + 420, 'wall-clock counts the overlap once');
  assert.equal(ap.marketMinutes, 30, 'only 14:30-15:00 CT is market time');
  assert.deepEqual(
    [ap.away.count, ap.away.wallMinutes, ap.away.marketMinutes],
    [1, 420, 0],
  );
  assert.deepEqual(
    [ap.attended.count, ap.attended.wallMinutes, ap.attended.marketMinutes],
    [2, 60, 30],
  );
  assert.equal(r.wallMinutes, 60 + 420);
});

test('a wait of exactly 6 hours is not the owner being away; one minute more is', async () => {
  const mk = (id, extra) => {
    const tx = new Transcript(`s-${id}`);
    call(tx, { id, startMin: 0, endMin: 360, endSec: extra, pd: USER_OK });
    return tx;
  };
  assert.equal((await run({ 'a.jsonl': mk('a', 0) })).approval.away.count, 0);
  assert.equal((await run({ 'b.jsonl': mk('b', 1) })).approval.away.count, 1);
});

test('auto-approved shell calls give the runtime yardstick the report states', async () => {
  const tx = new Transcript();
  // 100 auto-approved calls of 1 minute apiece, one of 9.5 minutes, plus a prompted call that must not count
  for (let i = 0; i < 100; i++)
    call(tx, { id: `q${i}`, startMin: i * 2, endMin: i * 2 + 1, pd: RULE_OK });
  tx.use({ ts: iso(300), id: 'slow' });
  tx.result({ ts: iso(309, 30), id: 'slow', pd: RULE_OK });
  call(tx, { id: 'asked', startMin: 320, endMin: 340, pd: USER_OK });
  const r = await run({ 't.jsonl': tx });
  assert.equal(r.runtime.calls, 101);
  assert.equal(r.runtime.maxMinutes, 9.5);
  assert.ok(r.runtime.p99Minutes >= 1 && r.runtime.p99Minutes <= 9.5);
});

test('an auto-approved call issued alongside one that waited on a prompt is not runtime: it only got its result when the slow one did', async () => {
  const tx = new Transcript();
  tx.use({ ts: iso(0), id: 'fast', msgId: 'turn-1', input: { command: 'ls' } });
  tx.use({
    ts: iso(0),
    id: 'slow',
    msgId: 'turn-1',
    input: { command: 'rm -rf /tmp/x' },
  });
  tx.result({ ts: iso(65), id: 'fast', pd: RULE_OK });
  tx.result({ ts: iso(65), id: 'slow', pd: USER_OK });
  call(tx, { id: 'alone', startMin: 70, endMin: 72, pd: RULE_OK });
  const r = await run({ 't.jsonl': tx });
  assert.deepEqual([r.runtime.calls, r.runtime.maxMinutes], [1, 2]);
});

test('no call outstanding and no reply for over 10 minutes is "nothing running, no reply"', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1, pd: RULE_OK });
  tx.assistant(iso(30));
  const r = await run({ 't.jsonl': tx });
  assert.deepEqual(classes(r), ['no_call']);
  assert.equal(r.all[0].minutes, 29);
});

test('a turn that ended and then sat for an hour is the agent finished, not a stall', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1, pd: RULE_OK });
  tx.endTurn(iso(2));
  tx.user(iso(90), 'next task please', 'human');
  assert.equal((await run({ 't.jsonl': tx })).count, 0);
});

test('a turn that ended on a backgrounded command and needed a nudge is a stall; a task notice waking it is not', async () => {
  const nudged = new Transcript();
  call(nudged, {
    id: 'a',
    startMin: 0,
    endMin: 1,
    pd: RULE_OK,
    bgTask: true,
    input: { command: 'npm run review', run_in_background: true },
  });
  nudged.endTurn(iso(2));
  nudged.user(iso(40), 'status', 'human');
  const r1 = await run({ 'n.jsonl': nudged });
  assert.deepEqual(classes(r1), ['backgrounded']);

  const woken = new Transcript();
  call(woken, {
    id: 'a',
    startMin: 0,
    endMin: 1,
    pd: RULE_OK,
    bgTask: true,
    input: { command: 'npm run review', run_in_background: true },
  });
  woken.endTurn(iso(2));
  woken.user(
    iso(40),
    '<task-notification>done</task-notification>',
    'task-notification',
  );
  assert.equal((await run({ 'w.jsonl': woken })).count, 0);
});

test('system plumbing records do not start an idle stall', async () => {
  const tx = new Transcript();
  call(tx, { id: 'a', startMin: 0, endMin: 1, pd: RULE_OK });
  tx.endTurn(iso(2));
  tx.user(iso(5), '<local-command-stdout>ok</local-command-stdout>', null);
  tx.user(iso(120), '<system-reminder>x</system-reminder>', null);
  assert.equal((await run({ 't.jsonl': tx })).count, 0);
});

test('a stall belongs to the window its wait began in', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'a',
    startMin: -2 * 24 * 60,
    endMin: -2 * 24 * 60 + 30,
    pd: USER_OK,
  });
  call(tx, { id: 'b', startMin: 0, endMin: 30, pd: USER_OK });
  const runs = await runsOf({ 't.jsonl': tx });
  assert.equal(stalls(runs, WINDOW, { now: NOW }).count, 1);
  assert.equal(
    stalls(
      runs,
      { start: T0 - 3 * 86_400_000, end: T0 - 86_400_000 },
      { now: NOW },
    ).count,
    1,
  );
});

test('minutes inside market hours are counted; an overnight wait has none', async () => {
  const day = new Transcript();
  call(day, { id: 'a', startMin: 210, endMin: 270, pd: USER_OK }); // 14:30-15:30 CT
  const night = new Transcript();
  call(night, { id: 'b', startMin: 540, endMin: 900, pd: USER_OK }); // 20:00 CT - 02:00 CT
  const r = await run({ 'd.jsonl': day, 'n.jsonl': night });
  const byMin = Object.fromEntries(
    r.all.map((s) => [s.minutes, s.marketMinutes]),
  );
  assert.equal(byMin[60], 30);
  assert.equal(byMin[360], 0);
  assert.equal(r.byClass.waiting_on_approval.marketCount, 1);
});

test('runs released at one moment are one event among the three worst, though each is counted', async () => {
  const files = {};
  [100, 90].forEach((len, i) => {
    const tx = new Transcript(`pair${i}`);
    tx.use({ ts: iso(120 - len), id: `p${i}` });
    tx.result({ ts: iso(120, i * 20), id: `p${i}`, pd: USER_OK });
    files[`p${i}.jsonl`] = tx;
  });
  const solo = new Transcript('solo');
  call(solo, { id: 's', startMin: 300, endMin: 330, pd: USER_OK });
  files['solo.jsonl'] = solo;
  const r = await run(files);
  assert.equal(r.count, 3);
  assert.deepEqual(
    r.examples.map((s) => s.minutes),
    [100, 30],
  );
});

test('the three worst are the longest counted stalls', async () => {
  const files = {};
  [15, 90, 40, 25].forEach((len, i) => {
    const tx = new Transcript(`s${i}`);
    call(tx, {
      id: `c${i}`,
      startMin: i * 200,
      endMin: i * 200 + len,
      pd: USER_OK,
    });
    files[`t${i}.jsonl`] = tx;
  });
  const r = await run(files);
  assert.deepEqual(
    r.examples.map((s) => s.minutes),
    [90, 40, 25],
  );
  assert.ok(
    r.examples.every((s) =>
      /^t\d\.jsonl:\d+$/.test(s.ref.replace(/^.*\//, '')),
    ),
    'each example points at a file and line',
  );
  assert.equal(r.count, 4);
});
