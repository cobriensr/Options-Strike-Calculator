import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bandsOf,
  judgeRule,
  ratioInterval,
  signal,
} from '../signals/rule-efficacy.mjs';
import { wideReadOf } from '../lib/transcripts.mjs';
import { RULES, THRESHOLDS } from '../signals/rule-matchers.mjs';
import { runReview } from '../lib/review.mjs';
import { renderReport, reviewFiles, summarise } from '../lib/report.mjs';
import { maskDeep, redact } from '../lib/redact.mjs';
import { serializeAll } from '../lib/writer.mjs';
import { publish } from '../lib/output.mjs';
import { Transcript } from './helpers.mjs';
import {
  HOUR,
  addRun,
  measure,
  newTally,
  scanRule,
} from '../lib/rule-tally.mjs';
import { addDays, ctWallToMs } from '../lib/time.mjs';

// Rule dated Wed 2026-10-28 (CT). Its 14-day "before" window is 10-14 to 10-27;
// "since" is 10-29 onwards. Everything below is invented.
const RULE_DAY = '2026-10-28';
const AS_OF = Date.parse('2026-11-06T18:00:00Z');

const rule = (extra = {}) => ({
  id: 't-rule',
  rule: 'do not say BAD',
  source: { kind: 'memory', file: 't.md' },
  watch: 'shell-command',
  match: (command) => command.includes('BAD'),
  per: 'tool-calls',
  target: 'a command containing BAD',
  proxy: { strength: 'strong', note: 'direct' },
  ...extra,
});
const date = (day = RULE_DAY, extra = {}) => ({
  day,
  source: 'frontmatter',
  fallback: false,
  note: null,
  ...extra,
});

const noon = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  return ctWallToMs(y, m, d, 12, 0);
};
const use = (ts, command, extra = {}) => ({
  kind: 'use',
  ts,
  line: 1,
  id: `u${ts}`,
  name: 'Bash',
  input: { command },
  raw: JSON.stringify({ command }),
  ...extra,
});
const makeRun = (sessionId, events, texts = [], kind = 'main') => ({
  id: `${sessionId}.jsonl`,
  kind,
  sessionId,
  events,
  texts,
  attachments: [],
});

/** `calls` tool calls on a day, `hits` of them matching, in one session. */
function activity(
  tally,
  r,
  day,
  { calls, hits = 0, session = `s-${day}`, kind = 'main' },
) {
  const t0 = noon(day);
  const events = [];
  for (let i = 0; i < calls; i += 1)
    events.push(use(t0 + i * 1000, i < hits ? 'echo BAD thing' : 'echo fine'));
  addRun(tally, makeRun(session, events, [], kind), [scanRule(r, RULE_DAY)]);
}

/** `calls` tool calls and `hits` matches spread over `days` consecutive days from `startDay`, in `sessions` sessions. */
function block(tally, r, startDay, days, { calls, hits = 0, sessions = days }) {
  for (let k = 0; k < sessions; k += 1) {
    activity(tally, r, addDays(startDay, k % days), {
      calls: Math.floor(calls / sessions) + (k < calls % sessions ? 1 : 0),
      hits: Math.floor(hits / sessions) + (k < hits % sessions ? 1 : 0),
      session: `b-${startDay}-${k}`,
    });
  }
}

/**
 * Straight into the tally, for counts too big to build from calls: `events` hits, `calls` calls (all of them
 * shell commands unless `shell` says otherwise) and `sessions` sessions, spread over `days` days.
 */
function synth(
  tally,
  id,
  startDay,
  days,
  { events = 0, calls = 0, shell = calls, agent = 0, sessions = days },
) {
  for (let d = 0; d < days; d += 1) {
    const day = addDays(startDay, d);
    const share = (n) => Math.floor(n / days) + (d < n % days ? 1 : 0);
    const ids = new Set();
    for (let k = d; k < sessions; k += days) ids.add(`${startDay}-${k}`);
    tally.hours.set(Math.floor(noon(day) / HOUR), {
      day,
      calls: share(calls),
      shell: share(shell),
      agent: share(agent),
      sessions: ids,
      hits: new Map([[id, share(events)]]),
      possible: new Map(),
    });
  }
}

const BEFORE = '2026-10-20'; // five days, all inside the 14 before 10-28
const SINCE = '2026-10-30'; // five days, all before AS_OF

function judged(r, build, d = date(), asOf = AS_OF) {
  const tally = newTally();
  build(tally, r);
  return judgeRule(r, d, tally, asOf);
}

test("the thresholds are the spec's where it has them: 5 events, a 14-day window", () => {
  assert.equal(THRESHOLDS.floorEvents, 5);
  assert.equal(THRESHOLDS.windowDays, 14);
});

test('fewer than 5 target events across both windows is "not enough data", never a verdict', () => {
  const four = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 500, hits: 2 });
    block(t, r, SINCE, 5, { calls: 500, hits: 2 });
  });
  assert.equal(four.status, 'not-enough-data');
  assert.equal(four.verdict, null);
  assert.match(four.reason, /4 target events/);
  assert.match(four.reason, /5/);
  assert.deepEqual(
    [four.before.events, four.since.events],
    [2, 2],
    'the counts are still shown',
  );

  const five = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 500, hits: 3 });
    block(t, r, SINCE, 5, { calls: 500, hits: 2 });
  });
  assert.equal(five.status, 'judged', 'five is enough');
  assert.ok(
    ['keep', 'reword', 'replace', 'inconclusive'].includes(five.verdict),
  );
});

test('each window needs 5 days with activity, so a rule a day or two old is not judged on a burst', () => {
  const sinceFour = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1000, hits: 10 });
    block(t, r, SINCE, 4, { calls: 1000, hits: 10 });
  });
  assert.equal(sinceFour.status, 'not-enough-data');
  assert.equal(sinceFour.verdict, null);
  assert.match(sinceFour.reason, /only 4 days with activity since the rule/);
  const beforeFour = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 4, { calls: 1000, hits: 10 });
    block(t, r, SINCE, 5, { calls: 1000, hits: 10 });
  });
  assert.match(
    beforeFour.reason,
    /only 4 days with activity in the 14 days before/,
  );
  const five = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1000, hits: 10 });
    block(t, r, SINCE, 5, { calls: 1000, hits: 10 });
  });
  assert.equal(five.status, 'judged');
  assert.deepEqual([five.before.days, five.since.days], [5, 5]);
});

test('a rule with no date is not judged and says why', () => {
  const row = judged(
    rule(),
    (t, r) => activity(t, r, '2026-11-02', { calls: 500, hits: 20 }),
    {
      day: null,
      source: 'none',
      fallback: false,
      note: 'memory file not found: t.md',
    },
  );
  assert.equal(row.status, 'no-date');
  assert.equal(row.verdict, null);
  assert.match(row.reason, /memory file not found: t\.md/);
  assert.equal(row.before, null);
});

test('the verdict line: the whole 95% interval has to sit in one band', () => {
  // Before: 2000 events in 200,000 calls = 1.0 per 100. Since: the same activity, a different number of events.
  const at = (sinceEvents) =>
    judged(rule(), (t, r) => {
      synth(t, r.id, BEFORE, 5, { events: 2000, calls: 200_000 });
      synth(t, r.id, SINCE, 5, { events: sinceEvents, calls: 200_000 });
    });
  for (const [events, verdict] of [
    [0, 'keep'],
    [800, 'keep'],
    [1400, 'reword'],
    [3000, 'replace'],
  ]) {
    const row = at(events);
    assert.equal(
      row.verdict,
      verdict,
      `${events} events since (x${events / 2000})`,
    );
    assert.equal(row.bands.length, 1);
  }
  // Right on a line the interval spans the two bands either side of it: no verdict.
  const half = at(1000);
  assert.equal(half.verdict, 'inconclusive');
  assert.deepEqual(half.bands, ['keep', 'reword'], 'x0.5 is keep or reword');
  const same = at(2000);
  assert.equal(same.verdict, 'inconclusive');
  assert.deepEqual(
    same.bands,
    ['reword', 'replace'],
    'x1.0 is reword or replace',
  );
  assert.equal(same.status, 'judged');
  // A few events cannot settle it, whatever the point estimate.
  const few = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1000, hits: 10 });
    block(t, r, SINCE, 5, { calls: 1000, hits: 10 });
  });
  assert.equal(few.verdict, 'inconclusive');
  assert.deepEqual(few.bands, ['keep', 'reword', 'replace']);
});

