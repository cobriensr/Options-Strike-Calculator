import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signal } from '../signals/rule-efficacy.mjs';
import { RULES, checkRules, stubPath } from '../signals/rule-matchers.mjs';
import { redact } from '../lib/redact.mjs';

// The rule-efficacy proposer on hand-built table rows. A row has the fields judgeRule() gives it;
// the numbers are invented. The readers are plain functions over small stand-in files.

const TS = Date.UTC(2026, 10, 5, 17, 0);
const CLAUDE_MD = [
  '# Project',
  '',
  '- **Bot protection** — something.',
  '- **Unusual Whales: websocket over REST (owner rule, 2026-10-28)** — when a UW channel carries the data, ingest it in uw-stream.',
  '  - Exception, gap repair.',
  '  - Exception, no channel.',
  '  - Before writing a UW cron, check the channel list.',
  '- **Logging** — pino.',
].join('\n');
const MEMORY = {
  'feedback_subagent_model.md': [
    '---',
    'name: x',
    '---',
    '',
    'Owner rule, 2026-10-29.',
    'Pass `model` on every Agent call: Sonnet by default, Opus only for architecture.',
    'Why: cost.',
  ].join('\n'),
};
const ctx = {
  read: (rel) => (rel === 'CLAUDE.md' ? CLAUDE_MD : null),
  readMemory: (file) => MEMORY[file] ?? null,
  memoryPath: (file) => `MEM/${file}`,
};
const review = {};

const window_ = (events, o = {}) => ({
  events,
  days: 6,
  calls: 3000,
  shell: 2000,
  agent: 150,
  sessions: 20,
  possible: 0,
  from: '2026-10-15',
  to: '2026-10-28',
  ...o,
});
const example = (n) => ({
  ts: TS - n * 60_000,
  text: `hit number ${n}`,
  ref: `F--dev-strike-calculator/s.jsonl:${n}`,
});

function row(id, o = {}) {
  const rule = RULES.find((r) => r.id === id);
  const since = o.since ?? window_(8, { from: '2026-10-30' });
  const examples = o.examples ?? [1, 2, 3, 4, 5, 6].map(example);
  return {
    id,
    rule: rule.rule,
    target: rule.target,
    per: rule.per,
    unit: 'shell commands',
    known: rule.known === true,
    proxy: rule.proxy,
    source: 'memory somewhere',
    date: '2026-10-29',
    dateSource: 'data-file',
    dateFallback: false,
    dateNote: null,
    matcherErrors: 0,
    possibleLabel: rule.possibleLabel ?? null,
    status: 'judged',
    verdict: 'inconclusive',
    bands: ['reword', 'replace'],

    ratio: 0.84,
    ratioLow: 0.56,
    ratioHigh: 1.26,
    reason: null,
    before: window_(10),
    rateBefore: 0.5,
    rateSince: 0.42,
    recurred: since.events,
    recurredInWindow: o.recurred ?? since.events,
    examples,
    possibleExamples: [],
    ...o,
    since,
  };
}

const table = (...rules) => ({
  rules,
  confident: rules.filter((r) =>
    ['keep', 'reword', 'replace'].includes(r.verdict),
  ).length,
});
const propose = (...rules) =>
  signal.propose(table(...rules), table(), review, ctx);
const only = (...rules) => {
  const out = propose(...rules);
  assert.equal(out.proposals.length, 1, JSON.stringify(out.notes));
  return out.proposals[0];
};

test('a known case that recurred is proposed as a hook, whatever the verdict says', () => {
  for (const [verdict, bands] of [
    ['inconclusive', ['reword', 'replace']],
    ['keep', ['keep']],
    ['reword', ['reword']],
    ['replace', ['replace']],
  ]) {
    const p = only(
      row('pipe-hides-exit-code', {
        verdict,
        bands,
        recurred: 3,
        since: window_(3, { from: '2026-10-30' }),
      }),
    );
    assert.equal(p.id, 'rule-efficacy:pipe-hides-exit-code', verdict);
    assert.equal(p.kind, 'hook');
    assert.equal(p.action, 'create');
    assert.equal(p.target, '.claude/hooks/pipe-exit-guard.mjs');
  }
});

