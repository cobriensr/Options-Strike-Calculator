// Signal 1: subagent (and main-session) stalls.
//
// A stall is a stretch of more than STALL_MINUTES of wall time inside one run
// (one transcript: a main session or one subagent) with no progress. Two kinds:
//
//   call gap  A tool call whose result arrives far later, or never.
//   idle gap  No call outstanding, yet the next record is far later.
//
// The question the report answers is what the run was waiting on:
//
//   waiting_on_approval  An approval prompt sat open. Proven by the result
//                        carrying a permission decision made by the owner
//                        (source user_*), or by several runs being released at
//                        the same moment (the owner answering a prompt queue)
//                        when the call itself was not auto-approved by a rule.
//   long_command         A command that simply ran long (auto-approved, or
//                        moved to the background by the harness at 10 minutes).
//   backgrounded         The agent ended its turn on a backgrounded command and
//                        was never woken by the task notice (or waited on the
//                        model right after one).
//   no_call              Nothing running and no reply: a model or harness stall.
//   never_answered       A call that got no result while the run moved on.
//   unclassified         Over the threshold but no evidence either way.
//
// Excluded from the count, reported beside it:
//   asked_owner          AskUserQuestion: the run asked the owner and waited.
//   waiting_by_design    Foreground Agent/Monitor-style waits on a child.
//
// A call with no result and nothing after it is "open": it may still be
// running, or waiting on a prompt, or the session may have ended. It cannot
// be told from a transcript, so it is listed separately and never counted.

import { MINUTE, ctStamp, marketMinutesBetween } from '../lib/time.mjs';
import { commandShape, primaryShape } from '../lib/shapes.mjs';
import { excerpt } from '../lib/redact.mjs';
import { change, minutes, quote, ref, table } from '../lib/format.mjs';
import { IMPLEMENTER, agentLine, isHeredocShape } from '../lib/remedies.mjs';

export const STALL_MINUTES = 10;
/** Results this close together, from different runs, count as one release. */
export const SHARED_PAUSE_MS = 120_000;
/**
 * A release cluster may not stretch past this from its first result. Without a
 * limit, results each two minutes after the last chain together for hours and
 * the "same moment" evidence means nothing. Answering a queue of prompts takes
 * the owner a few minutes at most (the largest real cluster spanned 40 seconds).
 */
export const SHARED_SPAN_MS = 300_000;
/** An idle or unanswered stretch longer than this is an abandoned session, not a stall. */
const ABANDONED_HOURS = 12;
/** An approval wait longer than this was the owner away (asleep, in a meeting), not slow to answer. */
const OWNER_AWAY_HOURS = 6;

const WAITS_BY_DESIGN = new Set([
  'Agent',
  'Task',
  'TaskOutput',
  'Monitor',
  'ScheduleWakeup',
  'Sleep',
]);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/**
 * Tools that can stop for a prompt, so "released together" is evidence for them.
 * Shell commands (allow/ask rules), file edits (ask rules on protected paths,
 * paths outside the project), MCP tools and web fetches (first-use prompts).
 * Read-only tools (Read, Grep, Glob, SendMessage, Skill...) never prompt in this
 * setup, so landing at the same moment as a prompt queue proves nothing for them.
 */
const PROMPTING_TOOLS = new Set([
  'Bash',
  'PowerShell',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
]);
const canPrompt = (name) =>
  PROMPTING_TOOLS.has(name) || String(name).startsWith('mcp__');
const COUNTED_CLASSES = [
  'waiting_on_approval',
  'long_command',
  'backgrounded',
  'no_call',
  'never_answered',
  'unclassified',
];

// Who can wake a run that ended its turn. 'task-notification' is the harness doing its job.
const NUDGES = new Set(['human', 'peer', 'coordinator']);
const REPLY_EXPECTED_FROM = new Set([
  'human',
  'peer',
  'coordinator',
  'task-notification',
]);
/** Records after which the run should have kept going: a tool result, or a message addressed to it. */
const expectsReply = (ev) =>
  ev.kind === 'result' ||
  ev.kind === 'assistant' ||
  (ev.kind === 'user' && REPLY_EXPECTED_FROM.has(ev.origin));

