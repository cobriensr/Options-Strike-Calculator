// Signal 6: rule efficacy.
//
// For each rule in signals/rule-matchers.mjs: how often the behaviour it targets
// happened in the 14 days before the rule's date, against everything since. The
// rule's own day is in neither. Rates are per 100 calls of the kind the rule
// watches (all tool calls, shell commands or Agent calls) or per session, never raw
// counts, because activity swings a lot week to week.
//
// A rule is judged only with at least 5 target events across both windows, enough
// activity in each window to compare, and at least one event before the rule (with
// none there is nothing to compare with: "no baseline"). A rule with no date is not
// judged. Below the floors it reads "not enough data", with the counts.
//
// A verdict needs the whole 95% interval on the rate ratio to sit in one band:
// keep (at most 0.5), reword (between), replace (1 or more). An interval across two
// or more bands is "inconclusive", and the row names the bands. The interval treats
// events as independent Poisson counts; they cluster inside sessions, so the true
// interval is wider.
//
// The two known cases (a pipe hiding an exit code, a UTC time with the wrong offset)
// are flagged on any recurrence, whatever the verdict.
//
// The wide read: "14 days before" a rule dated three weeks ago reaches back five
// weeks, past the 14 days the review loads. This signal streams the older
// transcripts itself (scanRuns), once for both windows (ctx.memo), and keeps an
// hourly tally rather than the runs.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanRuns, wideReadOf } from '../lib/transcripts.mjs';
import { ruleDate } from '../lib/rule-dates.mjs';
import {
  HOUR,
  addRun,
  latestExamples,
  measure,
  newTally,
  possibleKey,
  scanRule,
} from '../lib/rule-tally.mjs';
import { addDays, ctDate, ctMidnight, ctStamp } from '../lib/time.mjs';
import { change, quote, ref, table } from '../lib/format.mjs';
import { findLine, newFileDiff, rewriteDiff } from '../lib/diff.mjs';
import { excerpt, redact } from '../lib/redact.mjs';
import {
  NOT_COVERED,
  RULES,
  THRESHOLDS,
  checkRules,
  stubPath,
} from './rule-matchers.mjs';

checkRules(RULES);

const KEY = 'rule-efficacy';
const round2 = (n) => Math.round(n * 100) / 100;

/** The kinds of exposure a rule's rate can be taken over: what is counted, and how the rate reads. */
const UNITS = {
  'tool-calls': {
    noun: 'tool calls',
    rate: 'per 100 tool calls',
    of: (m) => m.calls,
  },
  'shell-commands': {
    noun: 'shell commands',
    rate: 'per 100 shell commands',
    of: (m) => m.shell,
  },
  'agent-calls': {
    noun: 'Agent calls',
    rate: 'per 100 Agent calls',
    of: (m) => m.agent,
  },
  sessions: { noun: 'sessions', rate: 'per session', of: (m) => m.sessions },
};
const exposureOf = (per, m) => UNITS[per].of(m);

function rateOf(per, m) {
  const exposure = exposureOf(per, m);
  if (exposure === 0) return null;
  return round2(
    per === 'sessions' ? m.events / exposure : (m.events / exposure) * 100,
  );
}

const describeSource = (s) =>
  s.kind === 'memory'
    ? `memory ${s.name ?? s.file}`
    : `CLAUDE.md "${s.anchor}"`;

/**
 * The rate ratio since / before and its 95% interval: ln(ratio) +/- z * sqrt(1/since + 1/before)
 * on the event counts. With no event since, the log is undefined: the point ratio is 0, the
 * low end 0, and the high end is the exact one-sided bound. Given n events before and none since,
 * at equal exposure the chance of none is (1 / (1 + ratio)) ^ n; it falls to the tail
 * (2.5%, the one side of a 95% interval) at ratio = tail ^ (-1/n) - 1, scaled by the two exposures. So a rule that fully worked reads keep
 * (an upper bound under 0.5) from 10 events before, where a half-event correction needed 17.
 * Needs at least one event before.
 */
export function ratioInterval(
  sinceEvents,
  beforeEvents,
  sinceExposure,
  beforeExposure,
) {
  const z = THRESHOLDS.zScore;
  if (sinceEvents === 0) {
    return {
      ratio: 0,
      low: 0,
      high:
        (THRESHOLDS.zeroEventTail ** (-1 / beforeEvents) - 1) *
        (beforeExposure / sinceExposure),
    };
  }
  const ratio = sinceEvents / sinceExposure / (beforeEvents / beforeExposure);
  const width = z * Math.sqrt(1 / sinceEvents + 1 / beforeEvents);
  return {
    ratio,
    low: ratio * Math.exp(-width),
    high: ratio * Math.exp(width),
  };
}

