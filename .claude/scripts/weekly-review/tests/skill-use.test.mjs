import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runReview } from '../lib/review.mjs';
import { publish } from '../lib/output.mjs';
import { renderReport, reviewFiles } from '../lib/report.mjs';
import { serializeAll } from '../lib/writer.mjs';
import { signal } from '../signals/skill-use.mjs';
import { Transcript } from './helpers.mjs';

// The Skill use section: which project skills were loaded in the 4 weeks to the end of each window. Every
// transcript here is synthetic, and every skill folder is a stand-in under a temp checkout.

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-05T12:00:00Z');
const PROJECT = 'F--dev-strike-calculator';
const CURRENT = { start: NOW - 7 * DAY, end: NOW };
const PREVIOUS = { start: NOW - 14 * DAY, end: NOW - 7 * DAY };

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const temp = (name) => {
  const dir = mkdtempSync(join(tmpdir(), `weekly-review-skilluse-${name}-`));
  scratch.push(dir);
  return dir;
};
const put = (base, rel, text) => {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** A transcripts folder and a checkout whose .claude/skills holds one folder per name. */
function setup(skills = ['alpha', 'beta']) {
  const env = { root: temp('root'), checkout: temp('checkout') };
  for (const name of skills)
    put(
      env.checkout,
      `.claude/skills/${name}/SKILL.md`,
      `---\nname: ${name}\n---\nbody\n`,
    );
  return env;
}
const write = (env, rel, tx) =>
  put(env.root, join(PROJECT, rel), tx.toString());

/** An ISO time `days` before NOW, less `ms` more. */
const back = (days, ms = 0) => new Date(NOW - days * DAY - ms).toISOString();
const load = (tx, id, days, skill, ms = 0) =>
  tx.use({ ts: back(days, ms), id, name: 'Skill', input: { skill } });
const busy = (tx, id, days) =>
  tx.use({ ts: back(days), id, name: 'Bash', input: { command: 'echo hi' } });
const typed = (name, { message = false } = {}) =>
  `${message ? `<command-message>${name}</command-message>\n` : ''}<command-name>/${name}</command-name>\n<command-args></command-args>`;

const reviewOf = (env, extra = {}) =>
  runReview({
    root: env.root,
    projectName: PROJECT,
    now: NOW,
    repoDir: env.checkout,
    claudeDir: env.checkout,
    signals: [signal],
    ...extra,
  });
const resultOf = async (env) => (await reviewOf(env)).current['skill-use'];
const sectionOf = (review) =>
  /^## 1\. Skill use\n\n([\s\S]*?)(?=\n## (?:Backups|Reading notes))/m.exec(
    renderReport(review),
  )?.[1] ?? '';
const nameCount = (r) =>
  Object.fromEntries(r.loaded.map((l) => [l.name, l.loads]));

test('a Skill call counts as a load, in a main session and in a subagent run', async () => {
  const env = setup(['alpha', 'beta', 'gamma']);
  const main = new Transcript('s1');
  load(main, 'u1', 1, 'alpha');
  const sub = new Transcript('s1');
  load(sub, 'u2', 2, 'beta');
  write(env, 's1.jsonl', main);
  write(env, 's1/subagents/agent-a.jsonl', sub);
  const r = await resultOf(env);
  assert.deepEqual(nameCount(r), { alpha: 1, beta: 1 });
  assert.deepEqual(r.never, ['gamma']);
  assert.equal(r.count, 1);
  assert.equal(r.listed, 3);
  assert.equal(r.skipped, undefined);
});

