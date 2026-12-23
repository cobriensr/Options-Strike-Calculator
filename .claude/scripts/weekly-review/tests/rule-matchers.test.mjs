import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NOT_COVERED,
  RULES,
  THRESHOLDS,
  WATCH_KINDS,
  checkRules,
} from '../signals/rule-matchers.mjs';
import { ruleDate } from '../lib/rule-dates.mjs';
import { addRun, newTally, possibleKey, scanRule } from '../lib/rule-tally.mjs';
import { ctWallToMs } from '../lib/time.mjs';
import { redact } from '../lib/redact.mjs';
import { Transcript, loadFixture } from './helpers.mjs';

// Positive and negative samples for every rule in the data file. A rule added
// without samples fails the first test below. All text is invented.
const IN_MARKET_HOURS = ctWallToMs(2026, 11, 3, 11, 0); // Tue 11:00 CT
const AFTER_CLOSE = ctWallToMs(2026, 11, 3, 16, 0);
const SATURDAY = ctWallToMs(2026, 11, 7, 11, 0);
const CST_DAY = Date.parse('2026-11-04T18:00:00Z');
const CDT_DAY = Date.parse('2026-10-30T18:00:00Z');

const REPO = 'F:\\invented\\repo';
// Each sample knows the kind of text it is, so a rule that watches several kinds is tried on the right one.
const bash = (
  command,
  input = {},
  ts = IN_MARKET_HOURS,
  { cwd = REPO, repoDir = REPO } = {},
) => ({
  kind: 'shell-command',
  repoDir,
  text: command,
  ts,
  ev: {
    name: 'Bash',
    cwd,
    input: { command, ...input },
    raw: JSON.stringify({ command, ...input }),
  },
});
const tool = (name, input, ts = IN_MARKET_HOURS) => ({
  kind: name === 'Agent' ? 'agent-call' : 'tool-call',
  repoDir: null,
  text: JSON.stringify(input),
  ts,
  ev: { name, input, raw: JSON.stringify(input) },
});
const words = (text, ts = CST_DAY, stopReason = 'end_turn') => ({
  kind: 'assistant-text',
  repoDir: null,
  text,
  ts,
  ev: { text, stopReason },
});
const agent = (input) => tool('Agent', input);
const gate = (hhmm, description) =>
  bash(
    `until [ "$(date -u +%H%M)" -ge ${hhmm} ]; do sleep 60; done; echo wake`,
    { description, background: true },
    CST_DAY,
  );