/** The verdict bands an interval touches, lowest first: keep (<= 0.5), reword (between), replace (>= 1). */
export function bandsOf(low, high) {
  const bands = [];
  if (low <= THRESHOLDS.keepRatio) bands.push('keep');
  if (high > THRESHOLDS.keepRatio && low < THRESHOLDS.replaceRatio)
    bands.push('reword');
  if (high >= THRESHOLDS.replaceRatio) bands.push('replace');
  return bands;
}

/**
 * One rule's row as of an instant: its two windows, the rates, and the verdict.
 * @param date  from lib/rule-dates.mjs ruleDate()
 * @param windowStartMs  the start of the review window, for `recurredInWindow`: the hits in this window alone. `recurred`
 *        is everything since the rule's day and never goes down, so it cannot say whether the behaviour still happens.
 */
export function judgeRule(
  rule,
  date,
  tally,
  asOfMs,
  windowStartMs = -Infinity,
) {
  const T = THRESHOLDS;
  const unit = UNITS[rule.per];
  const base = {
    id: rule.id,
    rule: rule.rule,
    target: rule.target,
    per: rule.per,
    unit: unit.noun,
    known: rule.known === true,
    proxy: rule.proxy,
    source: describeSource(rule.source),
    date: date.day,
    dateSource: date.source,
    dateFallback: date.fallback,
    dateNote: date.note,
    matcherErrors: tally.errors.get(rule.id) ?? 0,
    possibleLabel: rule.possibleLabel ?? null,
  };
  const none = { ratio: null, ratioLow: null, ratioHigh: null, bands: [] };
  if (!date.day) {
    return {
      ...base,
      ...none,
      status: 'no-date',
      verdict: null,
      reason: `no date: ${date.note ?? 'the source gave none'}`,
      before: null,
      since: null,
      rateBefore: null,
      rateSince: null,
      recurred: 0,
      recurredInWindow: 0,
      examples: [],
      possibleExamples: [],
    };
  }

  const beforeFrom = addDays(date.day, -T.windowDays);
  const beforeTo = addDays(date.day, -1);
  const before = {
    ...measure(tally, rule.id, (b) => b.day >= beforeFrom && b.day <= beforeTo),
    from: beforeFrom,
    to: beforeTo,
  };
  const since = {
    ...measure(
      tally,
      rule.id,
      (b, start) => b.day > date.day && start < asOfMs,
    ),
    from: addDays(date.day, 1),
    to: ctDate(asOfMs - 1),
  };
  // The hours that overlap this review's window, after the rule's own day.
  const recurredInWindow = measure(
    tally,
    rule.id,
    (b, start) =>
      b.day > date.day && start + HOUR > windowStartMs && start < asOfMs,
  ).events;

  const total = before.events + since.events;
  const need = T.minExposure[rule.per];
  const eb = exposureOf(rule.per, before);
  const es = exposureOf(rule.per, since);
  const noun = unit.noun;
  let status = 'judged';
  let reason = null;
  if (total < T.floorEvents) {
    status = 'not-enough-data';
    reason = `${total} target events across both windows, and a verdict needs ${T.floorEvents}`;
  } else if (before.days < T.minDays) {
    status = 'not-enough-data';
    reason = `only ${before.days} days with activity in the ${T.windowDays} days before the rule (a verdict needs ${T.minDays})`;
  } else if (since.days < T.minDays) {
    status = 'not-enough-data';
    reason = `only ${since.days} days with activity since the rule (a verdict needs ${T.minDays})`;
  } else if (eb < need) {
    status = 'not-enough-data';
    reason = `only ${eb} ${noun} in the ${T.windowDays} days before the rule (a rate needs ${need})`;
  } else if (es < need) {
    status = 'not-enough-data';
    reason = `only ${es} ${noun} since the rule (a rate needs ${need})`;
  } else if (before.events === 0) {
    status = 'no-baseline';
    reason = `no baseline: 0 target events in the ${T.windowDays} days before the rule, ${since.events} since, so there is nothing to compare with`;
  }

  const common = {
    ...base,
    status,
    reason,
    before,
    since,
    rateBefore: rateOf(rule.per, before),
    rateSince: rateOf(rule.per, since),
    recurred: since.events,
    recurredInWindow,
    examples: latestExamples(tally, rule.id, asOfMs),
    possibleExamples: latestExamples(tally, possibleKey(rule.id), asOfMs),
  };
  if (status !== 'judged') return { ...common, ...none, verdict: null };

  const { ratio, low, high } = ratioInterval(
    since.events,
    before.events,
    es,
    eb,
  );
  const bands = bandsOf(low, high);
  return {
    ...common,
    verdict: bands.length === 1 ? bands[0] : 'inconclusive',
    bands,
    ratio: round2(ratio),
    ratioLow: round2(low),
    ratioHigh: round2(high),
  };
}

