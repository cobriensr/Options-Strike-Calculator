// Tally for rule efficacy: counts per hour, so any window can be cut from it
// afterwards, and nothing about a run is kept except a few recent examples.
//
// A rule is dated once, and "the 14 days before vs everything since" reaches back
// further than the 14 days the review loads. The signal therefore streams the
// older transcripts itself (lib/transcripts.mjs scanRuns) and calls addRun for
// each. Nothing about a run is kept; the only state that grows with the amount read is
// scanRuns' map of dedupe keys, one short string per tool call and message.
//
// Per hour (key: epoch hour, CT midnight is always on the hour):
//   calls     tool calls
//   shell     shell commands (Bash, PowerShell, Monitor)
//   agent     Agent and Task calls
//   sessions  Claude Code sessions with any event, a subagent counting for its parent
//   hits      matcher hits by rule id
//   possible  matcher hits that cannot be counted as the behaviour but must not vanish (see below)
// Only the matchers see event text; the tally keeps counts and a few capped,
// masked excerpts of the latest hits after each rule's day.

import { excerpt, redact } from './redact.mjs';
import { ctDate } from './time.mjs';

export const HOUR = 3_600_000;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']); // Monitor takes a shell command too
// An event that names this tool is the tool's own work (building it, testing it), not the owner's habits.
const OWN_FOLDER = 'weekly-review';
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const MAX_EXAMPLES = 5;

/**
 * The text kept as evidence for a hit. A matcher cuts its evidence from the raw text (a slice of the command, a
 * window around the match), and a cut can land inside a secret and leave half of it, whose shape the masker no
 * longer sees. So the matcher's slice is kept only when the whole text it was cut from has nothing to mask; if
 * not, the evidence is a masked excerpt of the whole text instead, which is masked before it is cut.
 */
function evidenceText(whole, shown) {
  if (typeof shown === 'string' && redact(whole) === whole)
    return excerpt(shown, 200);
  return excerpt(whole, 200);
}

/** A data-file rule in the shape addRun reads: scanned from its dated day on. */
export function scanRule(rule, day) {
  return {
    id: rule.id,
    day,
    watch: [rule.watch].flat(),
    runs: rule.runs ?? 'any',
    match: rule.match,
  };
}

/** @param opts.repoDir  the shared checkout, handed to every matcher as at.repoDir (null when none was given) */
export function newTally({ repoDir = null } = {}) {
  return {
    hours: new Map(),
    examples: new Map(),
    errors: new Map(),
    firstTs: null,
    repoDir,
  };
}

function bucket(tally, ts) {
  const hour = Math.floor(ts / HOUR);
  let b = tally.hours.get(hour);
  if (!b) {
    b = {
      day: ctDate(hour * HOUR),
      calls: 0,
      shell: 0,
      agent: 0,
      sessions: new Set(),
      hits: new Map(),
      possible: new Map(),
    };
    tally.hours.set(hour, b);
  }
  return b;
}

function remember(tally, id, example) {
  const list = tally.examples.get(id) ?? [];
  list.push(example);
  if (list.length > MAX_EXAMPLES * 4) {
    list.sort((a, b) => b.ts - a.ts);
    list.length = MAX_EXAMPLES;
  }
  tally.examples.set(id, list);
}

/** The key under which a rule's possible hits keep their examples. */
export const possibleKey = (id) => `${id}#possible`;

/** The latest hits for a rule (or, with possibleKey(id), its possible hits) that happened before `beforeMs`, newest first. */
export function latestExamples(tally, id, beforeMs = Infinity) {
  return (tally.examples.get(id) ?? [])
    .filter((e) => e.ts < beforeMs)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_EXAMPLES);
}

/**
 * Add one run to the tally.
 * @param rules  [{ id, day, watch: string[], runs, match }] (only dated rules are scanned)
 *
 * A matcher returns a falsy value (no hit), true or a string (a hit: the string is the evidence), or
 * { text, possible: true }: something that looks like the behaviour but cannot be counted as it, such as
 * a stash whose directory could not be worked out, or a time-zone claim found in prose. Those are tallied
 * apart (never in the rate, never in the floor) with their own examples, so they are listed, not lost.
 */
export function addRun(tally, run, rules) {
  const applicable = rules.filter(
    (r) => r.runs === 'any' || r.runs === run.kind,
  );

  const test = (rule, kind, text, ev) => {
    if (text.includes(OWN_FOLDER)) return;
    let evidence;
    try {
      evidence = rule.match(text, {
        ts: ev.ts,
        ev,
        run,
        kind,
        repoDir: tally.repoDir,
      });
    } catch {
      // One bad matcher input must not stop the scan of every other rule or input. The count is kept because the
      // events this input would have counted are missing: the rule-efficacy signal fails when any rule has one.
      tally.errors.set(rule.id, (tally.errors.get(rule.id) ?? 0) + 1);
      return;
    }
    if (!evidence) return;
    const possible = typeof evidence === 'object';
    const shown = possible ? evidence.text : evidence;
    const b = bucket(tally, ev.ts);
    const counts = possible ? b.possible : b.hits;
    counts.set(rule.id, (counts.get(rule.id) ?? 0) + 1);
    if (b.day > rule.day)
      remember(tally, possible ? possibleKey(rule.id) : rule.id, {
        ts: ev.ts,
        ref: `${run.id}:${ev.line}`,
        text: evidenceText(text, shown),
      });
  };

  const watching = (kind) => applicable.filter((r) => r.watch.includes(kind));
  const onShell = watching('shell-command');
  const onAgent = watching('agent-call');
  const onTool = watching('tool-call');
  const onText = watching('assistant-text');

  for (const ev of run.events) {
    const b = bucket(tally, ev.ts);
    b.sessions.add(run.sessionId);
    if (tally.firstTs === null || ev.ts < tally.firstTs) tally.firstTs = ev.ts;
    if (ev.kind !== 'use') continue;
    b.calls += 1;
    if (SHELL_TOOLS.has(ev.name)) b.shell += 1;
    if (AGENT_TOOLS.has(ev.name)) b.agent += 1;
    if (SHELL_TOOLS.has(ev.name) && typeof ev.input?.command === 'string')
      for (const r of onShell) test(r, 'shell-command', ev.input.command, ev);
    if (AGENT_TOOLS.has(ev.name))
      for (const r of onAgent) test(r, 'agent-call', ev.raw ?? '', ev);
    for (const r of onTool) test(r, 'tool-call', ev.raw ?? '', ev);
  }
  // Every text block comes with an assistant event at the same instant, so the session is counted above.
  for (const ev of run.texts)
    for (const r of onText) test(r, 'assistant-text', ev.text, ev);
}

/**
 * What one rule saw in the hours selected by `inWindow(bucket, startMs)`:
 * events, possible hits, calls (all, shell commands, Agent calls), sessions, and days with any activity.
 */
export function measure(tally, id, inWindow) {
  const sessions = new Set();
  const days = new Set();
  let events = 0;
  let possible = 0;
  let calls = 0;
  let shell = 0;
  let agent = 0;
  for (const [hour, b] of tally.hours) {
    if (!inWindow(b, hour * HOUR)) continue;
    events += b.hits.get(id) ?? 0;
    possible += b.possible.get(id) ?? 0;
    calls += b.calls;
    shell += b.shell;
    agent += b.agent;
    for (const s of b.sessions) sessions.add(s);
    if (b.calls > 0 || b.sessions.size > 0) days.add(b.day);
  }
  return {
    events,
    possible,
    calls,
    shell,
    agent,
    sessions: sessions.size,
    days: days.size,
  };
}
