// Signal 2: owner corrections.
//
// Messages the owner typed that redirect or undo the agent's work. The headline
// count uses only the spec's wording: "no" / "I mean", "stop", "why did", and a
// repeated "status" (the second ask in a session onwards). Matching is by
// wording, so it is a lead, not a verdict: the report quotes the message.
//
// Two further kinds are reported on their own row and never added to the
// headline: "undo / revert" and "try again". They are worth seeing (a retry
// usually follows an interruption or an API error) but the spec does not list
// them, and summing them in made seven of eight hits one phrase.
//
// Counted: owner messages in main sessions, including ones typed while the
// agent was mid-turn (queued commands). Subagent prompts, peer messages and
// task notices are not the owner.

import { excerpt } from '../lib/redact.mjs';
import { change, quote, ref, table } from '../lib/format.mjs';
import { ctStamp } from '../lib/time.mjs';
import { newFileDiff } from '../lib/diff.mjs';

/** Headline kinds: category, weight (how clearly it is a correction), pattern. First match wins. */
const HEADLINE_PATTERNS = [
  ['stop', 4, /^\s*stop\b|\bstop (?:doing|that|it|what)\b/i],
  [
    'redirect',
    3,
    /^\s*(?:no|nope|nah)\b[\s,.!:-]|\bno,? i (?:mean|meant)\b|^\s*i (?:mean|meant)\b|\bthat'?s not what\b|\bnot what i (?:asked|meant|said|wanted)\b/i,
  ],
  ['why', 3, /^\s*why did\b|\bwhy did (?:you|it|we)\b/i],
  [
    'status',
    1,
    /^\s*(?:status|staus|stats?|update|any (?:news|updates?)|where (?:are|do) we|so,? what'?s (?:left|next)|what'?s (?:the )?status|how'?s it going|are you (?:stuck|there|alive))\W*$/i,
  ],
];

/** Reported apart, never in the headline. Checked after the headline kinds. */
const OTHER_PATTERNS = [
  [
    'undo',
    2,
    /\b(?:undo|revert (?:that|it|this|those)|roll ?back|put (?:it|that|them) back|go back to)\b/i,
  ],
  [
    'retry',
    1,
    /^\s*(?:try again|again|retry|do it again|that didn'?t work)\b/i,
  ],
];

const HEAD = 300; // only the start of a long message is matched; a pasted block is not a correction

export function classifyMessage(text) {
  const head = String(text ?? '').slice(0, HEAD);
  for (const [category, weight, re] of HEADLINE_PATTERNS)
    if (re.test(head)) return { category, weight, headline: true };
  for (const [category, weight, re] of OTHER_PATTERNS)
    if (re.test(head)) return { category, weight, headline: false };
  return null;
}

/**
 * @param runs   runs from lib/transcripts.mjs
 * @param window { start, end } epoch ms
 */
export function corrections(runs, window) {
  const hits = [];
  let humanMessages = 0;
  const sessionsSeen = new Set();
  for (const run of runs) {
    if (run.kind !== 'main') continue;
    for (const ev of run.events) {
      if (ev.kind !== 'user' || ev.origin !== 'human') continue;
      if (ev.ts < window.start || ev.ts >= window.end) continue;
      humanMessages += 1;
      sessionsSeen.add(run.sessionId);
      const c = classifyMessage(ev.text);
      if (c)
        hits.push({
          ...c,
          ts: ev.ts,
          run: run.id,
          sessionId: run.sessionId,
          line: ev.line,
          text: ev.text,
        });
    }
  }

  // "Status" once is a question. Asked again in the same session it means the agent was
  // not reporting on its own: count from the second ask, not the first.
  const seenStatus = new Map();
  const counted = [];
  const other = [];
  for (const h of [...hits].sort((a, b) => a.ts - b.ts)) {
    if (!h.headline) {
      other.push(h);
      continue;
    }
    if (h.category === 'status') {
      const n = (seenStatus.get(h.sessionId) ?? 0) + 1;
      seenStatus.set(h.sessionId, n);
      if (n < 2) continue;
    }
    counted.push(h);
  }

  const byCategory = {};
  for (const [category] of HEADLINE_PATTERNS) byCategory[category] = 0;
  for (const h of counted) byCategory[h.category] += 1;
  const also = {};
  for (const [category] of OTHER_PATTERNS) also[category] = 0;
  for (const h of other) also[h.category] += 1;

  const examples = [...counted]
    .sort((a, b) => b.weight - a.weight || b.ts - a.ts)
    .slice(0, 3)
    .map((h) => ({
      category: h.category,
      ts: h.ts,
      ref: `${h.run}:${h.line}`,
      text: excerpt(h.text, 160),
    }));

  return {
    signal: 'corrections',
    count: counted.length,
    humanMessages,
    sessions: sessionsSeen.size,
    per100Messages: humanMessages
      ? Math.round((counted.length / humanMessages) * 1000) / 10
      : 0,
    byCategory,
    also,
    alsoCount: other.length,
    examples,
  };
}

function render(c, p) {
  const lines = [];
  lines.push(
    `Owner messages that redirect or undo, by the spec's wording ("no" / "I mean", "stop", "why did", a repeated "status"). **${change(c.count, p.count)}** out of ${c.humanMessages} owner messages in ${c.sessions} session(s) (${c.per100Messages} per 100; last window ${p.per100Messages} per 100). Messages typed while an agent was mid-turn are included.`,
  );
  lines.push('');
  lines.push(
    table(
      ['Kind', 'This window', 'Last window'],
      Object.keys(c.byCategory).map((k) => [
        k,
        c.byCategory[k],
        p.byCategory[k] ?? 0,
      ]),
    ),
  );
  lines.push('');
  lines.push(
    `Also seen, not in the count above: **${c.also.retry} "try again"** (last window ${p.also.retry}) and **${c.also.undo} undo / revert** (last window ${p.also.undo}). A retry usually follows an interruption or an API error.`,
  );
  lines.push('');
  lines.push('### Three worst');
  lines.push('');
  if (c.examples.length === 0) lines.push('None.');
  c.examples.forEach((e, i) =>
    lines.push(
      `${i + 1}. **${e.category}**, ${ctStamp(e.ts)}: ${quote(e.text)} ${ref(e.ref)}`,
    ),
  );
  lines.push('');
  lines.push(
    '"status" counts from the second ask in a session. Wording matches are leads: read the quote.',
  );
  lines.push('');
  return lines.join('\n');
}

/** Headline corrections in the window before a memory stub is offered: fewer is a few messages, not a pattern. */
export const PROPOSE_MIN = 3;

const MEMORY_STUB = (c, quoted) =>
  [
    '---',
    'name: <slug>',
    'description: "<one line the index shows>"',
    'metadata:',
    '  type: feedback',
    '---',
    '',
    '<the rule, in one sentence>',
    '',
    `**Why:** the owner corrected the agent ${c.count} times in one week (${Object.entries(
      c.byCategory,
    )
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k} ${n}`)
      .join(', ')}). The worst:`,
    ...quoted.map((q) => `- ${q}`),
    '**How to apply:** <when it applies, and what to do instead>',
  ].join('\n');

/**
 * Wording matches are leads, not rules: from PROPOSE_MIN headline corrections a week, a memory
 * stub quotes the worst ones and leaves the rule for the approval session to draft.
 */
function propose(c, p, review, ctx) {
  if (c.count < PROPOSE_MIN) {
    const apart = c.alsoCount
      ? ` ${c.also.retry} "try again" and ${c.also.undo} undo are reported apart and never proposed from.`
      : '';
    return {
      proposals: [],
      notes: [
        `${c.count} correction${c.count === 1 ? '' : 's'} in ${c.humanMessages} owner messages, under the ${PROPOSE_MIN} that start to look like a pattern, so nothing is proposed.${apart}`,
      ],
    };
  }
  const target = ctx.memoryPath('feedback_<slug>.md');
  const quoted = c.examples.map(
    (e) => `${e.category}, ${ctStamp(e.ts)}: ${quote(e.text)}`,
  );
  return {
    proposals: [
      {
        id: 'corrections:memory-stub',
        kind: 'memory',
        action: 'create',
        target,
        title: `Turn this week's ${c.count} owner corrections into a feedback memory`,
        why: `The owner redirected or stopped the agent ${c.count} times this window (${c.per100Messages} per 100 owner messages; last window ${p.count}). Matching on wording only finds leads, so the rule is not drafted here: read the quotes and the report, then write it.`,
        evidence: [
          `${c.count} headline corrections in ${c.humanMessages} owner messages across ${c.sessions} sessions (last window ${p.count}).`,
          ...quoted,
        ],
        refs: c.examples.map((e) => e.ref),
        diff: newFileDiff(target, MEMORY_STUB(c, quoted)),
        followUp: [
          'Add a one-line pointer to `MEMORY.md` under "Workflow & feedback".',
          'If a memory file already covers it, extend that file instead (`agents-md` skill, section 1).',
        ],
      },
    ],
    notes: [],
  };
}

export const signal = {
  name: 'corrections',
  title: 'Owner corrections',
  run: (runs, window) => corrections(runs, window),
  render,
  propose,
  slim: (r) => r,
};