test('a typed slash command counts, with or without the command-message block, and a tag quoted later in a message does not', async () => {
  const env = setup(['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']);
  const tx = new Transcript('s1');
  tx.user(back(1), typed('alpha'));
  tx.user(back(2), typed('beta', { message: true }));
  tx.user(
    back(3),
    `Please look at this, it came from a paste: ${typed('gamma')}`,
  ); // quoted at the start of a sentence: not a load
  tx.user(back(4), `${'x'.repeat(300)} ${typed('delta')}`); // quoted deep in a long message
  tx.user(
    back(5),
    `<command-message>a</command-message><command-message>b</command-message><command-name>/epsilon</command-name>`,
  ); // two message blocks is not the shape the harness writes
  tx.user(back(6), `  \n${typed('zeta')}`); // leading blank space is not a quote
  write(env, 's1.jsonl', tx);
  const r = await resultOf(env);
  assert.deepEqual(nameCount(r), { alpha: 1, beta: 1, zeta: 1 });
  assert.deepEqual(r.never, ['delta', 'epsilon', 'gamma']);
});

test('a Read of a SKILL.md is not a load, and a typed name has to match a listed skill exactly', async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  tx.use({
    ts: back(1),
    id: 'r1',
    name: 'Read',
    input: { file_path: '/x/.claude/skills/alpha/SKILL.md' },
  });
  tx.user(back(2), '<command-name>/alphabet</command-name>'); // a prefix of a listed name is another name
  tx.user(back(3), '<command-name>/ALPHA</command-name>'); // names are exact
  write(env, 's1.jsonl', tx);
  const r = await resultOf(env);
  assert.equal(r.loaded.length, 0);
  assert.equal(r.count, 2);
  assert.equal(r.otherLoads, 2, 'the two typed names are not listed skills');
});

test('a call 27 days back counts and one 29 days back does not', async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  load(tx, 'near', 27, 'alpha');
  load(tx, 'far', 29, 'beta');
  write(env, 's1.jsonl', tx);
  const r = await resultOf(env);
  assert.deepEqual(nameCount(r), { alpha: 1 });
  assert.deepEqual(r.never, ['beta']);
});

test('the 4 weeks are exact: 28 days back to the millisecond is in, one millisecond older is out, and the window end is out', async () => {
  const env = setup(['alpha', 'beta', 'gamma', 'delta']);
  const tx = new Transcript('s1');
  load(tx, 'edge', 28, 'alpha');
  load(tx, 'just-out', 28, 'beta', 1);
  load(tx, 'last-in', 0, 'gamma', 1);
  load(tx, 'at-end', 0, 'delta');
  write(env, 's1.jsonl', tx);
  const current = (await reviewOf(env)).current['skill-use'];
  assert.deepEqual(
    nameCount(current),
    { alpha: 1, gamma: 1 },
    'start <= ts < end',
  );
  assert.deepEqual(current.never, ['beta', 'delta']);
  // The previous window ends at the current window's start: a load at that instant belongs to the current window only.
  const env2 = setup(['alpha']);
  const tx2 = new Transcript('s1');
  tx2.use({
    ts: new Date(CURRENT.start).toISOString(),
    id: 'seam',
    name: 'Skill',
    input: { skill: 'alpha' },
  });
  write(env2, 's1.jsonl', tx2);
  const review = await reviewOf(env2);
  assert.deepEqual(nameCount(review.current['skill-use']), { alpha: 1 });
  assert.equal(
    review.current['skill-use'].loaded[0].thisWindow,
    1,
    'the review window starts at the seam',
  );
  assert.equal(
    review.previous['skill-use'].loaded.length,
    0,
    'the previous window ends at the seam, exclusive',
  );
});

test('a load 30 days before the current window ends shows in the previous window, not the current one, and the counts differ', async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  load(tx, 'old', 30, 'alpha');
  busy(tx, 'recent', 2);
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  assert.deepEqual(review.current['skill-use'].never, ['alpha', 'beta']);
  assert.equal(review.current['skill-use'].count, 2);
  assert.deepEqual(review.previous['skill-use'].never, ['beta']);
  assert.equal(review.previous['skill-use'].count, 1);
  assert.equal(
    review.previous['skill-use'].loaded[0].thisWindow,
    0,
    'it is in the 4 weeks, but not in the previous review window itself',
  );
});

