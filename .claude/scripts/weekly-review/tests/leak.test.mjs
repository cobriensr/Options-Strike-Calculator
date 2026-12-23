import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SIGNALS } from '../lib/registry.mjs';
import { runReview } from '../lib/review.mjs';
import { reviewFiles } from '../lib/report.mjs';
import { serializeAll } from '../lib/writer.mjs';
import { maskDeep, redact } from '../lib/redact.mjs';
import {
  addRun,
  latestExamples,
  newTally,
  scanRule,
} from '../lib/rule-tally.mjs';
import { RULES } from '../signals/rule-matchers.mjs';
import { Transcript, call, iso, USER_OK, RULE_OK, T0 } from './helpers.mjs';
import { AWS_KEY_ID } from './secret-shapes.mjs';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const PROJECT = 'F--dev-strike-calculator';

// Fake secrets, each in a different shape and each planted where a different part of the
// review would pick it up. The tails are what must not appear anywhere in the output.
const TAIL = {
  message: 'FAKESEEDmessage0123456789',
  bearer: 'FAKESEEDbearer0123456789',
  flag: 'FAKESEEDflag0123456789',
  testName: 'FAKESEEDtest0123456789',
  agentName: 'FAKESEEDagent0123456789abcdefgh',
  leak: 'FAKESEEDleak0123456789',
  assistant: 'FAKESEEDassistant0123456789',
  modelKey: 'FAKESEEDmodel0123456789',
  recordType: 'FAKESEEDrectype01',
  blockType: 'FAKESEEDblock0123',
};

function plant(root) {
  const dir = join(root, PROJECT);
  mkdirSync(join(dir, 'main-1', 'subagents'), { recursive: true });

  const main = new Transcript('main-1');
  main.user(
    iso(0),
    `no, I meant the other one, key sk-ant-api03-${TAIL.message}`,
    'human',
  );
  // a long approval wait whose command carries a bearer token
  call(main, {
    id: 'curl',
    startMin: 5,
    endMin: 125,
    pd: USER_OK,
    input: {
      command: `curl -H "Authorization: Bearer ${TAIL.bearer}" https://example.invalid && rm -rf /tmp/x`,
    },
  });
  // the same deploy pattern in two sessions, with a token flag
  for (let i = 0; i < 3; i++)
    call(main, {
      id: `d${i}`,
      startMin: 126 + i * 2,
      endMin: 127 + i * 2,
      pd: RULE_OK,
      input: { command: `vercel --token vcp_${TAIL.flag} deploy --prod` },
    });
  // a test that flips twice, with a secret in its name
  const failText = ` FAIL  src/__tests__/a.test.ts > a handler > rejects password=${TAIL.testName}\n Tests  1 failed | 4 passed (5)`;
  const passText = ' Tests  5 passed (5)';
  for (let i = 0; i < 2; i++) {
    call(main, {
      id: `f${i}`,
      startMin: 140 + i * 10,
      endMin: 140 + i * 10,
      pd: RULE_OK,
      input: { command: 'npx vitest run src/__tests__/a.test.ts' },
      text: failText,
    });
    call(main, {
      id: `p${i}`,
      startMin: 145 + i * 10,
      endMin: 145 + i * 10,
      pd: RULE_OK,
      input: { command: 'npx vitest run src/__tests__/a.test.ts' },
      text: passText,
    });
  }
  main.endTurn(iso(170), {
    text: `I wrote ghp_${TAIL.assistant}0000 into the config`,
  });
  // secret-shaped names that become KEYS in signals.json: a model, a record type, a content block type
  const odd = new Transcript('main-3');
  for (let i = 0; i < 3; i++)
    call(odd, {
      id: `m${i}`,
      startMin: 1 + i * 2,
      endMin: 2 + i * 2,
      pd: RULE_OK,
      input: { command: 'ls' },
    });
  odd.lines = odd.lines.map((l) =>
    l.replaceAll('claude-sonnet-5-5', `claude-sk-ant-api03-${TAIL.modelKey}`),
  );
  writeFileSync(join(dir, 'main-3.jsonl'), odd.toString());
  main.raw(
    JSON.stringify({
      type: `sk-ant-api03-${TAIL.recordType}`,
      timestamp: iso(172),
    }),
  );
  main.raw(
    JSON.stringify({
      type: 'assistant',
      uuid: 'u-block-seed',
      timestamp: iso(173),
      message: {
        id: 'msg-block-seed',
        model: 'claude-sonnet-5-5',
        stop_reason: 'end_turn',
        content: [{ type: `xoxb-1234567890-${TAIL.blockType}` }],
      },
    }),
  );
  writeFileSync(join(dir, 'main-1.jsonl'), main.toString());

  const other = new Transcript('main-2');
  for (let i = 0; i < 3; i++)
    call(other, {
      id: `o${i}`,
      startMin: 5 + i * 2,
      endMin: 6 + i * 2,
      pd: RULE_OK,
      input: { command: `vercel --token vcp_${TAIL.flag} deploy --prod` },
    });
  writeFileSync(join(dir, 'main-2.jsonl'), other.toString());

  // a subagent with the longest wait of all and a name that looks like a token
  const sub = new Transcript('main-1');
  call(sub, {
    id: 's',
    startMin: 5,
    endMin: 305,
    pd: USER_OK,
    input: { command: 'rm -rf /tmp/y && echo done' },
  });
  writeFileSync(
    join(dir, 'main-1', 'subagents', 'agent-s.jsonl'),
    sub.toString(),
  );
  writeFileSync(
    join(dir, 'main-1', 'subagents', 'agent-s.meta.json'),
    JSON.stringify({
      agentType: `impl-ghp_${TAIL.agentName}`,
      customAgentType: 'implementer',
    }),
  );
}