test('the ratio and its 95% interval: ln(x) +/- 1.96 * sqrt(1/since + 1/before)', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  const w = 1.96 * Math.sqrt(1 / 100 + 1 / 400);
  const equal = ratioInterval(100, 400, 1000, 1000);
  close(equal.ratio, 0.25);
  close(equal.low, 0.25 * Math.exp(-w));
  close(equal.high, 0.25 * Math.exp(w));
  const busier = ratioInterval(100, 400, 2000, 1000); // twice the activity since: half the rate
  close(busier.ratio, 0.125);
  close(busier.low, 0.125 * Math.exp(-w));
  const none = ratioInterval(0, 400, 1000, 1000); // no event since: low end 0, high end the exact one-sided bound
  assert.deepEqual([none.ratio, none.low], [0, 0]);
  close(none.high, 0.025 ** (-1 / 400) - 1);
  close(ratioInterval(0, 10, 2000, 1000).high, (0.025 ** (-1 / 10) - 1) / 2); // twice the activity since: half the rate bound
  close(ratioInterval(0, 10, 1000, 3000).high, (0.025 ** (-1 / 10) - 1) * 3); // a third of the activity since: three times
});

test('with no event since, the exact bound lets a rule that fully worked read keep from 10 events before, not 17', () => {
  const at = (before) =>
    judged(rule(), (t, r) => {
      synth(t, r.id, BEFORE, 5, { events: before, calls: 100_000 });
      synth(t, r.id, SINCE, 5, { events: 0, calls: 100_000 });
    });
  const ten = at(10);
  assert.equal(ten.verdict, 'keep', 'the upper bound is 0.446');
  assert.equal(ten.ratioHigh, 0.45);
  assert.deepEqual([ten.ratio, ten.ratioLow], [0, 0]);
  const nine = at(9); // the bound is 0.507: just over the line, so keep or reword
  assert.equal(nine.verdict, 'inconclusive');
  assert.deepEqual(nine.bands, ['keep', 'reword']);
  assert.equal(nine.ratioHigh, 0.51);
  assert.equal(at(17).verdict, 'keep');
  assert.equal(at(5).status, 'judged', 'five is still the floor');
  assert.equal(at(4).status, 'not-enough-data');
  // The exposure of the two windows scales the bound the same way: twice the activity since halves it.
  const busier = judged(rule(), (t, r) => {
    synth(t, r.id, BEFORE, 5, { events: 7, calls: 100_000 });
    synth(t, r.id, SINCE, 5, { events: 0, calls: 200_000 });
  });
  assert.equal(
    busier.verdict,
    'keep',
    '7 events before would be keep or reword at equal exposure, but is keep with twice the activity since',
  );
  assert.equal(at(7).verdict, 'inconclusive');
});

test('the bands an interval touches, with the lines belonging to the outer bands', () => {
  assert.deepEqual(bandsOf(0, 0.1), ['keep']);
  assert.deepEqual(bandsOf(0.4, 0.5), ['keep'], '0.5 is still keep');
  assert.deepEqual(
    bandsOf(0.5, 0.7),
    ['keep', 'reword'],
    'a low end at 0.5 touches keep',
  );
  assert.deepEqual(bandsOf(0.51, 0.99), ['reword']);
  assert.deepEqual(bandsOf(0.6, 1), ['reword', 'replace'], '1.0 is replace');
  assert.deepEqual(bandsOf(1, 2), ['replace']);
  assert.deepEqual(bandsOf(0.2, 3), ['keep', 'reword', 'replace']);
});

test('the row carries the ratio and an interval that lies inside the band the verdict names', () => {
  const row = judged(rule(), (t, r) => {
    synth(t, r.id, BEFORE, 5, { events: 2000, calls: 200_000 });
    synth(t, r.id, SINCE, 5, { events: 1400, calls: 200_000 });
  });
  assert.deepEqual(
    [row.ratio, row.ratioLow < row.ratio, row.ratioHigh > row.ratio],
    [0.7, true, true],
  );
  assert.ok(
    row.ratioLow > 0.5 && row.ratioHigh < 1,
    'the printed interval is the one the band came from',
  );
});

test('with no event before the rule there is no baseline, and no verdict', () => {
  const row = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1000, hits: 0 });
    block(t, r, SINCE, 5, { calls: 1000, hits: 5 });
  });
  assert.equal(row.status, 'no-baseline');
  assert.equal(row.verdict, null);
  assert.match(
    row.reason,
    /no baseline: 0 target events in the 14 days before the rule, 5 since/,
  );
  assert.equal(row.ratio, null);
  assert.equal(row.recurred, 5, 'the events since are still reported');
  const known = judged(rule({ known: true }), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1000, hits: 0 });
    block(t, r, SINCE, 5, { calls: 1000, hits: 6 });
  });
  assert.equal(known.status, 'no-baseline');
  assert.equal(known.known, true);
  assert.equal(known.recurred, 6, 'a known case still flags');
  assert.equal(known.examples.length, 5, 'with its latest events');
  // The floor of 5 events still comes first, and so do the activity floors.
  assert.equal(
    judged(rule(), (t, r) => {
      block(t, r, BEFORE, 5, { calls: 1000, hits: 0 });
      block(t, r, SINCE, 5, { calls: 1000, hits: 4 });
    }).status,
    'not-enough-data',
  );
});

test('rates are per 100 calls, so equal counts over different activity differ', () => {
  // The same 1000 events before and since, but five times the activity since: the rate fell to a fifth.
  const busier = judged(rule(), (t, r) => {
    synth(t, r.id, BEFORE, 5, { events: 1000, calls: 100_000 });
    synth(t, r.id, SINCE, 5, { events: 1000, calls: 500_000 });
  });
  assert.equal(busier.verdict, 'keep');
  assert.equal(busier.rateBefore, 1);
  assert.equal(busier.rateSince, 0.2);
  assert.equal(busier.ratio, 0.2, 'the ratio is of rates, not of counts');
  // Half the events since, but a quarter of the activity: the rate doubled.
  const quieter = judged(rule(), (t, r) => {
    synth(t, r.id, BEFORE, 5, { events: 1000, calls: 100_000 });
    synth(t, r.id, SINCE, 5, { events: 500, calls: 25_000 });
  });
  assert.equal(quieter.verdict, 'replace');
  assert.equal(quieter.rateSince, 2);
  assert.equal(quieter.ratio, 2);
});

test('rates can be per session instead', () => {
  const r = rule({ per: 'sessions' });
  const row = judged(r, (t) => {
    // before: 1000 events across 500 sessions (2 per session); since: 1000 events across 2000 sessions (0.5 per session)
    synth(t, r.id, BEFORE, 5, { events: 1000, sessions: 500 });
    synth(t, r.id, SINCE, 5, { events: 1000, sessions: 2000 });
  });
  assert.equal(row.status, 'judged');
  assert.deepEqual([row.before.sessions, row.since.sessions], [500, 2000]);
  assert.deepEqual(
    [row.rateBefore, row.rateSince, row.ratio, row.verdict],
    [2, 0.5, 0.25, 'keep'],
  );
});

