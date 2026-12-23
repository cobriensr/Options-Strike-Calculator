// PostToolUse hook on Agent and SendMessage: tells Claude to arm the watcher for the background agent that
// call started or resumed. Design: docs/superpowers/specs/2026-12-02-agent-watch-hook-design.md, section 2.
// Tests: .claude/hooks/tests/agent-watch.test.mjs.
// Configured in .claude/settings.json as: PostToolUse, matcher Agent and matcher SendMessage, timeout 30.
//
// It speaks when
//   - an Agent call's tool_response has an agentId and a status other than "completed" (async_launched,
//     teammate_spawned, ...), or
//   - a SendMessage call's tool_response has resumedAgentId or revivedAgentId (it woke a finished agent).
// It is silent for an error, a response with no agent id, a foreground result, a call a subagent made
// (top-level agent_id), another tool, a malformed payload, and an unset CLAUDE_PROJECT_DIR (it could not
// name the watcher). Always exits 0; a crash prints nothing.
//
// Its text ends the watch two ways: DONE, or the agent's task notice saying completed, failed or killed (a killed
// or failed agent never prints DONE). For a named agent (status teammate_spawned) it says instead that a
// teammate never prints DONE and reads QUIET while idle: re-arm only while it has work.
// The printed Monitor command carries literal absolute paths with forward slashes and no `$`:
// CLAUDE_PROJECT_DIR is set in hooks but not in Claude's Bash tool, which the Monitor runs in.
// The Stop gate (agent-watch.sh) prints the same command for an agent that is still unwatched.
import { readFileSync } from 'node:fs';

const TIMEOUT_MS = 1_800_000; // the Monitor cap; the Stop gate forces the re-arm after it expires
const ID_RE = /^[A-Za-z0-9_-]+$/;

// A path as the Monitor's shell can use it: forward slashes, an MSYS /f/... as F:/...
const slashes = (p) =>
  p
    .replaceAll('\\', '/')
    .replace(/^\/([A-Za-z])\//, (_, d) => `${d.toUpperCase()}:/`);

function target(p) {
  if (p.agent_id) return null; // a subagent's own dispatch
  const r = p.tool_response;
  if (!r || typeof r !== 'object') return null;
  if (p.tool_name === 'Agent') {
    if (typeof r.agentId !== 'string' || r.status === 'completed') return null;
    // A named agent runs as a teammate: its meta never says finished, so it never prints DONE (0 of 470).
    return {
      id: r.agentId,
      description: p.tool_input?.description,
      teammate: r.status === 'teammate_spawned',
    };
  }
  if (p.tool_name === 'SendMessage') {
    const id = r.resumedAgentId || r.revivedAgentId;
    return { id, description: id, teammate: false, resumed: true };
  }
  return null;
}

// How the watch ends. A killed or failed agent never prints DONE either (no `finished` in its meta), so its
// task notice is the other way out, and its Monitor may still print a PENDING line for a call that will
// never be answered: that line is stale and must not push. An agent resumed by SendMessage already has an old
// completed notice, so the notice that ends the watch must be one that arrives after the reminder.
// A teammate idles between tasks and reads QUIET each time.
const STALE_PENDING =
  "After a failed or killed notice, stop its Monitor; a later PENDING line is stale, don't push.";
const endOfWatch = (notice) =>
  `Re-arm: when that Monitor expires, call it again with the same values, until DONE, or until ${notice} says completed, failed or killed. ${STALE_PENDING}`;
const END_OF_WATCH = endOfWatch("the agent's task notice");
const RESUMED_END_OF_WATCH = endOfWatch(
  'a task notice that arrives after this reminder',
);
const TEAMMATE_END_OF_WATCH =
  'A teammate never prints DONE and reads QUIET while idle. Re-arm only while it has work; stop when you shut it down.';

function reminder(p) {
  const t = target(p);
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (!t || typeof t.id !== 'string' || !ID_RE.test(t.id)) return null;
  if (
    !projectDir ||
    typeof p.transcript_path !== 'string' ||
    !p.transcript_path
  )
    return null;
  const root = slashes(projectDir).replace(/\/+$/, '');
  const transcript = `${slashes(p.transcript_path).replace(/\.jsonl$/, '')}/subagents/agent-${t.id}.jsonl`;
  const name =
    String(t.description || t.id)
      .replace(/["\\\s]+/g, ' ')
      .trim()
      .slice(0, 80) || t.id;
  const command = `node "${root}/.claude/scripts/watch-agent.mjs" "${transcript}" --root "${root}"`;
  return [
    `agent-watch: background agent ${t.id} (${name}) has no watcher yet. A subagent parked on a permission prompt stalls without a sound; the watcher reports it within about 5 minutes.`,
    '1. Before any reply text, call Monitor with these values:',
    `   description: agent-watch ${name} (${t.id})`,
    `   timeout_ms: ${TIMEOUT_MS}`,
    `   command: ${command}`,
    `2. ${t.teammate ? TEAMMATE_END_OF_WATCH : t.resumed ? RESUMED_END_OF_WATCH : END_OF_WATCH}`,
    '3. On a PENDING line the agent is waiting on an approval prompt. Call PushNotification first. Then lead your reply with \u26a0 APPROVAL NEEDED, the command from the PENDING line, the agent, how long it has waited, and what approving or denying does. Repeat it at every check-in until the prompt clears.',
    t.teammate
      ? 'Other lines: QUIET = no activity for 10 minutes (an idle teammate reads QUIET too); commit: = progress; HELD = a rebase or bisect is holding commit lines back.'
      : 'Other lines: QUIET = no activity for 10 minutes (the agent may be stuck or waiting on a background command); commit: = progress; HELD = a rebase or bisect is holding commit lines back; DONE = finished, and the Monitor exits.',
  ].join('\n');
}

try {
  const text = reminder(JSON.parse(readFileSync(0, 'utf8')));
  if (text) {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } })}\n`,
    );
  }
} catch {
  // a hook must never break the tool call it follows
}
