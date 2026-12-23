import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excerpt, maskDeep, redact, residualMasks } from '../lib/redact.mjs';
import { serialize } from '../lib/writer.mjs';
import { SHAPES } from './secret-shapes.mjs';

test('credential shapes are masked before they are quoted', () => {
  for (const [name, text, secret] of SHAPES) {
    const out = redact(text);
    assert.ok(
      !out.includes(secret),
      `${name}: "${secret}" survived as "${out}"`,
    );
  }
});

test('masking is idempotent and survives being applied to a whole document', () => {
  for (const [name, text] of SHAPES) {
    const once = redact(text);
    assert.equal(redact(once), once, name);
  }
});

test('every shape in the table is found by the residual scan before masking and none after', () => {
  for (const [name, text] of SHAPES) {
    assert.ok(
      residualMasks(text).length > 0,
      `${name}: nothing flagged in the raw text`,
    );
    assert.deepEqual(
      residualMasks(redact(text)),
      [],
      `${name}: still flagged after masking`,
    );
  }
});

test('ordinary text, paths, refs and short words are left alone', () => {
  const keep = [
    'cd /f/dev/strike-calculator && npm run review',
    'abcdef',
    '44444444-4444-4444-4444-444444444444/subagents/agent-aimpl-t4a-4444444444444444.jsonl:153',
    'C:/Users/someone/AppData/Local/Temp/claude/F--dev-strike-calculator/scratchpad/probe',
    '| Tokens (in+out+cache) | Runs |',
    'git rm -r old && git status --short',
    'mkdir -p out && ssh -p 22 host',
    'mkdir -p foo',
    'ssh -p 22 host',
    'tsc -p tsconfig.json',
    'docker run -p 8080:80 img',
    'echo done | tee build.log',
    'echo hello | vercel env ls',
    'docs/superpowers/specs/weekly-improvement-loop-2026-11-04.md',
    '{"status": "ok", "count": 3, "items": ["a", "b"]}',
    'He said "it works" and then left.',
    'echo "He said \\"it works\\" today"',
    '{"note": "a \\"quoted\\" word", "n": 1}',
    'curl -d "{\\"name\\": \\"alice\\", \\"count\\": 3}" https://x',
    'C:\\\\Users\\\\someone\\\\AppData',
  ];
  for (const text of keep) assert.equal(redact(text), text);
  for (const text of keep) assert.deepEqual(residualMasks(text), [], text);
});

test('masking stops at a closing backtick, so Markdown code spans stay intact', () => {
  assert.equal(
    redact('`rejects password=hunter2` and more'),
    '`rejects password=<redacted>` and more',
  );
  assert.equal(
    redact('`vercel --token abc123 `'),
    '`vercel --token <redacted> `',
  );
  assert.equal(
    redact('`Authorization: Bearer abcdef0123456789abcdef` end'),
    '`Authorization: <redacted>` end',
  );
});

test('an excerpt is one line, masked before it is cut, and capped', () => {
  const out = excerpt(`line one\nline two ${'word '.repeat(60)}`, 50);
  assert.ok(!out.includes('\n'));
  assert.equal(out.length, 50);
  assert.ok(out.endsWith('…'));
  // a secret that straddles the cut must not leave a recognisable half behind
  const cut = excerpt(
    `${'x '.repeat(20)}sk-ant-api03-${'AbCdEfGhIjKlMnOpQrStUvWxYz'}`,
    50,
  );
  assert.ok(!cut.includes('sk-ant'));
});

test('inside a secret-named object the inner keys stay readable and every scalar goes, numbers included', () => {
  const out = redact(
    '{"credentials": {"user": "alice", "pass": "FAKEPASS123", "port": 5432, "ok": true, "nested": {"id": [1, 2]}}}',
  );
  assert.equal(
    out,
    '{"credentials": {"user": "<redacted>", "pass": "<redacted>", "port": "<redacted>", "ok": true, "nested": {"id": ["<redacted>", "<redacted>"]}}}',
  );
  assert.equal(
    redact("{'token': {'value': 'x', 'n': None}}"),
    "{'token': {'value': '<redacted>', 'n': None}}",
  );
});

