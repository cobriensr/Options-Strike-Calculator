import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signal as stalls, PROPOSE_MIN_WAITS } from '../signals/stalls.mjs';
import { signal as repeats } from '../signals/repeats.mjs';
import { signal as corrections, PROPOSE_MIN } from '../signals/corrections.mjs';
import { signal as flaky, FLIP_MIN } from '../signals/flaky.mjs';
import { signal as modelUse } from '../signals/model-use.mjs';
import { agentLine } from '../lib/remedies.mjs';

// What the proposers of signals 1 to 5 do with a result. Everything is invented; the agent definition is a
// small stand-in and the readers are plain functions, so no test touches the real .claude folder.

const IMPLEMENTER = [
  '# Agent',
  '',
  '## Follow',
  '',
  '- one',
  '',
  '## Never',
  '',
  '- Pipe a gate.',
  '- Run `git stash`.',
  '- Edit `.env*` files.',
  '',
  '## Long commands',
  '',
  '- Poll later.',
].join('\n');
// Lines 16 to 18 say the three things the proposers would otherwise add.
const COVERED = `${IMPLEMENTER}\n- Do not write a file through a heredoc; use the Write or Edit tool.\n- Poll its output file every 30 s.\n- Never run rm -r in market hours.\n`;
const ctxWith = (text) => ({
  read: (rel) => (rel === '.claude/agents/implementer.md' ? text : null),
  readMemory: () => null,
  memoryPath: (f) => `MEM/${f}`,
});
const ctx = ctxWith(IMPLEMENTER);
const review = {
  windows: { current: { start: 0, end: Date.UTC(2026, 10, 6, 6) } },
};

const zeroClass = { count: 0, minutes: 0, wallMinutes: 0, marketMinutes: 0 };
const stallResult = (o = {}) => ({
  count: 20,
  thresholdMinutes: 10,
  approvalShapes: [],
  byClass: { backgrounded: zeroClass, no_call: zeroClass },
  all: [],
  ...o,
});
// A stall with real start and end times (the figures are wall-clock and market-hours time, so the times matter).
// CST is in force from 2026-11-01: market hours are 14:30Z to 21:00Z on a weekday.
const at = (iso) => Date.parse(`2026-11-03T${iso}:00Z`);
const wait = (shape, from, to, ref, extra = {}) => ({
  class: 'waiting_on_approval',
  shape,
  startMs: at(from),
  endMs: at(to),
  minutes: (at(to) - at(from)) / 60_000,
  marketMinutes: Math.max(
    0,
    (Math.min(at(to), at('21:00')) - Math.max(at(from), at('14:30'))) / 60_000,
  ),
  ref,
  ...extra,
});
const idsOf = (out) => out.proposals.map((p) => p.id);

// ---- stalls ----------------------------------------------------------------------------------

test('stalls: heredoc approval waits reach the threshold of 3 across the heredoc shapes, and 2 do not', () => {
  assert.equal(PROPOSE_MIN_WAITS, 3);
  const waits = (n) =>
    Array.from({ length: n }, (_, i) =>
      wait(
        'heredoc',
        `17:${String(i * 10).padStart(2, '0')}`,
        `17:${String(i * 10 + 5).padStart(2, '0')}`,
        `r-${i}`,
      ),
    );
  const some = (n) =>
    stallResult({
      approvalShapes: [{ shape: 'heredoc', count: n, minutes: 5 * n }],
      all: waits(n),
    });
  const none = stalls.propose(some(2), stallResult(), review, ctx);
  assert.deepEqual(none.proposals, []);
  assert.match(
    none.notes.join(' '),
    /no kind of approval wait or backgrounded run reached the 3 needed/,
  );
  const out = stalls.propose(some(3), stallResult(), review, ctx);
  assert.deepEqual(idsOf(out), [
    'agent:implementer-write-files-with-write-tool',
  ]);
  const across = stallResult({
    approvalShapes: [
      { shape: 'heredoc', count: 1, minutes: 5 },
      { shape: 'cat-heredoc', count: 1, minutes: 5 },
      { shape: 'python-heredoc', count: 1, minutes: 5 },
    ],
    all: [
      wait('heredoc', '17:00', '17:05', 'a'),
      wait('cat-heredoc', '17:10', '17:15', 'b'),
      wait('python-heredoc', '17:20', '17:25', 'c'),
    ],
  });
  assert.deepEqual(
    idsOf(stalls.propose(across, stallResult(), review, ctx)),
    ['agent:implementer-write-files-with-write-tool'],
    'the three heredoc shapes count together',
  );
});