test('the same call copied into a second transcript counts once', async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  tx.user(back(2), typed('beta'));
  write(env, 's1.jsonl', tx);
  write(env, 's1-resumed.jsonl', tx); // a resumed or forked session copies its history under the same ids
  const r = await resultOf(env);
  assert.deepEqual(nameCount(r), { alpha: 1, beta: 1 });
  assert.equal(r.wideRead.files, 2, 'both files were read');
});

test('a load of a skill that is not in .claude/skills adds to otherLoads, and its name reaches no output file', async () => {
  const env = setup(['alpha', 'beta']);
  const secretish = `sk-ant-api03-${'FAKESKILLNAME0123456789abcdefgh'}`;
  const typedSecretish = `ghp_${'FAKETYPEDNAME0123456789abcdefghijkl'}`;
  const tx = new Transcript('s1');
  load(tx, 'p1', 1, 'superpowers:brainstorming');
  load(tx, 'p2', 2, 'superpowers:brainstorming');
  load(tx, 'p3', 3, secretish);
  load(tx, 'p4', 4, 'alpha');
  tx.user(back(5), typed(typedSecretish));
  tx.user(back(6), typed('some-builtin-command'));
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  const r = review.current['skill-use'];
  assert.equal(r.otherLoads, 5);
  assert.deepEqual(nameCount(r), { alpha: 1 });
  const files = reviewFiles(review);
  const written = serializeAll(files);
  for (const where of [files, written]) {
    for (const [name, text] of Object.entries(where)) {
      const body = typeof text === 'string' ? text : JSON.stringify(text);
      for (const hidden of [
        'brainstorming',
        'superpowers',
        'FAKESKILLNAME',
        'sk-ant-api03',
        'FAKETYPEDNAME',
        typedSecretish.slice(0, 4),
        'some-builtin-command',
      ]) {
        assert.ok(!body.includes(hidden), `${name} must not carry "${hidden}"`);
      }
    }
  }
  assert.match(
    sectionOf(review),
    /5 loads of skills or slash commands outside `\.claude\/skills`/,
  );
});

test('a folder with no SKILL.md is not a skill', async () => {
  const env = setup(['alpha']);
  put(env.checkout, '.claude/skills/not-a-skill/README.md', 'a stray folder\n');
  put(env.checkout, '.claude/skills/notes.txt', 'a stray file\n');
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'not-a-skill');
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  const r = review.current['skill-use'];
  assert.equal(r.listed, 1);
  assert.deepEqual(r.never, ['alpha']);
  assert.equal(
    r.otherLoads,
    1,
    'a load of a name that is not listed is another load',
  );
  assert.ok(!reviewFiles(review)['report.md'].includes('not-a-skill'));
});

test('a missing skills folder and an empty one each fail the signal, never "0 of 0", and the run exits 3', async () => {
  const noSkillMd = temp('checkout-nomd');
  put(noSkillMd, '.claude/skills/stray/README.md', 'x\n');
  const empty = temp('checkout-empty');
  mkdirSync(join(empty, '.claude', 'skills'), { recursive: true });
  const missing = temp('checkout-missing');
  const cases = [
    ['missing', missing, /cannot read \.claude\/skills/],
    ['empty', empty, /no project skills found in \.claude\/skills/],
    ['no SKILL.md', noSkillMd, /no project skills found in \.claude\/skills/],
  ];
  for (const [label, checkout, message] of cases) {
    const env = { root: temp('root'), checkout };
    const tx = new Transcript('s1');
    busy(tx, 'u1', 1); // a session in the window, so the only problem is the skill list
    write(env, 's1.jsonl', tx);
    const review = await reviewOf(env);
    for (const w of ['current', 'previous']) {
      assert.equal(
        review[w]['skill-use'].failed,
        true,
        `${label}: ${w} failed`,
      );
      assert.match(review[w]['skill-use'].error, message, label);
    }
    const report = renderReport(review);
    assert.match(
      report,
      /## 1\. Skill use\n\n\*\*This signal failed, so there is no count for it\.\*\*/,
      label,
    );
    assert.doesNotMatch(
      report,
      /project skills were not loaded/,
      `${label}: no "0 of 0" lead`,
    );
    const out = publish(review, temp('out'));
    assert.equal(out.exitCode, 3, label);
    assert.ok(
      out.err.some((l) => l.includes('signal "skill-use" failed')),
      label,
    );
    assert.match(
      reviewFiles(review)['proposals.md'],
      /\*\*Skill use\*\*: skipped\./,
      label,
    );
  }
});