test('an escaped quote inside an ordinary string does not end it, so the inner keys after it stay readable', () => {
  const out = redact(
    '{"token": {"v": "a\\"b c", "w": "x", "list": ["y\\"z", 2]}}',
  );
  assert.equal(
    out,
    '{"token": {"v": "<redacted>", "w": "<redacted>", "list": ["<redacted>", "<redacted>"]}}',
  );
});

test('shell-escaped JSON is masked the same way as plain JSON, inner keys readable', () => {
  const out = redact(
    'curl -d "{\\"credentials\\": {\\"user\\": \\"alice\\", \\"port\\": 5432}}" https://x',
  );
  assert.equal(
    out,
    'curl -d "{\\"credentials\\": {\\"user\\": \\"<redacted>\\", \\"port\\": "<redacted>"}}" https://x',
  );
});

test('text on either side of a masked span is untouched, and a later secret key is still found', () => {
  const out = redact(
    'before {"token": {"a": "FAKEONE12345"}} between {"password": "FAKETWO12345"} after',
  );
  assert.equal(
    out,
    'before {"token": {"a": "<redacted>"}} between {"password": "<redacted>"} after',
  );
});

test('a span cut off before its closing bracket is masked through the end, whatever the cut point', () => {
  const full =
    '{"token": {"value": "FAKECUTVALUE12", "list": ["FAKECUTITEM34", 99], "tail": "FAKECUTTAIL56"}} done';
  const secrets = ['FAKECUTVALUE12', 'FAKECUTITEM34', 'FAKECUTTAIL56'];
  for (let cut = 1; cut <= full.length; cut++) {
    const text = full.slice(0, cut);
    const out = redact(text);
    for (const secret of secrets) {
      // a secret that is only partly present is still masked from where its value starts
      const start = text.indexOf(secret.slice(0, 6));
      if (start >= 0)
        assert.ok(
          !out.includes(secret.slice(0, 6)),
          `cut at ${cut}: "${secret.slice(0, 6)}" survived`,
        );
    }
    assert.equal(redact(out), out, `cut at ${cut}: not idempotent`);
  }
  // and an array, and a cut straight after the colon
  assert.ok(!redact('{"secrets": ["FAKEARRAY1", "FAKEARR').includes('FAKEARR'));
  assert.equal(redact('{"token":'), '{"token":');
  assert.equal(redact('{"token": '), '{"token": ');
});

// A Markdown file the way the writer sees it: an excerpt cut inside a masked span (the report turns its quotes into
// apostrophes) sits in a list, with the rest of the file after a blank line.
const REPORT_AROUND = (cut) =>
  [
    '# Report',
    '',
    '## 1. Stalls',
    '',
    `1. **8 h**, Bash "${cut}" owner decision recorded.`,
    '2. **7 h**, the next item in the list.',
    '',
    '## 2. Owner corrections',
    '',
    'Some text with "a quote" in it.',
    '',
    '### Three worst',
    '',
    '## 3. Repeats',
    '',
    'More text.',
  ].join('\n');
const headings = (text) => text.split('\n').filter((l) => l.startsWith('#'));

test('an excerpt cut inside a masked span ends at the next blank line, so no heading after it is lost', () => {
  const cuts = [
    "curl https://x.test -d '{'auth': {'user': 'alice', 'pw': 'FAKECUTPW123",
    'curl -d \'{"auth": {"user": "alice',
    "{'token': 'FAKECUTTOKEN1234",
    "{'credentials': ['FAKECUTA1234', 'FAKECUTB",
    'x = {"password": {"a": 1, "b": [1, 2',
    'curl -d "{\\"api_key\\": \\"FAKECUTESC12',
  ];
  const want = headings(REPORT_AROUND('x'));
  for (const cut of cuts) {
    const text = REPORT_AROUND(cut);
    const out = redact(text);
    assert.deepEqual(headings(out), want, `every heading survives: ${cut}`);
    // Everything from the blank line that ends the list onward is exactly as it was written.
    const tail = (s) => s.slice(s.indexOf('\n\n## 2. Owner corrections'));
    assert.equal(
      tail(out),
      tail(text),
      'the text after the blank line is untouched',
    );
    assert.ok(
      out.includes('Some text with "a quote" in it.') &&
        out.includes('More text.'),
    );
    assert.ok(
      !out.includes('FAKECUT'),
      `the secret in the cut span is masked: ${cut}`,
    );
    assert.equal(redact(out), out, `still a fixed point: ${cut}`);
    assert.equal(serialize(text), out, 'the writer gives the same result');
  }
});

