import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMessage, corrections } from '../signals/corrections.mjs';
import { Transcript, iso, runsOf, WINDOW } from './helpers.mjs';

test('the spec wording is the headline: no / I mean, stop, why did, status', () => {
  const headline = [
    ['no, I mean the other file', 'redirect'],
    ['No. That is not what I asked', 'redirect'],
    ['nope, the staging one', 'redirect'],
    ['I meant the staging one', 'redirect'],
    ['stop', 'stop'],
    ['stop doing that', 'stop'],
    ['why did you delete the worktree', 'why'],
    ['status', 'status'],
    ['staus', 'status'],
    ["so what's left?", 'status'],
  ];
  for (const [text, want] of headline)
    assert.deepEqual(
      [classifyMessage(text)?.category, classifyMessage(text)?.headline],
      [want, true],
      text,
    );
});

test('undo and retry are recognised but are not headline kinds', () => {
  for (const [text, want] of [
    ['please undo that', 'undo'],
    ['revert it and start again', 'undo'],
    ['try again', 'retry'],
    ["that didn't work", 'retry'],
  ]) {
    assert.deepEqual(
      [classifyMessage(text)?.category, classifyMessage(text)?.headline],
      [want, false],
      text,
    );
  }
});

test('wording outside the spec, and plain direction, is not a correction', () => {
  for (const text of [
    'why are we waiting after the close?', // "why did" only
    'wait, what do you need from me?',
    "you didn't run the tests",
    "don't touch the config",
    'that is wrong',
    'so what is left?',
    'yes, go ahead',
    'continue',
    '1',
    'thanks, that looks right',
    'now add a test for the empty case',
    'no',
  ]) {
    assert.equal(classifyMessage(text), null, text);
  }
});

test('only the start of a long message is read, so a pasted block does not trigger a match', () => {
  const pasted = `${'context line. '.repeat(40)} no, I mean that`;
  assert.equal(classifyMessage(pasted), null);
});

test('only owner messages in main sessions count', async () => {
  const main = new Transcript('main-1');
  main.user(iso(0), 'no, I mean the staging one', 'human');
  main.user(iso(1), 'no, this is a peer talking', 'peer');
  main.user(iso(2), 'no, a task notice', 'task-notification');
  main.user(iso(3), 'looks good', 'human');
  const sub = new Transcript('main-1');
  sub.user(iso(4), 'no, I mean the prompt given to an agent', 'human');
  const r = corrections(
    await runsOf({
      'main-1.jsonl': main,
      'main-1/subagents/agent-x.jsonl': sub,
    }),
    WINDOW,
  );
  assert.equal(r.humanMessages, 2);
  assert.equal(r.count, 1);
  assert.equal(r.byCategory.redirect, 1);
  assert.equal(r.per100Messages, 50);
});

test('a message typed while the agent was mid-turn (a queued command) is an owner message', async () => {
  const tx = new Transcript('main-1');
  tx.user(iso(0), 'start the review', 'human');
  tx.attachment(iso(1), {
    type: 'queued_command',
    prompt: 'stop, that is the wrong branch',
    source_uuid: 'q-1',
    origin: { kind: 'human' },
    commandMode: 'prompt',
  });
  tx.attachment(iso(2), {
    type: 'queued_command',
    prompt: [
      { type: 'text', text: 'no, I mean main' },
      { type: 'image', source: {} },
    ],
    source_uuid: 'q-2',
    origin: { kind: 'human' },
  });
  tx.attachment(iso(3), {
    type: 'queued_command',
    prompt: 'stop everything',
    source_uuid: 'q-3',
    origin: { kind: 'task-notification', producer: 'x' },
  });
  tx.attachment(iso(4), {
    type: 'queued_command',
    prompt: 'stop everything',
    source_uuid: 'q-4',
    origin: { kind: 'peer' },
  });
  const r = corrections(await runsOf({ 'main-1.jsonl': tx }), WINDOW);
  assert.equal(
    r.humanMessages,
    3,
    'one typed, two queued; the notice and the peer are not the owner',
  );
  assert.deepEqual([r.byCategory.stop, r.byCategory.redirect], [1, 1]);
});

test('"status" counts from the second ask in a session; the first is just a question', async () => {
  const once = new Transcript('s1');
  once.user(iso(0), 'status', 'human');
  const thrice = new Transcript('s2');
  thrice.user(iso(0), 'status', 'human');
  thrice.user(iso(30), 'Status?', 'human');
  thrice.user(iso(60), 'status', 'human');
  const r = corrections(
    await runsOf({ 'one.jsonl': once, 'three.jsonl': thrice }),
    WINDOW,
  );
  assert.equal(
    r.byCategory.status,
    2,
    'three asks in one session count twice, one ask counts none',
  );
  assert.equal(r.count, 2);
});

test('retry and undo get their own row and never reach the headline', async () => {
  const tx = new Transcript('s1');
  for (let i = 0; i < 5; i++) tx.user(iso(i), 'try again', 'human');
  tx.user(iso(6), 'please undo that', 'human');
  tx.user(iso(7), 'no, I mean the other one', 'human');
  const r = corrections(await runsOf({ 's1.jsonl': tx }), WINDOW);
  assert.equal(r.count, 1);
  assert.deepEqual(r.also, { undo: 1, retry: 5 });
  assert.equal(r.alsoCount, 6);
  assert.equal(r.humanMessages, 7);
  assert.ok(
    r.examples.every((e) => e.category !== 'retry' && e.category !== 'undo'),
  );
});

test('the three worst are the clearest corrections, newest first among equals', async () => {
  const tx = new Transcript('s1');
  tx.user(iso(0), 'stop', 'human');
  tx.user(iso(1), 'why did you push', 'human');
  tx.user(iso(2), 'no, I mean the other one', 'human');
  tx.user(iso(3), 'stop that', 'human');
  tx.user(iso(4), 'no, wrong branch', 'human');
  const r = corrections(await runsOf({ 's1.jsonl': tx }), WINDOW);
  // stop weighs most, then redirect and why; among equals the newest comes first.
  assert.deepEqual(
    r.examples.map((e) => e.category),
    ['stop', 'stop', 'redirect'],
  );
  assert.deepEqual(
    r.examples.map((e) => e.ts),
    [iso(3), iso(0), iso(4)].map(Date.parse),
  );
  assert.match(r.examples[0].ref, /s1\.jsonl:\d+$/);
});

test('messages outside the window are not counted', async () => {
  const tx = new Transcript('s1');
  tx.user(iso(-3 * 24 * 60), 'stop', 'human');
  tx.user(iso(0), 'stop', 'human');
  const r = corrections(
    await runsOf({ 's1.jsonl': tx }, { fromMs: Date.parse(iso(-5 * 24 * 60)) }),
    WINDOW,
  );
  assert.equal(r.humanMessages, 1);
  assert.equal(r.count, 1);
});

test('quoted excerpts have secrets masked', async () => {
  const tx = new Transcript('s1');
  tx.user(
    iso(0),
    `no, I meant the other key: sk-ant-api03-${'AbCdEfGhIjKlMnOpQrStUv'}`,
    'human',
  );
  const r = corrections(await runsOf({ 's1.jsonl': tx }), WINDOW);
  assert.ok(!r.examples[0].text.includes('AbCdEfGh'));
});