test('the hook proposal shows the stub file as a new file, how to register it, and the evidence', () => {
  const p = only(
    row('pipe-hides-exit-code', {
      recurred: 3,
      since: window_(3, { from: '2026-10-30' }),
    }),
  );
  const stub = readFileSync(stubPath('pipe-exit-guard.mjs'), 'utf8');
  assert.ok(
    p.diff.startsWith(
      '--- /dev/null\n+++ b/.claude/hooks/pipe-exit-guard.mjs\n@@ -0,0 +1,',
    ),
  );
  assert.ok(
    p.diff.includes(`+${stub.split('\n')[0]}`) &&
      p.diff.includes('+process.exit(0);'),
  );
  assert.match(
    p.register,
    /hooks\.PreToolUse.*"matcher": "Bash\|PowerShell".*"command": "\\"\$CLAUDE_PROJECT_DIR\\"\/\.claude\/hooks\/pipe-exit-guard\.sh".*"onFailure": "continue"/,
  );
  assert.doesNotMatch(
    p.register,
    /"command": "node /,
    'the .mjs is not registered on its own: that starts Node on every shell call',
  );
  assert.equal(
    p.evidence[0],
    'Rule `pipe-hides-exit-code`: Never pipe a git or gate command inside an && chain: the pipe hides its exit code. Written down in memory somewhere, dated 10-29 (set in data file).',
  );
  assert.match(
    p.evidence[1],
    /^Before the rule \(14 days\): 10 in 2000 shell commands \(0\.5 per 100 shell commands\), 6 days\. Since: 3 in 2000 shell commands/,
  );
  assert.equal(
    p.evidence[2],
    'Rate ratio since over before: x0.84, 95% interval 0.56 to 1.26. Verdict: inconclusive (reword or replace).',
  );
  assert.equal(
    p.evidence[3],
    "Known case: 3 recurrences since the rule (3 in this review's window), 10 in the 14 days before; flagged whatever the verdict.",
  );
  // Then the two past incidents the proposal cites (the data file carries them), then up to five of the latest events.
  assert.match(
    p.evidence[4],
    /^a spec commit ran straight after `prettier --check` piped through `tail -2` flagged the file\. The pipe and the commit were joined by `;` there/,
  );
  assert.match(
    p.evidence[5],
    /^`git rebase --continue \| tail -2 && git add && git commit` committed after the continue failed/,
  );
  assert.deepEqual(
    p.evidence.slice(6).length,
    5,
    'up to five of the latest events for a known case',
  );
  assert.match(p.evidence[6], /^11-05 10:59 CT "hit number 1"$/);
  assert.deepEqual(
    p.refs.slice(0, 2),
    [
      '22222222-2222-2222-2222-222222222222/subagents/agent-a2222222222222222.jsonl:878',
      '33333333-3333-3333-3333-333333333333.jsonl:6654',
    ],
    'both incidents are referenced',
  );
  assert.equal(p.refs.length, 7);
  assert.ok(
    p.caveats.some((c) =>
      /A known case is proposed on any recurrence, whatever the verdict \(here: inconclusive \(reword or replace\)\)/.test(
        c,
      ),
    ),
  );
  assert.ok(
    !p.caveats.some((c) => /look at the wording only/.test(c)),
    'an enforcement is not described as a wording request',
  );
  assert.ok(p.caveats.some((c) => /moderate proxy/.test(c)));
  // The reason claims no more than the evidence: the first case was joined by `;`, so it is not counted as a pipe that let a commit through.
  assert.match(
    p.why,
    /It cost a commit once \(the second incident below\), and a similar one earlier used `;` rather than `&&` \(the first\)\./,
  );
  assert.doesNotMatch(
    p.why,
    /twice/,
    'it does not say the pipe cost a commit twice',
  );
});