const isOwnerDecision = (pd) =>
  Boolean(pd && typeof pd.source === 'string' && pd.source.startsWith('user'));
const isRuleDecision = (pd) => Boolean(pd && pd.source === 'config');

function describeCall(use) {
  if (!use) return { tool: '?', shape: null, command: null };
  const isShell = SHELL_TOOLS.has(use.name);
  const command = use.input.command ?? use.input.description ?? null;
  return {
    tool: use.name,
    shape:
      isShell && use.input.command ? commandShape(use.input.command) : null,
    command: command ? excerpt(command, 90) : null,
  };
}

function classifyCall({ use, res, shared }) {
  if (use.name === 'AskUserQuestion')
    return {
      class: 'asked_owner',
      evidence: 'the run asked the owner a question',
    };
  if (WAITS_BY_DESIGN.has(use.name))
    return {
      class: 'waiting_by_design',
      evidence: `${use.name} waits on something else`,
    };
  if (!res)
    return {
      class: 'never_answered',
      evidence: 'no result, and the run moved on',
    };
  if (isOwnerDecision(res.pd))
    return {
      class: 'waiting_on_approval',
      evidence: `owner decision recorded (${res.pd.source})`,
    };
  if (shared && !isRuleDecision(res.pd) && canPrompt(use.name)) {
    return {
      class: 'waiting_on_approval',
      evidence: `released together with ${shared - 1} other run(s)`,
    };
  }
  if (res.bgTask || use.input.background || isRuleDecision(res.pd)) {
    return {
      class: 'long_command',
      evidence: res.bgTask
        ? 'moved to the background by the harness'
        : 'auto-approved, ran long',
    };
  }
  // Some runs record no permission decision at all. An ask-rule command always prompts.
  if (
    !res.pd &&
    use.input.command &&
    primaryShape(commandShape(use.input.command)).startsWith('ask-rule:')
  ) {
    return {
      class: 'waiting_on_approval',
      evidence: 'ask-rule command, no decision recorded',
    };
  }
  return { class: 'unclassified', evidence: 'no permission decision recorded' };
}

/** Call gaps for one run: every tool call that started in the window and took longer than the threshold. */
function callGaps(run, { start, end, thresholdMs, now }) {
  const uses = [];
  const useById = new Map();
  const results = new Map();
  for (const ev of run.events) {
    if (ev.kind === 'use') {
      uses.push(ev);
      useById.set(ev.id, ev);
    } else if (ev.kind === 'result' && !results.has(ev.toolUseId))
      results.set(ev.toolUseId, ev);
  }
  const gaps = [];
  const open = [];
  const abandoned = [];
  for (const use of uses) {
    if (use.ts < start || use.ts >= end) continue;
    const res = results.get(use.id) ?? null;
    if (res) {
      if (res.ts - use.ts > thresholdMs)
        gaps.push({ run, use, res, startMs: use.ts, endMs: res.ts });
      continue;
    }
    // No result. Find the next record that is not a sibling call's result.
    const sibling = (e) =>
      Boolean(use.msgId) &&
      ((e.kind === 'use' && e.msgId === use.msgId) ||
        (e.kind === 'result' && useById.get(e.toolUseId)?.msgId === use.msgId));
    const next = run.events.find((e) => e.line > use.line && !sibling(e));
    if (next) {
      const span = next.ts - use.ts;
      if (span <= thresholdMs) continue;
      if (span > ABANDONED_HOURS * 60 * MINUTE)
        abandoned.push({ run, use, startMs: use.ts, endMs: next.ts });
      else gaps.push({ run, use, res: null, startMs: use.ts, endMs: next.ts });
    } else if (now - use.ts > ABANDONED_HOURS * 60 * MINUTE) {
      abandoned.push({ run, use, startMs: use.ts, endMs: now });
    } else if (now - use.ts > thresholdMs) {
      open.push({ run, use, startMs: use.ts, endMs: now });
    }
  }
  return { gaps, open, abandoned };
}