// Two overnight waits released at the same moment, 09:25 CT on Tuesday 11-03, and two short ones in market hours.
const HEREDOC_DAY = stallResult({
  approvalShapes: [
    { shape: 'heredoc', count: 2, minutes: 1500 },
    { shape: 'python-heredoc', count: 1, minutes: 50 },
    { shape: 'cat-heredoc', count: 1, minutes: 20 },
  ],
  all: [
    wait('heredoc', '02:00', '15:25', 'r-night-a'),
    wait('heredoc+compound', '03:00', '15:25', 'r-night-b'),
    wait('python-heredoc', '17:00', '17:50', 'r-midday'),
    wait('cat-heredoc', '19:00', '19:20', 'r-afternoon'),
    wait('compound', '17:00', '23:00', 'r-other'),
  ],
});

test('stalls: the figures lead with wall-clock and market-hours time, and split out the waits with the owner away; summed agent time is not used', () => {
  const p = stalls.propose(
    HEREDOC_DAY,
    stallResult({
      approvalShapes: [{ shape: 'heredoc', count: 2, minutes: 5 }],
    }),
    review,
    ctx,
  ).proposals[0];
  assert.equal(p.kind, 'agent');
  assert.equal(p.action, 'edit');
  assert.equal(p.target, '.claude/agents/implementer.md');
  // Union of the four intervals: 02:00 to 15:25 (805 min), 50, 20 = 875 min. Inside market hours: 55 + 50 + 20 = 125 min.
  // The two overnight waits are the only ones over 6 h: their union is 805 min, 55 of them inside market hours.
  assert.equal(
    p.evidence[0],
    '4 approval waits on a heredoc command this window: 14.6 h of wall-clock time, 2.1 h of it inside market hours (last window 2 waits). 2 of them were waits over 6 h with the owner away, which make up 13.4 h of the wall-clock time and 55 min of the market-hours time.',
  );
  assert.ok(
    !p.evidence.join(' ').includes('agent time'),
    'summed agent time (about 2,100 minutes here, 75% of it the two overnight waits) is not printed',
  );
  assert.deepEqual(
    p.refs.slice(0, 3),
    ['r-night-a', 'r-night-b', 'r-midday'],
    'the three longest waits of that shape, longest first',
  );
  assert.match(
    p.diff,
    /@@ -9,5 \+9,6 @@\n - Pipe a gate\.\n - Run `git stash`\.\n - Edit `\.env\*` files\.\n\+- Create or change a file with a shell heredoc/,
  );
});

test('stalls: with no wait over 6 h the line says so instead of printing a zero split', () => {
  const c = stallResult({
    approvalShapes: [{ shape: 'heredoc', count: 3, minutes: 45 }],
    all: [
      wait('heredoc', '17:00', '17:15', 'a'),
      wait('heredoc', '18:00', '18:15', 'b'),
      wait('heredoc', '19:00', '19:15', 'c'),
    ],
  });
  const p = stalls.propose(c, stallResult(), review, ctx).proposals[0];
  assert.equal(
    p.evidence[0],
    '3 approval waits on a heredoc command this window: 45 min of wall-clock time, 45 min of it inside market hours (last window 0 waits). None was a wait over 6 h with the owner away.',
  );
});

