import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repeats, REPEAT_MIN, SESSIONS_MIN } from '../signals/repeats.mjs';
import { Transcript, call, runsOf, WINDOW } from './helpers.mjs';

/** n shell calls, one session per entry of `perSession`. */
async function sessions(perSession, command, { name = 'Bash' } = {}) {
  const files = {};
  perSession.forEach((n, s) => {
    const tx = new Transcript(`s${s}`);
    for (let i = 0; i < n; i++)
      call(tx, {
        id: `s${s}c${i}`,
        startMin: i * 2,
        endMin: i * 2 + 1,
        name,
        input: { command: command(s, i) },
      });
    files[`s${s}.jsonl`] = tx;
  });
  return runsOf(files);
}

test('the same pattern 5 times across 2 sessions is a repeat', async () => {
  assert.equal(REPEAT_MIN, 5);
  assert.equal(SESSIONS_MIN, 2);
  const runs = await sessions(
    [3, 2],
    (s, i) =>
      `cd /repo && npx vitest run src/a${s}${i}.test.ts 2>&1 | tail -${20 + i}`,
  );
  const r = repeats(runs, WINDOW);
  assert.equal(r.count, 1);
  assert.equal(r.all[0].pattern, 'npx vitest ; tail');
  assert.equal(r.all[0].count, 5);
  assert.equal(r.all[0].sessions, 2);
  assert.equal(r.shellCalls, 5);
});

test('four calls are not enough', async () => {
  const runs = await sessions([2, 2], () => 'npm run review');
  assert.equal(repeats(runs, WINDOW).count, 0);
});

test('five calls in one session are not enough', async () => {
  const runs = await sessions([8], () => 'npm run review');
  assert.equal(repeats(runs, WINDOW).count, 0);
});

test('commands that only look around never repeat into a finding', async () => {
  const runs = await sessions([10, 10], () => 'git status --short');
  const r = repeats(runs, WINDOW);
  assert.equal(r.count, 0);
  assert.equal(r.shellCalls, 20);
});

test('only shell calls are patterned', async () => {
  const runs = await sessions([6, 6], () => 'npm run review', {
    name: 'SendMessage',
  });
  assert.equal(repeats(runs, WINDOW).shellCalls, 0);
});

test('heredoc scripts count as one pattern whatever the body says', async () => {
  const runs = await sessions(
    [3, 3],
    (s, i) => `python - <<'EOF'\nprint(${s * 10 + i})\nEOF`,
  );
  const r = repeats(runs, WINDOW);
  assert.equal(r.count, 1);
  assert.equal(r.all[0].pattern, 'python ; <<heredoc');
});

test('examples are the most repeated patterns, with where to look', async () => {
  const spec = [
    ['a', 'npm run review', [4, 4]],
    ['b', 'npm run build', [3, 3]],
  ];
  const runs = [];
  for (const [, cmd, per] of spec)
    runs.push(...(await sessions(per, () => cmd)));
  const r = repeats(runs, WINDOW);
  assert.deepEqual(
    r.examples.map((e) => [e.pattern, e.count]),
    [
      ['npm run review', 8],
      ['npm run build', 6],
    ],
  );
  assert.ok(
    r.examples[0].refs.length > 0 && /\.jsonl:\d+$/.test(r.examples[0].refs[0]),
  );
});