test('an unclosed span stops at a blank line even with spaces or carriage returns on it, and not at a line break alone', () => {
  const secretLine = '{"token": {"a": "FAKEBLANKA12", "b": "FAKEBLANKB34"';
  // A single line break does not end it: the next line is still inside the span.
  assert.ok(
    !redact(`${secretLine}\n"c": "FAKEBLANKC56"`).includes('FAKEBLANKC56'),
  );
  for (const gap of ['\n\n', '\n  \n', '\n\t\n', '\r\n\r\n', '\n \r\n']) {
    const out = redact(`${secretLine}${gap}## Heading\nplain text`);
    assert.ok(
      !out.includes('FAKEBLANKA12') && !out.includes('FAKEBLANKB34'),
      'the secrets before the blank line are masked',
    );
    assert.ok(
      out.includes('## Heading\nplain text'),
      `the text after ${JSON.stringify(gap)} is untouched`,
    );
  }
  // A secret key after the blank line is found on its own.
  assert.ok(
    !redact(`${secretLine}\n\nthen {"password": "FAKEAFTER1234"}`).includes(
      'FAKEAFTER1234',
    ),
  );
  // An unclosed string value (not an object) ends the same way.
  const out = redact(
    '{"token": "FAKESTRVAL1234 and more\n\n## Next heading\n\nkeep \'this\' text',
  );
  assert.ok(!out.includes('FAKESTRVAL1234'));
  assert.ok(
    out.includes('## Next heading') && out.includes("keep 'this' text"),
  );
});

test('a transcript file name of 40 or more characters survives in a reference; a bare long token still does not', () => {
  const longName =
    'agent-aimpl-some-long-descriptive-name-for-an-agent-0123456789ab';
  assert.ok(longName.length >= 40);
  const ref = `44444444-4444-4444-4444-444444444444/subagents/${longName}.jsonl:85`;
  assert.equal(
    redact(`References: \`${ref}\`, and \`${ref}\``),
    `References: \`${ref}\`, and \`${ref}\``,
  );
  assert.equal(redact(`see ${longName}.jsonl`), `see ${longName}.jsonl`);
  const token = 'Zk3pQ9vLm2XcR7tYb5NwH8aJd4FgS6uEo1IiKq0PxCe';
  for (const after of [
    '',
    ' next',
    '.json',
    '.jsonlx',
    '.jsonl_x',
    '.js',
    ',',
    ':85',
  ]) {
    assert.equal(
      redact(`token ${token}${after}`),
      `token <opaque>${after}`,
      `a bare token followed by "${after}" is masked`,
    );
  }
  assert.equal(
    redact(`${token}.jsonl:85`),
    `${token}.jsonl:85`,
    'only the file-name shape is spared',
  );
});

test('the keyed-value scan is linear: a huge object and a line of lone apostrophes both finish quickly', () => {
  const big = `{"token": {${Array.from({ length: 60_000 }, (_, i) => `"k${i}": "value ${i}"`).join(', ')}}} tail`;
  let t0 = performance.now();
  const out = redact(big);
  const bigMs = performance.now() - t0;
  assert.ok(!out.includes('value 59999'));
  assert.ok(out.endsWith('} tail'));
  const quotes = `${"it's the token' ".repeat(20_000)}"token": "FAKELONELINE12"`;
  t0 = performance.now();
  const masked = redact(quotes);
  const quotesMs = performance.now() - t0;
  assert.ok(!masked.includes('FAKELONELINE12'));
  assert.ok(
    bigMs < 2000 && quotesMs < 2000,
    `too slow: ${Math.round(bigMs)} ms and ${Math.round(quotesMs)} ms`,
  );
});