/** Stretches with no call outstanding and no reply. */
function idleGaps(run, { start, end, thresholdMs }) {
  const found = [];
  const outstanding = new Set();
  let lastCall = null; // the most recently finished or started call: { bg }
  let prev = null;
  let prevOutstanding = 0;
  const useById = new Map();
  for (const ev of run.events) {
    if (
      prev &&
      prevOutstanding === 0 &&
      ev.ts - prev.ts > thresholdMs &&
      prev.ts >= start &&
      prev.ts < end
    ) {
      const span = ev.ts - prev.ts;
      const endedTurn =
        prev.kind === 'assistant' && prev.stopReason === 'end_turn';
      const bg = Boolean(lastCall?.bg);
      if (span <= ABANDONED_HOURS * 60 * MINUTE) {
        if (endedTurn) {
          // Waiting for a task notice is by design; a person or peer having to nudge the run is not.
          if (bg && NUDGES.has(ev.origin) && ev.kind === 'user')
            found.push({
              run,
              class: 'backgrounded',
              startMs: prev.ts,
              endMs: ev.ts,
              from: prev,
              to: ev,
            });
        } else if (expectsReply(prev)) {
          found.push({
            run,
            class: bg ? 'backgrounded' : 'no_call',
            startMs: prev.ts,
            endMs: ev.ts,
            from: prev,
            to: ev,
          });
        }
      }
    }
    if (ev.kind === 'use') {
      outstanding.add(ev.id);
      useById.set(ev.id, ev);
      lastCall = { bg: Boolean(ev.input.background) };
    } else if (ev.kind === 'result') {
      outstanding.delete(ev.toolUseId);
      const use = useById.get(ev.toolUseId);
      lastCall = { bg: ev.bgTask || Boolean(use?.input.background) };
    }
    prev = ev;
    prevOutstanding = outstanding.size;
  }
  return found;
}

/** Mark call gaps whose results landed together across runs. */
function markSharedReleases(candidates) {
  const byEnd = [...candidates].sort((a, b) => a.endMs - b.endMs);
  let cluster = [];
  let clusterNo = 0;
  // Close the cluster when the chain breaks (more than SHARED_PAUSE_MS since the last result)
  // or when it has stretched more than SHARED_SPAN_MS from its first.
  const flush = () => {
    const runs = new Set(cluster.map((c) => c.run.id));
    if (runs.size >= 2) {
      clusterNo += 1;
      for (const c of cluster) {
        c.shared = runs.size;
        c.cluster = clusterNo;
      }
    }
    cluster = [];
  };
  for (const c of byEnd) {
    if (
      cluster.length &&
      (c.endMs - cluster.at(-1).endMs > SHARED_PAUSE_MS ||
        c.endMs - cluster[0].endMs > SHARED_SPAN_MS)
    )
      flush();
    cluster.push(c);
  }
  if (cluster.length) flush();
}