// A rule matcher cuts its evidence from the raw text, and a cut can land inside a secret. The tally keeps the
// matcher's slice only when the whole text has nothing to mask.

function hitFor(command, ruleId = 'ask-rule-in-subagent-market-hours') {
  const rule = RULES.find((r) => r.id === ruleId);
  const tally = newTally();
  const ts = T0 + 60_000; // Tue 11:01 CT, inside market hours
  const run = {
    id: 'F--dev-strike-calculator/s/subagents/agent-x.jsonl',
    kind: 'subagent',
    sessionId: 's',
    events: [
      {
        kind: 'use',
        ts,
        line: 7,
        id: 'u1',
        name: 'Bash',
        input: { command },
        raw: JSON.stringify({ command }),
      },
    ],
    texts: [],
  };
  addRun(tally, run, [scanRule(rule, '2026-10-01')]);
  return latestExamples(tally, ruleId).map((e) => e.text);
}

// AWS_KEY_ID is 20 characters: AKIA and 16 more; 10 of them are not a recognisable key
test('a matcher that cuts the raw command inside a secret does not leave half of it in the evidence', () => {
  // The ask-rule matcher keeps the first 150 characters of the command; the key starts at 140, so the cut lands inside it.
  const lead = 'rm -rf /tmp/x '.padEnd(140, 'a ');
  const command = `${lead.slice(0, 140)}${AWS_KEY_ID} and then some more text`;
  assert.equal(command.indexOf(AWS_KEY_ID), 140);
  assert.ok(
    !redact(command.slice(0, 150)).includes('<token>'),
    'cut at 150, the fragment has lost its shape: that is the leak',
  );
  const [text] = hitFor(command);
  assert.ok(text, 'the hit is kept');
  assert.ok(
    !text.includes(AWS_KEY_ID.slice(0, 8)) && !text.includes('FAKEFAKE'),
    `half a key survived: ${text}`,
  );
  assert.match(text, /<token>/, 'the whole text was masked, then cut');
});

test('a matcher that cuts text with nothing to mask keeps its own slice, tag and all', () => {
  const [text] = hitFor(`rm -rf /tmp/x ${'ab '.repeat(80)}`);
  assert.match(
    text,
    /^ask-rule:rm: rm -rf \/tmp\/x ab ab/,
    "the matcher's evidence, not the first words of the command",
  );
});

test('the around() window of another matcher gets the same treatment', () => {
  const rule = RULES.find((r) => r.id === 'briefs-repeat-standing-rules');
  const tally = newTally();
  // around() keeps 100 characters after "npm run review"; the key starts 91 characters after it, so 9 of its 20 are inside the window.
  const prompt = `Run npm run review${' x'.repeat(45)} ${AWS_KEY_ID}`;
  assert.equal(prompt.indexOf(AWS_KEY_ID), 'Run npm run review'.length + 91);
  const input = { subagentType: 'implementer', prompt };
  const run = {
    id: 'F--dev-strike-calculator/s/subagents/agent-y.jsonl',
    kind: 'subagent',
    sessionId: 's',
    events: [
      {
        kind: 'use',
        ts: T0 + 60_000,
        line: 3,
        id: 'u2',
        name: 'Agent',
        input,
        raw: JSON.stringify(input),
      },
    ],
    texts: [],
  };
  addRun(tally, run, [scanRule(rule, '2026-10-01')]);
  const [example] = latestExamples(tally, rule.id);
  assert.ok(example, 'the hit is kept');
  assert.ok(
    !example.text.includes(AWS_KEY_ID.slice(0, 8)) &&
      !example.text.includes(AWS_KEY_ID.slice(8)),
    `part of the key survived: ${example.text}`,
  );
});