test('the echo rules are linear: one long line of repeated echo or printf finishes quickly', () => {
  // Unbounded, "echo" repeated along a line made every start scan to the end of it: 7.7 s at 128 KB, over 40 s at 1 MB.
  const slow = [];
  for (const unit of [
    'echo ',
    'printf ',
    'echo x | ',
    'echo x | gh ',
    'echo x | gh secret ',
  ]) {
    const line = unit.repeat(Math.ceil(300_000 / unit.length));
    const t0 = performance.now();
    redact(line);
    const ms = performance.now() - t0;
    if (ms > 3000) slow.push(`${JSON.stringify(unit)}: ${Math.round(ms)} ms`);
  }
  assert.deepEqual(slow, []);
});

test('the scan stays linear on long runs of escaped quotes', () => {
  const lines = [
    '\\"'.repeat(100_000),
    '{\\"token\\": '.repeat(20_000),
    `${'\\"a\\" '.repeat(50_000)}\\"token\\": \\"FAKEESCLONG123\\"`,
  ];
  for (const line of lines) {
    const t0 = performance.now();
    const out = redact(line);
    const ms = performance.now() - t0;
    assert.ok(ms < 3000, `${Math.round(ms)} ms`);
    assert.ok(!out.includes('FAKEESCLONG123'));
  }
});

test('echo with a pipe still masks when the echoed text is a few hundred characters long', () => {
  const near = `echo ${'x'.repeat(250)}FAKENEAR1234 | gh secret set NAME`;
  assert.ok(!redact(near).includes('FAKENEAR1234'));
});

test('maskDeep masks every string at any depth, keys included, and leaves numbers and booleans alone', () => {
  const input = {
    a: 'Authorization: Bearer abcdef0123456789abcdef',
    n: 7,
    ok: true,
    nothing: null,
    list: ['x', { deep: 'password=hunter2' }],
    'secret-key-name': 'plain',
  };
  const out = maskDeep(input);
  assert.ok(!JSON.stringify(out).includes('abcdef0123456789abcdef'));
  assert.ok(!JSON.stringify(out).includes('hunter2'));
  assert.deepEqual(
    [out.n, out.ok, out.nothing, out.list[0], out['secret-key-name']],
    [7, true, null, 'x', 'plain'],
  );
  assert.ok(
    input.a.includes('abcdef0123456789abcdef'),
    'the input is not modified',
  );
});

test('a secret-shaped key is masked, and two keys that mask alike are both kept', () => {
  const input = {
    [`model-sk-ant-api03-${'FAKEKEYONE12345678'}`]: { runs: 1 },
    [`model-sk-ant-api03-${'FAKEKEYTWO12345678'}`]: { runs: 2 },
    [`ghp_${'FAKEGITHUBTOKENKEY123456'}`]: 3,
    [`ghp_${'FAKEGITHUBTOKENKEY654321'}`]: 4,
    [`ghp_${'FAKEGITHUBTOKENKEY999999'}`]: 5,
    plain: 6,
  };
  const out = maskDeep(input);
  const keys = Object.keys(out);
  assert.equal(keys.length, 6, 'no entry was dropped');
  assert.ok(
    keys.every((k) => !k.includes('FAKE')),
    keys.join(', '),
  );
  assert.deepEqual(
    Object.values(out).map((v) => (typeof v === 'object' ? v.runs : v)),
    [1, 2, 3, 4, 5, 6],
    'order and values are kept',
  );
  assert.deepEqual(
    keys.filter((k) => k.startsWith('<token>')),
    ['<token>', '<token>#2', '<token>#3'],
  );
  assert.equal(out.plain, 6);
});

test('a key that already looks like a suffixed key does not collide with one', () => {
  const out = maskDeep({
    [`ghp_${'FAKEGITHUBTOKENKEY123456'}`]: 1,
    '<token>#2': 2,
    [`ghp_${'FAKEGITHUBTOKENKEY654321'}`]: 3,
  });
  assert.equal(Object.keys(out).length, 3);
  assert.deepEqual(Object.values(out).sort(), [1, 2, 3]);
});

test('a finished JSON value is a fixed point of maskDeep, so no key named "tokens" needs renaming', () => {
  const value = {
    rows: [
      {
        agentType: 'implementer',
        tokens: { input: 15, output: 120 },
        totalTokens: 1685,
      },
    ],
    byModel: { 'claude-sonnet-5-5': { runs: 3, tokens: 987654321 } },
  };
  assert.deepEqual(maskDeep(value), value);
  assert.deepEqual(maskDeep(JSON.parse(JSON.stringify(value))), value);
});