test('the hook proposal says what the hook costs, and that the bash wrapper is the file to register', () => {
  const p = only(
    row('pipe-hides-exit-code', {
      recurred: 3,
      since: window_(3, { from: '2026-10-30' }),
    }),
  );
  const cost = p.caveats.find((c) => /^Cost:/.test(c));
  assert.ok(cost, 'a caveat on cost');
  assert.match(cost, /^Cost: register the `\.sh`, not the `\.mjs`\./);
  assert.match(
    cost,
    /The `\.mjs` alone starts Node on every Bash and PowerShell call, unlike the existing hooks, which exit early in bash/,
  );
  assert.match(
    cost,
    /about 90 ms when the machine is quiet and several hundred under load/,
  );
  assert.match(cost, /\[\[ "\$INPUT" == \*'\|'\*'&&'\* \]\] \|\| exit 0/);
  assert.match(
    cost,
    /starts Node only for a command that holds a pipe and then `&&`/,
  );
  assert.doesNotMatch(
    cost,
    /put a bash fast exit in front/,
    'it does not tell the reader to build what is already built',
  );
});

const IMPLEMENTER_FILE = [
  '# Agent',
  '',
  '## Never',
  '',
  '- Pipe a git or gate command inside an `&&` chain.',
].join('\n');
const ctxWithAgent = {
  ...ctx,
  read: (rel) =>
    rel === '.claude/agents/implementer.md' ? IMPLEMENTER_FILE : ctx.read(rel),
};

test('a rule that is also written in the agent definition says so, with the line found by search, and nothing when it is not found', () => {
  const rows = [
    row('pipe-hides-exit-code', {
      recurred: 3,
      since: window_(3, { from: '2026-10-30' }),
    }),
  ];
  const p = signal.propose(table(...rows), table(), review, ctxWithAgent)
    .proposals[0];
  assert.ok(
    p.evidence.includes(
      'The rule is already in .claude/agents/implementer.md (line 5), as well as in memory, and was still broken.',
    ),
  );
  const moved = signal.propose(table(...rows), table(), review, {
    ...ctx,
    read: (rel) =>
      rel === '.claude/agents/implementer.md'
        ? `\n\n\n\n\n\n${IMPLEMENTER_FILE}`
        : null,
  }).proposals[0];
  assert.ok(
    moved.evidence.some((e) => /\(line 11\)/.test(e)),
    'found by search, so a moved line is still found',
  );
  const absent = only(...rows);
  assert.ok(
    !absent.evidence.some((e) => /already in/.test(e)),
    'file not read: nothing is claimed',
  );
  const noMatch = signal.propose(table(...rows), table(), review, {
    ...ctx,
    read: (rel) =>
      rel === '.claude/agents/implementer.md'
        ? '# Agent\n\n- nothing relevant\n'
        : null,
  }).proposals[0];
  assert.ok(!noMatch.evidence.some((e) => /already in/.test(e)));
});