const SAMPLES = {
  'pipe-hides-exit-code': {
    yes: [
      bash('npm run review 2>&1 | tail -5 && git commit -m x'),
      bash('git rebase --continue 2>&1 | tail -2 && git add -A'),
    ],
    no: [
      bash('npm run review | tail -5'),
      bash('git log --oneline | head -3 && echo ok'),
      bash('npm run review && git commit -m x'),
      bash('cat eslint.config.ts | head -5 && echo ok'),
      bash('git archive HEAD | tar -x -C out && ls out'),
    ],
  },
  'utc-offset-mismatch': {
    yes: [
      gate(1450, 'Wake at 09:50 CT for the check'), // the shape of the real incident, invented values
      gate(1336, 'Wait until 08:36 CT for the health check'),
    ],
    // Prose that names the wrong offset is only a possible hit: it is kept apart and never counted.
    possible: [
      words('wake at 13:00 UTC (08:00 CDT)', CST_DAY),
      words('14:30Z is 08:30 CST', CDT_DAY),
    ],
    no: [
      bash('date -u -d "today 14:00 + 5 hours"', {}, CST_DAY), // a command that names an offset is not read as prose
      words('wake at 14:00 UTC (08:00 CST)', CST_DAY),
      words('market opens 08:30 CDT', CST_DAY),
      words('the UTC clock runs to 21:00', CST_DAY),
      gate(1550, 'Wake at 09:50 CT for the check'), // the correct gate for a CST day
      gate(1450, 'Wake for the label check'),
    ],
  },
  'ask-rule-in-subagent-market-hours': {
    yes: [
      bash('git checkout -- src/a.ts'),
      bash('rm -rf build', {}, IN_MARKET_HOURS + 60_000),
    ],
    no: [
      bash('git checkout -- src/a.ts', {}, AFTER_CLOSE),
      bash('git checkout -- src/a.ts', {}, SATURDAY),
      bash('git status'),
      bash('git checkout main'),
    ],
  },
  'agent-call-without-model': {
    yes: [
      agent({ subagentType: 'implementer', description: 'x' }),
      agent({ description: 'x', model: '' }),
    ],
    no: [
      agent({ subagentType: 'implementer', model: 'sonnet' }),
      agent({ subagentType: 'verifier', model: 'claude-opus-5-5' }),
    ],
  },
  'waiting-for-completion-notice': {
    yes: [
      words("The review is running, I'll wait for its completion notice."),
      words('I will wait for the notification and then commit.'),
      words("I'm waiting for the completion notice now."),
      words('I will wait for the workers to finish.'),
    ],
    no: [
      words("I'll poll the output file every 30 seconds."),
      words('Waiting for the review gate to pass, checking the log.'),
      words('Here is the notice you asked for.'),
      words(
        'Backgrounding it while waiting for a notice is what hung the last agent.',
      ),
      words(
        "The review is running, I'll wait for its completion notice.",
        CST_DAY,
        'tool_use',
      ), // the message goes on to arm a watcher
    ],
  },
  'open-question-by-code': {
    yes: [
      words('Waiting on your I4 answer.'),
      words('Need your D4 call before I go on.'),
      words('Blocked on Q3.'),
    ],
    no: [
      words('Waiting on your decision: keep the old index? (D4)'),
      words('Waiting on this: D4, whether to keep the old index.'),
      words('The D4 value is 12.'),
      words('Do you want option A or B?'),
      words('Waiting on your I4 answer.', CST_DAY, 'tool_use'), // not the end of the turn
    ],
  },
  'git-stash': {
    yes: [
      bash('git stash'),
      bash('git stash pop'),
      bash('cd src && git stash push -m a'),
      bash('git --no-pager stash'),
    ],
    possible: [
      bash('cd "$(mktemp -d)" && git stash'),
      bash('git -C "$WT" stash'),
      bash('git stash', {}, IN_MARKET_HOURS, { cwd: null }),
      bash('(cd src && git stash)'),
    ],
    no: [
      bash('git stash list'),
      bash('git stash show -p'),
      bash('git stash create'),
      bash('echo "git stash"'),
      bash('git status'),
      bash('cd .worktrees/wt && git stash', {}, IN_MARKET_HOURS, { cwd: REPO }), // a worktree, reached by cd from the repo root
      bash('git stash', {}, IN_MARKET_HOURS, {
        cwd: `${REPO}\\.worktrees\\wt`,
      }), // a session that started in a worktree
      bash('git stash', {}, IN_MARKET_HOURS, { repoDir: null }), // no repository to compare with
    ],
  },
  'new-uw-cron-instead-of-websocket': {
    yes: [
      tool('Write', {
        file_path: 'F:\\dev\\strike-calculator\\api\\cron\\fetch-x.ts',
        content: 'x',
      }),
      tool('Write', { file_path: '/repo/api/cron/fetch-y.ts', content: 'x' }),
    ],
    no: [
      tool('Edit', {
        file_path: 'F:\\dev\\strike-calculator\\api\\cron\\fetch-x.ts',
      }),
      tool('Write', {
        file_path:
          'F:\\dev\\strike-calculator\\api\\__tests__\\fetch-x.test.ts',
      }),
      tool('Write', { file_path: 'F:\\dev\\strike-calculator\\src\\x.ts' }),
    ],
  },
  'briefs-repeat-standing-rules': {
    yes: [
      agent({
        subagentType: 'implementer',
        prompt: 'Add the field. Run npm run review before you commit.',
      }),
      agent({
        subagentType: 'code-reviewer',
        prompt: 'Check TDD was followed.',
      }),
    ],
    no: [
      agent({ subagentType: 'general-purpose', prompt: 'Run npm run review.' }),
      agent({
        subagentType: 'implementer',
        prompt: 'Goal: add the field. Files: a.ts. Acceptance: tests pass.',
      }),
    ],
  },
};

// 'hit' (counted), 'possible' (kept apart) or 'none'.
const fire = (rule, sample) => {
  assert.ok(
    [rule.watch].flat().includes(sample.kind),
    `${rule.id}: a ${sample.kind} sample for a rule that watches ${[rule.watch].flat()}`,
  );
  const r = rule.match(sample.text, {
    ts: sample.ts,
    ev: sample.ev,
    run: { kind: 'subagent' },
    kind: sample.kind,
    repoDir: sample.repoDir,
  });
  if (!r) return 'none';
  if (typeof r === 'object') {
    assert.ok(
      r.possible === true && typeof r.text === 'string' && r.text.length > 0,
      `${rule.id}: a possible hit carries its evidence`,
    );
    assert.ok(
      rule.possibleLabel,
      `${rule.id}: a rule that can return a possible hit names it`,
    );
    return 'possible';
  }
  return 'hit';
};

