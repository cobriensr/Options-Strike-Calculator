import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelUse } from '../signals/model-use.mjs';
import { stalls } from '../signals/stalls.mjs';
import {
  Transcript,
  iso,
  runsOf,
  USER_OK,
  RULE_OK,
  WINDOW,
  T0,
} from './helpers.mjs';

const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

async function fixture() {
  // main session launches two agents, one on each model
  const main = new Transcript('main-1');
  main.use({
    ts: iso(0),
    id: 'agent-1',
    name: 'Agent',
    input: { subagent_type: 'implementer', model: 'sonnet', description: 'x' },
    model: OPUS,
  });
  main.result({ ts: iso(0, 5), id: 'agent-1', resolvedModel: SONNET });
  main.use({
    ts: iso(1),
    id: 'agent-2',
    name: 'Agent',
    input: { subagent_type: 'code-reviewer' },
    model: OPUS,
  });
  main.result({ ts: iso(1, 5), id: 'agent-2', resolvedModel: OPUS });

  // implementer on sonnet: one message split over two block records (usage repeated), plus one approval stall
  const impl = new Transcript('main-1');
  impl.assistant(iso(2), {
    model: SONNET,
    msgId: 'm-1',
    usage: {
      input_tokens: 10,
      output_tokens: 100,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 50,
    },
  });
  impl.use({
    ts: iso(2),
    id: 'i1',
    msgId: 'm-1',
    model: SONNET,
    usage: {
      input_tokens: 10,
      output_tokens: 100,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 50,
    },
  });
  impl.result({ ts: iso(40), id: 'i1', pd: USER_OK });
  impl.assistant(iso(41), {
    model: SONNET,
    msgId: 'm-2',
    usage: {
      input_tokens: 5,
      output_tokens: 20,
      cache_read_input_tokens: 500,
      cache_creation_input_tokens: 0,
    },
  });
  // reviewer on opus: a stall that is not an approval
  const rev = new Transcript('main-1');
  rev.use({ ts: iso(3), id: 'r1', model: OPUS });
  rev.result({ ts: iso(20), id: 'r1', pd: RULE_OK });
  rev.assistant(iso(21), {
    model: OPUS,
    msgId: 'm-3',
    usage: { input_tokens: 1, output_tokens: 7 },
  });
  return runsOf({
    'main-1.jsonl': main,
    'main-1/subagents/agent-i.jsonl': impl,
    'main-1/subagents/agent-i.meta.json': { agentType: 'implementer' },
    'main-1/subagents/agent-r.jsonl': rev,
    'main-1/subagents/agent-r.meta.json': { agentType: 'code-reviewer' },
  });
}

test('each assistant message is counted once even when its usage repeats on every block record', async () => {
  const runs = await fixture();
  const r = modelUse(runs, WINDOW);
  const impl = r.rows.find((x) => x.agentType === 'implementer');
  assert.equal(impl.model, SONNET);
  assert.equal(impl.messages, 2);
  assert.deepEqual(impl.tokens, {
    input: 15,
    output: 120,
    cacheRead: 1500,
    cacheCreate: 50,
  });
  assert.equal(impl.runs, 1);
});

test('agent launches are counted by type, requested model and the model that ran', async () => {
  const r = modelUse(await fixture(), WINDOW);
  assert.equal(r.count, 2);
  assert.deepEqual(
    r.agentCalls.map((c) => [c.type, c.requested, c.resolved, c.count]).sort(),
    [
      ['code-reviewer', 'default', OPUS, 1],
      ['implementer', 'sonnet', SONNET, 1],
    ],
  );
});

test('stall rate per model uses the stalls signal and shows approval waits apart', async () => {
  const runs = await fixture();
  const st = stalls(runs, WINDOW, { now: T0 + 6 * 3_600_000 });
  const r = modelUse(runs, WINDOW, { stalls: st });
  const impl = r.rows.find((x) => x.agentType === 'implementer');
  const rev = r.rows.find((x) => x.agentType === 'code-reviewer');
  assert.deepEqual(
    [
      impl.stalls,
      impl.stallsExApproval,
      impl.stallRate,
      impl.stallRateExApproval,
    ],
    [1, 0, 1, 0],
    'an approval wait is not the model',
  );
  assert.deepEqual([rev.stalls, rev.stallsExApproval], [1, 1]);
  assert.equal(r.byModel[SONNET].stallsExApproval, 0);
  assert.equal(r.byModel[OPUS].stallsExApproval, 1);
});

test('synthetic messages are not a model', async () => {
  const tx = new Transcript('s');
  tx.assistant(iso(0), { model: '<synthetic>', msgId: 'syn' });
  tx.assistant(iso(1), { model: SONNET, msgId: 'real' });
  const r = modelUse(await runsOf({ 's.jsonl': tx }), WINDOW);
  assert.deepEqual(Object.keys(r.byModel), [SONNET]);
  assert.equal(r.rows[0].messages, 1);
});

test('the three worst need three runs before they are ranked by stall rate', async () => {
  const r = modelUse(await fixture(), WINDOW, {
    stalls: stalls(await fixture(), WINDOW, { now: T0 + 6 * 3_600_000 }),
  });
  // two subagent rows, one run each: below the ranking floor, so they fall back to token volume
  assert.equal(r.examples.length, 2);
  assert.ok(r.examples[0].totalTokens >= r.examples[1].totalTokens);
});