/** Date every rule and read the transcripts back to the earliest "before" window, once. */
async function prepare(ctx) {
  const memoryDir = join(ctx.root, ctx.projectName, 'memory');
  const dated = RULES.map((rule) => ({
    rule,
    date: ruleDate(rule, { memoryDir, repoDir: ctx.repoDir }),
  }));
  const scanning = dated
    .filter((d) => d.date.day)
    .map(({ rule, date }) => scanRule(rule, date.day));
  const tally = newTally({ repoDir: ctx.repoDir });
  let scannedFrom = null;
  let counters = null;
  if (scanning.length) {
    scannedFrom = scanning
      .map((r) => addDays(r.day, -THRESHOLDS.windowDays))
      .sort()[0];
    counters = await scanRuns(
      {
        root: ctx.root,
        projectName: ctx.projectName,
        fromMs: ctMidnight(scannedFrom),
        toMs: ctx.now,
      },
      (run) => addRun(tally, run, scanning),
    );
  }
  // Files the wide read could not open or lines it could not parse reach back past the 14-day load, so the main
  // Reading notes do not cover them: the section reports them itself.
  return { dated, tally, scannedFrom, wideRead: wideReadOf(counters) };
}

async function run(runs, window, ctx) {
  if (!ctx?.root || !ctx.projectName || !ctx.memo)
    throw new Error(
      'rule efficacy needs ctx.root, ctx.projectName and ctx.memo (see lib/review.mjs)',
    );
  if (!ctx.memo.has(KEY)) ctx.memo.set(KEY, prepare(ctx));
  const { dated, tally, scannedFrom, wideRead } = await ctx.memo.get(KEY);
  const rules = dated.map(({ rule, date }) =>
    judgeRule(rule, date, tally, window.end, window.start),
  );
  // A matcher that threw on some input was skipped for that input (so one bad input does not stop the scan), but the
  // events it would have counted are missing, and a rule that stopped matching reads as a rule that worked. So the
  // signal fails: no verdict, no proposal, exit 3.
  const broken = rules.filter((r) => r.matcherErrors > 0);
  if (broken.length)
    throw new Error(
      `a matcher threw on some input, so the counts for ${broken.map((r) => `${r.id} (${r.matcherErrors} times)`).join(', ')} are too low to judge; fix the matcher`,
    );
  const count = (status) => rules.filter((r) => r.status === status).length;
  const verdicts = (v) => rules.filter((r) => r.verdict === v).length;
  return {
    signal: KEY,
    // Only a confident reword or replace asks for a change; an inconclusive row has its own number.
    count: verdicts('reword') + verdicts('replace'),
    asOf: ctDate(window.end - 1),
    judged: count('judged'),
    // Rules with a verdict that is keep, reword or replace: the number that says how much of this table can be acted on.
    confident: verdicts('keep') + verdicts('reword') + verdicts('replace'),
    keep: verdicts('keep'),
    reword: verdicts('reword'),
    replace: verdicts('replace'),
    inconclusive: verdicts('inconclusive'),
    noBaseline: count('no-baseline'),
    notEnoughData: count('not-enough-data'),
    noDate: count('no-date'),
    wideRead,
    scannedFrom,
    historyFrom: tally.firstTs === null ? null : ctDate(tally.firstTs),
    rules,
  };
}

const LABEL = {
  keep: 'keep',
  reword: 'reword',
  replace: 'replace with a hook or script',
};
const bandList = (bands) =>
  bands.length > 1
    ? `${bands.slice(0, -1).join(', ')} or ${bands.at(-1)}`
    : (bands[0] ?? '');