test('stalls: the reason gives the counts from this window and does not claim the heredoc form is the cause', () => {
  const rev = {
    ...review,
    current: {
      stalls: HEREDOC_DAY,
      repeats: {
        all: [
          {
            pattern: 'cat ; <<heredoc',
            count: 355,
            sessions: 10,
            refs: [],
            sample: '',
          },
          {
            pattern: 'git add -- ; git commit -F ; <<heredoc',
            count: 40,
            sessions: 5,
            refs: [],
            sample: '',
          },
        ],
      },
    },
  };
  const p = stalls.propose(HEREDOC_DAY, stallResult(), rev, ctx).proposals[0];
  assert.match(
    p.why,
    /4 heredoc commands waited on an approval prompt for over 10 minutes this window, against 355 heredoc file writes in all\./,
  );
  assert.match(
    p.why,
    /The transcript does not show what triggered each prompt, so this does not claim the heredoc form is the cause\./,
  );
  assert.match(p.why, /The Write tool never parses the body of the file/);
  assert.doesNotMatch(p.why, /stops for an approval prompt/);
  assert.match(
    p.diff,
    /Why: a heredoc command can stop for an approval prompt, and the Bash tool can drop a level of backslashes inside it\./,
  );
  assert.ok(
    p.evidence.some((e) =>
      /lost a level of backslashes|dropped a level of backslashes/.test(e),
    ),
  );
  assert.ok(
    p.refs.includes(
      '11111111-1111-1111-1111-111111111111/subagents/agent-aimpl-t2c-1111111111111111.jsonl:342',
    ),
    'the backslash case is cited',
  );
  // Only one of the two results, or a failed one: the figure that is there is used and the other is left out.
  const onlyStalls = stalls.propose(
    HEREDOC_DAY,
    stallResult(),
    { ...review, current: { stalls: HEREDOC_DAY } },
    ctx,
  ).proposals[0];
  assert.match(
    onlyStalls.why,
    /^Agents write files and scripts with a shell heredoc\. 4 heredoc commands waited on an approval prompt for over 10 minutes this window\. The transcript/,
  );
  const failedRepeats = stalls.propose(
    HEREDOC_DAY,
    stallResult(),
    {
      ...review,
      current: { stalls: HEREDOC_DAY, repeats: { failed: true, error: 'x' } },
    },
    ctx,
  ).proposals[0];
  assert.doesNotMatch(failedRepeats.why, /against/);
  const bare = stalls.propose(HEREDOC_DAY, stallResult(), review, ctx)
    .proposals[0];
  assert.match(
    bare.why,
    /^Agents write files and scripts with a shell heredoc\. The transcript/,
  );
});

test('stalls: a rule the agent definition already states is a note that says it was written and still hit, never a second copy', () => {
  const c = stallResult({
    approvalShapes: [{ shape: 'cat-heredoc', count: 3, minutes: 10 }],
    all: [
      wait('cat-heredoc', '17:00', '17:20', 'a'),
      wait('cat-heredoc', '18:00', '18:20', 'b'),
      wait('cat-heredoc', '19:00', '19:20', 'c'),
    ],
  });
  const out = stalls.propose(c, stallResult(), review, ctxWith(COVERED));
  assert.deepEqual(out.proposals, []);
  assert.equal(
    out.notes[0],
    '3 approval waits on a heredoc command (60 min wall-clock, 60 min inside market hours); .claude/agents/implementer.md already says so (line 16) and was still hit: all 3 waits still happened. No second copy is proposed.',
  );
});

