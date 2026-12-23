import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ciCoverageGap,
  flaky,
  parseTestOutput,
  rerunKey,
  signal,
  FLIP_MIN,
} from '../signals/flaky.mjs';
import { CI_LIMIT, ghArgs, readRuns } from '../lib/ci.mjs';
import { Transcript, call, iso, ms, runsOf, WINDOW, T0 } from './helpers.mjs';

const CMD = 'cd /repo && npx vitest run src/__tests__/a.test.ts';
const FAIL =
  ' FAIL  src/__tests__/a.test.ts > a handler > polls on schedule\nAssertionError: expected 2, got 3\n Test Files  1 failed (1)\n      Tests  1 failed | 4 passed (5)';
const PASS = ' Test Files  1 passed (1)\n      Tests  5 passed (5)';

/** fail at minute f, pass at minute p, with `between` events (callbacks on the transcript) in the gap */
function flip(
  tx,
  { f, p, cmd = CMD, between, passCmd = cmd, failText = FAIL, passText = PASS },
) {
  call(tx, {
    id: `f${f}`,
    startMin: f,
    endMin: f,
    input: { command: cmd },
    text: failText,
  });
  between?.(tx);
  call(tx, {
    id: `p${p}`,
    startMin: p,
    endMin: p,
    input: { command: passCmd },
    text: passText,
  });
}

test('fail then an identical rerun that passes, with no edit between, is a flip', async () => {
  const tx = new Transcript();
  flip(tx, { f: 0, p: 5 });
  const r = flaky(await runsOf({ 't.jsonl': tx }), WINDOW);
  assert.equal(r.totalFlips, 1);
  assert.equal(
    r.all[0].id,
    'src/__tests__/a.test.ts > a handler > polls on schedule',
  );
  assert.match(r.all[0].refs[0].fail, /t\.jsonl:\d+$/);
  assert.match(r.all[0].refs[0].pass, /t\.jsonl:\d+$/);
  assert.equal(r.count, 0, 'one flip is below the threshold');
});

test('two flips of the same test make it flaky', async () => {
  assert.equal(FLIP_MIN, 2);
  const tx = new Transcript();
  flip(tx, { f: 0, p: 5 });
  flip(tx, { f: 20, p: 25 });
  const r = flaky(await runsOf({ 't.jsonl': tx }), WINDOW);
  assert.equal(r.count, 1);
  assert.equal(r.examples[0].flips, 2);
  assert.equal(r.belowThreshold, 0);
});

test('an edit between the failure and the pass means the code changed: not a flip', async () => {
  const tx = new Transcript();
  flip(tx, {
    f: 0,
    p: 5,
    between: (t) => t.use({ ts: iso(2), id: 'edit', name: 'Edit', input: {} }),
  });
  assert.equal(flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips, 0);
});

test('a write or a commit between them is not a flip either', async () => {
  for (const command of [
    'git commit -m fix',
    'git checkout other-branch',
    "sed -i 's/a/b/' src/a.ts",
    "python - <<'EOF'\nopen('x','w').write('y')\nEOF",
    'rm src/old.ts',
  ]) {
    const tx = new Transcript();
    flip(tx, {
      f: 0,
      p: 5,
      between: (t) =>
        call(t, { id: 'mut', startMin: 2, endMin: 2, input: { command } }),
    });
    assert.equal(
      flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips,
      0,
      command,
    );
  }
});

test('handing the work to an agent between the failure and the rerun is not a flip', async () => {
  for (const [name, input] of [
    ['Agent', { subagent_type: 'implementer', description: 'fix it' }],
    ['Task', { subagent_type: 'implementer' }],
    ['SendMessage', { to: 'impl-t1', message: 'please fix' }],
  ]) {
    const tx = new Transcript();
    flip(tx, {
      f: 0,
      p: 5,
      between: (t) => t.use({ ts: iso(2), id: `hand-${name}`, name, input }),
    });
    assert.equal(
      flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips,
      0,
      name,
    );
  }
});

test('an agent hand-off before the failure does not hide a later flip', async () => {
  const tx = new Transcript();
  tx.use({
    ts: iso(-3),
    id: 'earlier',
    name: 'Agent',
    input: { subagent_type: 'implementer' },
  });
  flip(tx, { f: 0, p: 5 });
  assert.equal(flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips, 1);
});

test('a secret inside a failing test name does not reach an id', async () => {
  const tx = new Transcript();
  const failText =
    ' FAIL  src/__tests__/a.test.ts > a handler > rejects token=FAKEVALUE1234567890\n Tests  1 failed | 4 passed (5)';
  flip(tx, { f: 0, p: 5, failText: failText });
  flip(tx, { f: 20, p: 25, failText });
  const r = flaky(await runsOf({ 't.jsonl': tx }), WINDOW);
  assert.ok(!JSON.stringify(r).includes('FAKEVALUE1234567890'));
  assert.equal(r.count, 1);
});