test('every rule has samples, and its matcher fires on each positive one and on no negative one', () => {
  assert.deepEqual(
    Object.keys(SAMPLES).sort(),
    RULES.map((r) => r.id).sort(),
    'a rule and its samples are added together',
  );
  for (const rule of RULES) {
    const { yes, no, possible = [] } = SAMPLES[rule.id];
    assert.ok(
      yes.length >= 2 && no.length >= 2,
      `${rule.id} needs at least two of each`,
    );
    yes.forEach((s, i) =>
      assert.equal(
        fire(rule, s),
        'hit',
        `${rule.id} should match positive sample ${i}`,
      ),
    );
    possible.forEach((s, i) =>
      assert.equal(
        fire(rule, s),
        'possible',
        `${rule.id} should only possibly match sample ${i}`,
      ),
    );
    no.forEach((s, i) =>
      assert.equal(
        fire(rule, s),
        'none',
        `${rule.id} should not match negative sample ${i}`,
      ),
    );
  }
});

test('the data file is well formed, and holds the two known cases from the spec', () => {
  assert.doesNotThrow(() => checkRules(RULES));
  assert.ok(RULES.length >= 9, 'the 9 rules with a matcher');
  const known = RULES.filter((r) => r.known).map((r) => r.id);
  assert.deepEqual(known.sort(), [
    'pipe-hides-exit-code',
    'utc-offset-mismatch',
  ]);
  for (const r of RULES.filter((x) => x.known))
    assert.ok(
      r.date?.why,
      `${r.id}: a file that holds several rules needs a set date and its reason`,
    );
  assert.ok(
    NOT_COVERED.length > 0 && NOT_COVERED.every((n) => n.rule && n.why),
  );
  for (const r of RULES)
    assert.match(r.proxy.note, /\S/, `${r.id} says how weak its matcher is`);
  assert.ok(
    RULES.some((r) => r.proxy.strength === 'weak'),
    'the weak proxies are called weak',
  );
  for (const per of ['shell-commands', 'agent-calls', 'tool-calls', 'sessions'])
    assert.ok(
      RULES.some((r) => r.per === per),
      `${per} is in use`,
    );
  assert.ok(
    RULES.some((r) => r.source.kind === 'claude-md') &&
      RULES.some((r) => r.source.kind === 'memory'),
  );
});

test('the briefs rule keeps its set date: its CLAUDE.md line was edited later only to drop a note', () => {
  const rule = RULES.find((r) => r.id === 'briefs-repeat-standing-rules');
  assert.equal(rule.source.kind, 'claude-md');
  assert.equal(rule.date?.value, '2026-11-04');
  assert.match(rule.date.why, /\S/);
  // A set date is used as it is, whatever CLAUDE.md's history says: no repository is read.
  const date = ruleDate(rule, { repoDir: 'F:\\invented\\repo' });
  assert.deepEqual([date.day, date.source], ['2026-11-04', 'data-file']);
});

test('a malformed entry fails loudly, naming the rule', () => {
  const ok = RULES[0];
  const bad = (patch, pattern) =>
    assert.throws(() => checkRules([{ ...ok, ...patch }]), pattern);
  bad({ id: '' }, /needs an id/);
  assert.throws(
    () => checkRules([ok, ok]),
    /rule "pipe-hides-exit-code": the id is used twice/,
  );
  bad({ rule: '' }, /missing rule text/);
  bad({ target: undefined }, /missing target/);
  bad({ source: { kind: 'wiki' } }, /source must be/);
  bad({ source: { kind: 'memory' } }, /source must be/);
  bad({ source: { kind: 'claude-md' } }, /source must be/);
  bad({ date: { value: '10/29/2026', why: 'x' } }, /date must be/);
  bad({ date: { value: '2026-10-29' } }, /date must be/);
  bad({ watch: 'tool-output' }, /watch must be one or more of/);
  bad({ watch: [] }, /watch must be/);
  bad({ runs: 'all' }, /runs must be/);
  bad({ match: /BAD/ }, /match must be a function/);
  bad({ per: 'hours' }, /per must be/);
  bad({ possibleLabel: '' }, /possibleLabel must be/);
  bad({ possibleLabel: 3 }, /possibleLabel must be/);
  bad({ proxy: { strength: 'perfect', note: 'x' } }, /proxy needs/);
  bad({ proxy: { strength: 'weak' } }, /proxy needs/);
  assert.ok(WATCH_KINDS.length === 4);
});

