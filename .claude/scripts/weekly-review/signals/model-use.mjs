// Signal 5: model use.
//
// Agent launches by type and requested model, and, per (agent type, model) of
// what actually ran: runs, assistant messages, tokens, and the stall rate. The
// stall rate comes from the stalls signal for the same window, passed in; it
// excludes waits the model cannot cause (approval prompts, questions to the
// owner) so the figure says something about the model.

import { change, table, tokens } from '../lib/format.mjs';

const SYNTHETIC = '<synthetic>';

/** The model a run mostly used: the most frequent assistant message model. */
function runModel(run) {
  const counts = new Map();
  for (const ev of run.events) {
    if (ev.kind === 'assistant' && ev.model && ev.model !== SYNTHETIC)
      counts.set(ev.model, (counts.get(ev.model) ?? 0) + 1);
  }
  let best = null;
  for (const [model, n] of counts) if (!best || n > best.n) best = { model, n };
  return best?.model ?? run.metaModel ?? 'unknown';
}

const emptyTokens = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreate: 0,
});

/**
 * @param runs   runs from lib/transcripts.mjs
 * @param window { start, end } epoch ms
 * @param opts   { stalls } the stalls() result for the same window
 */
export function modelUse(runs, window, { stalls = null } = {}) {
  const launches = new Map(); // `${type}|${requested}|${resolved}` -> count
  const groups = new Map(); // `${agentType}|${model}` -> aggregate
  const runKey = new Map(); // run id -> group key

  for (const run of runs) {
    const results = new Map();
    for (const ev of run.events)
      if (ev.kind === 'result' && ev.resolvedModel)
        results.set(ev.toolUseId, ev.resolvedModel);

    const model = runModel(run);
    const key = `${run.agentType}|${model}`;
    // The usage on a message is repeated on each of its content-block records: count each message once.
    const perMessage = new Map();
    let active = false;
    for (const ev of run.events) {
      if (ev.ts < window.start || ev.ts >= window.end) continue;
      if (ev.kind === 'use' && (ev.name === 'Agent' || ev.name === 'Task')) {
        const k = `${ev.input.subagentType ?? 'general-purpose'}|${ev.input.model ?? 'default'}|${results.get(ev.id) ?? 'unknown'}`;
        launches.set(k, (launches.get(k) ?? 0) + 1);
      }
      if (ev.kind === 'use') {
        active = true;
        const g = ensure(groups, key, run.agentType, model);
        g.toolCalls += 1;
      }
      if (ev.kind === 'assistant' && ev.msgId && ev.model !== SYNTHETIC) {
        active = true;
        const prior = perMessage.get(ev.msgId);
        if (!prior || ev.usage.output >= prior.output)
          perMessage.set(ev.msgId, ev.usage);
      }
    }
    if (!active) continue;
    const g = ensure(groups, key, run.agentType, model);
    g.runs += 1;
    g.messages += perMessage.size;
    for (const u of perMessage.values()) {
      g.tokens.input += u.input;
      g.tokens.output += u.output;
      g.tokens.cacheRead += u.cacheRead;
      g.tokens.cacheCreate += u.cacheCreate;
    }
    runKey.set(run.id, key);
  }

  if (stalls) {
    for (const s of stalls.all) {
      const key = runKey.get(s.run);
      if (!key) continue;
      const g = groups.get(key);
      g.stalls += 1;
      if (s.class !== 'waiting_on_approval') g.stallsExApproval += 1;
    }
  }

  const rows = [...groups.values()].map((g) => ({
    ...g,
    stallRate: g.runs ? Math.round((g.stalls / g.runs) * 100) / 100 : 0,
    stallRateExApproval: g.runs
      ? Math.round((g.stallsExApproval / g.runs) * 100) / 100
      : 0,
    totalTokens:
      g.tokens.input +
      g.tokens.output +
      g.tokens.cacheRead +
      g.tokens.cacheCreate,
  }));
  rows.sort((a, b) => b.runs - a.runs);

  const subagentRows = rows.filter((r) => r.agentType !== 'main');
  const worst = [...subagentRows]
    .filter((r) => r.runs >= 3)
    .sort(
      (a, b) =>
        b.stallRateExApproval - a.stallRateExApproval || b.runs - a.runs,
    );
  const agentCalls = [...launches.entries()]
    .map(([k, count]) => {
      const [type, requested, resolved] = k.split('|');
      return { type, requested, resolved, count };
    })
    .sort((a, b) => b.count - a.count);
  const byModel = {};
  for (const r of rows) {
    const m = (byModel[r.model] ??= {
      runs: 0,
      stalls: 0,
      stallsExApproval: 0,
      tokens: 0,
    });
    m.runs += r.runs;
    m.stalls += r.stalls;
    m.stallsExApproval += r.stallsExApproval;
    m.tokens += r.totalTokens;
  }

  return {
    signal: 'model-use',
    count: agentCalls.reduce((n, c) => n + c.count, 0), // agent launches
    runs: rows.reduce((n, r) => n + r.runs, 0),
    byModel,
    agentCalls,
    rows,
    examples: (worst.length
      ? worst
      : subagentRows.sort((a, b) => b.totalTokens - a.totalTokens)
    ).slice(0, 3),
  };
}