test('reading around between the runs does not clear the failure', async () => {
  const tx = new Transcript();
  flip(tx, {
    f: 0,
    p: 5,
    between: (t) =>
      call(t, {
        id: 'look',
        startMin: 2,
        endMin: 2,
        input: { command: 'git status --short && cat src/a.ts' },
      }),
  });
  assert.equal(flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips, 1);
});

test('a pass from a different command (another directory, environment or file list) says nothing', async () => {
  const tx = new Transcript();
  flip(tx, {
    f: 0,
    p: 5,
    passCmd: 'cd /other-worktree && npx vitest run src/__tests__/a.test.ts',
  });
  assert.equal(flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips, 0);
});

test('output filters and log redirects do not make a rerun a different command', () => {
  assert.equal(
    rerunKey('npm run review > /tmp/one.log 2>&1'),
    rerunKey('npm run review 2>&1 | tail -40'),
  );
  assert.equal(
    rerunKey('time npx vitest run a.test.ts | tail -5'),
    rerunKey('npx vitest run a.test.ts'),
  );
  assert.notEqual(
    rerunKey('cd /a && npm run review'),
    rerunKey('cd /b && npm run review'),
  );
});

test('a run that fails again keeps the first failure until it passes', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'f1',
    startMin: 0,
    endMin: 0,
    input: { command: CMD },
    text: FAIL,
  });
  call(tx, {
    id: 'f2',
    startMin: 3,
    endMin: 3,
    input: { command: CMD },
    text: FAIL,
  });
  call(tx, {
    id: 'p',
    startMin: 6,
    endMin: 6,
    input: { command: CMD },
    text: PASS,
  });
  const r = flaky(await runsOf({ 't.jsonl': tx }), WINDOW);
  assert.equal(r.totalFlips, 1);
  assert.equal(r.all[0].refs.length, 1);
});

test('a rerun that did not reach the tests (no pass marker) is not a pass', async () => {
  const tx = new Transcript();
  flip(tx, { f: 0, p: 5, passText: 'lint error: unexpected token' });
  assert.equal(flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips, 0);
});

test('a crashed test file in the rerun still counts as failing', async () => {
  const tx = new Transcript();
  flip(tx, {
    f: 0,
    p: 5,
    passText:
      ' FAIL  src/__tests__/a.test.ts [ src/__tests__/a.test.ts ]\nError: Hook timed out\n Tests  3 passed (3)',
  });
  assert.equal(flaky(await runsOf({ 't.jsonl': tx }), WINDOW).totalFlips, 0);
});

test('flips are counted in the window the failure was in', async () => {
  const tx = new Transcript();
  flip(tx, { f: -3 * 24 * 60, p: -3 * 24 * 60 + 5 });
  flip(tx, { f: 0, p: 5 });
  const runs = await runsOf({ 't.jsonl': tx }, { fromMs: ms(-5 * 24 * 60) });
  assert.equal(flaky(runs, WINDOW).totalFlips, 1);
  assert.equal(
    flaky(runs, { start: ms(-4 * 24 * 60), end: ms(-2 * 24 * 60) }).totalFlips,
    1,
  );
});

test('a flip needs both runs in one session: a fail in one run and a pass in another is not seen', async () => {
  const a = new Transcript('s1');
  call(a, {
    id: 'f',
    startMin: 0,
    endMin: 0,
    input: { command: CMD },
    text: FAIL,
  });
  const b = new Transcript('s2');
  call(b, {
    id: 'p',
    startMin: 5,
    endMin: 5,
    input: { command: CMD },
    text: PASS,
  });
  assert.equal(
    flaky(await runsOf({ 'a.jsonl': a, 'b.jsonl': b }), WINDOW).totalFlips,
    0,
  );
});

test('lines that are not test ids (a script printing FAIL) are ignored', () => {
  const out = parseTestOutput(
    'FAIL append to secret: want ask, got silent\nFAILED tests/test_x.py::test_a - boom\n FAIL  C:/tmp/x.log',
  );
  assert.deepEqual([...out.failed], ['tests/test_x.py::test_a']);
});