test('a rule that watches subagents ignores the same command in a main session', () => {
  const rule = RULES.find((r) => r.id === 'ask-rule-in-subagent-market-hours');
  const tally = newTally();
  const events = [
    {
      kind: 'use',
      ts: IN_MARKET_HOURS,
      line: 1,
      id: 'a',
      name: 'Bash',
      input: { command: 'git checkout -- f' },
      raw: '{}',
    },
  ];
  addRun(
    tally,
    { id: 'm.jsonl', kind: 'main', sessionId: 'm', events, texts: [] },
    [scanRule(rule, '2026-10-01')],
  );
  addRun(
    tally,
    { id: 'a.jsonl', kind: 'subagent', sessionId: 'm', events, texts: [] },
    [scanRule(rule, '2026-10-01')],
  );
  const hits = [...tally.hours.values()].reduce(
    (n, b) => n + (b.hits.get(rule.id) ?? 0),
    0,
  );
  assert.equal(hits, 1, 'only the subagent run counts');
  assert.equal(
    [...tally.hours.values()].reduce((n, b) => n + b.calls, 0),
    2,
    'both runs still count as activity',
  );
});

test('the thresholds the spec leaves open are named and conservative', () => {
  assert.equal(THRESHOLDS.keepRatio, 0.5);
  assert.equal(THRESHOLDS.replaceRatio, 1);
  assert.deepEqual(THRESHOLDS.minExposure, {
    'tool-calls': 100,
    'shell-commands': 100,
    'agent-calls': 100,
    sessions: 3,
  });
  assert.equal(THRESHOLDS.zScore, 1.96);
  assert.equal(THRESHOLDS.zeroEventTail, 0.025);
  assert.equal(THRESHOLDS.minDays, 5);
});

test('a rule id is not mistaken for a secret by the masker, which would blank it in the report', () => {
  for (const r of RULES)
    assert.equal(redact(`\`${r.id}\``), `\`${r.id}\``, `${r.id} is masked`);
});

test('a wait on a UTC clock is found in a transcript as the reader keeps it: the description and the cwd come through', async () => {
  const tx = new Transcript('gates');
  // 2026-11-04 15:00Z is 09:00 CST. The first gate is the wrong one for the day (1450 for 09:50 CT), the second is right.
  const at = (min) =>
    new Date(Date.parse('2026-11-04T15:00:00Z') + min * 60_000).toISOString();
  tx.use({
    ts: at(0),
    id: 'g1',
    input: {
      command:
        'until [ "$(date -u +%H%M)" -ge 1450 ]; do sleep 60; done; echo wake',
      description: 'Wake at 09:50 CT for the check',
      run_in_background: true,
    },
    cwd: REPO,
  });
  tx.use({
    ts: at(1),
    id: 'g2',
    input: {
      command:
        'until [ "$(date -u +%H%M)" -ge 1550 ]; do sleep 60; done; echo wake',
      description: 'Wake at 09:50 CT for the check',
      run_in_background: true,
    },
    cwd: REPO,
  });
  tx.use({
    ts: at(2),
    id: 's1',
    input: { command: 'git stash push -m wip' },
    cwd: `${REPO}\\.worktrees\\wt`,
  });
  tx.use({
    ts: at(3),
    id: 's2',
    input: { command: 'git stash push -m wip' },
    cwd: REPO,
  });
  tx.use({
    ts: at(4),
    id: 's3',
    input: { command: 'cd "$WT" && git stash push -m wip' },
    cwd: REPO,
  });
  tx.endTurn(at(5), { text: 'Wake at 13:00 UTC, which is 08:00 CDT.' });
  const { runs } = await loadFixture(
    { 'gates.jsonl': tx },
    {
      fromMs: Date.parse('2026-11-04T00:00:00Z'),
      toMs: Date.parse('2026-11-05T00:00:00Z'),
    },
  );
  const utc = RULES.find((r) => r.id === 'utc-offset-mismatch');
  const stash = RULES.find((r) => r.id === 'git-stash');
  const tally = newTally({ repoDir: REPO });
  addRun(tally, runs[0], [
    scanRule(utc, '2026-10-29'),
    scanRule(stash, '2026-10-28'),
  ]);
  const count = (id, map = 'hits') =>
    [...tally.hours.values()].reduce((n, b) => n + (b[map].get(id) ?? 0), 0);
  assert.equal(
    count('utc-offset-mismatch'),
    1,
    'only the gate that is an hour off',
  );
  assert.equal(
    count('utc-offset-mismatch', 'possible'),
    1,
    'and the prose that names CDT on a CST day is only possible',
  );
  assert.equal(count('git-stash'), 1, 'only the stash in the shared checkout');
  assert.equal(
    count('git-stash', 'possible'),
    1,
    'and the stash in a directory held in a variable could not be placed',
  );
  assert.match(
    tally.examples.get('utc-offset-mismatch')[0].text,
    /^gate: 1450 UTC for 09:50 CT is UTC-5, but UTC-6 was in force/,
  );
  assert.match(
    tally.examples.get(possibleKey('utc-offset-mismatch'))[0].text,
    /^text: .*CDT/,
  );
  assert.match(
    tally.examples.get(possibleKey('git-stash'))[0].text,
    /cd "\$WT" && git stash/,
  );
});