test('with no checkout at all the section says there is no skill list, and nothing fails', async () => {
  const env = setup();
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(env, 's1.jsonl', tx);
  const review = await runReview({
    root: env.root,
    projectName: PROJECT,
    now: NOW,
    signals: [signal],
  });
  const r = review.current['skill-use'];
  assert.equal(r.failed, undefined);
  assert.equal(r.count, 0);
  assert.match(r.skipped, /no checkout/);
  assert.deepEqual([r.listed, r.loaded, r.never, r.otherLoads], [0, [], [], 0]);
  assert.match(sectionOf(review), /^No skill list: .*no checkout/);
  assert.doesNotMatch(sectionOf(review), /project skills were not loaded/);
  assert.equal(publish(review, temp('out')).exitCode, 0);
  assert.equal(review.notes['skill-use'], 'no skill list');
});

test('the transcripts are read once for both windows', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  load(tx, 'old', 10, 'alpha');
  write(env, 's1.jsonl', tx);
  const memo = new Map();
  const ctx = {
    now: NOW,
    root: env.root,
    projectName: PROJECT,
    repoDir: env.checkout,
    claudeDir: env.checkout,
    memo,
    results: {},
  };
  const first = await signal.run([], CURRENT, ctx);
  // The transcript is gone before the second window is computed: only a memoised read can still see the load.
  rmSync(join(env.root, PROJECT, 's1.jsonl'));
  const second = await signal.run([], PREVIOUS, ctx);
  assert.equal(first.loaded[0].loads, 1);
  assert.equal(
    second.loaded[0].loads,
    1,
    'the second window reused the first read',
  );
  assert.equal(second.wideRead.files, 1);
  assert.equal(memo.size, 1);
});

test('a window whose 4 weeks start before what was read throws, so a count is never silently short', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  busy(tx, 'u1', 1);
  write(env, 's1.jsonl', tx);
  const ctx = {
    now: NOW,
    root: env.root,
    projectName: PROJECT,
    repoDir: env.checkout,
    claudeDir: env.checkout,
    memo: new Map(),
    results: {},
  };
  await signal.run([], CURRENT, ctx);
  await assert.rejects(
    () => signal.run([], { start: NOW - 21 * DAY, end: NOW - 14 * DAY }, ctx),
    /start before the transcripts it read/,
  );
});

test('it needs the transcripts folder, the project and a memo, and says so', async () => {
  await assert.rejects(
    () =>
      signal.run([], CURRENT, {
        now: NOW,
        claudeDir: '/x',
        results: {},
        memo: new Map(),
      }),
    /needs ctx\.root/,
  );
});