test('stalls: ask-rule waits and runs left asleep on a backgrounded command are proposed only when the file is silent about them', () => {
  const c = stallResult({
    approvalShapes: [
      { shape: 'ask-rule:rm', count: 3, minutes: 10 },
      { shape: 'ask-rule:git', count: 1, minutes: 5 },
    ],
    byClass: {
      backgrounded: {
        count: 3,
        minutes: 60,
        wallMinutes: 60,
        marketMinutes: 20,
      },
      no_call: zeroClass,
    },
    all: [
      wait('ask-rule:rm', '02:00', '15:25', 'ask-night'),
      wait('ask-rule:rm', '05:00', '06:00', 'ask-early'), // before the market opens, inside the overnight wait
      wait('ask-rule:rm+compound', '17:00', '17:30', 'ask-day'),
      wait('ask-rule:git', '19:00', '19:10', 'ask-git'),
      {
        class: 'backgrounded',
        shape: null,
        minutes: 40,
        ref: 'bg-1',
        marketMinutes: 0,
      },
    ],
  });
  const out = stalls.propose(
    c,
    stallResult({
      byClass: {
        backgrounded: {
          count: 1,
          minutes: 1,
          wallMinutes: 1,
          marketMinutes: 0,
        },
        no_call: zeroClass,
      },
    }),
    review,
    ctx,
  );
  assert.deepEqual(idsOf(out), [
    'agent:implementer-no-ask-rule-commands-in-market-hours',
    'agent:implementer-poll-backgrounded-commands',
  ]);
  assert.equal(
    out.proposals[0].evidence[0],
    '4 approval waits on an ask-rule command this window: 14.1 h of wall-clock time, 95 min of it inside market hours (last window 0 waits). 1 of them was a wait over 6 h with the owner away, which makes up 13.4 h of the wall-clock time and 55 min of the market-hours time.',
  );
  assert.equal(
    out.proposals[1].evidence[0],
    '3 runs ended a turn on a backgrounded command and were never woken (60 min wall-clock, 20 min of it inside market hours; last window 1).',
  );
  assert.deepEqual(out.proposals[1].refs, ['bg-1']);
  const covered = stalls.propose(c, stallResult(), review, ctxWith(COVERED));
  assert.deepEqual(covered.proposals, []);
  assert.equal(covered.notes.length, 2);
  // The ask-rule line forbids issuing one in market hours, so its count is the waits that started then: 2 of the 4 here (day and git).
  // The overnight wait was issued the evening before and still running at the open, which the line does not forbid, so it is said apart;
  // the early one ended before the open and is in neither.
  assert.equal(
    covered.notes[0],
    '4 approval waits on an ask-rule command (14.1 h wall-clock, 95 min inside market hours); .claude/agents/implementer.md already says so (line 18) and was still hit: 2 of the 4 waits started in market hours, which that line forbids, and 1 more was issued earlier and had not finished by the open. No second copy is proposed.',
  );
  assert.equal(
    covered.notes[1],
    '3 runs left asleep after backgrounding a command (60 min wall-clock); .claude/agents/implementer.md already says so (line 17) and was still hit: 3 runs were still left asleep. No second copy is proposed.',
  );
});

test('stalls: the ask-rule note counts a wait by when it started: at the open counts, a minute before or at the close does not, and the rest is said apart', () => {
  const note = (waits) => {
    const c = stallResult({
      approvalShapes: [
        { shape: 'ask-rule:rm', count: waits.length, minutes: 10 },
      ],
      all: waits,
    });
    return stalls
      .propose(c, stallResult(), review, ctxWith(COVERED))
      .notes[0].replace(/^.*was still hit: /, '');
  };
  // 08:30 CT is 14:30Z and 15:00 CT is 21:00Z on this CST day.
  const atOpen = wait('ask-rule:rm', '14:30', '14:45', 'open');
  const justBefore = wait('ask-rule:rm', '14:29', '14:31', 'before'); // issued a minute before the open, running into it
  const atClose = wait('ask-rule:rm', '21:00', '21:10', 'close'); // issued at the close: outside
  const midday = wait('ask-rule:rm', '17:00', '17:10', 'midday');
  assert.equal(
    note([atOpen, midday, atClose]),
    '2 of the 3 waits started in market hours, which that line forbids. No second copy is proposed.',
    'a wait issued at the open counts, one issued at the close does not, and with none running into the open nothing more is said',
  );
  assert.equal(
    note([atOpen, midday, justBefore]),
    '2 of the 3 waits started in market hours, which that line forbids, and 1 more was issued earlier and had not finished by the open. No second copy is proposed.',
  );
  assert.equal(
    note([justBefore, wait('ask-rule:rm', '02:00', '15:25', 'night'), midday]),
    '1 of the 3 waits started in market hours, which that line forbids, and 2 more were issued earlier and had not finished by the open. No second copy is proposed.',
  );
  assert.equal(
    note([
      wait('ask-rule:rm', '02:00', '03:00', 'a'),
      wait('ask-rule:rm', '04:00', '05:00', 'b'),
      atClose,
    ]),
    '0 of the 3 waits started in market hours, which that line forbids. No second copy is proposed.',
    'waits wholly outside market hours are not counted at all',
  );
});