function label(r) {
  if (r.status === 'judged')
    return r.verdict === 'inconclusive'
      ? `inconclusive (${bandList(r.bands)})`
      : LABEL[r.verdict];
  return {
    'no-date': 'no date',
    'no-baseline': 'no baseline',
    'not-enough-data': 'not enough data',
  }[r.status];
}
const RANK = {
  replace: 0,
  reword: 1,
  inconclusive: 2,
  keep: 3,
  'no-baseline': 4,
  'not-enough-data': 5,
  'no-date': 6,
};
const rank = (r) => RANK[r.verdict ?? r.status];
const short = (day) => (day ? day.slice(5) : '-');

function windowCell(r, w) {
  if (!w) return '-';
  const rate = rateOf(r.per, w);
  const possible =
    w.possible > 0 && r.possibleLabel
      ? `, plus ${w.possible} ${r.possibleLabel}`
      : '';
  return `${w.events} in ${exposureOf(r.per, w)} ${UNITS[r.per].noun}${rate === null ? '' : ` (${rate} ${UNITS[r.per].rate})`}, ${w.days} days${possible}`;
}

function dateCell(r) {
  if (!r.date) return '-';
  const from =
    {
      'data-file': 'set in data file',
      frontmatter: 'frontmatter',
      'git-log': 'git log -L',
      mtime: 'file mtime, FALLBACK',
    }[r.dateSource] ?? r.dateSource;
  return `${short(r.date)} (${from})`;
}

function verdictCell(r) {
  if (r.status !== 'judged') return label(r);
  const interval = `x${r.ratio}, 95% ${r.ratioLow} to ${r.ratioHigh}`;
  return r.verdict === 'inconclusive'
    ? `${label(r)} (${interval})`
    : `**${label(r)}** (${interval})`;
}