test('parseTestOutput reads vitest, pytest and playwright output', () => {
  const vitest = parseTestOutput(
    ' FAIL  api/__tests__/x.test.ts > x > y 12ms\n FAIL  api/__tests__/z.test.ts [ api/__tests__/z.test.ts ]\n Test Files  2 failed | 3 passed',
  );
  assert.deepEqual([...vitest.failed].sort(), [
    'api/__tests__/x.test.ts > x > y',
    'api/__tests__/z.test.ts',
  ]);
  assert.equal(vitest.passed, true);
  const pytest = parseTestOutput(
    'FAILED tests/test_a.py::TestB::test_c - AssertionError\n=== 1 failed, 4 passed in 0.3s ===',
  );
  assert.deepEqual([...pytest.failed], ['tests/test_a.py::TestB::test_c']);
  const pw = parseTestOutput(
    '  1 flaky\n    [chromium] › e2e/tracker.spec.ts:10:3 › Tracker › opens the modal\n  9 passed',
  );
  assert.deepEqual(
    [...pw.flaky],
    ['e2e/tracker.spec.ts:10:3 › Tracker › opens the modal'],
  );
  assert.equal(parseTestOutput('nothing relevant').passed, false);
});

test('a test the runner itself retried and flagged flaky counts as a flip', async () => {
  const tx = new Transcript();
  call(tx, {
    id: 'e',
    startMin: 0,
    endMin: 0,
    input: { command: 'npx playwright test' },
    text: '  1 flaky\n    [chromium] › e2e/tracker.spec.ts:10:3 › Tracker › opens the modal\n  9 passed',
  });
  const r = flaky(await runsOf({ 't.jsonl': tx }), WINDOW);
  assert.equal(r.totalFlips, 1);
});

test('CI: a workflow that went green only on a re-attempt is a CI flip; a missing gh is a note, not an error', async () => {
  const runs = await runsOf({ 't.jsonl': new Transcript() });
  const created = new Date(T0).toISOString();
  const ci = {
    available: true,
    note: null,
    runs: [
      {
        attempt: 2,
        conclusion: 'success',
        workflowName: 'CI',
        headSha: 'abcdef1234',
        createdAt: created,
        databaseId: 1,
      },
      {
        attempt: 1,
        conclusion: 'success',
        workflowName: 'CI',
        headSha: 'abcdef1235',
        createdAt: created,
        databaseId: 2,
      },
      {
        attempt: 2,
        conclusion: 'failure',
        workflowName: 'CI',
        headSha: 'abcdef1236',
        createdAt: created,
        databaseId: 3,
      },
      {
        attempt: 3,
        conclusion: 'success',
        workflowName: 'CI',
        headSha: 'abcdef1237',
        createdAt: new Date(T0 - 10 * 86_400_000).toISOString(),
        databaseId: 4,
      },
    ],
  };
  const r = flaky(runs, WINDOW, { ci });
  assert.equal(r.ci.flips, 1);
  assert.equal(r.ci.runs[0].sha, 'abcdef12');
  const missing = flaky(runs, WINDOW, {
    ci: {
      available: false,
      note: 'CI history skipped: gh is not installed',
      runs: [],
    },
  });
  assert.equal(missing.ci.available, false);
  assert.match(missing.ci.note, /gh is not installed/);
  assert.equal(flaky(runs, WINDOW).ci.available, false);
});

// ---- the CI history covers the two windows, or says it does not ---------------------------------

const DAY = 86_400_000;
const WINDOWS = {
  previous: { start: Date.UTC(2026, 9, 30, 5), end: Date.UTC(2026, 10, 6, 6) },
  current: { start: Date.UTC(2026, 10, 6, 6), end: Date.UTC(2026, 10, 13, 6) },
};
const reviewWithCi = (ci) => ({
  windows: WINDOWS,
  ci: { available: true, runs: 300, ...ci },
});

test('CI history is asked for from the start of the previous window, not for the latest N runs', () => {
  assert.deepEqual(ghArgs({ since: Date.UTC(2026, 9, 23, 5, 0) }), [
    'run',
    'list',
    '--limit',
    '1000',
    '--created',
    '>=2026-10-23',
    '--json',
    'attempt,conclusion,createdAt,databaseId,headSha,workflowName,event,status',
  ]);
  assert.deepEqual(
    ghArgs({ since: Date.UTC(2026, 9, 23, 5, 0), limit: 50 }).slice(0, 4),
    ['run', 'list', '--limit', '50'],
  );
  assert.ok(!ghArgs({}).includes('--created'), 'no start, no date filter');
  assert.equal(
    CI_LIMIT,
    1000,
    'GitHub cuts a --created search at 1,000 runs, so a higher limit can never be reached',
  );
  // The date is the UTC date of the window's start, which is never later than the CT day it starts on.
  assert.ok(
    ghArgs({ since: Date.UTC(2026, 10, 1, 5, 0) }).includes('>=2026-11-01'),
  );
});