test('the result counts loads, this window, distinct sessions, the last load as a CT date, active days and the first of them', async () => {
  const env = setup(['alpha', 'beta', 'gamma', 'delta']);
  const s1 = new Transcript('s1');
  load(s1, 'a1', 1, 'alpha');
  load(s1, 'a2', 10, 'alpha');
  load(s1, 'b1', 20, 'beta');
  const s1sub = new Transcript('s1');
  load(s1sub, 'a3', 1, 'alpha', 60_000); // a subagent of the same session: still one session
  const s2 = new Transcript('s2');
  load(s2, 'a4', 3, 'alpha');
  busy(s2, 'x1', 25);
  write(env, 's1.jsonl', s1);
  write(env, 's1/subagents/agent-a.jsonl', s1sub);
  write(env, 's2.jsonl', s2);
  const review = await reviewOf(env);
  const c = review.current['skill-use'];
  assert.deepEqual(c.loaded, [
    { name: 'alpha', loads: 4, thisWindow: 3, sessions: 2, last: '2026-11-04' },
    { name: 'beta', loads: 1, thisWindow: 0, sessions: 1, last: '2026-10-16' },
  ]);
  assert.deepEqual(c.never, ['delta', 'gamma']);
  assert.equal(c.count, 2);
  assert.equal(c.asOf, '2026-11-05');
  assert.equal(
    c.activeDays,
    5,
    'CT days with any tool call: 11-04, 11-02, 10-26, 10-16 and 10-11',
  );
  assert.equal(
    c.historyFrom,
    '2026-10-11',
    'the first tool call inside the 4 weeks',
  );
  assert.deepEqual(c.wideRead, { files: 3, unreadable: 0, malformed: 0 });
  const p = review.previous['skill-use'];
  assert.deepEqual(p.loaded, [
    { name: 'alpha', loads: 1, thisWindow: 1, sessions: 1, last: '2026-10-26' },
    { name: 'beta', loads: 1, thisWindow: 0, sessions: 1, last: '2026-10-16' },
  ]);
  assert.equal(p.asOf, '2026-10-29');
  assert.equal(
    p.activeDays,
    3,
    'the previous 4 weeks ended 7 days earlier: 10-26, 10-16 and 10-11',
  );
  assert.equal(p.historyFrom, '2026-10-11');
});

test('the first date and the day count come from the same tool-call days: a message with no tool call before the first call does not move it', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  tx.user(back(40), 'an old message'); // older than the read: never seen
  tx.user(back(31), 'a message with no tool call, before everything'); // read (35 days), outside the current 4 weeks
  busy(tx, 'early', 30); // the first tool call of the previous 4 weeks
  tx.user(back(20), 'a message with no tool call, inside the current 4 weeks');
  busy(tx, 'late', 3); // the first tool call of the current 4 weeks
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  const [current, previous] = [
    review.current['skill-use'],
    review.previous['skill-use'],
  ];
  assert.deepEqual(
    [current.activeDays, current.historyFrom],
    [1, '2026-11-02'],
    'the 20-day message is not the first day, the 3-day tool call is',
  );
  assert.deepEqual(
    [previous.activeDays, previous.historyFrom],
    [1, '2026-10-06'],
    'the 31-day message is not the first day, the 30-day tool call is',
  );
  assert.match(
    sectionOf(review),
    /Sessions on 1 day, the first on 2026-11-02\./,
    'the printed day count and first date agree',
  );
});

test('a CT day cut by the edge of the 4 weeks counts when any tool call falls inside it, and a day wholly outside does not', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  // The current 4 weeks start 10-08 12:00 UTC and the previous ones end 10-29 12:00 UTC (both 07:00 CT).
  [
    '2026-10-07T20:00:00Z',
    '2026-10-08T11:00:00Z',
    '2026-10-08T15:00:00Z',
    '2026-10-29T11:00:00Z',
    '2026-10-29T15:00:00Z',
    '2026-10-30T15:00:00Z',
  ].forEach((ts, i) =>
    tx.use({ ts, id: `u${i}`, name: 'Bash', input: { command: 'echo hi' } }),
  );
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  assert.equal(
    review.current['skill-use'].activeDays,
    3,
    '10-08 (cut at its start), 10-29 and 10-30; 10-07 ended before the 4 weeks began',
  );
  assert.equal(
    review.previous['skill-use'].activeDays,
    3,
    '10-07, 10-08 and 10-29 (cut at its end); 10-30 began after the 4 weeks ended',
  );
  // The first tool-call day inside each window's 4 weeks, not the first of the whole read: 10-07 and the early 10-08 call come before the current 4 weeks.
  assert.equal(review.current['skill-use'].historyFrom, '2026-10-08');
  assert.equal(review.previous['skill-use'].historyFrom, '2026-10-07');
});