test('a shell rule is measured per shell command and an Agent rule per Agent call, not per call of any kind', () => {
  const day = (
    tally,
    r,
    d,
    { shell = 0, other = 0, agent = 0, hits = 0, kind },
  ) => {
    const t0 = noon(d);
    const events = [];
    for (let i = 0; i < shell; i += 1)
      events.push(
        use(t0 + i, kind === 'shell' && i < hits ? 'echo BAD' : 'echo fine'),
      );
    for (let i = 0; i < other; i += 1)
      events.push({
        kind: 'use',
        ts: t0 + 1000 + i,
        line: 1,
        id: `r${d}-${i}`,
        name: 'Read',
        input: {},
        raw: '{}',
      });
    for (let i = 0; i < agent; i += 1)
      events.push({
        kind: 'use',
        ts: t0 + 2000 + i,
        line: 1,
        id: `a${d}-${i}`,
        name: 'Agent',
        input: i < hits ? {} : { model: 'sonnet' },
        raw: '{}',
      });
    addRun(tally, makeRun(`s-${d}`, events), [scanRule(r, RULE_DAY)]);
  };
  const build = (kind) => (t, r) => {
    for (let i = 0; i < 5; i += 1) {
      if (kind === 'shell') {
        day(t, r, addDays(BEFORE, i), { shell: 40, other: 160, hits: 2, kind });
        day(t, r, addDays(SINCE, i), { shell: 40, other: 0, hits: 1, kind });
      } else {
        day(t, r, addDays(BEFORE, i), { shell: 80, agent: 20, hits: 4, kind });
        day(t, r, addDays(SINCE, i), { shell: 280, agent: 20, hits: 1, kind });
      }
    }
  };
  const asShell = (per) => rule({ per });
  // Shell: before 10 of 200 shell commands (of 1000 calls); since 5 of 200 (of 200 calls).
  const perShell = judged(asShell('shell-commands'), build('shell'));
  assert.deepEqual(
    [perShell.unit, perShell.rateBefore, perShell.rateSince, perShell.ratio],
    ['shell commands', 5, 2.5, 0.5],
  );
  const perCall = judged(asShell('tool-calls'), build('shell'));
  assert.deepEqual(
    [perCall.unit, perCall.rateBefore, perCall.rateSince, perCall.ratio],
    ['tool calls', 1, 2.5, 2.5],
    'the old denominator gave the opposite direction',
  );
  // Agent: before 20 of 100 Agent calls (of 500 calls); since 5 of 100 Agent calls (of 1500 calls).
  const asAgent = (per) =>
    rule({
      id: 'agents',
      watch: 'agent-call',
      match: (text, at) => !at.ev.input.model,
      per,
    });
  const perAgent = judged(asAgent('agent-calls'), build('agent'));
  assert.deepEqual(
    [perAgent.unit, perAgent.rateBefore, perAgent.rateSince, perAgent.ratio],
    ['Agent calls', 20, 5, 0.25],
  );
  const perAny = judged(asAgent('tool-calls'), build('agent'));
  assert.deepEqual(
    [perAny.rateBefore, perAny.rateSince, perAny.ratio],
    [4, 0.33, 0.08],
  );
});

test('each window needs enough activity to compare, or it is "not enough data"', () => {
  const thin = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1000, hits: 10 });
    block(t, r, SINCE, 5, { calls: 50, hits: 5 }); // 5 events, but only 50 tool calls
  });
  assert.equal(thin.status, 'not-enough-data');
  assert.match(thin.reason, /since/);
  assert.match(thin.reason, /50 tool calls/);
  assert.match(
    thin.reason,
    new RegExp(String(THRESHOLDS.minExposure['tool-calls'])),
  );

  const thinBefore = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 99, hits: 5 });
    block(t, r, SINCE, 5, { calls: 1000, hits: 5 });
  });
  assert.equal(thinBefore.status, 'not-enough-data');
  assert.match(thinBefore.reason, /only 99 tool calls in the 14 days before/);
  const enough = judged(rule(), (t, r) => {
    block(t, r, BEFORE, 5, { calls: 100, hits: 5 });
    block(t, r, SINCE, 5, { calls: 100, hits: 5 });
  });
  assert.equal(enough.status, 'judged', 'exactly the minimum is enough');

  // One session that runs across five days: enough days, too few sessions.
  const sessions = rule({ per: 'sessions' });
  const fewSessions = judged(sessions, (t) => {
    for (let i = 0; i < 5; i += 1) {
      activity(t, sessions, addDays(BEFORE, i), {
        calls: 10,
        hits: 1,
        session: 'a',
      });
      activity(t, sessions, addDays(SINCE, i), {
        calls: 10,
        hits: 1,
        session: 'b',
      });
    }
  });
  assert.equal(fewSessions.status, 'not-enough-data');
  assert.match(fewSessions.reason, /only 1 sessions in the 14 days before/);
});

test("the rule's own day is in neither window, and the windows have their edges", () => {
  const row = judged(rule(), (t, r) => {
    activity(t, r, '2026-10-28', { calls: 300, hits: 100 }); // the rule's day
    activity(t, r, '2026-10-13', { calls: 300, hits: 100 }); // 15 days before: outside
    activity(t, r, '2026-10-14', { calls: 300, hits: 1 }); // 14 days before: inside
    activity(t, r, '2026-10-27', { calls: 300, hits: 1 }); // the day before: inside
    activity(t, r, '2026-10-29', { calls: 300, hits: 1 }); // the day after: inside
  });
  assert.deepEqual([row.before.events, row.before.calls], [2, 600]);
  assert.deepEqual([row.since.events, row.since.calls], [1, 300]);
  assert.equal(row.before.from, '2026-10-14');
  assert.equal(row.before.to, '2026-10-27');
  assert.equal(row.since.from, '2026-10-29');
});

test('only activity before the as-of instant counts toward "since"', () => {
  const asOf = ctWallToMs(2026, 11, 3, 0, 0); // since = 10-29 to 11-02, five days
  const build = (t, r) => {
    block(t, r, BEFORE, 5, { calls: 1500, hits: 15 });
    block(t, r, '2026-10-29', 5, { calls: 1500, hits: 15 });
    activity(t, r, '2026-11-04', { calls: 300, hits: 40 }); // after the as-of instant
  };
  const row = judged(rule(), build, date(), asOf);
  assert.deepEqual([row.since.events, row.since.calls], [15, 1500]);
  assert.equal(
    row.since.to,
    '2026-11-02',
    'the later burst is not seen as of then',
  );
  const later = judged(rule(), build, date(), AS_OF);
  assert.equal(later.since.events, 55);
});

test('a known case is flagged when it recurs, even below the floor', () => {
  const r = rule({ known: true });
  const row = judged(r, (t) =>
    activity(t, r, '2026-11-02', { calls: 500, hits: 2 }),
  );
  assert.equal(row.status, 'not-enough-data');
  assert.equal(row.known, true);
  assert.equal(row.recurred, 2);
  assert.equal(row.examples.length, 2, 'with the evidence');
});

test("examples are the latest hits after the rule's day, newest first, and exclude later ones", () => {
  const r = rule();
  const tally = newTally();
  activity(tally, r, '2026-10-20', { calls: 10, hits: 10 }); // before the rule: not an example
  activity(tally, r, '2026-10-30', { calls: 3, hits: 3, session: 'x' });
  activity(tally, r, '2026-11-02', { calls: 3, hits: 3, session: 'y' });
  const row = judgeRule(r, date(), tally, ctWallToMs(2026, 11, 2, 0, 0));
  assert.ok(row.examples.length > 0);
  assert.ok(
    row.examples.every(
      (e) => e.ts >= noon('2026-10-29') && e.ts < ctWallToMs(2026, 11, 2, 0, 0),
    ),
    'after the rule and before the as-of instant',
  );
  assert.deepEqual(
    row.examples.map((e) => e.ts),
    [...row.examples.map((e) => e.ts)].sort((a, b) => b - a),
  );
  assert.match(
    row.examples[0].ref,
    /^s-2026-10-30\.jsonl:1$|^x\.jsonl|\.jsonl:1$/,
  );
});

