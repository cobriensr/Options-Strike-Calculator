// Signal 3: repeated manual sequences.
//
// The same normalised shell pattern typed REPEAT_MIN or more times in the
// window, across SESSIONS_MIN or more sessions, is a step that wants a script or
// an agent definition. Only shell calls (Bash, PowerShell) are patterned:
// Read/Edit/Grep and friends are the baseline of every session, and MCP and
// SendMessage calls repeat with different arguments each time.
//
// Patterns that are only looking around (git status, ls, cat, grep ...) are
// dropped by repeatPattern(); see lib/shapes.mjs.

import { repeatPattern } from '../lib/shapes.mjs';
import { excerpt } from '../lib/redact.mjs';
import { change, quote, ref, table } from '../lib/format.mjs';
import { IMPLEMENTER, agentLine, isHeredocWrite } from '../lib/remedies.mjs';

export const REPEAT_MIN = 5;
export const SESSIONS_MIN = 2;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * @param runs   runs from lib/transcripts.mjs
 * @param window { start, end } epoch ms
 */
export function repeats(runs, window) {
  const patterns = new Map();
  let shellCalls = 0;
  for (const run of runs) {
    for (const ev of run.events) {
      if (ev.kind !== 'use' || !SHELL_TOOLS.has(ev.name) || !ev.input.command)
        continue;
      if (ev.ts < window.start || ev.ts >= window.end) continue;
      shellCalls += 1;
      const pattern = repeatPattern(ev.input.command);
      if (!pattern) continue;
      const p = patterns.get(pattern) ?? {
        pattern,
        count: 0,
        sessions: new Set(),
        refs: [],
        sample: ev.input.command,
      };
      p.count += 1;
      p.sessions.add(run.sessionId);
      if (p.refs.length < 3) p.refs.push(`${run.id}:${ev.line}`);
      patterns.set(pattern, p);
    }
  }
  const repeated = [...patterns.values()]
    .filter((p) => p.count >= REPEAT_MIN && p.sessions.size >= SESSIONS_MIN)
    .sort((a, b) => b.count - a.count)
    .map((p) => ({
      pattern: p.pattern,
      count: p.count,
      sessions: p.sessions.size,
      refs: p.refs,
      sample: excerpt(p.sample, 140),
    }));
  return {
    signal: 'repeats',
    count: repeated.length,
    totalRepeatedCalls: repeated.reduce((n, p) => n + p.count, 0),
    shellCalls,
    distinctPatterns: patterns.size,
    examples: repeated.slice(0, 3),
    all: repeated,
  };
}

function render(c, p) {
  const lines = [];
  lines.push(
    `A normalised shell pattern used ${REPEAT_MIN} or more times in ${SESSIONS_MIN} or more sessions. **${change(c.count, p.count)} patterns**, ${c.totalRepeatedCalls} calls of ${c.shellCalls} shell calls (last window ${p.totalRepeatedCalls} of ${p.shellCalls}).`,
  );
  lines.push('');
  const prevByPattern = new Map(p.all.map((x) => [x.pattern, x]));
  lines.push(
    table(
      ['Pattern', 'This window (calls / sessions)', 'Last window'],
      c.all
        .slice(0, 10)
        .map((x) => [
          x.pattern,
          `${x.count} / ${x.sessions}`,
          prevByPattern.has(x.pattern)
            ? `${prevByPattern.get(x.pattern).count} / ${prevByPattern.get(x.pattern).sessions}`
            : '0',
        ]),
    ),
  );
  lines.push('');
  lines.push('### Three worst');
  lines.push('');
  if (c.examples.length === 0) lines.push('None.');
  c.examples.forEach((x, i) =>
    lines.push(
      `${i + 1}. **${x.count}x in ${x.sessions} sessions**, \`${x.pattern}\`. Sample: ${quote(x.sample)} First seen at ${x.refs.map(ref).join(', ')}`,
    ),
  );
  lines.push('');
  lines.push(
    'Only Bash and PowerShell calls are patterned; calls that only look around (git status, ls, cat, grep) are ignored, as are Read, Edit, Grep and MCP calls.',
  );
  lines.push('');
  return lines.join('\n');
}

/**
 * One proposal at most: a heredoc that writes a file is a step the Write tool does, and an
 * agent definition can say so. Other repeated sequences are listed, not proposed: a script
 * needs to know what varies between the calls, and a transcript does not show that.
 */
function propose(c, p, review, ctx) {
  const proposals = [];
  const notes = [];
  const writes = c.all.filter((x) => isHeredocWrite(x.pattern));
  if (writes.length) {
    const calls = writes.reduce((n, x) => n + x.count, 0);
    const evidence = [
      `Heredoc file writes: ${calls} calls this window, in ${writes.length} repeated pattern${writes.length === 1 ? '' : 's'}.`,
      ...writes
        .slice(0, 3)
        .map(
          (x) =>
            `\`${x.pattern}\`: ${x.count} calls in ${x.sessions} sessions.`,
        ),
    ];
    const out = agentLine('write-not-heredoc', ctx, {
      evidence,
      refs: writes.flatMap((x) => x.refs).slice(0, 4),
      review,
    });
    if (out.proposal) proposals.push(out.proposal);
    else
      notes.push(
        `${calls} heredoc file writes; ${IMPLEMENTER} already says to use the Write or Edit tool (line ${out.covered.line}) and they still happened, so no second copy is proposed.`,
      );
  } else {
    notes.push(
      `No heredoc file-writing pattern reached ${REPEAT_MIN} calls in ${SESSIONS_MIN} sessions.`,
    );
  }
  const others = c.all.filter((x) => !writes.includes(x)).slice(0, 3);
  if (others.length)
    notes.push(
      `Other repeated sequences are not proposed, because a script needs to know what varies between the calls and a transcript does not show it. Most repeated: ${others.map((x) => `\`${x.pattern}\` (${x.count})`).join(', ')}.`,
    );
  return { proposals, notes };
}

export const signal = {
  name: 'repeats',
  title: 'Repeated manual sequences',
  run: (runs, window) => repeats(runs, window),
  render,
  propose,
  slim: (r) => ({ ...r, all: r.all.slice(0, 20) }),
};