test('a rule whose behaviour did not happen in this window proposes nothing, however many hits there were since the rule', () => {
  const quiet = (id, o = {}) =>
    row(id, { recurred: 42, recurredInWindow: 0, ...o });
  const out = propose(
    quiet('pipe-hides-exit-code'), // a known case with 42 since the rule and none this week
    quiet('git-stash', {
      known: false,
      verdict: 'replace',
      bands: ['replace'],
    }),
    quiet('agent-call-without-model', {
      known: false,
      verdict: 'reword',
      bands: ['reword'],
    }),
    quiet('new-uw-cron-instead-of-websocket', {
      known: false,
      verdict: 'inconclusive',
      bands: ['reword', 'replace'],
    }),
    // A known case below the floor has no verdict, but it did recur since the rule: it would ask, on that count alone.
    quiet('utc-offset-mismatch', {
      status: 'not-enough-data',
      verdict: null,
      bands: [],
      reason: 'x',
    }),
  );
  assert.deepEqual(out.proposals, []);
  assert.ok(
    out.notes.includes(
      '5 would ask for a change on the count since the rule, but had no hits in this window, so nothing is proposed: `pipe-hides-exit-code`, `git-stash`, `agent-call-without-model`, `new-uw-cron-instead-of-websocket`, `utc-offset-mismatch`.',
    ),
    out.notes.join(' | '),
  );
  // One hit in the window is enough to propose, and the evidence says both counts.
  const one = only(
    row('pipe-hides-exit-code', { recurred: 42, recurredInWindow: 1 }),
  );
  assert.equal(
    one.evidence[3],
    "Known case: 42 recurrences since the rule (1 in this review's window), 10 in the 14 days before; flagged whatever the verdict.",
  );
  // A rule that would not have asked anyway is not called idle.
  const keep = propose(
    row('git-stash', {
      known: false,
      verdict: 'keep',
      bands: ['keep'],
      recurred: 9,
      recurredInWindow: 0,
    }),
  );
  assert.ok(!keep.notes.some((n) => /had no hits in this window/.test(n)));
});

test('an enforcement whose file already exists is a note, not a proposal, and says how often it still happened', () => {
  const exists = (path) => ({
    ...ctx,
    read: (rel) => (rel === path ? '#!/usr/bin/env node\n' : ctx.read(rel)),
  });
  const hook = '.claude/hooks/pipe-exit-guard.mjs';
  const rows = [
    row('pipe-hides-exit-code', { recurred: 3, recurredInWindow: 3 }),
  ];
  const inPlace = signal.propose(table(...rows), table(), review, exists(hook));
  assert.deepEqual(inPlace.proposals, []);
  assert.ok(
    inPlace.notes.includes(
      '`pipe-hides-exit-code`: already in place (.claude/hooks/pipe-exit-guard.mjs exists), 3 hits this window; no new file is proposed.',
    ),
    inPlace.notes.join(' | '),
  );
  assert.ok(
    signal
      .propose(table(...rows), table(), review, exists(hook))
      .notes.every((n) => !/Reword/.test(n)),
    'no rewording is asked in its place',
  );
  // One hit reads "1 hit". An empty file is still a file.
  const single = signal.propose(
    table(row('pipe-hides-exit-code', { recurred: 1, recurredInWindow: 1 })),
    table(),
    review,
    { ...ctx, read: (rel) => (rel === hook ? '' : null) },
  );
  assert.ok(
    single.notes.some((n) =>
      /already in place \(.*\), 1 hit this window;/.test(n),
    ),
  );
  // The script of the other known case, and a skeleton hook, are looked for at their own targets.
  const script = signal.propose(
    table(
      row('utc-offset-mismatch', {
        status: 'not-enough-data',
        verdict: null,
        bands: [],
        recurred: 2,
        since: window_(2, { from: '2026-10-30' }),
      }),
    ),
    table(),
    review,
    exists('.claude/scripts/ct-to-utc.mjs'),
  );
  assert.deepEqual(script.proposals, []);
  assert.ok(
    script.notes.some((n) =>
      /^`utc-offset-mismatch`: already in place \(\.claude\/scripts\/ct-to-utc\.mjs exists\), 2 hits this window/.test(
        n,
      ),
    ),
  );
  const skeleton = signal.propose(
    table(row('git-stash', { verdict: 'replace', bands: ['replace'] })),
    table(),
    review,
    exists('.claude/hooks/git-stash-guard.sh'),
  );
  assert.deepEqual(skeleton.proposals, []);
  assert.ok(
    skeleton.notes.some((n) =>
      /^`git-stash`: already in place \(\.claude\/hooks\/git-stash-guard\.sh exists\)/.test(
        n,
      ),
    ),
  );
  // A file at some other path changes nothing, and neither does one that is not there.
  assert.equal(
    signal.propose(
      table(...rows),
      table(),
      review,
      exists('.claude/hooks/other.mjs'),
    ).proposals.length,
    1,
  );
  assert.equal(
    signal.propose(table(...rows), table(), review, ctx).proposals.length,
    1,
  );
});