function render(c, p) {
  const lines = [];
  lines.push(
    `Agent launches: **${change(c.count, p.count)}**; ${c.runs} runs with activity this window (last window ${p.runs}).`,
  );
  lines.push('');
  lines.push(
    table(
      [
        'Model',
        'Runs',
        'Stalls (all / excluding approval)',
        'Tokens (in+out+cache)',
        'Last window runs',
      ],
      Object.entries(c.byModel)
        .sort((a, b) => b[1].runs - a[1].runs)
        .map(([m, v]) => [
          m,
          v.runs,
          `${v.stalls} / ${v.stallsExApproval}`,
          tokens(v.tokens),
          p.byModel[m]?.runs ?? 0,
        ]),
    ),
  );
  lines.push('');
  lines.push('### By agent type and model');
  lines.push('');
  lines.push(
    table(
      [
        'Agent type',
        'Model',
        'Runs',
        'Messages',
        'Tool calls',
        'Output tokens',
        'Stalls per run (all / ex-approval)',
      ],
      c.rows
        .slice(0, 12)
        .map((r) => [
          r.agentType,
          r.model,
          r.runs,
          r.messages,
          r.toolCalls,
          tokens(r.tokens.output),
          `${r.stallRate} / ${r.stallRateExApproval}`,
        ]),
    ),
  );
  lines.push('');
  lines.push('### Agent launches, by requested model');
  lines.push('');
  lines.push(
    table(
      ['Type', 'Requested', 'Ran as', 'Launches'],
      c.agentCalls
        .slice(0, 10)
        .map((a) => [a.type, a.requested, a.resolved, a.count]),
    ),
  );
  lines.push('');
  lines.push('### Three worst');
  lines.push('');
  if (c.examples.length === 0) lines.push('No subagent runs.');
  c.examples.forEach((r, i) =>
    lines.push(
      `${i + 1}. **${r.agentType} on ${r.model}**: ${r.runs} runs, ${r.stalls} stalls (${r.stallsExApproval} not approval waits), ${tokens(r.totalTokens)} tokens.`,
    ),
  );
  lines.push('');
  lines.push(
    'Tokens count each assistant message once; cache reads dominate the total. Stall rate is stalls per run that was active in the window; approval waits are shown apart because the model does not cause them. The ranking needs 3 or more runs.',
  );
  lines.push('');
  return lines.join('\n');
}

/**
 * No proposal, by design: whether a task should run on Sonnet or Opus is a judgement the stall
 * counts do not settle (the work differs between the two), so the signal reports the figures
 * and says that. The rule that does have a measurable behaviour, passing a model on every
 * Agent call, is judged in rule efficacy.
 */
function propose(c) {
  const rate = ([model, m]) =>
    `${model.replace(/^claude-/, '')} ${m.runs ? (m.stallsExApproval / m.runs).toFixed(2) : '0.00'}`;
  const none = c.agentCalls
    .filter((a) => a.requested === 'default')
    .reduce((n, a) => n + a.count, 0);
  const rates = Object.entries(c.byModel).map(rate).join(', ');
  return {
    proposals: [],
    notes: [
      `Choosing a model for a kind of task is a judgement the stall counts do not settle, since the work differs, so nothing is proposed. Stalls per run excluding approval waits: ${rates || 'no runs'}. ${none} of ${c.count} launches passed no model (judged in rule efficacy).`,
    ],
  };
}

export const signal = {
  name: 'model-use',
  title: 'Model use',
  // Needs the stall rate, so it reads the stalls result from earlier in the same window.
  run: (runs, window, ctx) =>
    modelUse(runs, window, { stalls: ctx.results.stalls ?? null }),
  render,
  propose,
  slim: (r) => ({ ...r, rows: r.rows.slice(0, 20) }),
};

function ensure(groups, key, agentType, model) {
  let g = groups.get(key);
  if (!g) {
    g = {
      agentType,
      model,
      runs: 0,
      messages: 0,
      toolCalls: 0,
      tokens: emptyTokens(),
      stalls: 0,
      stallsExApproval: 0,
    };
    groups.set(key, g);
  }
  return g;
}