test('a fallback date is carried to the row so the report can say so', () => {
  const row = judged(
    rule(),
    (t, r) => activity(t, r, '2026-11-02', { calls: 500, hits: 1 }),
    date(RULE_DAY, {
      source: 'mtime',
      fallback: true,
      note: 'fallback: file mtime',
    }),
  );
  assert.equal(row.dateFallback, true);
  assert.equal(row.dateSource, 'mtime');
  assert.match(row.dateNote, /fallback/);
});

test('a matcher that throws on one input costs that rule that event, not the others', () => {
  const touchy = rule({
    id: 'touchy',
    match: (c) => {
      if (c.includes('boom')) throw new Error('bad input');
      return c.includes('BAD');
    },
  });
  const fine = rule({ id: 'fine' });
  const tally = newTally();
  const scan = [scanRule(touchy, RULE_DAY), scanRule(fine, RULE_DAY)];
  addRun(
    tally,
    makeRun('s', [
      use(noon('2026-11-02'), 'echo boom'),
      use(noon('2026-11-02') + 1, 'echo BAD'),
    ]),
    scan,
  );
  const t = judgeRule(touchy, date(), tally, AS_OF);
  const f = judgeRule(fine, date(), tally, AS_OF);
  assert.equal(t.matcherErrors, 1);
  assert.equal(t.since.events, 1, 'the input that did not throw still counted');
  assert.equal(f.matcherErrors, 0);
  assert.equal(f.since.events, 1);
});

test("recurredInWindow counts the hits in the review window after the rule's day; recurred counts every hit since the rule", () => {
  const r = rule();
  const tally = newTally();
  const at = (day, hour, minute) => {
    const [y, m, d] = day.split('-').map(Number);
    return ctWallToMs(y, m, d, hour, minute);
  };
  const hit = (day, hour, minute) =>
    addRun(
      tally,
      makeRun(`s-${day}-${hour}`, [use(at(day, hour, minute), 'echo BAD')]),
      [scanRule(r, RULE_DAY)],
    );
  hit('2026-10-28', 12, 0); // the rule's own day: in neither count
  hit('2026-10-30', 12, 0); // since the rule, before the window
  hit('2026-10-30', 13, 0);
  hit('2026-11-02', 11, 30); // the hour ends at 12:00, before the window starts at 12:30
  hit('2026-11-02', 12, 10); // the hour that holds the window start: counted
  hit('2026-11-05', 12, 0);
  hit('2026-11-06', 13, 0); // after the as-of instant of 11-06 12:00 CT: in neither
  const asOf = at('2026-11-06', 12, 0);
  const row = judgeRule(r, date(), tally, asOf, at('2026-11-02', 12, 30));
  assert.equal(
    row.recurred,
    5,
    'every hit from the day after the rule to the as-of instant',
  );
  assert.equal(
    row.recurredInWindow,
    2,
    'only the hours that overlap the window',
  );
  // The window start is optional: with none, the whole span since the rule is the window.
  assert.equal(judgeRule(r, date(), tally, asOf).recurredInWindow, 5);
  // A window with no hit in it counts zero, whatever came before.
  assert.equal(
    judgeRule(r, date(), tally, asOf, at('2026-11-05', 13, 0)).recurredInWindow,
    0,
  );
  assert.equal(
    judgeRule(r, date(), tally, asOf, at('2026-11-05', 13, 0)).recurred,
    5,
  );
  // A rule with no date has none.
  assert.equal(
    judgeRule(
      r,
      { day: null, source: null, fallback: false, note: 'x' },
      tally,
      asOf,
    ).recurredInWindow,
    0,
  );
});