test('the time-zone case is a script, proposed on 1 recurrence even below the floor', () => {
  const p = only(
    row('utc-offset-mismatch', {
      status: 'not-enough-data',
      verdict: null,
      bands: [],
      ratio: null,
      ratioLow: null,
      ratioHigh: null,
      reason: '1 target events across both windows, and a verdict needs 5',
      recurred: 1,
      before: window_(0),
      since: window_(1, { from: '2026-10-30' }),
    }),
  );
  assert.equal(p.kind, 'script');
  assert.equal(p.target, '.claude/scripts/ct-to-utc.mjs');
  assert.match(p.title, /Central-to-UTC script/);
  assert.ok(p.diff.includes("+const TZ = 'America/Chicago';"));
  assert.ok(!p.register, 'a script has nothing to register');
  assert.ok(
    p.followUp.some(
      (f) => /shell-gotchas memory/.test(f) && /ct-to-utc\.mjs 09:50/.test(f),
    ),
  );
  assert.equal(
    p.evidence[2],
    'No verdict (not enough data): 1 target events across both windows, and a verdict needs 5.',
  );
  assert.equal(
    p.evidence[3],
    "Known case: 1 recurrence since the rule (1 in this review's window), 0 in the 14 days before; flagged whatever the verdict.",
  );
});

test('a known case with no recurrence, or only a prose hit, proposes nothing and says so', () => {
  const quiet = row('utc-offset-mismatch', {
    status: 'not-enough-data',
    verdict: null,
    bands: [],
    recurred: 0,
    since: window_(0, { from: '2026-10-30', possible: 2 }),
  });
  const out = propose(quiet);
  assert.deepEqual(out.proposals, []);
  assert.match(
    out.notes.join(' '),
    /`utc-offset-mismatch`: 2 text hits since the rule and no confirmed recurrence; a text hit alone proposes nothing/,
  );
  const none = propose(
    row('utc-offset-mismatch', {
      status: 'not-enough-data',
      verdict: null,
      bands: [],
      recurred: 0,
      since: window_(0, { from: '2026-10-30' }),
    }),
  );
  assert.deepEqual(none.proposals, []);
  assert.doesNotMatch(none.notes.join(' '), /text hits/);
});

test('a confident replace is a hook: the authored stub when the rule has one, a skeleton when it does not', () => {
  const authored = only(
    row('pipe-hides-exit-code', {
      verdict: 'replace',
      bands: ['replace'],
      known: false,
      recurred: 4,
    }),
  );
  assert.equal(authored.target, '.claude/hooks/pipe-exit-guard.mjs');
  const skeleton = only(
    row('git-stash', { verdict: 'replace', bands: ['replace'] }),
  );
  assert.equal(skeleton.kind, 'hook');
  assert.equal(skeleton.target, '.claude/hooks/git-stash-guard.sh');
  assert.equal(
    skeleton.title,
    'Enforce "Never git stash in a working tree other sessions may share" with a hook',
  );
  assert.match(
    skeleton.diff,
    /\+# SKELETON: the check is not written\. The matcher that counts this behaviour is rule "git-stash"/,
  );
  assert.match(
    skeleton.diff,
    /\+# Behaviour to catch: a git stash \(not list, show or create\) run in the shared checkout/,
  );
  assert.match(
    skeleton.register,
    /matcher `Bash\|PowerShell`, command `"\$CLAUDE_PROJECT_DIR"\/\.claude\/hooks\/git-stash-guard\.sh`, `"onFailure": "continue"`/,
  );
  assert.ok(
    skeleton.caveats.includes(
      'This is a skeleton: the check itself is not written.',
    ),
  );
  assert.ok(
    !skeleton.caveats.some((c) => /A known case/.test(c)),
    'not a known case',
  );
  assert.equal(
    skeleton.evidence.length,
    3 + 3,
    'three windows lines plus the latest three events for a rule that is not a known case',
  );
  const agent = only(
    row('agent-call-without-model', { verdict: 'replace', bands: ['replace'] }),
  );
  assert.match(agent.register, /matcher `Agent`/);
});