test('the 4 weeks to now touch 29 CT dates, and a tool call on every one of them is 29 days, not a count capped at 28', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  // 10-08 07:00 CT to 11-05 06:00 CT: both end dates are partly covered. One call a day, at 08:00 CT (11-05 at 05:00 CT, before the end).
  for (let i = 0; i < 29; i += 1) {
    const day = new Date(Date.UTC(2026, 9, 8 + i)).toISOString().slice(0, 10);
    tx.use({
      ts: i === 28 ? '2026-11-05T11:00:00Z' : `${day}T14:00:00Z`,
      id: `d${i}`,
      name: 'Bash',
      input: { command: 'echo hi' },
    });
  }
  write(env, 's1.jsonl', tx);
  const r = await resultOf(env);
  assert.equal(r.activeDays, 29);
  assert.equal(r.historyFrom, '2026-10-08');
  assert.match(
    sectionOf(await reviewOf(env)),
    /Sessions on 29 days, the first on 2026-10-08\./,
  );
});

test("the wide read's unreadable and malformed counts are in the result", async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  tx.raw('not json at all');
  tx.raw('{"broken');
  write(env, 's1.jsonl', tx);
  const r = await resultOf(env);
  assert.equal(r.wideRead.malformed, 2);
  assert.match(sectionOf(await reviewOf(env)), /2 malformed lines/);
});

test("the section leads with the count, the last window's count, the day count and the first day of the 4 weeks, then the caveat", async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  load(tx, 'old', 30, 'alpha');
  busy(tx, 'recent', 2);
  write(env, 's1.jsonl', tx);
  const section = sectionOf(await reviewOf(env));
  const [lead, , caveat] = section.split('\n');
  assert.equal(
    lead,
    '**2 of 2 project skills were not loaded in the 4 weeks to 2026-11-05** (last window 1). Sessions on 1 day, the first on 2026-11-03.',
    'the 30-day-old call is before the 4 weeks, so it is not the first day',
  );
  assert.match(
    caveat,
    /^This list is for you to read, and nothing is proposed from it\./,
  );
  assert.match(caveat, /`periscope` needs a pasted chart/);
  assert.match(caveat, /looks the same as a dead one/);
  assert.match(
    caveat,
    /^This list is for you to read, and nothing is proposed from it\. A skill that only fires on a rare prompt/,
  );
  assert.match(
    caveat,
    /a skill added inside the 4 weeks has had less time to be loaded/,
  );
});

test('the section names every skill never loaded and tabulates every skill that was, past any top-N', async () => {
  const names = Array.from(
    { length: 60 },
    (_, i) => `skill-${String(i).padStart(2, '0')}`,
  );
  const env = setup(names);
  const tx = new Transcript('s1');
  // 25 skills loaded, with 1 to 5 loads each, so the order has ties to break by name.
  names.slice(0, 25).forEach((name, i) => {
    for (let n = 0; n <= i % 5; n += 1)
      load(tx, `${name}-${n}`, 1 + (n % 3), name);
  });
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  const section = sectionOf(review);
  assert.match(
    section,
    /^\*\*35 of 60 project skills were not loaded in the 4 weeks to 2026-11-05\*\* \(last window 60\)\./,
    'none of the loads is old enough to be in the previous window',
  );
  const neverLine = section
    .split('\n')
    .find((l) => l.startsWith('Not loaded:'));
  assert.equal(
    neverLine,
    `Not loaded: ${names.slice(25).join(', ')}.`,
    'all 35, in name order',
  );
  const rows = section.split('\n').filter((l) => /^\| skill-/.test(l));
  assert.equal(rows.length, 25, 'every loaded skill has a row');
  assert.match(
    section,
    /\| Skill \| Loads \| This window \| Sessions \| Last loaded \|/,
  );
  const loads = rows.map((l) => Number(l.split('|')[2]));
  assert.deepEqual(
    loads,
    [...loads].sort((a, b) => b - a),
    'most loads first',
  );
  const fives = rows
    .filter((l) => l.split('|')[2].trim() === '5')
    .map((l) => l.split('|')[1].trim());
  assert.deepEqual(fives, [...fives].sort(), 'ties by name');
  assert.equal(
    rows.length + neverLine.split(', ').length,
    60,
    'together the two cover the list',
  );
});