/** Parallel calls from one assistant turn come back together: keep the one that explains the wait. */
function collapseSiblings(gaps) {
  const groups = new Map();
  for (const g of gaps) {
    const key = g.use.msgId
      ? `${g.run.id}|${g.use.msgId}`
      : `${g.run.id}|${g.use.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  }
  const kept = [];
  for (const members of groups.values()) {
    const best =
      members.find((g) => g.res && isOwnerDecision(g.res.pd)) ??
      members.reduce((a, b) =>
        b.endMs - b.startMs > a.endMs - a.startMs ? b : a,
      );
    best.siblings = members.length - 1;
    kept.push(best);
  }
  return kept;
}

function toStall(g, cls) {
  const minutes = (g.endMs - g.startMs) / MINUTE;
  const call = g.use
    ? describeCall(g.use)
    : { tool: null, shape: null, command: null };
  return {
    class: cls.class,
    evidence: cls.evidence,
    minutes: Math.round(minutes * 10) / 10,
    startMs: g.startMs,
    endMs: g.endMs,
    marketMinutes: Math.round(marketMinutesBetween(g.startMs, g.endMs)),
    run: g.run.id,
    runKind: g.run.kind,
    agentType: g.run.agentType,
    agentName: g.run.name,
    tool: call.tool,
    shape: call.shape,
    command: call.command,
    siblings: g.siblings ?? 0,
    shared: g.shared ?? 0,
    cluster: g.cluster ?? null,
    ref: g.use ? `${g.run.id}:${g.use.line}` : `${g.run.id}:${g.from.line}`,
    resultRef: g.res
      ? `${g.run.id}:${g.res.line}`
      : g.to
        ? `${g.run.id}:${g.to.line}`
        : null,
  };
}

/** Overlapping [start, end] intervals merged into disjoint ones. */
function mergeIntervals(list) {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Wall-clock minutes that at least one of these stalls was waiting, and how many
 * of those fall inside market hours. Runs waiting at the same moment count once;
 * `minutes` summed over stalls is agent time and can exceed the clock.
 */
function wallOf(stallList) {
  const merged = mergeIntervals(stallList.map((s) => [s.startMs, s.endMs]));
  return {
    wallMinutes: Math.round(
      merged.reduce((n, [a, b]) => n + (b - a) / MINUTE, 0),
    ),
    marketMinutes: Math.round(
      merged.reduce((n, [a, b]) => n + marketMinutesBetween(a, b), 0),
    ),
  };
}

const bucket = (list) => ({
  count: list.length,
  minutes: Math.round(list.reduce((n, s) => n + s.minutes, 0)),
  marketCount: list.filter((s) => s.marketMinutes > 0).length,
  ...wallOf(list),
});

/**
 * How long auto-approved shell calls ran. They never waited on a prompt, so this
 * is pure command runtime: the yardstick for how much of an approval wait could
 * have been the command itself. Only calls alone in their assistant turn count:
 * a call issued in parallel with one that waited on a prompt is handed its result
 * only when the slow sibling finishes, so its time is the sibling's, not its own.
 */
function shellRuntimes(runs, { start, end }) {
  const minutesList = [];
  for (const run of runs) {
    const perTurn = new Map();
    for (const ev of run.events)
      if (ev.kind === 'use')
        perTurn.set(ev.msgId, (perTurn.get(ev.msgId) ?? 0) + 1);
    const uses = new Map();
    for (const ev of run.events) {
      if (
        ev.kind === 'use' &&
        SHELL_TOOLS.has(ev.name) &&
        ev.ts >= start &&
        ev.ts < end &&
        (!ev.msgId || perTurn.get(ev.msgId) === 1)
      )
        uses.set(ev.id, ev);
      else if (
        ev.kind === 'result' &&
        isRuleDecision(ev.pd) &&
        uses.has(ev.toolUseId)
      )
        minutesList.push((ev.ts - uses.get(ev.toolUseId).ts) / MINUTE);
    }
  }
  minutesList.sort((a, b) => a - b);
  const n = minutesList.length;
  return {
    calls: n,
    p99Minutes: n
      ? Math.round(minutesList[Math.max(0, Math.ceil(n * 0.99) - 1)] * 10) / 10
      : 0,
    maxMinutes: n ? Math.round(minutesList[n - 1] * 10) / 10 : 0,
  };
}

const isShellShape = (use) =>
  SHELL_TOOLS.has(use.name) && use.input.command
    ? commandShape(use.input.command)
    : null;

/**
 * @param runs   runs from lib/transcripts.mjs
 * @param window { start, end } epoch ms; a stall belongs to the window its wait began in
 * @param opts   { now, thresholdMinutes }
 */
export function stalls(
  runs,
  window,
  { now = Date.now(), thresholdMinutes = STALL_MINUTES } = {},
) {
  const thresholdMs = thresholdMinutes * MINUTE;
  const args = { start: window.start, end: window.end, thresholdMs, now };

  let gaps = [];
  const open = [];
  const abandoned = [];
  const idle = [];
  for (const run of runs) {
    const c = callGaps(run, args);
    gaps.push(...c.gaps);
    open.push(...c.open);
    abandoned.push(...c.abandoned);
    idle.push(...idleGaps(run, args));
  }
  markSharedReleases(gaps);
  gaps = collapseSiblings(gaps);

  const all = [];
  for (const g of gaps)
    all.push(
      toStall(
        g,
        classifyCall({ use: g.use, res: g.res, shared: g.shared ?? 0 }),
      ),
    );
  for (const g of idle)
    all.push(
      toStall(g, {
        class: g.class,
        evidence:
          g.class === 'backgrounded'
            ? 'turn ended on a backgrounded command; the task notice never woke the run'
            : 'no call running and no reply',
      }),
    );

  const counted = all.filter((s) => COUNTED_CLASSES.includes(s.class));
  const excluded = { asked_owner: 0, waiting_by_design: 0 };
  for (const s of all) if (s.class in excluded) excluded[s.class] += 1;

  const byClass = Object.fromEntries(
    COUNTED_CLASSES.map((c) => [
      c,
      bucket(counted.filter((s) => s.class === c)),
    ]),
  );

  // The approval figures the report leads with. Wall-clock and market-hours first;
  // waits over OWNER_AWAY_HOURS (overnight) are split out as the owner being away.
  const approvals = counted.filter((s) => s.class === 'waiting_on_approval');
  const awayMs = OWNER_AWAY_HOURS * 60 * MINUTE;
  const away = approvals.filter((s) => s.endMs - s.startMs > awayMs);
  const attended = approvals.filter((s) => s.endMs - s.startMs <= awayMs);
  const approval = {
    ...bucket(approvals),
    away: bucket(away),
    attended: bucket(attended),
  };

  const shapeAgg = new Map();
  for (const s of counted) {
    if (s.class !== 'waiting_on_approval') continue;
    const key = s.shape ? primaryShape(s.shape) : (s.tool ?? 'unknown');
    const a = shapeAgg.get(key) ?? { shape: key, count: 0, minutes: 0 };
    a.count += 1;
    a.minutes += s.minutes;
    shapeAgg.set(key, a);
  }
  const approvalShapes = [...shapeAgg.values()]
    .map((a) => ({ ...a, minutes: Math.round(a.minutes) }))
    .sort((a, b) => b.minutes - a.minutes);

  // Runs released at the same moment are one event: show the longest of them once.
  const seenClusters = new Set();
  const examples = [];
  for (const s of [...counted].sort((a, b) => b.minutes - a.minutes)) {
    if (s.cluster !== null) {
      if (seenClusters.has(s.cluster)) continue;
      seenClusters.add(s.cluster);
    }
    examples.push(s);
    if (examples.length === 3) break;
  }
  return {
    signal: 'stalls',
    thresholdMinutes,
    count: counted.length,
    minutes: Math.round(counted.reduce((n, s) => n + s.minutes, 0)),
    ...wallOf(counted),
    byClass,
    approval,
    runtime: shellRuntimes(runs, window),
    excluded,
    approvalShapes,
    open: open.map((o) => {
      const shape = isShellShape(o.use);
      return {
        run: o.run.id,
        tool: o.use.name,
        shape,
        // An ask-rule command always prompts, so one with no result is most likely a prompt nobody answered.
        probablePrompt: Boolean(
          shape && primaryShape(shape).startsWith('ask-rule:'),
        ),
        ageMinutes: Math.round((now - o.startMs) / MINUTE),
        ref: `${o.run.id}:${o.use.line}`,
      };
    }),
    abandoned: abandoned.map((a) => ({
      run: a.run.id,
      tool: a.use.name,
      minutes: Math.round((a.endMs - a.startMs) / MINUTE),
      ref: `${a.run.id}:${a.use.line}`,
    })),
    examples,
    all: counted,
  };
}

const CLASS_LABEL = {
  waiting_on_approval: 'Waiting on approval',
  long_command: 'Long-running command',
  backgrounded: 'Backgrounded command, never woken',
  no_call: 'Nothing running, no reply',
  never_answered: 'Call never answered',
  unclassified: 'Over threshold, no evidence either way',
};

function approvalLines(c, p) {
  const a = c.approval;
  const pa = p.approval;
  const lines = ['### Waiting on approval', ''];
  if (a.count === 0) {
    lines.push('None this window.');
  } else {
    lines.push(
      `**${minutes(a.marketMinutes)} inside market hours** (08:30-15:00 CT, Mon-Fri) and **${minutes(a.wallMinutes)} of wall-clock time**, from ${a.count} waits. Last window: ${minutes(pa.marketMinutes)} inside market hours, ${minutes(pa.wallMinutes)} wall-clock, ${pa.count} waits.`,
    );
    lines.push('');
    lines.push(
      `- Owner away: ${a.away.count} waits over ${OWNER_AWAY_HOURS} h (overnight) make up ${minutes(a.away.wallMinutes)} of that wall-clock time, ${minutes(a.away.marketMinutes)} of it inside market hours. The other ${a.attended.count} waits: ${minutes(a.attended.wallMinutes)} wall-clock, ${minutes(a.attended.marketMinutes)} inside market hours.`,
    );
    lines.push(
      `- Agent time, summed across runs: ${minutes(a.minutes)}. Runs waiting at the same moment each count, so this is a detail, not a cost.`,
    );
  }
  lines.push(
    `- These are upper bounds. No record separates a command's runtime from the owner's prompt wait, so time the command ran after approval is counted too. Auto-approved shell calls never prompted: they ran p99 ${c.runtime.p99Minutes} min and at most ${c.runtime.maxMinutes} min (${c.runtime.calls} calls), so a wait far beyond that was the prompt.`,
  );
  lines.push('');
  if (c.approvalShapes.length) {
    lines.push(
      'The shape of the command says why it prompted; the fix is a permission rule or a command form that does not prompt.',
    );
    lines.push('');
    const prevShapes = new Map(p.approvalShapes.map((s) => [s.shape, s]));
    lines.push(
      table(
        ['Command shape', 'This window (count / agent time)', 'Last window'],
        c.approvalShapes.map((s) => [
          s.shape,
          `${s.count} / ${minutes(s.minutes)}`,
          prevShapes.has(s.shape)
            ? `${prevShapes.get(s.shape).count} / ${minutes(prevShapes.get(s.shape).minutes)}`
            : '0',
        ]),
      ),
    );
    lines.push('');
  }
  return lines;
}

function renderStalls(c, p) {
  const lines = [
    `More than ${c.thresholdMinutes} minutes of wall time inside one run with no progress: **${change(c.count, p.count)} stalls** this window, ${minutes(c.wallMinutes)} of wall-clock time (last window ${minutes(p.wallMinutes)}).`,
    '',
  ];
  lines.push(...approvalLines(c, p));

  lines.push('### All stalls by what the run was waiting on');
  lines.push('');
  lines.push(
    table(
      [
        'What the run was waiting on',
        'Count',
        'Wall-clock',
        'Agent time',
        'Overlapping market hours',
        'Last window (count / wall-clock)',
      ],
      Object.keys(CLASS_LABEL).map((k) => [
        CLASS_LABEL[k],
        c.byClass[k].count,
        minutes(c.byClass[k].wallMinutes),
        minutes(c.byClass[k].minutes),
        c.byClass[k].marketCount,
        `${p.byClass[k].count} / ${minutes(p.byClass[k].wallMinutes)}`,
      ]),
    ),
  );
  lines.push('');

  lines.push('### Three worst');
  lines.push('');
  if (c.examples.length === 0) lines.push('None over the threshold.');
  c.examples.forEach((s, i) => {
    const who =
      s.runKind === 'main'
        ? 'main session'
        : `${s.agentType}${s.agentName && s.agentName !== s.agentType ? ` (${s.agentName})` : ''}`;
    const what = s.tool
      ? `${s.tool}${s.shape ? ` [${s.shape}]` : ''} ${quote(s.command)}. `
      : '';
    const shared =
      s.shared >= 2 && !s.evidence.includes('released together')
        ? `; released together with ${s.shared - 1} other run(s)`
        : '';
    lines.push(
      `${i + 1}. **${minutes(s.minutes)}**, ${CLASS_LABEL[s.class].toLowerCase()}, ${who}, from ${ctStamp(s.startMs)}${s.marketMinutes ? ` (${s.marketMinutes} min inside market hours)` : ''}. ${what}${s.evidence}${shared}. ${ref(s.ref)}`,
    );
  });
  lines.push('');

  lines.push('### Not counted');
  lines.push('');
  lines.push(
    `- Asked the owner a question and waited: ${c.excluded.asked_owner} (last window ${p.excluded.asked_owner}).`,
  );
  lines.push(
    `- Waited on a foreground child agent or monitor, by design: ${c.excluded.waiting_by_design} (last window ${p.excluded.waiting_by_design}).`,
  );
  lines.push(
    `- Abandoned sessions (a call or idle stretch over ${ABANDONED_HOURS} h, then the session resumed or never did): ${c.abandoned.length}.`,
  );
  for (const a of c.abandoned.slice(0, 5))
    lines.push(`  - ${a.tool}, ${minutes(a.minutes)}: ${ref(a.ref)}`);
  if (c.open.length) {
    lines.push(
      `- Open at read time, ${c.open.length}: a call with no result and nothing after it. It may still be running, waiting on a prompt, or its session may have ended; a transcript cannot say which.`,
    );
    for (const o of c.open.slice(0, 5)) {
      const note = o.probablePrompt
        ? ' (an ask-rule command: probably an unanswered prompt)'
        : '';
      lines.push(
        `  - ${o.tool}${o.shape ? ` [${o.shape}]` : ''}, open ${minutes(o.ageMinutes)}${note}: ${ref(o.ref)}`,
      );
    }
  } else {
    lines.push('- Open at read time: none.');
  }
  lines.push('');
  lines.push(
    `How a wait is classified: an owner decision recorded on the tool result (\`user_*\`) proves an approval prompt. Where none is recorded, results from two or more runs landing within two minutes of each other (a cluster spans at most ${SHARED_SPAN_MS / MINUTE} minutes) count as the owner answering a prompt queue, if the tool can prompt and a rule did not auto-approve the call. Parallel calls from one turn return together and are collapsed into one stall. "Nothing running, no reply" over several hours in a main session can also be the machine asleep.`,
  );
  lines.push('');
  return lines.join('\n');
}

/** Waits of one kind that must happen in the window before a standing line is proposed for them. */
export const PROPOSE_MIN_WAITS = 3;

/** How often the ask-rule line (no ask-rule commands in market hours) was broken, counted by when the wait started. */
function askRuleHit(f) {
  const head = `${f.started} of the ${f.all.count} waits started in market hours, which that line forbids`;
  if (!f.ranInto) return head;
  return `${head}, and ${f.ranInto} more ${f.ranInto === 1 ? 'was' : 'were'} issued earlier and had not finished by the open`;
}

// Approval-wait families that have a standing line to propose, matched on the primary command shape.
const WAIT_FAMILIES = [
  {
    key: 'write-not-heredoc',
    label: 'a heredoc command',
    matches: isHeredocShape,
    hit: (f) => `all ${f.all.count} waits still happened`,
  },
  {
    key: 'ask-rule',
    label: 'an ask-rule command',
    matches: (shape) => shape.startsWith('ask-rule:'),
    hit: askRuleHit,
  },
];

const refsOf = (rows) =>
  [...rows]
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 3)
    .map((s) => s.ref);