test('a rule about prose cannot be hooked, so a confident replace falls back to a rewording request', () => {
  const p = only(
    row('waiting-for-completion-notice', {
      verdict: 'replace',
      bands: ['replace'],
    }),
  );
  assert.equal(p.kind, 'memory');
  assert.equal(p.action, 'edit');
  assert.match(
    p.title,
    /^Reword "Never end a turn waiting for a completion notice/,
  );
});

test('a confident reword, and an inconclusive row whose interval excludes keep, are rewording requests', () => {
  const reword = only(
    row('agent-call-without-model', { verdict: 'reword', bands: ['reword'] }),
  );
  assert.equal(reword.kind, 'memory');
  assert.match(reword.why, /This asks for a rewording\./);
  assert.ok(!reword.caveats.some((c) => /inconclusive/.test(c)));
  const inconclusive = only(
    row('agent-call-without-model', {
      verdict: 'inconclusive',
      bands: ['reword', 'replace'],
    }),
  );
  assert.match(
    inconclusive.why,
    /This asks for a look at the wording\. The wording is not drafted here: the tool does not write rule text\./,
  );
  assert.ok(
    inconclusive.caveats.some((c) =>
      /The verdict is inconclusive: the 95% interval spans reword and replace \(and not keep\), so this asks for a look at the wording only\. It is not evidence the rule has failed\./.test(
        c,
      ),
    ),
  );
  assert.equal(
    inconclusive.evidence.length,
    3 + 3,
    'a rule that is not a known case shows the latest three events',
  );
  const events = inconclusive.evidence.filter((e) =>
    /^11-05 \d\d:\d\d CT/.test(e),
  );
  assert.equal(events.length, 3);
  assert.ok(
    events.every((e) => /^11-05 10:\d\d CT "hit number \d"$/.test(e)),
    events.join(' | '),
  );
  // A rewording's hunk is a marker, not a patch, for the confident reword and the inconclusive row alike.
  for (const p of [reword, inconclusive]) {
    assert.ok(
      p.caveats.some((c) =>
        /The diff marks the line to rewrite and where the new wording goes\. It is not a patch to apply as it stands: applying it literally would replace the rule with the placeholder\./.test(
          c,
        ),
      ),
    );
  }
});

test('a rewording of a memory rule shows its real line, replaced by a marker for the new wording', () => {
  const p = only(
    row('agent-call-without-model', { verdict: 'reword', bands: ['reword'] }),
  );
  assert.equal(p.target, 'MEM/feedback_subagent_model.md');
  assert.equal(
    p.diff,
    [
      '--- a/MEM/feedback_subagent_model.md',
      '+++ b/MEM/feedback_subagent_model.md',
      '@@ -6,1 +6,1 @@',
      '-Pass `model` on every Agent call: Sonnet by default, Opus only for architecture.',
      '+<rewrite as one rule: the trigger, the action, the exception and a one-line reason>',
    ].join('\n'),
  );
  assert.ok(!p.followUp.some((f) => /not located/.test(f)));
});

test('a rewording of a CLAUDE.md rule replaces the lines from its anchor, as many as the data file says', () => {
  const p = only(
    row('new-uw-cron-instead-of-websocket', {
      verdict: 'reword',
      bands: ['reword'],
    }),
  );
  assert.equal(p.kind, 'claude-md');
  assert.equal(p.target, 'CLAUDE.md');
  assert.match(
    p.diff,
    /@@ -4,4 \+4,1 @@\n-- \*\*Unusual Whales: websocket over REST/,
  );
  assert.match(
    p.diff,
    /\n-  - Before writing a UW cron, check the channel list\.\n\+<rewrite as one rule/,
  );
  assert.doesNotMatch(
    p.diff,
    /Logging/,
    'the line after the four is not touched',
  );
});