test('stalls: shapes that are not a family (a compound command) and stalls with no cause propose nothing', () => {
  const c = stallResult({
    approvalShapes: [
      { shape: 'compound', count: 9, minutes: 900 },
      { shape: 'Write', count: 5, minutes: 50 },
    ],
    byClass: {
      backgrounded: zeroClass,
      no_call: { count: 7, minutes: 100, wallMinutes: 90 },
    },
  });
  const out = stalls.propose(c, stallResult(), review, ctx);
  assert.deepEqual(out.proposals, []);
  assert.match(
    out.notes.join(' '),
    /7 stalls with nothing running and no reply \(90 min wall-clock\): the transcript shows no cause a rule could address/,
  );
});

test('stalls: when the agent definition cannot be read the proposal is still made, and says it was not checked', () => {
  const c = stallResult({
    approvalShapes: [{ shape: 'heredoc', count: 3, minutes: 30 }],
    all: [
      wait('heredoc', '17:00', '17:10', 'a'),
      wait('heredoc', '18:00', '18:10', 'b'),
      wait('heredoc', '19:00', '19:10', 'c'),
    ],
  });
  const p = stalls.propose(c, stallResult(), review, ctxWith(null))
    .proposals[0];
  assert.match(
    p.followUp.join(' '),
    /could not be read, so whether it already says this was not checked/,
  );
  assert.match(p.followUp.join(' '), /"## Never" section was not found/);
  assert.match(p.diff, /file not read, add this under "## Never"/);
});

test('a line only counts as covering the heredoc rule when it tells the agent to use the Write or Edit tool in place of one', () => {
  const asks = (line) =>
    agentLine('write-not-heredoc', ctxWith(`${IMPLEMENTER}\n${line}\n`), {
      evidence: ['x'],
    });
  for (const line of [
    '- Do not write a file through a heredoc; use the Write or Edit tool.',
    '- Use the Write tool, not a heredoc, to create a file.',
    '- Prefer the Edit tool to a shell heredoc.',
  ]) {
    assert.equal(asks(line).covered?.line, 16, line);
  }
  for (const line of [
    '- Write the commit message through a heredoc.',
    '- Commit with `git commit -F - <<EOF` (a heredoc).',
    '- Use the Write tool for files.',
    '- A heredoc is fine here.',
  ]) {
    assert.ok(asks(line).proposal, `${line} does not cover it`);
  }
  assert.ok(
    agentLine('write-not-heredoc', ctxWith(IMPLEMENTER), { evidence: ['x'] })
      .proposal,
  );
});

// ---- repeats ---------------------------------------------------------------------------------

const pattern = (p, count, sessions, refs = [`${p}-ref`]) => ({
  pattern: p,
  count,
  sessions,
  refs,
  sample: 'x',
});
const repeatResult = (all) => ({ all });