/**
 * The figures for one family of approval waits, led by wall-clock time (overlapping waits
 * counted once) and the part of it inside market hours. Summed agent time is not used: runs
 * waiting at the same moment each count, so it overstates (two overnight waits released
 * together were 75% of the sum for the heredoc family). Waits over OWNER_AWAY_HOURS are the
 * owner away and are split out.
 */
function familyFigures(stalled) {
  const awayMs = OWNER_AWAY_HOURS * 60 * MINUTE;
  // `started` is the waits issued during market hours, which the ask-rule line forbids. `ranInto` is the others that
  // overlapped them: issued earlier (overnight) and still waiting at the open, which the line does not forbid.
  const started = stalled.filter(
    (s) => marketMinutesBetween(s.startMs, s.startMs + MINUTE) > 0,
  ).length;
  return {
    all: bucket(stalled),
    away: bucket(stalled.filter((s) => s.endMs - s.startMs > awayMs)),
    started,
    ranInto: stalled.filter((s) => s.marketMinutes > 0).length - started,
  };
}

function waitLine(label, f, before) {
  const head = `${f.all.count} approval waits on ${label} this window: ${minutes(f.all.wallMinutes)} of wall-clock time, ${minutes(f.all.marketMinutes)} of it inside market hours (last window ${before} waits).`;
  if (f.away.count === 0)
    return `${head} None was a wait over ${OWNER_AWAY_HOURS} h with the owner away.`;
  const one = f.away.count === 1;
  return `${head} ${f.away.count} of them ${one ? 'was a wait' : 'were waits'} over ${OWNER_AWAY_HOURS} h with the owner away, which ${one ? 'makes' : 'make'} up ${minutes(f.away.wallMinutes)} of the wall-clock time and ${minutes(f.away.marketMinutes)} of the market-hours time.`;
}