test('when the rule cannot be found in its file the hunk is a marker with the data file wording, and says so', () => {
  const lost = signal.propose(
    table(
      row('new-uw-cron-instead-of-websocket', {
        verdict: 'reword',
        bands: ['reword'],
      }),
    ),
    table(),
    review,
    { ...ctx, read: () => 'nothing relevant\n' },
  );
  assert.match(
    lost.proposals[0].diff,
    /@@ the rule was not found in the file; the line below is how the data file states it @@\n Unusual Whales data on a websocket channel goes into uw-stream/,
  );
  assert.ok(
    lost.proposals[0].followUp.some((f) => /not located in the file/.test(f)),
  );
  const unread = signal.propose(
    table(
      row('ask-rule-in-subagent-market-hours', {
        verdict: 'reword',
        bands: ['reword'],
      }),
    ),
    table(),
    review,
    ctx,
  );
  assert.match(
    unread.proposals[0].diff,
    /@@ file not read; the line below is how the data file states it @@/,
  );
});

test('a memory file the masker would rewrite is named by its frontmatter name instead of its path', () => {
  const p = only(
    row('pipe-hides-exit-code', {
      known: false,
      recurred: 0,
      recurredInWindow: 4,
      verdict: 'reword',
      bands: ['reword'],
      since: window_(0, { from: '2026-10-30' }),
    }),
  );
  assert.equal(p.kind, 'memory');
  assert.equal(p.target, 'the "shell-gotchas" memory file');
  assert.ok(p.diff.startsWith('--- a/the "shell-gotchas" memory file'));
  assert.ok(redact(p.target) === p.target && !p.diff.includes('<opaque>'));
});

test('nothing is proposed for a keep, an inconclusive row that could still be a keep, or a row below a floor', () => {
  const rows = [
    row('ask-rule-in-subagent-market-hours', {
      verdict: 'keep',
      bands: ['keep'],
    }),
    row('new-uw-cron-instead-of-websocket', {
      verdict: 'inconclusive',
      bands: ['keep', 'reword'],
    }),
    row('waiting-for-completion-notice', {
      verdict: 'inconclusive',
      bands: ['keep', 'reword', 'replace'],
    }),
    row('agent-call-without-model', {
      status: 'not-enough-data',
      verdict: null,
      bands: [],
      reason: 'x',
      recurred: 9,
    }),
    row('open-question-by-code', {
      status: 'not-enough-data',
      verdict: null,
      bands: [],
      reason: 'x',
    }),
    row('git-stash', {
      status: 'no-baseline',
      verdict: null,
      bands: [],
      reason: 'x',
    }),
    row('briefs-repeat-standing-rules', {
      status: 'no-date',
      verdict: null,
      bands: [],
      reason: 'x',
      before: null,
      since: null,
      recurred: 0,
    }),
  ];
  const out = propose(...rows);
  assert.deepEqual(out.proposals, []);
  assert.equal(
    out.notes[0],
    '1 of 7 rules have a confident verdict, so a short list here is not an all clear.',
  );
  assert.equal(
    out.notes[1],
    '2 below a floor (not enough data) and 1 with no baseline: no verdict, nothing proposed.',
  );
  assert.equal(
    out.notes[2],
    '1 confident keep: `ask-rule-in-subagent-market-hours`.',
  );
  assert.equal(
    out.notes[3],
    'Inconclusive and could still be a keep, so no rewording asked: `new-uw-cron-instead-of-websocket`, `waiting-for-completion-notice`.',
  );
  assert.equal(out.notes[4], '1 with no date: `briefs-repeat-standing-rules`.');
});