// The worst stall quotes the first 90 characters of its command after masking. When that cut lands inside a masked
// span, the report turns the quotes into apostrophes and the writer's pass sees a new, unclosed span. Before the
// blank-line limit that took every heading after it.
async function reportFor(command) {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const dir = join(root, PROJECT);
    mkdirSync(dir, { recursive: true });
    const main = new Transcript('main-1');
    call(main, {
      id: 'long',
      startMin: 5,
      endMin: 305,
      pd: USER_OK,
      input: { command },
    });
    writeFileSync(join(dir, 'main-1.jsonl'), main.toString());
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    return serializeAll(reviewFiles(review));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const headingsOf = (text) => text.split('\n').filter((l) => /^#{1,3} /.test(l));

test('one excerpt cut inside a masked span costs the report none of its headings, in report.md or proposals.md', async () => {
  const prefix = `curl -s https://example.invalid/${'p'.repeat(25)} -d '`;
  assert.equal(prefix.length, 62);
  const nasty = `${prefix}{"auth": {"user": "alice", "pw": "hunter2xyz"}}' && rm -rf /tmp/x`;
  const benign = await reportFor('ls && rm -rf /tmp/x');
  const files = await reportFor(nasty);
  // The case is real: the quoted command in the report is cut inside the masked object.
  assert.match(
    files['report.md'],
    /\{'auth': \{'user': '<redact/,
    'the excerpt is cut inside the masked span, and its quotes are apostrophes',
  );
  assert.ok(
    !files['report.md'].includes('hunter2xyz') &&
      !files['report.md'].includes('alice'),
  );
  for (const name of ['report.md', 'proposals.md']) {
    assert.deepEqual(
      headingsOf(files[name]),
      headingsOf(benign[name]),
      `${name}: every heading survives`,
    );
  }
  assert.equal(
    headingsOf(files['report.md']).filter((h) => h.startsWith('## ')).length,
    9,
    'the seven sections, the backups and the reading notes are there',
  );
  assert.ok(
    headingsOf(files['proposals.md']).includes('## Where each signal landed'),
  );
  assert.ok(
    (files['report.md'].match(/<redacted>/g) ?? []).length < 12,
    'a handful of masks, not one per remaining word',
  );
});

test('a seeded fake secret appears nowhere in report.md, proposals.md or signals.json, in any field', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    plant(root);
    // A signal that writes the raw secret into both its Markdown and its JSON: the writers must catch it.
    const careless = {
      name: 'careless',
      title: 'Careless',
      run: () => ({
        count: 1,
        raw: `token=${TAIL.leak}`,
        nested: { list: [`Authorization: Bearer ${TAIL.leak}`] },
      }),
      render: (c) => `The raw value is ${c.raw}.\n`,
      slim: (r) => r,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [...SIGNALS, careless],
    });
    const files = serializeAll(reviewFiles(review));
    const report = files['report.md'];

    // The test is not vacuous: the things the secrets were planted in are in the output.
    assert.match(report, /ask-rule:rm/, 'the long approval wait is reported');
    assert.match(
      report,
      /vercel deploy --token --prod/,
      'the deploy pattern is reported',
    );
    assert.match(
      report,
      /rejects password=<redacted>`/,
      'masking stops at the end of the value and keeps the Markdown around it intact',
    );
    assert.match(
      report,
      /no, I meant the other one/,
      'the owner message is quoted',
    );
    assert.match(report, /The raw value is /);
    assert.equal(review.current.flaky.totalFlips, 2);

    for (const [where, text] of Object.entries(files)) {
      for (const [name, tail] of Object.entries(TAIL)) {
        assert.ok(
          !text.includes(tail),
          `${where} contains the seeded ${name} secret`,
        );
      }
    }
    // and no field of the raw results is the thing being relied on: signals.json parses and is complete
    const json = JSON.parse(files['signals.json']);
    assert.equal(json.current.careless.count, 1);
    assert.ok(json.current.stalls.count >= 2);
    // the secret-shaped names are masked where they are KEYS, and the entries are still there
    assert.deepEqual(Object.keys(json.counters.unknownTypes), ['<token>']);
    assert.deepEqual(Object.keys(json.counters.unknownBlocks), ['<token>']);
    const models = Object.keys(json.current['model-use'].byModel);
    assert.ok(models.includes('claude-<token>'), models.join(', '));
    assert.ok(models.includes('claude-sonnet-5-5'));

    // The finished files are fixed points of the masker, checked as values (not as JSON text,
    // where a key named "tokens" holding a count would look like a secret key).
    assert.deepEqual(maskDeep(json), json);
    assert.equal(redact(report), report);
    assert.equal(
      redact(files['proposals.md']),
      files['proposals.md'],
      'proposals.md is a fixed point too',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