/**
 * A standing line for the implementer definition when a kind of wait repeats and the
 * file does not already say it. A rule that is written down and still waited on is a
 * note that says it was still hit, not a second copy. Waits with no cause in the transcript
 * get no proposal.
 */
function propose(c, p, review, ctx) {
  const proposals = [];
  const notes = [];
  const offer = (key, summary, hit, evidence, refs) => {
    const out = agentLine(key, ctx, { evidence, refs, review });
    if (out.proposal) proposals.push(out.proposal);
    else
      notes.push(
        `${summary}; ${IMPLEMENTER} already says so (line ${out.covered.line}) and was still hit: ${hit}. No second copy is proposed.`,
      );
  };

  for (const family of WAIT_FAMILIES) {
    const count = c.approvalShapes
      .filter((s) => family.matches(s.shape))
      .reduce((n, s) => n + s.count, 0);
    if (count < PROPOSE_MIN_WAITS) continue;
    const before = p.approvalShapes
      .filter((s) => family.matches(s.shape))
      .reduce((n, s) => n + s.count, 0);
    const stalled = c.all.filter(
      (s) =>
        s.class === 'waiting_on_approval' &&
        s.shape &&
        family.matches(primaryShape(s.shape)),
    );
    const figures = familyFigures(stalled);
    const line = waitLine(family.label, figures, before);
    offer(
      family.key,
      `${figures.all.count} approval waits on ${family.label} (${minutes(figures.all.wallMinutes)} wall-clock, ${minutes(figures.all.marketMinutes)} inside market hours)`,
      family.hit(figures),
      [line],
      refsOf(stalled),
    );
  }

  const bg = c.byClass.backgrounded;
  if (bg.count >= PROPOSE_MIN_WAITS) {
    const evidence = [
      `${bg.count} runs ended a turn on a backgrounded command and were never woken (${minutes(bg.wallMinutes)} wall-clock, ${minutes(bg.marketMinutes)} of it inside market hours; last window ${p.byClass.backgrounded.count}).`,
    ];
    offer(
      'poll-background',
      `${bg.count} runs left asleep after backgrounding a command (${minutes(bg.wallMinutes)} wall-clock)`,
      `${bg.count} runs were still left asleep`,
      evidence,
      refsOf(c.all.filter((s) => s.class === 'backgrounded')),
    );
  }

  const idle = c.byClass.no_call;
  if (idle.count > 0)
    notes.push(
      `${idle.count} stalls with nothing running and no reply (${minutes(idle.wallMinutes)} wall-clock): the transcript shows no cause a rule could address, so nothing is proposed for them.`,
    );
  if (proposals.length === 0 && notes.length === 0)
    notes.push(
      `${c.count} stalls; no kind of approval wait or backgrounded run reached the ${PROPOSE_MIN_WAITS} needed to propose a standing line.`,
    );
  return { proposals, notes };
}

export const signal = {
  name: 'stalls',
  title: 'Subagent stalls',
  run: (runs, window, ctx) => stalls(runs, window, { now: ctx.now }),
  render: renderStalls,
  propose,
  slim: (r) => ({ ...r, all: undefined }),
};