function render(c, p) {
  const T = THRESHOLDS;
  const prev = new Map(p.rules.map((r) => [r.id, r]));
  const rows = [...c.rules].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      String(b.date ?? '').localeCompare(String(a.date ?? '')),
  );
  const lines = [];
  lines.push(
    `**${c.confident} of ${c.rules.length} rules have a confident verdict** (last window ${p.confident}). The other ${c.rules.length - c.confident}: **${c.inconclusive} inconclusive**, ${c.noBaseline} with no baseline, ${c.notEnoughData} below a floor (not enough data), ${c.noDate} with no date. **${change(c.count, p.count)}** ask for a change (a confident reword, or replace with a hook or script); ${c.keep} are a confident keep. "No change asked for" is only as good as the first number: it is not "all clear".`,
  );
  lines.push('');
  lines.push(
    `Does writing a rule down change what happens? Each rule below has a date and a matcher for the behaviour it targets. This compares how often that behaviour happens in the ${T.windowDays} days before the date with everything since (to ${short(c.asOf)}); the rule's own day is left out of both. Rates are per 100 calls of the kind the rule watches (shell commands for a shell rule, Agent calls for an Agent rule) or per session, never raw counts, because activity swings a lot from week to week.`,
  );
  lines.push('');
  lines.push(
    `A rule gets a verdict only with at least ${T.floorEvents} target events across both windows (the spec's floor), enough activity in each window (${T.minDays} days with any, and ${T.minExposure['tool-calls']} calls of the watched kind, or ${T.minExposure.sessions} sessions for a per-session rate), and at least one event before the rule: with none there is no baseline, and a rate cannot be compared with zero. Below that it says "not enough data" or "no baseline" and shows the counts.`,
  );
  lines.push('');
  lines.push(
    `**The verdict line** (the thresholds were picked during the build and are listed in the spec; each is the conservative choice): the since rate at most ${T.keepRatio} of the before rate is **keep**; at or above ${T.replaceRatio} times the before rate is **replace with a hook or script**; between is **reword**. Each row prints the ratio (x) and its 95% interval, ln(x) +/- ${T.zScore} * sqrt(1/since + 1/before) on the event counts, and **a verdict is given only when the whole interval sits in one band**. When it spans two or more, the row says inconclusive and names the bands. That interval treats events as independent; they cluster inside sessions (one session that repeats a habit counts many times), so the true interval is wider than printed. A rate that sits near a line should be read as undecided, not as a verdict.`,
  );
  lines.push('');
  lines.push(
    table(
      [
        'Rule',
        'Dated',
        `Before (${T.windowDays} days)`,
        'Since',
        'Verdict',
        'Last window',
      ],
      rows.map((r) => [
        `\`${r.id}\``,
        dateCell(r),
        windowCell(r, r.before),
        windowCell(r, r.since),
        verdictCell(r),
        prev.has(r.id) ? label(prev.get(r.id)) : '-',
      ]),
    ),
  );
  lines.push('');
  for (const r of rows.filter((x) => x.status !== 'judged'))
    lines.push(`- \`${r.id}\`: ${r.reason}.`);
  lines.push('');

  lines.push('### The two known cases');
  lines.push('');
  for (const r of c.rules.filter((x) => x.known)) {
    if (!r.date) {
      lines.push(
        `- \`${r.id}\`: no date, so no recurrence can be measured (${r.dateNote}).`,
      );
    } else {
      const also =
        r.since.possible > 0 && r.possibleLabel
          ? ` Also ${r.since.possible} ${r.possibleLabel} since: possible, read before acting, and not counted as a recurrence (listed below).`
          : '';
      lines.push(
        `- \`${r.id}\` (rule dated ${short(r.date)}): **${r.recurred} since**, ${r.before.events} in the ${T.windowDays} days before. ${r.recurred > 0 ? 'It recurred; this is flagged whatever the verdict.' : 'No recurrence confirmed.'}${also}`,
      );
      for (const e of r.examples.slice(0, 5))
        lines.push(`  - ${ctStamp(e.ts)} ${quote(e.text)} ${ref(e.ref)}`);
    }
  }
  lines.push('');

  const withPossible = c.rules.filter(
    (r) => r.since && (r.since.possible > 0 || r.before.possible > 0),
  );
  if (withPossible.length) {
    lines.push('### Possible hits, not counted');
    lines.push('');
    lines.push(
      'These look like the behaviour but cannot be counted as it, so they stay out of every rate and floor and are listed here instead of being dropped.',
    );
    for (const r of withPossible) {
      lines.push(
        `- \`${r.id}\`: ${r.since.possible} ${r.possibleLabel} since the rule, ${r.before.possible} before.`,
      );
      for (const e of r.possibleExamples.slice(0, 3))
        lines.push(`  - ${ctStamp(e.ts)} ${quote(e.text)} ${ref(e.ref)}`);
    }
    lines.push('');
  }

  const asked = rows.filter(
    (r) => (r.verdict === 'reword' || r.verdict === 'replace') && !r.known,
  );
  if (asked.length) {
    lines.push('### Latest events behind each verdict that asks for a change');
    lines.push('');
    for (const r of asked) {
      lines.push(`- \`${r.id}\` (${label(r)}):`);
      for (const e of r.examples.slice(0, 3))
        lines.push(`  - ${ctStamp(e.ts)} ${quote(e.text)} ${ref(e.ref)}`);
      if (r.examples.length === 0) lines.push('  - none after the rule');
    }
    lines.push('');
  }

  lines.push('### What each matcher can and cannot see');
  lines.push('');
  for (const r of c.rules)
    lines.push(
      `- \`${r.id}\` (${r.proxy.strength} proxy; ${UNITS[r.per].rate}): ${r.target}. ${r.proxy.note}`,
    );
  lines.push('');

  lines.push('### Dates');
  lines.push('');
  lines.push(
    `A memory file's date is its \`modified\` frontmatter, or its file modification time when it has none (marked FALLBACK: a later touch moves it forward). A CLAUDE.md rule's date is the last commit that touched its lines (\`git log -L\`); if git fails or finds no match, the file's modification time is used and the note says which. A rule is often older than its last edit, so its before window can already include some of the rule's effect, which makes a good rule look less effective, never more. Where a file holds several rules and its own date belongs to a later one, the date is set in the data file with the reason.`,
  );
  for (const r of c.rules.filter((x) => x.dateNote))
    lines.push(`- \`${r.id}\`: ${r.dateNote}`);
  lines.push('');
  lines.push(
    `Transcripts were read from ${c.scannedFrom ?? 'nowhere (no rule had a date)'}; the earliest event found is on ${c.historyFrom ?? '-'}. A window before that is thin, and the activity floor says so. Matchers read capped text (commands 2000 characters, assistant text 1000), so a match past the cap is missed. Events that name this tool's own folder (\`weekly-review\`) are not counted as hits, though they still count as activity. A matcher that throws on an input does not stop the scan, but it fails this section: its rule's count would be too low to judge.`,
  );
  const w = c.wideRead;
  lines.push('');
  lines.push(
    `The wide read opened ${w.files} transcript file(s) for the older windows: **${w.unreadable} unreadable** (vanished or locked while reading) and **${w.malformed} malformed line(s)**, all skipped. Those are counted here because the older windows reach past the 14 days the Reading notes below cover.`,
  );
  lines.push('');
  lines.push('### Newer rules with no matcher');
  lines.push('');
  for (const n of NOT_COVERED) lines.push(`- ${n.rule}: ${n.why}.`);
  lines.push('');
  return lines.join('\n');
}