test('readRuns reports when the oldest run was created and whether the limit was reached', () => {
  const list = [
    { createdAt: '2026-10-25T10:00:00Z' },
    { createdAt: '2026-10-23T04:58:52Z' },
    { createdAt: '2026-11-01T00:00:00Z' },
  ];
  assert.deepEqual(readRuns(JSON.stringify(list), 10), {
    runs: list,
    oldest: Date.parse('2026-10-23T04:58:52Z'),
    truncated: false,
  });
  assert.equal(
    readRuns(JSON.stringify(list), 3).truncated,
    true,
    'a list that is exactly the limit may have been cut',
  );
  assert.equal(readRuns(JSON.stringify(list), 2).truncated, true);
  assert.deepEqual(readRuns('[]', 10), {
    runs: [],
    oldest: null,
    truncated: false,
  });
  assert.throws(() => readRuns('{"not": "a list"}'), /not a list/);
  assert.throws(() => readRuns('not json'));
});

test('a list of exactly 1,000 runs, which is where GitHub cuts a date search, reads as truncated and gives the caveat', () => {
  // Measured 2026-11-06: `--limit 2000 --created ">=2026-05-19"` returned exactly 1,000 runs where the unfiltered list had
  // 1,987 in that range. The cap is not in `gh run list --help`; a limit above it is never reached and the caveat never prints.
  const list = (n) =>
    Array.from({ length: n }, (_, i) => ({
      createdAt: new Date(
        WINDOWS.previous.start + 2 * DAY + i * 60_000,
      ).toISOString(),
    }));
  const cut = readRuns(JSON.stringify(list(1000)));
  assert.equal(cut.runs.length, 1000);
  assert.equal(cut.truncated, true, 'read with the default limit');
  assert.match(
    ciCoverageGap(reviewWithCi({ ...cut, runs: cut.runs.length })),
    /^CI history reaches back only to 11-01 \d\d:\d\d CT: gh stopped at its limit of 1000 runs, /,
  );
  const whole = readRuns(JSON.stringify(list(999)));
  assert.equal(
    whole.truncated,
    false,
    'one run short of the cap is a complete list',
  );
  assert.equal(
    ciCoverageGap(reviewWithCi({ ...whole, runs: whole.runs.length })),
    null,
  );
});

test('the flaky section says what the CI history leaves out, and only when it leaves something out', () => {
  const cut = { truncated: true, oldest: WINDOWS.previous.start + 2 * DAY };
  assert.match(
    ciCoverageGap(reviewWithCi(cut)),
    /^CI history reaches back only to 11-01 \d\d:\d\d CT: gh stopped at its limit of 300 runs, so the previous window is only partly covered, so its count is too low to compare with\.$/,
  );
  assert.match(
    ciCoverageGap(
      reviewWithCi({ truncated: true, oldest: WINDOWS.current.start + DAY }),
    ),
    /so even this window is only partly covered\.$/,
  );
  // Nothing to say: the history reaches the start of the previous window, or the list was complete (nothing earlier existed).
  assert.equal(
    ciCoverageGap(
      reviewWithCi({ truncated: true, oldest: WINDOWS.previous.start }),
    ),
    null,
    'exactly at the start is covered',
  );
  assert.equal(
    ciCoverageGap(
      reviewWithCi({ truncated: true, oldest: WINDOWS.previous.start - DAY }),
    ),
    null,
  );
  assert.equal(
    ciCoverageGap(
      reviewWithCi({
        truncated: false,
        oldest: WINDOWS.previous.start + 3 * DAY,
      }),
    ),
    null,
    'a complete list from a quiet repository is not a gap',
  );
  assert.equal(
    ciCoverageGap(reviewWithCi({ truncated: true, oldest: null })),
    null,
  );
  assert.equal(
    ciCoverageGap({ windows: WINDOWS, ci: { available: false, note: 'x' } }),
    null,
  );
  assert.equal(ciCoverageGap({ windows: WINDOWS, ci: null }), null);
});

test('the rendered flaky section carries the CI gap sentence', async () => {
  const runs = await runsOf({ 't.jsonl': new Transcript() });
  const ci = {
    available: true,
    note: null,
    runs: [],
    truncated: true,
    oldest: WINDOWS.previous.start + 2 * DAY,
  };
  const c = flaky(runs, WINDOW, { ci });
  const p = flaky(runs, WINDOW, { ci });
  const text = signal.render(
    c,
    p,
    reviewWithCi({ truncated: true, oldest: ci.oldest, runs: 300 }),
  );
  assert.match(text, /\*\*CI history reaches back only to 11-01/);
  assert.doesNotMatch(
    signal.render(c, p, reviewWithCi({ truncated: false, oldest: ci.oldest })),
    /CI history reaches back/,
  );
});