test('a mixed table gives one proposal per rule that asks, in table order, and counts the rest', () => {
  const out = propose(
    row('pipe-hides-exit-code', { recurred: 2 }),
    row('agent-call-without-model'),
    row('new-uw-cron-instead-of-websocket', {
      verdict: 'keep',
      bands: ['keep'],
    }),
  );
  assert.deepEqual(
    out.proposals.map((p) => p.id),
    [
      'rule-efficacy:pipe-hides-exit-code',
      'rule-efficacy:agent-call-without-model',
    ],
  );
  assert.match(out.notes[0], /^1 of 3 rules have a confident verdict/);
});

// ---- the data file ----------------------------------------------------------------------------------

test('every remedy names a real stub, and every memory file name the masker would rewrite has a name to print instead', () => {
  const remedies = RULES.filter((r) => r.remedy);
  assert.deepEqual(remedies.map((r) => r.id).sort(), [
    'pipe-hides-exit-code',
    'utc-offset-mismatch',
  ]);
  for (const r of remedies)
    assert.ok(readFileSync(stubPath(r.remedy.stub), 'utf8').length > 100, r.id);
  for (const r of RULES.filter((x) => x.source.kind === 'memory')) {
    const survives = redact(r.source.file) === r.source.file;
    assert.ok(survives || r.source.name, `${r.id} needs a name`);
    if (r.source.name) assert.equal(redact(r.source.name), r.source.name);
  }
  assert.doesNotThrow(() => checkRules(RULES));
});

test('a malformed remedy, find or name is rejected when the data file loads', () => {
  const base = RULES.find((r) => r.id === 'pipe-hides-exit-code');
  const bad = [
    [
      { ...base, remedy: { ...base.remedy, kind: 'poem' } },
      /remedy.kind must be hook or script/,
    ],
    [{ ...base, remedy: { ...base.remedy, title: '' } }, /remedy needs title/],
    [
      { ...base, remedy: { ...base.remedy, stub: 'missing-file.mjs' } },
      /is not a file in stubs\//,
    ],
    [
      { ...base, remedy: { ...base.remedy, caveats: [3] } },
      /remedy.caveats must be a list of text/,
    ],
    [
      {
        ...base,
        remedy: {
          ...base.remedy,
          incidents: [{ text: 'x', ref: 'no line number' }],
        },
      },
      /remedy.incidents must be a list of \{ text, ref \}/,
    ],
    [
      {
        ...base,
        remedy: { ...base.remedy, incidents: [{ ref: 'a.jsonl:3' }] },
      },
      /remedy.incidents/,
    ],
    [
      {
        ...base,
        alsoIn: [
          { file: 'f', find: 'not a regex', where: 'evidence', say: '{line}' },
        ],
      },
      /alsoIn must be a list/,
    ],
    [
      {
        ...base,
        alsoIn: [{ file: 'f', find: /x/, where: 'nowhere', say: '{line}' }],
      },
      /alsoIn must be a list/,
    ],
    [
      {
        ...base,
        alsoIn: [{ file: 'f', find: /x/, where: 'followUp', say: '{line}' }],
      },
      /alsoIn must be a list/,
    ], // the follow-up place is gone
    [
      {
        ...base,
        alsoIn: [
          { file: 'f', find: /x/, where: 'evidence', say: 'no placeholder' },
        ],
      },
      /alsoIn must be a list/,
    ],
    [
      { ...base, source: { ...base.source, find: '^5' } },
      /source.find must be a RegExp/,
    ],
    [
      { ...base, source: { kind: 'memory', file: base.source.file } },
      /needs to print it|source\.name/,
    ],
    [
      { ...base, source: { ...base.source, name: 'a'.repeat(45) } },
      /source\.name/,
    ],
  ];
  for (const [rule, message] of bad)
    assert.throws(() => checkRules([rule]), message);
});