// ---- Proposals ------------------------------------------------------------------------------------

const REWORD_TODO =
  '<rewrite as one rule: the trigger, the action, the exception and a one-line reason>';
const sourceText = (rule) =>
  rule.source.kind === 'memory'
    ? `the ${rule.source.name ?? rule.source.file} memory file`
    : `CLAUDE.md "${rule.source.anchor}"`;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ids = (rows) => rows.map((r) => `\`${r.id}\``).join(', ');

/** The matcher a hook on this rule's calls would register under, or null when the rule is about prose (no hook sees it). */
function hookMatcher(rule) {
  const watch = [rule.watch].flat();
  if (watch.includes('shell-command')) return 'Bash|PowerShell';
  if (watch.includes('agent-call')) return 'Agent';
  if (watch.includes('tool-call')) return 'Write|Edit';
  return null;
}

function skeletonHook(rule) {
  return [
    '#!/bin/bash',
    `# PreToolUse hook: ${rule.rule}`,
    `# Behaviour to catch: ${rule.target}`,
    `# SKELETON: the check is not written. The matcher that counts this behaviour is rule "${rule.id}" in`,
    '# .claude/scripts/weekly-review/signals/rule-matchers.mjs; port its test into the `if` below.',
    'INPUT=$(cat)',
    '# if <the behaviour is present in "$INPUT">; then',
    '#   printf \'%s\\n\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<say what to do instead>"}}\'',
    '# fi',
    'exit 0',
  ].join('\n');
}

/** The lines of evidence for one rule row: its windows, its ratio, and (for a recurrence) the latest events. */
function evidenceFor(r, T) {
  const lines = [
    `Rule \`${r.id}\`: ${r.rule}. Written down in ${r.source}, dated ${dateCell(r)}.`,
  ];
  lines.push(
    `Before the rule (${T.windowDays} days): ${windowCell(r, r.before)}. Since: ${windowCell(r, r.since)}.`,
  );
  if (r.status === 'judged')
    lines.push(
      `Rate ratio since over before: x${r.ratio}, 95% interval ${r.ratioLow} to ${r.ratioHigh}. Verdict: ${label(r)}.`,
    );
  else lines.push(`No verdict (${label(r)}): ${r.reason}.`);
  if (r.known)
    lines.push(
      `Known case: ${r.recurred} recurrence${r.recurred === 1 ? '' : 's'} since the rule (${r.recurredInWindow} in this review's window), ${r.before.events} in the ${T.windowDays} days before; flagged whatever the verdict.`,
    );
  return lines;
}

const eventLines = (r, n) =>
  r.examples
    .slice(0, n)
    .map((e) => `${ctStamp(e.ts)} ${quote(excerpt(e.text, 120))}`);

/** What another file in the checkout says about the rule (the rule's `alsoIn`), found by search; nothing when it is not found. */
function alsoLines(rule, ctx, where) {
  return (rule.alsoIn ?? [])
    .filter((a) => a.where === where)
    .flatMap((a) => {
      const hit = findLine(ctx.read(a.file), a.find);
      return hit
        ? [
            a.say
              .replaceAll('{file}', a.file)
              .replaceAll('{line}', String(hit.line)),
          ]
        : [];
    });
}
const eventRefs = (r, n) => r.examples.slice(0, n).map((e) => e.ref);

function caveatsFor(r, asks) {
  const out = [];
  if (asks === 'reword' && r.verdict === 'inconclusive')
    out.push(
      'The verdict is inconclusive: the 95% interval spans reword and replace (and not keep), so this asks for a look at the wording only. It is not evidence the rule has failed.',
    );
  if (asks === 'enforce' && r.known)
    out.push(
      `A known case is proposed on any recurrence, whatever the verdict (here: ${label(r)}).`,
    );
  out.push(
    `The matcher is a ${r.proxy.strength} proxy; section 6 of the report says what it can and cannot see.`,
  );
  if (r.dateFallback)
    out.push(
      'The rule date is a file modification time (a fallback), so the before and since windows may be off.',
    );
  return out;
}

