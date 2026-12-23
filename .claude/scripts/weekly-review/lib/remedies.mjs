// Remedies that more than one signal can reach for: a line to add to the implementer
// agent definition, where the standing rules live (the project CLAUDE.md says briefs
// carry scope only). A remedy is offered only when the file does not already say it:
// a rule that is written down and still broken is a finding for the rule-efficacy
// section, not a second copy of the same sentence.

import { addLineDiff, findLine } from './diff.mjs';

export const IMPLEMENTER = '.claude/agents/implementer.md';

/** An approval-wait shape that is a heredoc command (heredoc, cat-heredoc, python-heredoc). */
export const isHeredocShape = (shape) => shape.endsWith('heredoc');

// A pattern that writes a file through a shell heredoc: cat, python or node first, a heredoc last, no git
// (a commit message through `git commit -F - <<EOF` is the form the implementer definition asks for).
const HEREDOC_WRITE = /^(?:cat|python3?|node)\b.*<<heredoc$/;
export const isHeredocWrite = (pattern) =>
  HEREDOC_WRITE.test(pattern) && !/\bgit\b/.test(pattern);

const usable = (result) => (result && result.failed !== true ? result : null);
const total = (rows) => rows.reduce((n, r) => n + r.count, 0);

/**
 * Why the Write tool, in figures from this window. The transcript shows that some heredoc
 * commands waited on an approval prompt, not what triggered each prompt (the same form on
 * the same file ran at once a call earlier), so this states the counts and not a cause.
 * Both signals that reach this change build the same text from the same two results.
 */
function heredocWhy(review) {
  const stalls = usable(review?.current?.stalls);
  const repeats = usable(review?.current?.repeats);
  const waits = stalls
    ? total(stalls.approvalShapes.filter((s) => isHeredocShape(s.shape)))
    : null;
  const writes = repeats
    ? total(repeats.all.filter((x) => isHeredocWrite(x.pattern)))
    : null;
  let figure = '';
  if (waits !== null && writes !== null)
    figure = `${waits} heredoc commands waited on an approval prompt for over ${stalls.thresholdMinutes} minutes this window, against ${writes} heredoc file writes in all. `;
  else if (waits !== null)
    figure = `${waits} heredoc commands waited on an approval prompt for over ${stalls.thresholdMinutes} minutes this window. `;
  else if (writes !== null)
    figure = `${writes} heredoc file writes this window. `;
  return `Agents write files and scripts with a shell heredoc. ${figure}The transcript does not show what triggered each prompt, so this does not claim the heredoc form is the cause. The Write tool never parses the body of the file, and the Bash tool can drop a level of backslashes inside a heredoc (the reference below). The implementer definition does not say to use the Write or Edit tool instead.`;
}

/**
 *   covered    a line of the file that already says it
 *   heading    the section the new line goes under
 *   line       the bullet to add
 *   why        the plain-words reason, or a function of the review that builds it
 *   incidents  [{ text, ref }] evidence that goes with the proposal every time
 */
const AGENT_LINES = {
  'write-not-heredoc': {
    id: 'agent:implementer-write-files-with-write-tool',
    title:
      'Tell the implementer to write files with the Write tool, not a shell heredoc',
    // A line that tells the agent to use the Write or Edit tool in place of a heredoc: a line that merely mentions a heredoc ("write the commit message through a heredoc") does not.
    covered:
      /^(?=.*\bheredoc\b)(?=.*\b(?:Write|Edit)(?: or (?:Write|Edit))? tool\b)/i,
    heading: '## Never',
    line: "- Create or change a file with a shell heredoc (`cat > f <<'EOF'`, `python - <<'EOF'`). Use the Write or Edit tool. Why: a heredoc command can stop for an approval prompt, and the Bash tool can drop a level of backslashes inside it.",
    why: heredocWhy,
    incidents: [
      {
        text: 'The Bash tool dropped a level of backslashes inside a heredoc: a Python rewrite of a test file wrote the wrong text.',
        ref: '11111111-1111-1111-1111-111111111111/subagents/agent-aimpl-t2c-1111111111111111.jsonl:342',
      },
    ],
  },
  'ask-rule': {
    id: 'agent:implementer-no-ask-rule-commands-in-market-hours',
    title:
      'Tell the implementer not to run ask-rule commands during market hours',
    covered: /\brm -r\b/,
    heading: '## Never',
    line: '- Run `git checkout --`, `git restore`, `git reset --hard`, `git clean`, `rm -r`, `rm -f`, `git branch -D` or a force push between 08:30 and 15:00 CT on a weekday. They wait on the owner without a message. Stop and report the command you need.',
    why: "Commands that match an ask rule in the owner's settings stop for an approval prompt, and a subagent waits on it silently. The implementer definition does not forbid them during market hours.",
  },
  'poll-background': {
    id: 'agent:implementer-poll-backgrounded-commands',
    title:
      'Tell the implementer to poll a backgrounded command instead of waiting for a notice',
    covered: /Poll its output file/i,
    heading: '## Never',
    line: "- End a turn while a command still runs. Poll a backgrounded command's output file every 30 s in a bounded loop. Why: a completion notice may not wake you.",
    why: 'The harness moves a long command into the background, and an agent that ends its turn to wait for the completion notice can stay asleep. The implementer definition does not say to poll the output file.',
  },
};

/**
 * Either the line that already says it (`covered`), or a proposal to add it. `evidence`
 * and `refs` come from the signal that asked; `review` is passed on to a remedy whose
 * reason is built from figures.
 * @returns {{ covered: { line: number, text: string } } | { proposal: object }}
 */
export function agentLine(key, ctx, { evidence, refs = [], review }) {
  const remedy = AGENT_LINES[key];
  const text = ctx.read(IMPLEMENTER);
  const already = findLine(text, remedy.covered);
  if (already) return { covered: already };
  const { diff, placed } = addLineDiff({
    path: IMPLEMENTER,
    text,
    heading: remedy.heading,
    line: remedy.line,
  });
  const incidents = remedy.incidents ?? [];
  return {
    proposal: {
      id: remedy.id,
      kind: 'agent',
      action: 'edit',
      target: IMPLEMENTER,
      title: remedy.title,
      why: typeof remedy.why === 'function' ? remedy.why(review) : remedy.why,
      evidence: [...evidence, ...incidents.map((i) => i.text)],
      refs: [...new Set([...refs, ...incidents.map((i) => i.ref)])],
      diff,
      followUp: [
        'The verifier and code-reviewer definitions may need the same line; check them when approving.',
        ...(text === null
          ? [
              `${IMPLEMENTER} could not be read, so whether it already says this was not checked.`,
            ]
          : []),
        ...(placed
          ? []
          : [
              `The "${remedy.heading}" section was not found in ${IMPLEMENTER}, so the hunk only names it: put the line where the file keeps its prohibitions.`,
            ]),
      ],
    },
  };
}