test('the older windows report the files and lines the wide read could not use', async () => {
  const root = fixture();
  try {
    writeFileSync(
      join(root, PROJECT, 'broken.jsonl'),
      '{ not json\nalso not json\n',
    );
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    const result = review.current['rule-efficacy'];
    assert.ok(
      result.wideRead.files >= 11 && result.wideRead.malformed >= 2,
      JSON.stringify(result.wideRead),
    );
    assert.equal(result.wideRead.unreadable, 0);
    const report = renderReport(review);
    assert.match(
      report,
      /The wide read opened \d+ transcript file\(s\) for the older windows: \*\*0 unreadable\*\* \(vanished or locked while reading\) and \*\*\d+ malformed line\(s\)\*\*, all skipped\./,
    );
    assert.match(
      report,
      /\*\*[2-9] malformed line\(s\)\*\*/,
      'the two bad lines are in the count',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("wideReadOf carries the reader's counts, or zeros when nothing was read, and the section prints all three", () => {
  assert.deepEqual(
    wideReadOf({ files: 12, unreadable: 3, malformed: 7, lines: 999 }),
    { files: 12, unreadable: 3, malformed: 7 },
  );
  assert.deepEqual(wideReadOf(null), { files: 0, unreadable: 0, malformed: 0 });
  const rows = RULES.slice(0, 1).map((rule) =>
    judgeRule(
      rule,
      { day: null, source: null, fallback: false, note: 'x' },
      newTally(),
      AS_OF,
    ),
  );
  const result = {
    rules: rows,
    confident: 0,
    inconclusive: 0,
    keep: 0,
    noBaseline: 0,
    notEnoughData: 0,
    noDate: 1,
    asOf: '2026-11-06',
    scannedFrom: '2026-10-14',
    historyFrom: '2026-10-20',
    wideRead: { files: 12, unreadable: 3, malformed: 7 },
    count: 0,
  };
  const text = signal.render(result, result, {});
  assert.match(
    text,
    /The wide read opened 12 transcript file\(s\) for the older windows: \*\*3 unreadable\*\* \(vanished or locked while reading\) and \*\*7 malformed line\(s\)\*\*, all skipped\./,
  );
});

test('the review window reaches the rule rows: hits before it are counted since the rule, not in the window', async () => {
  const root = fixture();
  try {
    // Three Agent calls with no model on the morning of 10-29, after the rule (10-28) and before this window (it starts 10-29 13:00 CDT).
    const early = new Transcript('early');
    const t0 = Date.parse('2026-10-29T14:00:00Z');
    for (let i = 0; i < 3; i += 1)
      early.use({
        ts: new Date(t0 + i * 1000).toISOString(),
        id: `e${i}`,
        name: 'Agent',
        input: { subagent_type: 'implementer', prompt: 'do it' },
      });
    writeFileSync(join(root, PROJECT, 'early.jsonl'), early.toString());
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    const current = review.current['rule-efficacy'].rules.find(
      (r) => r.id === 'agent-call-without-model',
    );
    assert.equal(
      current.recurred,
      18,
      'every hit since the rule: the 3 early ones and the 15 in the window',
    );
    assert.equal(
      current.recurredInWindow,
      15,
      'only the hits in the review window',
    );
    const previous = review.previous['rule-efficacy'].rules.find(
      (r) => r.id === 'agent-call-without-model',
    );
    assert.equal(
      previous.recurredInWindow,
      3,
      'the previous window is judged with its own start: it holds the 3 early hits',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a single matcher error is enough to fail the section, and the message counts it', async () => {
  const root = fixture();
  const once = {
    id: 'throws-once',
    rule: 'a rule whose matcher breaks on one input',
    source: { kind: 'memory', file: 't_once.md' },
    watch: 'shell-command',
    match: (command) => {
      if (command === 'echo boom-once')
        throw new Error('cannot read this input');
      return false;
    },
    per: 'shell-commands',
    target: 'any shell command',
    proxy: { strength: 'weak', note: 'test only' },
  };
  RULES.push(once);
  try {
    writeFileSync(
      join(root, PROJECT, 'memory', 't_once.md'),
      '---\nname: t\nmetadata:\n  modified: 2026-10-28T20:00:00.000Z\n---\n\nbody\n',
    );
    const tx = new Transcript('once');
    tx.use({
      ts: '2026-11-02T17:00:00Z',
      id: 'b1',
      name: 'Bash',
      input: { command: 'echo boom-once' },
    });
    writeFileSync(join(root, PROJECT, 'once.jsonl'), tx.toString());
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    assert.match(
      review.current['rule-efficacy'].error,
      /the counts for throws-once \(1 times\) are too low to judge/,
    );
    // Two rules that broke are both named.
    RULES.push({ ...once, id: 'throws-too' });
    const both = await runReview({ root, projectName: PROJECT, now: NOW });
    assert.match(
      both.current['rule-efficacy'].error,
      /throws-once \(1 times\), throws-too \(1 times\)/,
    );
  } finally {
    RULES.length = RULES.findIndex((r) => r.id === 'throws-once');
    rmSync(root, { recursive: true, force: true });
  }
});

test('a matcher that throws makes the whole section fail, so a rule it stopped counting cannot read as one that worked', async () => {
  const root = fixture();
  const thrower = {
    id: 'always-throws',
    rule: 'a rule whose matcher breaks',
    source: { kind: 'memory', file: 't_throw.md' },
    watch: 'shell-command',
    match: () => {
      throw new Error('cannot read this input');
    },
    per: 'shell-commands',
    target: 'any shell command',
    proxy: { strength: 'weak', note: 'test only' },
  };
  RULES.push(thrower);
  try {
    writeFileSync(
      join(root, PROJECT, 'memory', 't_throw.md'),
      '---\nname: t\nmetadata:\n  modified: 2026-10-28T20:00:00.000Z\n---\n\nbody\n',
    );
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    for (const window of ['current', 'previous']) {
      const result = review[window]['rule-efficacy'];
      assert.equal(result.failed, true, `${window}: the signal failed`);
      assert.match(
        result.error,
        /^run failed: a matcher threw on some input, so the counts for always-throws \(\d+ times\) are too low to judge; fix the matcher/,
      );
    }
    assert.ok(
      review.proposals.skipped.some((s) => s.signal === 'rule-efficacy'),
      'no proposal is built from it',
    );
    const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
    try {
      const { exitCode, err } = publish(review, out);
      assert.equal(exitCode, 3, 'exit 3: not a quiet week');
      assert.ok(err.some((l) => /signal "rule-efficacy" failed/.test(l)));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    // The other rules and signals are still judged: one bad input does not stop the scan.
    assert.ok(
      review.current.stalls.count >= 0 && review.current.stalls.failed !== true,
    );
  } finally {
    RULES.pop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the signal fails loudly without the folders it needs to read, instead of reporting zeros', async () => {
  await assert.rejects(
    () =>
      signal.run(
        [],
        { start: 0, end: 1 },
        { now: 1, results: {}, memo: new Map() },
      ),
    /needs ctx\.root/,
  );
});

// ---- the whole signal, through runReview, over a synthetic projects folder ----

const PROJECT = 'F--dev-strike-calculator';
const NOW = Date.parse('2026-11-05T18:00:00Z');

/**
 * A projects folder with a memory file dating the model rule at 10-28, five busy days before it (10-20 to 10-24)
 * and five since (10-30, 11-01 to 11-04). Each day is 60 shell commands plus that day's Agent calls; the counts
 * are totals over the five days. The default is a clear keep: 75% of Agent calls had no model before, 7.5% since.
 */
function fixture({
  before = { noModel: 150, withModel: 50 },
  since = { noModel: 15, withModel: 185 },
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const dir = join(root, PROJECT);
  mkdirSync(join(dir, 'memory'), { recursive: true });
  // The model rule is dated by its frontmatter: 2026-10-28 20:00Z is 15:00 CDT on 10-28.
  writeFileSync(
    join(dir, 'memory', 'feedback_subagent_model.md'),
    '---\nname: subagent-model\nmetadata:\n  type: feedback\n  modified: 2026-10-28T20:00:00.000Z\n---\n\nPass model.\n',
  );
  writeFileSync(
    join(dir, 'memory', 'feedback_restate_open_questions.md'),
    '---\nname: restate\n---\n\nbody\n',
  );
  const day = (iso, noModel, withModel, session) => {
    const tx = new Transcript(session);
    const t0 = Date.parse(iso);
    const at = (i) => new Date(t0 + i * 1000).toISOString();
    for (let i = 0; i < 60; i += 1)
      tx.use({
        ts: at(i),
        id: `${session}-c${i}`,
        name: 'Bash',
        input: { command: 'echo fine' },
      });
    for (let i = 0; i < noModel; i += 1)
      tx.use({
        ts: at(60 + i),
        id: `${session}-n${i}`,
        name: 'Agent',
        input: { subagent_type: 'implementer', prompt: 'do it' },
      });
    for (let i = 0; i < withModel; i += 1)
      tx.use({
        ts: at(60 + noModel + i),
        id: `${session}-m${i}`,
        name: 'Agent',
        input: {
          subagent_type: 'implementer',
          prompt: 'do it',
          model: 'sonnet',
        },
      });
    return tx;
  };
  const share = (n, i) => Math.floor(n / 5) + (i < n % 5 ? 1 : 0);
  for (let i = 0; i < 5; i += 1) {
    writeFileSync(
      join(dir, `before-${i}.jsonl`),
      day(
        `2026-10-2${i}T17:00:00Z`,
        share(before.noModel, i),
        share(before.withModel, i),
        `before-${i}`,
      ).toString(),
    );
    writeFileSync(
      join(dir, `since-${i}.jsonl`),
      day(
        i === 0 ? '2026-10-30T17:00:00Z' : `2026-11-0${i}T17:00:00Z`,
        share(since.noModel, i),
        share(since.withModel, i),
        `since-${i}`,
      ).toString(),
    );
  }
  return root;
}

test('through runReview: a rule is dated from the memory folder and judged on the older transcripts', async () => {
  const root = fixture();
  try {
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    const result = review.current['rule-efficacy'];
    const row = result.rules.find((r) => r.id === 'agent-call-without-model');
    assert.equal(row.date, '2026-10-28');
    assert.equal(row.dateSource, 'frontmatter');
    assert.deepEqual([row.before.events, row.since.events], [150, 15]);
    assert.deepEqual(
      [row.before.agent, row.since.agent, row.unit],
      [200, 200, 'Agent calls'],
      'the rate is over Agent calls, not over the 300 shell commands beside them',
    );
    assert.deepEqual([row.rateBefore, row.rateSince], [75, 7.5]);
    assert.equal(row.status, 'judged');
    assert.equal(
      row.verdict,
      'keep',
      'x0.1, and the whole interval is under 0.5',
    );
    assert.ok(row.ratioHigh < 0.5);
    assert.equal(
      result.reword + result.replace,
      result.count,
      'the headline counts rules that need a change',
    );
    assert.deepEqual(
      [result.keep, result.inconclusive, result.noBaseline],
      [1, 0, 0],
    );

    const noDate = result.rules.find((r) => r.id === 'git-stash');
    assert.equal(
      noDate.status,
      'no-date',
      'its memory file is not in the folder',
    );
    assert.match(noDate.reason, /feedback_parallel_agents_worktrees\.md/);
    const claudeMd = result.rules.find(
      (r) => r.id === 'new-uw-cron-instead-of-websocket',
    );
    assert.equal(claudeMd.status, 'no-date', 'no repository was given');
    const pinned = result.rules.find(
      (r) => r.id === 'briefs-repeat-standing-rules',
    );
    assert.deepEqual(
      [pinned.date, pinned.dateSource],
      ['2026-11-04', 'data-file'],
      'a CLAUDE.md rule with a set date needs no repository',
    );

    const last = review.previous['rule-efficacy'];
    const lastRow = last.rules.find((r) => r.id === 'agent-call-without-model');
    assert.deepEqual(
      [lastRow.before.events, lastRow.since.events],
      [150, 0],
      'as of a week earlier, 11-02 had not happened yet',
    );
    assert.equal(lastRow.status, 'not-enough-data');
    assert.equal(last.asOf, '2026-10-29');
    assert.equal(
      result.scannedFrom,
      '2026-10-14',
      'read back 14 days before the oldest rule',
    );
    assert.equal(result.historyFrom, '2026-10-20');

    const report = renderReport(review);
    assert.match(report, /## 6\. Rule efficacy/);
    assert.match(
      report,
      /`agent-call-without-model` \| 10-28 \(frontmatter\) \| 150 in 200 Agent calls \(75 per 100 Agent calls\), 5 days \| 15 in 200 Agent calls \(7\.5 per 100 Agent calls\), 5 days \| \*\*keep\*\* \(x0\.1, 95% /,
    );
    assert.match(report, /events as independent; they cluster inside sessions/);
    assert.match(report, /not enough data/);
    assert.match(report, /### The two known cases/);
    assert.match(report, /### What each matcher can and cannot see/);
    assert.match(report, /### Newer rules with no matcher/);
    assert.equal(
      summarise(review).current['rule-efficacy'].rules.length,
      RULES.length,
    );
    assert.equal(
      summarise(review).current['rule-efficacy'].inconclusive,
      0,
      'the count of inconclusive rows is in signals.json',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the memory folder is only read: its files and times are unchanged', async () => {
  const root = fixture();
  try {
    const file = join(root, PROJECT, 'memory', 'feedback_subagent_model.md');
    const before = [readFileSync(file, 'utf8'), statSync(file).mtimeMs];
    await runReview({ root, projectName: PROJECT, now: NOW });
    assert.deepEqual(
      [readFileSync(file, 'utf8'), statSync(file).mtimeMs],
      before,
    );
    assert.deepEqual(readdirSync(join(root, PROJECT, 'memory')).sort(), [
      'feedback_restate_open_questions.md',
      'feedback_subagent_model.md',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the report says a memory file without a modified date was dated by its file time', async () => {
  const root = fixture();
  try {
    const file = join(
      root,
      PROJECT,
      'memory',
      'feedback_restate_open_questions.md',
    );
    const when = new Date('2026-10-22T15:00:00Z');
    utimesSync(file, when, when);
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    const row = review.current['rule-efficacy'].rules.find(
      (r) => r.id === 'open-question-by-code',
    );
    assert.deepEqual(
      [row.date, row.dateSource, row.dateFallback],
      ['2026-10-22', 'mtime', true],
    );
    const report = renderReport(review);
    assert.match(
      report,
      /`open-question-by-code` \| 10-22 \(file mtime, FALLBACK\)/,
    );
    assert.match(
      report,
      /- `open-question-by-code`: fallback: feedback_restate_open_questions\.md has no usable/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a known case that recurs is flagged in the report even though the floor leaves it without a verdict', async () => {
  const root = fixture();
  try {
    const tx = new Transcript('recur');
    const t0 = Date.parse('2026-11-03T17:00:00Z');
    for (let i = 0; i < 4; i += 1)
      tx.use({
        ts: new Date(t0 + i * 1000).toISOString(),
        id: `p${i}`,
        name: 'Bash',
        input: { command: 'npm run review 2>&1 | tail -3 && git commit -m x' },
      });
    writeFileSync(join(root, PROJECT, 'recur.jsonl'), tx.toString());
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    const row = review.current['rule-efficacy'].rules.find(
      (r) => r.id === 'pipe-hides-exit-code',
    );
    assert.equal(row.date, '2026-10-29', 'set in the data file');
    assert.equal(row.status, 'not-enough-data');
    assert.equal(row.recurred, 4);
    const report = renderReport(review);
    assert.match(
      report,
      /`pipe-hides-exit-code` \(rule dated 10-29\): \*\*4 since\*\*/,
    );
    const known = report.split('### The two known cases')[1].split('\n### ')[0];
    assert.equal(
      (known.match(/recur\.jsonl:\d+/g) ?? []).length,
      4,
      'every recurrence of a known case is listed, up to five',
    );
    assert.match(report, /It recurred; this is flagged whatever the verdict\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a secret inside a matched command or brief is in neither output file, though the example is quoted', async () => {
  const root = fixture();
  try {
    const tx = new Transcript('seeded');
    const t0 = Date.parse('2026-11-03T17:00:00Z');
    const at = (i) => new Date(t0 + i * 1000).toISOString();
    tx.use({
      ts: at(0),
      id: 'seed-p',
      name: 'Bash',
      input: {
        command:
          'npm run review --token=FAKEpipeSecret0987654321 2>&1 | tail -3 && git commit -m x',
      },
    });
    tx.use({
      ts: at(1),
      id: 'seed-a',
      name: 'Agent',
      input: {
        subagent_type: 'implementer',
        prompt: 'deploy with password=FAKEagentSecret0987654321 now',
      },
    });
    writeFileSync(join(root, PROJECT, 'seeded.jsonl'), tx.toString());
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    const files = serializeAll(reviewFiles(review));
    assert.match(
      files['report.md'],
      /npm run review --token=<redacted>/,
      'the example is quoted, masked',
    );
    for (const [where, text] of Object.entries(files)) {
      assert.ok(
        !text.includes('FAKEpipeSecret0987654321'),
        `${where} leaks the command secret`,
      );
      assert.ok(
        !text.includes('FAKEagentSecret0987654321'),
        `${where} leaks the brief secret`,
      );
    }
    assert.deepEqual(
      maskDeep(JSON.parse(files['signals.json'])),
      JSON.parse(files['signals.json']),
    );
    assert.equal(redact(files['report.md']), files['report.md']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a subagent counts toward its parent session, and only tool calls count as calls', () => {
  const r = rule({ per: 'sessions' });
  const tally = newTally();
  const t0 = noon('2026-10-30');
  const main = makeRun(
    'parent',
    [
      use(t0, 'echo BAD'),
      {
        kind: 'result',
        ts: t0 + 1,
        line: 2,
        toolUseId: 'u1',
        text: 'BAD in a result',
      },
      {
        kind: 'user',
        ts: t0 + 2,
        line: 3,
        origin: 'human',
        text: 'BAD in a message',
      },
      { kind: 'assistant', ts: t0 + 3, line: 4, usage: {} },
    ],
    [{ kind: 'text', ts: t0 + 4, line: 5, text: 'BAD in assistant text' }],
  );
  const sub = {
    ...makeRun('parent', [use(t0 + 5, 'echo fine')], [], 'subagent'),
    id: 'parent/subagents/agent-x.jsonl',
  };
  addRun(tally, main, [scanRule(r, RULE_DAY)]);
  addRun(tally, sub, [scanRule(r, RULE_DAY)]);
  const m = measure(tally, r.id, () => true);
  assert.deepEqual(
    [m.calls, m.sessions, m.events],
    [2, 1, 1],
    'two calls, one session, and only the command was matched',
  );
});

test('an assistant-text rule reads assistant text and nothing else', () => {
  const r = rule({
    id: 'says-bad',
    watch: 'assistant-text',
    match: (text) => text.includes('BAD'),
  });
  const tally = newTally();
  const t0 = noon('2026-10-30');
  addRun(
    tally,
    makeRun(
      's',
      [use(t0, 'echo BAD')],
      [
        { kind: 'text', ts: t0 + 1, line: 2, text: 'it is BAD' },
        { kind: 'text', ts: t0 + 2, line: 3, text: 'fine' },
      ],
    ),
    [scanRule(r, RULE_DAY)],
  );
  assert.equal(
    measure(tally, r.id, () => true).events,
    1,
    'the command is not assistant text',
  );
});

test('the older transcripts are read once for both windows', async () => {
  const root = fixture();
  const rule = RULES.find((x) => x.id === 'agent-call-without-model');
  const original = rule.match;
  let seen = 0;
  rule.match = (...args) => {
    seen += 1;
    return original(...args);
  };
  try {
    await runReview({ root, projectName: PROJECT, now: NOW });
  } finally {
    rule.match = original;
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(
    seen,
    400,
    'each of the 400 Agent calls was matched once, not once per window',
  );
});

test('the headline counts a confident reword or replace, and leaves out a keep, an inconclusive row and a row with no baseline', async () => {
  const run = async (counts) => {
    const root = fixture(counts);
    try {
      return (await runReview({ root, projectName: PROJECT, now: NOW }))
        .current['rule-efficacy'];
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const shape = (r) => [
    r.keep,
    r.reword,
    r.replace,
    r.inconclusive,
    r.noBaseline,
    r.count,
  ];
  // 75% of 400 Agent calls had no model before, 52.5% since: x0.7, the whole interval inside the reword band.
  const reword = await run({
    before: { noModel: 300, withModel: 100 },
    since: { noModel: 210, withModel: 190 },
  });
  assert.equal(
    reword.rules.find((r) => r.id === 'agent-call-without-model').verdict,
    'reword',
  );
  assert.deepEqual(shape(reword), [0, 1, 0, 0, 0, 1], 'one change asked for');
  // The same rate with 20 and 14 events: x0.7 again, but the interval spans every band.
  const wide = await run({
    before: { noModel: 20, withModel: 180 },
    since: { noModel: 14, withModel: 186 },
  });
  const row = wide.rules.find((r) => r.id === 'agent-call-without-model');
  assert.deepEqual(
    [row.verdict, row.bands],
    ['inconclusive', ['keep', 'reword', 'replace']],
  );
  assert.deepEqual(
    shape(wide),
    [0, 0, 0, 1, 0, 0],
    'an inconclusive row asks for nothing, and has its own number',
  );
  // Worse since than before.
  const replace = await run({
    before: { noModel: 100, withModel: 300 },
    since: { noModel: 200, withModel: 200 },
  });
  assert.deepEqual(shape(replace), [0, 0, 1, 0, 0, 1]);
  // No event before the rule at all.
  const none = await run({
    before: { noModel: 0, withModel: 200 },
    since: { noModel: 40, withModel: 160 },
  });
  const baseline = none.rules.find((r) => r.id === 'agent-call-without-model');
  assert.deepEqual([baseline.status, baseline.verdict], ['no-baseline', null]);
  assert.deepEqual(shape(none), [0, 0, 0, 0, 1, 0]);
});

test('an inconclusive row names the bands it spans in the report', async () => {
  const root = fixture({
    before: { noModel: 20, withModel: 180 },
    since: { noModel: 14, withModel: 186 },
  });
  try {
    const report = renderReport(
      await runReview({ root, projectName: PROJECT, now: NOW }),
    );
    assert.match(
      report,
      /\| inconclusive \(keep, reword or replace\) \(x0\.7, 95% 0\.35 to 1\.39\) \|/,
    );
    assert.match(report, /\*\*1 inconclusive\*\*/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a rule with no baseline is reported as such, with the count since', async () => {
  const root = fixture({
    before: { noModel: 0, withModel: 200 },
    since: { noModel: 40, withModel: 160 },
  });
  try {
    const report = renderReport(
      await runReview({ root, projectName: PROJECT, now: NOW }),
    );
    assert.match(
      report,
      /\| `agent-call-without-model` \| 10-28 \(frontmatter\) \| 0 in 200 Agent calls \(0 per 100 Agent calls\), 5 days \| 40 in 200 Agent calls \(20 per 100 Agent calls\), 5 days \| no baseline \|/,
    );
    assert.match(
      report,
      /- `agent-call-without-model`: no baseline: 0 target events in the 14 days before the rule, 40 since/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exposure is counted by the kind of call: all calls, shell commands (Monitor included), Agent calls', () => {
  const r = rule();
  const tally = newTally();
  const t0 = noon('2026-10-30');
  const events = [
    use(t0, 'echo fine'),
    use(t0 + 1, 'echo fine', { name: 'PowerShell' }),
    use(t0 + 2, 'until true; do sleep 1; done', { name: 'Monitor' }),
    {
      kind: 'use',
      ts: t0 + 3,
      line: 4,
      id: 'a1',
      name: 'Agent',
      input: {},
      raw: '{}',
    },
    {
      kind: 'use',
      ts: t0 + 4,
      line: 5,
      id: 'a2',
      name: 'Task',
      input: {},
      raw: '{}',
    },
    {
      kind: 'use',
      ts: t0 + 5,
      line: 6,
      id: 'r1',
      name: 'Read',
      input: {},
      raw: '{}',
    },
  ];
  addRun(tally, makeRun('s', events), [scanRule(r, RULE_DAY)]);
  const m = measure(tally, r.id, () => true);
  assert.deepEqual([m.calls, m.shell, m.agent], [6, 3, 2]);
});

test('an event that names this tool is not a hit, but it is still activity', () => {
  const r = rule();
  const tally = newTally();
  const t0 = noon('2026-10-30');
  const events = [
    use(t0, 'echo BAD'),
    use(t0 + 1, 'cd .claude/scripts/weekly-review && echo BAD'),
    use(t0 + 2, 'echo fine'),
  ];
  const texts = [
    {
      kind: 'text',
      ts: t0 + 3,
      line: 4,
      text: 'BAD, said while editing weekly-review/README.md',
    },
    { kind: 'text', ts: t0 + 4, line: 5, text: 'BAD' },
  ];
  addRun(tally, makeRun('s', events, texts), [
    scanRule(r, RULE_DAY),
    scanRule(rule({ id: 'says', watch: 'assistant-text' }), RULE_DAY),
  ]);
  assert.equal(
    measure(tally, r.id, () => true).events,
    1,
    'only the command that does not name weekly-review',
  );
  assert.equal(
    measure(tally, r.id, () => true).shell,
    3,
    'its commands still count as shell commands',
  );
  assert.equal(
    measure(tally, 'says', () => true).events,
    1,
    'text is skipped the same way',
  );
});

test('a matcher is told which repository the review is about', () => {
  const seen = [];
  const r = rule({
    match: (command, at) => {
      seen.push(at.repoDir);
      return false;
    },
  });
  addRun(
    newTally({ repoDir: 'F:\\invented\\repo' }),
    makeRun('s', [
      use(noon('2026-10-30'), 'echo hi', { cwd: 'F:\\invented\\repo' }),
    ]),
    [scanRule(r, RULE_DAY)],
  );
  addRun(newTally(), makeRun('s', [use(noon('2026-10-30'), 'echo hi')]), [
    scanRule(r, RULE_DAY),
  ]);
  assert.deepEqual(seen, ['F:\\invented\\repo', null]);
});

test('a stash in the shared checkout counts through the whole signal, and one in a worktree does not', async () => {
  const REPO = 'F:\\invented\\repo';
  const root = fixture();
  try {
    const dir = join(root, PROJECT);
    writeFileSync(
      join(dir, 'memory', 'feedback_parallel_agents_worktrees.md'),
      '---\nname: worktrees\nmetadata:\n  modified: 2026-10-28T20:00:00.000Z\n---\n\nNo stash.\n',
    );
    const stashes = (iso, session, shared, worktree) => {
      const tx = new Transcript(session);
      const t0 = Date.parse(iso);
      for (let i = 0; i < shared; i += 1)
        tx.use({
          ts: new Date(t0 + i * 1000).toISOString(),
          id: `${session}-s${i}`,
          input: { command: 'git stash push -m wip' },
          cwd: REPO,
        });
      for (let i = 0; i < worktree; i += 1)
        tx.use({
          ts: new Date(t0 + 100_000 + i * 1000).toISOString(),
          id: `${session}-w${i}`,
          input: { command: 'git stash push -m wip' },
          cwd: `${REPO}\\.worktrees\\wt`,
        });
      for (let i = 0; i < 2; i += 1)
        tx.use({
          ts: new Date(t0 + 200_000 + i * 1000).toISOString(),
          id: `${session}-x${i}`,
          input: { command: 'cd .worktrees/wt && git stash' },
          cwd: REPO,
        });
      return tx;
    };
    // Before: 2 in the shared checkout. Since: 3. Beside them, in each file, 1 or 2 in a worktree and 2 reached by cd.
    for (let i = 0; i < 3; i += 1)
      writeFileSync(
        join(dir, `stash-since-${i}.jsonl`),
        stashes(
          `2026-11-0${i + 1}T18:00:00Z`,
          `stash-since-${i}`,
          1,
          2,
        ).toString(),
      );
    for (let i = 0; i < 2; i += 1)
      writeFileSync(
        join(dir, `stash-before-${i}.jsonl`),
        stashes(
          `2026-10-2${i}T18:00:00Z`,
          `stash-before-${i}`,
          1,
          1,
        ).toString(),
      );
    const result = (
      await runReview({
        root,
        projectName: PROJECT,
        now: NOW,
        repoDir: REPO,
        signals: [signal],
      })
    ).current['rule-efficacy'];
    const row = result.rules.find((r) => r.id === 'git-stash');
    assert.deepEqual(
      [row.before.events, row.since.events],
      [2, 3],
      'only the stashes in the shared checkout',
    );
    const noRepo = (
      await runReview({ root, projectName: PROJECT, now: NOW })
    ).current['rule-efficacy'].rules.find((r) => r.id === 'git-stash');
    assert.deepEqual(
      [noRepo.before.events, noRepo.since.events],
      [0, 0],
      'with no repository to compare with, nothing is counted',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('possible hits stay out of the counts, show on the row, and are listed with their evidence', async () => {
  const REPO = 'F:\\invented\\repo';
  const root = fixture();
  try {
    const dir = join(root, PROJECT);
    writeFileSync(
      join(dir, 'memory', 'feedback_parallel_agents_worktrees.md'),
      '---\nname: worktrees\nmetadata:\n  modified: 2026-10-28T20:00:00.000Z\n---\n\nNo stash.\n',
    );
    // Two stashes since the rule that run in a directory held in a variable, and one placed in the shared checkout.
    const tx = new Transcript('unplaced');
    const t0 = Date.parse('2026-11-03T18:00:00Z');
    const at = (i) => new Date(t0 + i * 1000).toISOString();
    tx.use({
      ts: at(0),
      id: 'u1',
      input: { command: 'cd "$WT" && git stash push -m wip' },
      cwd: REPO,
    });
    tx.use({
      ts: at(1),
      id: 'u2',
      input: { command: 'git -C "$WT" stash' },
      cwd: REPO,
    });
    tx.use({ ts: at(2), id: 'u3', input: { command: 'git stash' }, cwd: REPO });
    // The time-zone rule: one wait that is an hour off (a gate), and prose that names CDT on a CST day (possible only).
    tx.use({
      ts: at(3),
      id: 'g1',
      input: {
        command:
          'until [ "$(date -u +%H%M)" -ge 1450 ]; do sleep 60; done; echo wake',
        description: 'Wake at 09:50 CT for the check',
      },
      cwd: REPO,
    });
    tx.endTurn(at(4), { text: 'That is 13:00 UTC, which is 08:00 CDT.' });
    writeFileSync(join(dir, 'unplaced.jsonl'), tx.toString());
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      repoDir: REPO,
      signals: [signal],
    });
    const rules = review.current['rule-efficacy'].rules;
    const stash = rules.find((r) => r.id === 'git-stash');
    assert.deepEqual(
      [stash.since.events, stash.since.possible, stash.before.possible],
      [1, 2, 0],
      'one placed, two that could not be placed, none counted as hits',
    );
    assert.equal(stash.recurred, 1);
    assert.equal(stash.possibleExamples.length, 2);
    const utc = rules.find((r) => r.id === 'utc-offset-mismatch');
    assert.deepEqual(
      [utc.since.events, utc.since.possible, utc.recurred],
      [1, 1, 1],
      'the gate counts; the prose does not',
    );
    assert.match(
      utc.examples[0].text,
      /^gate: 1450 UTC for 09:50 CT is UTC-5, but UTC-6 was in force/,
    );
    assert.match(utc.possibleExamples[0].text, /^text: .*CDT/);

    const report = renderReport(review);
    assert.match(
      report,
      /\| `git-stash` \| 10-28 \(frontmatter\) \|[^|]*\|[^|]*, plus 2 stashes that could not be placed \|/,
      'the count is on the row',
    );
    assert.match(
      report,
      /`utc-offset-mismatch` \(rule dated 10-29\): \*\*1 since\*\*, 0 in the 14 days before\. It recurred; this is flagged whatever the verdict\. Also 1 text hits since: possible, read before acting, and not counted as a recurrence/,
    );
    const possible = report
      .split('### Possible hits, not counted')[1]
      .split('\n### ')[0];
    assert.match(
      possible,
      /- `git-stash`: 2 stashes that could not be placed since the rule, 0 before\./,
    );
    assert.match(
      possible,
      /- `utc-offset-mismatch`: 1 text hits since the rule, 0 before\./,
    );
    assert.equal(
      (possible.match(/unplaced\.jsonl:\d+/g) ?? []).length,
      3,
      'each possible hit is listed with its reference',
    );
    assert.match(possible, /text: .*CDT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the headline leads with how many rules have a confident verdict, and the console line says how many are inconclusive', async () => {
  const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
  const wide = fixture({
    before: { noModel: 20, withModel: 180 },
    since: { noModel: 14, withModel: 186 },
  });
  const clear = fixture();
  try {
    const wideReview = await runReview({
      root: wide,
      projectName: PROJECT,
      now: NOW,
    });
    const wideResult = wideReview.current['rule-efficacy'];
    assert.deepEqual(
      [wideResult.confident, wideResult.inconclusive, wideResult.count],
      [0, 1, 0],
      'nothing confident, and no change asked for',
    );
    const wideReport = renderReport(wideReview);
    assert.match(
      wideReport,
      /## 6\. Rule efficacy\n\n\*\*0 of 9 rules have a confident verdict\*\* \(last window 0\)\. The other 9: \*\*1 inconclusive\*\*, 0 with no baseline, 5 below a floor \(not enough data\), 3 with no date\. \*\*0 \(0 vs 0\)\*\* ask for a change/,
    );
    assert.match(wideReport, /it is not "all clear"/);
    assert.match(
      publish(wideReview, out).out[1],
      /(?:^|\| )rule-efficacy 0 \(0 confident, 1 inconclusive\)(?: \||$)/,
    );

    const clearReview = await runReview({
      root: clear,
      projectName: PROJECT,
      now: NOW,
    });
    assert.equal(clearReview.current['rule-efficacy'].confident, 1);
    assert.match(
      renderReport(clearReview),
      /\*\*1 of 9 rules have a confident verdict\*\* \(last window 0\)/,
    );
    assert.equal(
      summarise(clearReview).current['rule-efficacy'].confident,
      1,
      'the confident count is in signals.json',
    );
    assert.match(
      publish(clearReview, out).out[1],
      /rule-efficacy 0 \(1 confident, 0 inconclusive\)/,
    );
  } finally {
    for (const d of [out, wide, clear])
      rmSync(d, { recursive: true, force: true });
  }
});