test('a skill named like a secret keeps its name in the section and in signals.json, which holds the loaded skills as a list, not keyed by name', async () => {
  const names = [
    'secrets-management',
    'cc-skill-security-review',
    'api-designer',
    'zod',
  ];
  const env = setup(names);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'secrets-management');
  load(tx, 'u2', 2, 'cc-skill-security-review');
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  const written = serializeAll(reviewFiles(review));
  for (const name of names)
    assert.ok(written['report.md'].includes(name), `${name} is in report.md`);
  const json = JSON.parse(written['signals.json']).current['skill-use'];
  assert.deepEqual(json.loaded.map((l) => l.name).sort(), [
    'cc-skill-security-review',
    'secrets-management',
  ]);
  assert.deepEqual(json.never, ['api-designer', 'zod']);
  assert.ok(Array.isArray(json.loaded) && Array.isArray(json.never));
  assert.ok(
    !written['signals.json'].includes('<redacted>') &&
      !written['signals.json'].includes('<token>'),
    'nothing in the record was masked',
  );
  assert.ok(
    !written['report.md'].includes('<redacted>') &&
      !written['report.md'].includes('<token>'),
    'nothing in the section was masked',
  );
});

test('with every skill loaded the section says so, and with none loaded it says that', async () => {
  const all = setup(['alpha']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(all, 's1.jsonl', tx);
  const full = sectionOf(await reviewOf(all));
  assert.match(
    full,
    /^\*\*0 of 1 project skill was not loaded in the 4 weeks to 2026-11-05\*\* \(last window 1\)\. Sessions on 1 day, the first on 2026-11-04\./,
    'one skill and one day are singular; the one load is too recent for the previous window',
  );
  assert.match(full, /Every project skill was loaded at least once\./);
  assert.doesNotMatch(full, /Not loaded:/);

  const none = setup(['alpha']);
  const idle = new Transcript('s1');
  busy(idle, 'b1', 1);
  write(none, 's1.jsonl', idle);
  const empty = sectionOf(await reviewOf(none));
  assert.match(
    empty,
    /^\*\*1 of 1 project skill was not loaded in the 4 weeks to 2026-11-05\*\* \(last window 1\)\./,
  );
  assert.match(empty, /No project skill was loaded in these 4 weeks\./);
  assert.doesNotMatch(empty, /\| Skill \|/);
});

test('the lead says plainly when the 4 weeks hold no sessions, and pluralises the skills it counts', async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  busy(tx, 'old', 30); // read, but before the 4 weeks to now
  tx.user(back(2), 'a message with no tool call'); // not a session day
  write(env, 's1.jsonl', tx);
  const lead = sectionOf(await reviewOf(env)).split('\n')[0];
  assert.equal(
    lead,
    '**2 of 2 project skills were not loaded in the 4 weeks to 2026-11-05** (last window 2). No sessions in the 4 weeks.',
  );
  const one = setup(['alpha', 'beta', 'gamma']);
  const tx1 = new Transcript('s1');
  load(tx1, 'u1', 1, 'alpha');
  load(tx1, 'u2', 1, 'beta', 1000);
  write(one, 's1.jsonl', tx1);
  assert.match(
    sectionOf(await reviewOf(one)),
    /^\*\*1 of 3 project skills was not loaded in the 4 weeks to 2026-11-05\*\*/,
    'a count of one takes "was"',
  );
});

test('the closing line gives the loads left out, and what reading the transcripts skipped only when it is not zero', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  load(tx, 'u2', 1, 'plugin:thing', 1000);
  write(env, 's1.jsonl', tx);
  const clean = sectionOf(await reviewOf(env));
  const closing = clean.trimEnd().split('\n').at(-1);
  assert.equal(
    closing,
    'Left out: 1 load of skills or slash commands outside `.claude/skills` (plugin skills, built-in commands).',
  );
  assert.doesNotMatch(clean, /malformed|could not open/);
  tx.raw('{"broken');
  write(env, 's1.jsonl', tx);
  const dirty = sectionOf(await reviewOf(env));
  assert.equal(
    dirty.trimEnd().split('\n').at(-1),
    'Left out: 1 load of skills or slash commands outside `.claude/skills` (plugin skills, built-in commands). Reading the transcripts also skipped 1 malformed line.',
  );
  assert.doesNotMatch(
    dirty,
    /wide read/,
    "plain words: the section does not use the README's term",
  );
});