test('repeats: heredoc patterns that write a file are one proposal; a commit message heredoc and other patterns are not', () => {
  const c = repeatResult([
    pattern('cat ; <<heredoc', 100, 6, ['cat-1', 'cat-2']),
    pattern('npx vitest ; tail', 70, 8),
    pattern('python ; <<heredoc', 30, 4, ['py-1', 'py-2', 'py-3']),
    pattern('git add -- ; git commit -F ; <<heredoc', 40, 5),
    pattern('node inline -e', 30, 3),
    pattern('cat ; node ; <<heredoc', 6, 2),
    pattern('npm run review', 20, 4),
    pattern('cat ; git commit -F ; <<heredoc', 12, 3),
    pattern('bash ; <<heredoc', 9, 2),
  ]);
  const out = repeats.propose(c, repeatResult([]), review, ctx);
  assert.deepEqual(idsOf(out), [
    'agent:implementer-write-files-with-write-tool',
  ]);
  const p = out.proposals[0];
  assert.equal(
    p.evidence[0],
    'Heredoc file writes: 136 calls this window, in 3 repeated patterns.',
  );
  const single = repeats.propose(
    repeatResult([pattern('cat ; <<heredoc', 8, 2)]),
    repeatResult([]),
    review,
    ctx,
  ).proposals[0];
  assert.equal(
    single.evidence[0],
    'Heredoc file writes: 8 calls this window, in 1 repeated pattern.',
  );
  assert.deepEqual(p.evidence.slice(1, 4), [
    '`cat ; <<heredoc`: 100 calls in 6 sessions.',
    '`python ; <<heredoc`: 30 calls in 4 sessions.',
    '`cat ; node ; <<heredoc`: 6 calls in 2 sessions.',
  ]);
  assert.match(
    p.evidence[4],
    /dropped a level of backslashes inside a heredoc/,
    'the backslash case is part of the evidence',
  );
  assert.deepEqual(
    p.refs,
    [
      'cat-1',
      'cat-2',
      'py-1',
      'py-2',
      '11111111-1111-1111-1111-111111111111/subagents/agent-aimpl-t2c-1111111111111111.jsonl:342',
    ],
    'at most four references to patterns, most repeated first, then the backslash case',
  );
  const incident =
    '11111111-1111-1111-1111-111111111111/subagents/agent-aimpl-t2c-1111111111111111.jsonl:342';
  const dup = repeats.propose(
    repeatResult([pattern('cat ; <<heredoc', 9, 2, ['cat-1', incident])]),
    repeatResult([]),
    review,
    ctx,
  ).proposals[0];
  assert.deepEqual(
    dup.refs,
    ['cat-1', incident],
    'a reference that the pattern and the incident share is listed once',
  );
  assert.match(
    out.notes.join(' '),
    /Other repeated sequences are not proposed, because a script needs to know what varies between the calls .* Most repeated: `npx vitest ; tail` \(70\), `git add -- ; git commit -F ; <<heredoc` \(40\), `node inline -e` \(30\)\./,
  );
  assert.ok(
    !p.evidence.join(' ').includes('git commit'),
    'a heredoc that feeds git commit is not a file write, even when cat comes first',
  );
});

test('repeats: a heredoc write is not proposed when the definition already says so, and no write means a note', () => {
  const c = repeatResult([pattern('python3 ; <<heredoc', 12, 3)]);
  const covered = repeats.propose(
    c,
    repeatResult([]),
    review,
    ctxWith(COVERED),
  );
  assert.deepEqual(covered.proposals, []);
  assert.match(
    covered.notes[0],
    /^12 heredoc file writes; \.claude\/agents\/implementer\.md already says to use the Write or Edit tool \(line 16\) and they still happened, so no second copy is proposed\.$/,
  );
  const none = repeats.propose(
    repeatResult([pattern('npm run review', 20, 4)]),
    repeatResult([]),
    review,
    ctx,
  );
  assert.deepEqual(none.proposals, []);
  assert.match(
    none.notes[0],
    /No heredoc file-writing pattern reached 5 calls in 2 sessions\./,
  );
  assert.match(none.notes[1], /Most repeated: `npm run review` \(20\)\./);
  assert.deepEqual(
    repeats.propose(repeatResult([]), repeatResult([]), review, ctx).notes,
    ['No heredoc file-writing pattern reached 5 calls in 2 sessions.'],
  );
});