/** { proposal } for a hook or script, { note } when it is already in place, or null when the rule is about prose and no hook can see it. */
function enforceProposal(r, rule, T, ctx) {
  const remedy = rule.remedy;
  const matcher = hookMatcher(rule);
  if (!remedy && !matcher) return null; // prose cannot be hooked; the caller falls back to a rewording
  const stub = remedy
    ? readFileSync(stubPath(remedy.stub), 'utf8')
    : skeletonHook(rule);
  const target = remedy?.target ?? `.claude/hooks/${rule.id}-guard.sh`;
  // An approved hook or script that is already there is not proposed again; the behaviour still happening is the finding.
  if (ctx.read(target) !== null)
    return {
      note: `\`${rule.id}\`: already in place (${target} exists), ${r.recurredInWindow} hit${r.recurredInWindow === 1 ? '' : 's'} this window; no new file is proposed.`,
    };
  const events = r.known ? 5 : 3;
  const proposal = {
    id: `rule-efficacy:${rule.id}`,
    kind: remedy?.kind ?? 'hook',
    action: 'create',
    target,
    title: remedy?.title ?? `Enforce "${rule.rule}" with a hook`,
    why:
      remedy?.why ??
      `The rule "${rule.rule}" is written down (${sourceText(rule)}) and the behaviour it targets did not fall after it was written, so wording alone is not stopping it. A hook can refuse the call before it runs.`,
    evidence: [
      ...evidenceFor(r, T),
      ...alsoLines(rule, ctx, 'evidence'),
      ...(remedy?.incidents ?? []).map((i) => i.text),
      ...eventLines(r, events),
    ],
    refs: [
      ...(remedy?.incidents ?? []).map((i) => i.ref),
      ...eventRefs(r, events),
    ],
    diff: newFileDiff(target, stub),
    register:
      remedy?.register ??
      (remedy
        ? undefined
        : `Add to \`hooks.PreToolUse\` in \`.claude/settings.json\`: matcher \`${matcher}\`, command \`"$CLAUDE_PROJECT_DIR"/${target}\`, \`"onFailure": "continue"\`.`),
    followUp: [...(remedy?.followUp ?? [])],
    caveats: [
      ...(remedy
        ? []
        : ['This is a skeleton: the check itself is not written.']),
      ...(remedy?.caveats ?? []),
      ...caveatsFor(r, 'enforce'),
    ],
  };
  return { proposal };
}

function rewordProposal(r, rule, T, ctx) {
  const memory = rule.source.kind === 'memory';
  const path = memory ? ctx.memoryPath(rule.source.file) : 'CLAUDE.md';
  // The masker rewrites a very long file name; say which file by its name instead.
  const target =
    redact(path) === path ? path : `the "${rule.source.name}" memory file`;
  const { diff, placed } = rewriteDiff({
    path: target,
    text: memory ? ctx.readMemory(rule.source.file) : ctx.read('CLAUDE.md'),
    find: memory ? rule.source.find : new RegExp(escapeRe(rule.source.anchor)),
    count: rule.source.lines ?? 1,
    replacement: REWORD_TODO,
    fallbackContext: rule.rule,
  });
  const asks =
    r.verdict === 'inconclusive' ? 'a look at the wording' : 'a rewording';
  return {
    id: `rule-efficacy:${rule.id}`,
    kind: memory ? 'memory' : 'claude-md',
    action: 'edit',
    target,
    title: `Reword "${rule.rule}"`,
    why: `The rule is written down (${sourceText(rule)}) but the behaviour it targets has not fallen enough to call it working: ${r.rateSince ?? '-'} since against ${r.rateBefore ?? '-'} before (${UNITS[r.per].rate}). This asks for ${asks}. The wording is not drafted here: the tool does not write rule text. Draft it in the approval session from the cases below.`,
    evidence: [
      ...evidenceFor(r, T),
      ...alsoLines(rule, ctx, 'evidence'),
      ...eventLines(r, 3),
    ],
    refs: eventRefs(r, 3),
    diff,
    followUp: [
      'Draft the wording with the events above in view, then check it against the other instruction files for rules it contradicts (`agents-md` skill, sections 2 and 4).',
      ...(placed
        ? []
        : [
            "The rule's line was not located in the file, so the hunk is a marker: find the rule in the file and replace it.",
          ]),
    ],
    caveats: [
      'The diff marks the line to rewrite and where the new wording goes. It is not a patch to apply as it stands: applying it literally would replace the rule with the placeholder.',
      ...caveatsFor(r, 'reword'),
    ],
  };
}