test('files the read could not open are in the closing line too, alone or with malformed lines', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  const closing = (wideRead) =>
    signal
      .render(
        { ...review.current['skill-use'], wideRead },
        review.previous['skill-use'],
      )
      .trimEnd()
      .split('\n')
      .at(-1);
  const left =
    'Left out: 0 loads of skills or slash commands outside `.claude/skills` (plugin skills, built-in commands).';
  assert.equal(closing({ files: 3, unreadable: 0, malformed: 0 }), left);
  assert.equal(
    closing({ files: 3, unreadable: 2, malformed: 0 }),
    `${left} Reading the transcripts also skipped 2 transcript files it could not open.`,
  );
  assert.equal(
    closing({ files: 3, unreadable: 1, malformed: 4 }),
    `${left} Reading the transcripts also skipped 1 transcript file it could not open and 4 malformed lines.`,
  );
});

test('proposals.md has no proposal from this signal, and carries its note', async () => {
  const env = setup(['alpha', 'beta', 'gamma']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  assert.equal(review.proposals.proposals.length, 0);
  assert.deepEqual(review.proposals.failed, []);
  const [note] = review.proposals.notes['skill-use'];
  assert.match(
    note,
    /^3 project skills are listed in the Skill use section of the report, 2 of them not loaded in the 4 weeks\. Nothing is proposed: /,
  );
  assert.match(
    note,
    /a skill that fires only on a rare prompt looks the same as a dead one/,
  );
  assert.match(
    reviewFiles(review)['proposals.md'],
    /- \*\*Skill use\*\*: nothing to propose\. 3 project skills are listed/,
  );
});

test('the console line shows the count and how many skills are listed', async () => {
  const env = setup(['alpha', 'beta']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(env, 's1.jsonl', tx);
  const review = await reviewOf(env);
  assert.equal(review.notes['skill-use'], 'of 2 listed');
  assert.match(
    publish(review, temp('out')).out[1],
    /skill-use 1 \(of 2 listed\)/,
  );
});

test('the skill list comes from claudeDir, not from a worktree repoDir that has no .claude/', async () => {
  const env = setup(['alpha', 'beta']);
  const worktree = temp('worktree');
  put(worktree, 'CLAUDE.md', 'a worktree with no .claude/\n');
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(env, 's1.jsonl', tx);
  const viaClaudeDir = (await reviewOf(env, { repoDir: worktree })).current[
    'skill-use'
  ];
  assert.equal(viaClaudeDir.listed, 2);
  assert.deepEqual(viaClaudeDir.never, ['beta']);
  // A caller that names only a checkout gets the list from it.
  const viaRepo = (await reviewOf(env, { claudeDir: null })).current[
    'skill-use'
  ];
  assert.equal(viaRepo.listed, 2);
  // And the worktree alone, with no .claude/, has no list: that is a failure, not "0 of 0".
  const alone = (await reviewOf(env, { repoDir: worktree, claudeDir: null }))
    .current['skill-use'];
  assert.equal(alone.failed, true);
});

test('the signal reads and writes nothing under the checkout: the skills folder is unchanged', async () => {
  const env = setup(['alpha']);
  const tx = new Transcript('s1');
  load(tx, 'u1', 1, 'alpha');
  write(env, 's1.jsonl', tx);
  const file = join(env.checkout, '.claude', 'skills', 'alpha', 'SKILL.md');
  const before = readFileSync(file, 'utf8');
  await reviewOf(env);
  assert.equal(readFileSync(file, 'utf8'), before);
});