// ---- corrections -----------------------------------------------------------------------------

const correctionResult = (count, o = {}) => ({
  count,
  humanMessages: 60,
  sessions: 5,
  per100Messages: Math.round((count / 60) * 1000) / 10,
  byCategory: { stop: 1, redirect: count - 1, why: 0, status: 0 },
  also: { undo: 0, retry: 2 },
  alsoCount: 2,
  examples: [
    {
      category: 'redirect',
      ts: Date.UTC(2026, 10, 4, 18),
      ref: 'F--dev-strike-calculator/s.jsonl:9',
      text: 'no I mean the staging one',
    },
  ],
  ...o,
});

test('corrections: 2 headline corrections are a few messages, 3 start a memory stub', () => {
  assert.equal(PROPOSE_MIN, 3);
  const two = corrections.propose(
    correctionResult(2),
    correctionResult(0),
    review,
    ctx,
  );
  assert.deepEqual(two.proposals, []);
  assert.equal(
    two.notes[0],
    '2 corrections in 60 owner messages, under the 3 that start to look like a pattern, so nothing is proposed. 2 "try again" and 0 undo are reported apart and never proposed from.',
  );
  const one = corrections.propose(
    correctionResult(1, { alsoCount: 0 }),
    correctionResult(0),
    review,
    ctx,
  );
  assert.equal(
    one.notes[0],
    '1 correction in 60 owner messages, under the 3 that start to look like a pattern, so nothing is proposed.',
  );
  const three = corrections.propose(
    correctionResult(3),
    correctionResult(1),
    review,
    ctx,
  );
  assert.equal(three.proposals.length, 1);
});

test('corrections: the stub quotes the worst messages, leaves the rule to be drafted, and points at the index', () => {
  const p = corrections.propose(
    correctionResult(4),
    correctionResult(1),
    review,
    ctx,
  ).proposals[0];
  assert.equal(p.kind, 'memory');
  assert.equal(p.action, 'create');
  assert.equal(p.target, 'MEM/feedback_<slug>.md');
  assert.match(p.title, /4 owner corrections/);
  assert.equal(
    p.evidence[0],
    '4 headline corrections in 60 owner messages across 5 sessions (last window 1).',
  );
  assert.match(
    p.evidence[1],
    /^redirect, 11-04 12:00 CT: "no I mean the staging one"$/,
  );
  assert.deepEqual(p.refs, ['F--dev-strike-calculator/s.jsonl:9']);
  assert.match(
    p.diff,
    /^--- \/dev\/null\n\+\+\+ b\/MEM\/feedback_<slug>\.md\n@@ -0,0 \+1,\d+ @@\n\+---\n\+name: <slug>/,
  );
  assert.match(
    p.diff,
    /\+\*\*Why:\*\* the owner corrected the agent 4 times in one week \(stop 1, redirect 3\)\. The worst:\n\+- redirect, 11-04 12:00 CT: "no I mean the staging one"/,
  );
  assert.match(p.diff, /\+<the rule, in one sentence>/);
  assert.match(p.followUp.join(' '), /pointer to `MEMORY\.md`/);
});

// ---- flaky -----------------------------------------------------------------------------------

const flakyResult = (all, o = {}) => ({
  all,
  belowThreshold: all.filter((t) => t.flips < FLIP_MIN).length,
  ci: { available: true, flips: 0, runs: [] },
  ...o,
});
const test_ = (id, flips) => ({
  id,
  flips,
  refs: [{ fail: `${id}-fail`, pass: `${id}-pass` }],
});