/**
 * Which rule rows ask for something, and what:
 *   a known case that recurred, or a confident replace -> a hook or script stub (enforce);
 *   a confident reword, or an inconclusive row whose interval excludes keep -> a rewording request;
 *   everything else -> nothing, and a note saying why. A prose hit alone, a keep, no baseline and
 *   not enough data propose nothing.
 * Only a rule whose behaviour happened in THIS window (`recurredInWindow`) is proposed for. The count since the rule
 * (`recurred`) only goes up, so a rule that was fixed would otherwise be proposed every week for ever, and a rule with
 * no hits this week needs nothing. An enforcement whose file already exists comes back as a note, not a proposal.
 */
function propose(c, p, review, ctx) {
  const T = THRESHOLDS;
  const proposals = [];
  const inPlace = [];
  const left = {
    floor: [],
    baseline: [],
    keep: [],
    couldKeep: [],
    textOnly: [],
    noDate: [],
    idle: [],
  };
  for (const r of c.rules) {
    const rule = RULES.find((x) => x.id === r.id);
    const wouldEnforce = (r.known && r.recurred > 0) || r.verdict === 'replace';
    const wouldReword =
      r.verdict === 'reword' ||
      (r.verdict === 'inconclusive' && !r.bands.includes('keep'));
    if ((wouldEnforce || wouldReword) && r.recurredInWindow === 0) {
      left.idle.push(r);
      continue;
    }
    let made = null;
    if (wouldEnforce) {
      const enforcing = enforceProposal(r, rule, T, ctx);
      if (enforcing?.note) {
        inPlace.push(enforcing.note);
        continue;
      }
      made = enforcing?.proposal ?? rewordProposal(r, rule, T, ctx);
    } else if (wouldReword) made = rewordProposal(r, rule, T, ctx);
    if (made) {
      proposals.push(made);
      continue;
    }
    if (r.status === 'no-date') left.noDate.push(r);
    else if (r.status === 'no-baseline') left.baseline.push(r);
    else if (r.status === 'not-enough-data') left.floor.push(r);
    else if (r.verdict === 'keep') left.keep.push(r);
    else left.couldKeep.push(r);
    if (r.known && r.recurred === 0 && r.since?.possible > 0)
      left.textOnly.push(r);
  }
  const notes = [
    `${c.confident} of ${c.rules.length} rules have a confident verdict, so a short list here is not an all clear.`,
  ];
  if (left.floor.length)
    notes.push(
      `${left.floor.length} below a floor (not enough data) and ${left.baseline.length} with no baseline: no verdict, nothing proposed.`,
    );
  else if (left.baseline.length)
    notes.push(
      `${left.baseline.length} with no baseline: no verdict, nothing proposed.`,
    );
  if (left.keep.length)
    notes.push(`${left.keep.length} confident keep: ${ids(left.keep)}.`);
  if (left.couldKeep.length)
    notes.push(
      `Inconclusive and could still be a keep, so no rewording asked: ${ids(left.couldKeep)}.`,
    );
  for (const r of left.textOnly)
    notes.push(
      `\`${r.id}\`: ${r.since.possible} ${r.possibleLabel ?? 'possible hits'} since the rule and no confirmed recurrence; a text hit alone proposes nothing (listed in section 6).`,
    );
  if (left.noDate.length)
    notes.push(`${left.noDate.length} with no date: ${ids(left.noDate)}.`);
  notes.push(...inPlace);
  if (left.idle.length)
    notes.push(
      `${left.idle.length} would ask for a change on the count since the rule, but had no hits in this window, so nothing is proposed: ${ids(left.idle)}.`,
    );
  return { proposals, notes };
}

export const signal = {
  name: KEY,
  title: 'Rule efficacy',
  run,
  render,
  propose,
  // One more line on the console, beside the count: how many rules are confident and how many are not.
  note: (r) => `${r.confident} confident, ${r.inconclusive} inconclusive`,
  slim: (r) => ({
    ...r,
    rules: r.rules.map((x) => ({
      ...x,
      examples: x.examples.slice(0, 3),
      possibleExamples: x.possibleExamples.slice(0, 3),
    })),
  }),
};