test('flaky: one test flipping once proposes nothing, and says what was seen, including CI re-attempts', () => {
  assert.equal(FLIP_MIN, 2);
  const quiet = flaky.propose(
    flakyResult([test_('a.spec.ts:1', 1)]),
    flakyResult([]),
    review,
    ctx,
  );
  assert.deepEqual(quiet.proposals, []);
  assert.equal(
    quiet.notes[0],
    'No test flipped 2 or more times (1 flipped once), so no ledger entry is proposed.',
  );
  const ci = flaky.propose(
    flakyResult([], { ci: { available: true, flips: 2, runs: [] } }),
    flakyResult([]),
    review,
    ctx,
  );
  assert.match(
    ci.notes[0],
    /2 CI run\(s\) went green only on a re-attempt; CI history is not tied to a test, so it proposes nothing\./,
  );
});

test('flaky: from 2 flips of one test a ledger entry lists only the tests that reached it', () => {
  const c = flakyResult([
    test_('b.spec.ts:2 › slow', 3),
    test_('c.spec.ts:3', 2),
    test_('d.spec.ts:4', 1),
  ]);
  const out = flaky.propose(
    c,
    flakyResult([]),
    { windows: { current: { start: 0, end: Date.UTC(2026, 10, 6, 6) } } },
    ctx,
  );
  assert.equal(out.proposals.length, 1);
  const p = out.proposals[0];
  assert.equal(p.id, 'flaky:ledger');
  assert.equal(p.target, 'MEM/project_flaky_tests.md');
  assert.equal(p.title, 'Record 2 flaky tests and open a fix ticket for each');
  assert.deepEqual(p.evidence, [
    '`b.spec.ts:2 › slow`: 3 flips.',
    '`c.spec.ts:3`: 2 flips.',
  ]);
  assert.deepEqual(p.refs, [
    'b.spec.ts:2 › slow-fail',
    'b.spec.ts:2 › slow-pass',
    'c.spec.ts:3-fail',
    'c.spec.ts:3-pass',
  ]);
  assert.match(
    p.diff,
    /\+Tests seen to fail, then pass on an identical rerun, 2 or more times in a week \(weekly review, week to 2026-11-05\):/,
  );
  assert.match(
    p.diff,
    /\+- `b\.spec\.ts:2 › slow`: 3 flips\n\+- `c\.spec\.ts:3`: 2 flips\n/,
  );
  assert.doesNotMatch(p.diff, /d\.spec\.ts/);
  assert.match(p.followUp.join(' '), /fix ticket per test/);
  const one = flaky.propose(
    flakyResult([test_('only', 2)]),
    flakyResult([]),
    review,
    ctx,
  ).proposals[0];
  assert.equal(one.title, 'Record 1 flaky test and open a fix ticket for each');
});

// ---- model use -------------------------------------------------------------------------------

test('model use never proposes: a model choice is a judgement, and the note gives the rates and the unset launches', () => {
  const c = {
    count: 40,
    byModel: {
      'claude-sonnet-5-5': { runs: 100, stallsExApproval: 12 },
      'claude-opus-5-5': { runs: 20, stallsExApproval: 10 },
    },
    agentCalls: [
      {
        type: 'implementer',
        requested: 'default',
        resolved: 'claude-sonnet-5-5',
        count: 5,
      },
      {
        type: 'code-reviewer',
        requested: 'default',
        resolved: 'claude-opus-5-5',
        count: 2,
      },
      {
        type: 'implementer',
        requested: 'sonnet',
        resolved: 'claude-sonnet-5-5',
        count: 33,
      },
    ],
  };
  const out = modelUse.propose(c);
  assert.deepEqual(out.proposals, []);
  assert.match(
    out.notes[0],
    /Stalls per run excluding approval waits: sonnet-5-5 0\.12, opus-5-5 0\.50\. 7 of 40 launches passed no model \(judged in rule efficacy\)\./,
  );
  assert.match(
    modelUse.propose({ count: 0, byModel: {}, agentCalls: [] }).notes[0],
    /Stalls per run excluding approval waits: no runs\. 0 of 0 launches/,
  );
});
