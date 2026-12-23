#!/usr/bin/env node
// PreToolUse hook (Edit and Write tools): an implementer may not edit code until it has written a claims list, and
// the list is only accepted when the transcript shows it checked what it names. A claim is something about current
// code or data the task would go wrong without; the list is bullets such as
//   - true: `parseWindow` defaults `startMs` to null | api/_lib/windows.ts
// The hook reads the agent's own transcript (<session>/subagents/agent-<agent_id>.jsonl), so there is no state file.
//   - A Write to a file whose name ends in claims.md is checked: a verdict and evidence on every bullet, and each
//     file or `ran:` search the evidence names was opened or run, successfully, in this run.
//   - Any other Edit or Write is allowed once the run holds a successful claims.md Write, or when it targets the
//     temp folder, .superpowers/ or docs/tmp/ (progress logs and reports).
// Runs as: node "$CLAUDE_PROJECT_DIR/.claude/hooks/claim-gate.mjs" (no .sh wrapper).
//
// Fails open throughout: an unparsable payload or any error means the call runs. When the agent's .meta.json or
// transcript is missing or unreadable it also prints a systemMessage saying the gate is off. Why: a failing hook once
// blocked every shell in every session (see readonly-agent-guard.mjs), and hooks here have failed silently before.
//
// Rules, known gaps and the design: docs/superpowers/specs/2026-12-10-brief-claim-gate-design.md ("2. The hook").

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

const slashes = (p) => p.replaceAll('\\', '/');
/** A path to compare: forward slashes, . and .. collapsed, no trailing slash, lower case (Windows paths ignore case). */
const norm = (p) =>
  posix.normalize(slashes(p)).replace(/\/+$/, '').toLowerCase();
const TMP = norm(tmpdir());
const EXEMPT_FOLDERS = ['/.superpowers/', '/docs/tmp/'];
const MIN_RAN_LENGTH = 4;

const isClaimsFile = (path) => norm(path).endsWith('claims.md');
const isExempt = (path) => {
  const p = norm(path);
  return (
    p.startsWith(`${TMP}/`) ||
    EXEMPT_FOLDERS.some((folder) => p.includes(folder))
  );
};

// --- the run: what the agent did, from its transcript ---------------------------------------------------------------

/** The agent's calls that succeeded, as { name, input }. Only an assistant row holds a call and only a user row its result: other rows repeat both. */
function succeededCalls(path) {
  const used = new Map();
  const answered = new Set();
  let rows = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // a blank line, or the last row half written
    }
    if (row?.type !== 'assistant' && row?.type !== 'user') continue;
    rows++;
    for (const block of Array.isArray(row.message?.content)
      ? row.message.content
      : []) {
      if (row.type === 'assistant' && block?.type === 'tool_use')
        used.set(block.id, { name: block.name, input: block.input ?? {} });
      if (
        row.type === 'user' &&
        block?.type === 'tool_result' &&
        !block.is_error
      )
        answered.add(block.tool_use_id);
    }
  }
  if (rows === 0) throw new Error('no assistant or user rows');
  return [...used].filter(([id]) => answered.has(id)).map(([, call]) => call);
}

/** What the succeeded calls opened and searched, with paths and commands ready to compare. */
function runFacts(calls) {
  const strings = (names, key) =>
    calls
      .filter((c) => names.includes(c.name))
      .map((c) => c.input[key])
      .filter((v) => typeof v === 'string');
  const commands = strings(['Bash', 'PowerShell'], 'command');
  return {
    opened: [
      ...strings(['Read'], 'file_path'),
      ...strings(['Grep'], 'path'),
    ].map(norm),
    commands: commands.map((c) => c.toLowerCase()),
    searches: [...strings(['Grep'], 'pattern'), ...commands],
  };
}

// --- the list ----------------------------------------------------------------------------------------------------------

/** A path as the evidence part may write it: no backticks, nothing after a space, no wrapper (parentheses, bold, quotes) or trailing punctuation, no #L12 anchor or :142 line number. */
const cleanPath = (s) =>
  s
    .replaceAll('`', '')
    .trim()
    .split(/\s/)[0]
    .replace(/^[*("']+|[*)"'.,:;!]+$/g, '')
    .replace(/#L\d+(?:-L?\d+)?$/, '')
    .replace(/:\d+(?:[-:]\d+)*$/, '');
const looksLikeFile = (part) => /[/\\.]/.test(part);
/** A part that is a note ("lines 10-40"): it holds whitespace and its first word is no file name. A lone word is always a file (`Dockerfile`, `gadget`); `Dockerfile (build)` would still be skipped as a note, and that is accepted. */
const isNote = (part) => {
  const [first, ...more] = part.trim().split(/\s+/);
  return more.length > 0 && !looksLikeFile(cleanPath(first));
};

/** The texts a `ran:` evidence may mean, as written first. It stops at ", over " (the folders); with no comma, " over " is tried too. Each is also tried without quotes, backticks and a trailing period. */
function ranTexts(evidence) {
  const comma = evidence.lastIndexOf(', over ');
  const space = evidence.lastIndexOf(' over ');
  let texts = [evidence];
  if (comma !== -1) texts = [evidence.slice(0, comma)];
  else if (space !== -1) texts.push(evidence.slice(0, space));
  return texts
    .map((t) => t.trim())
    .flatMap((t) => [t, t.replace(/^[`"']+|[`"'.]+$/g, '').trim()]);
}

const sameFile = (a, b) =>
  a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

/** Opened by a Read, as the path of a Grep, or by a command that holds its file name. */
const wasOpened = (file, facts) => {
  const p = norm(file);
  return (
    facts.opened.some((o) => sameFile(o, p)) ||
    facts.commands.some((c) => c.includes(p.split('/').pop()))
  );
};

/** The bullet's verdict, claim text and evidence. The evidence starts after the last `| ran:` if there is one, else after the last `|`. */
function parseBullet(line) {
  const m = /^\s*[-*]\s+([A-Za-z]+)\s*:(.*)$/.exec(line);
  if (!m) return { verdict: null, claim: line.replace(/^\s*[-*]\s+/, '') };
  const [, word, rest] = m;
  const verdict = word.toLowerCase();
  const marker = [...rest.matchAll(/\|\s*ran:/g)].at(-1);
  if (marker)
    return {
      verdict,
      claim: rest.slice(0, marker.index).trim(),
      ran: true,
      evidence: rest.slice(marker.index + marker[0].length).trim(),
    };
  const bar = rest.lastIndexOf('|');
  return {
    verdict,
    claim: (bar === -1 ? rest : rest.slice(0, bar)).trim(),
    ran: false,
    evidence: bar === -1 ? '' : rest.slice(bar + 1).trim(),
  };
}

/** What is wrong with one bullet's evidence, as a list of reasons. */
function evidenceProblems({ verdict, ran, evidence }, facts) {
  if (verdict === 'none') return [];
  if (evidence === '')
    return [
      verdict === 'unverified'
        ? 'it needs `| <why it could not be checked>`'
        : 'it needs `| <evidence>`',
    ];
  if (verdict === 'unverified') return [];
  if (ran) {
    const texts = ranTexts(evidence);
    const long = texts.filter((t) => t.length >= MIN_RAN_LENGTH);
    const shown = texts.at(-1);
    if (long.length === 0)
      return [
        `its \`ran:\` text "${shown}" is under ${MIN_RAN_LENGTH} characters`,
      ];
    return long.some((t) => facts.searches.some((s) => s.includes(t)))
      ? []
      : [
          `its \`ran:\` text "${shown}" is in none of the searches (Grep pattern, Bash or PowerShell command) you ran`,
        ];
  }
  const parts = evidence
    .split(/[,;]/)
    .map((raw) => ({ raw, path: cleanPath(raw) }))
    .filter((p) => p.path !== '');
  if (parts.length === 0) return ['it names no file and no `ran:` search'];
  const files = parts.filter((p) => !isNote(p.raw)); // notes are skipped, unless nothing else is left
  return (files.length > 0 ? files : parts)
    .map((p) => p.path)
    .filter((f) => !wasOpened(f, facts))
    .map(
      (f) =>
        `\`${f}\` was not opened in this run (Read it, Grep it with \`path\`, or run a command that names it)`,
    );
}

/** Why a list is not accepted, as a list of reasons; empty when it is. */
function listProblems(content, facts) {
  const bullets = (typeof content === 'string' ? content : '')
    .split(/\r?\n/)
    .filter((l) => /^\s*[-*]\s/.test(l))
    .map(parseBullet);
  if (bullets.length === 0) return ['it has no bullet'];
  const problems = bullets.flatMap((b, i) => {
    const label = `bullet ${i + 1} ("${b.claim.slice(0, 50)}")`;
    if (!['true', 'false', 'unverified', 'none'].includes(b.verdict))
      return [
        `${label}: its verdict ${b.verdict === null ? 'is missing' : `"${b.verdict}" is unknown`}; use true, false, unverified or none`,
      ];
    return evidenceProblems(b, facts).map((why) => `${label}: ${why}`);
  });
  if (bullets.some((b) => b.verdict === 'none') && bullets.length > 1)
    problems.push('a `none` bullet must be the only bullet');
  return problems;
}

// --- the verdict ---------------------------------------------------------------------------------------------------------

const HOW_TO = `Write the list to a file whose name ends in claims.md (beside your report when the brief names one, such as task-3-claims.md; else in the scratchpad), one bullet per claim:
  - <true|false|unverified>: <the claim> | <evidence>
  e.g. - true: \`parseWindow\` defaults \`startMs\` to null | api/_lib/windows.ts
Evidence for true and false: the files you opened in this run (Read, a Grep with that path, or a command that names the file), separated by commas; or \`ran: <text>, over <folders>\` for a search you ran, with the text (at least ${MIN_RAN_LENGTH} characters) as it appears in the Grep pattern or command. Evidence for unverified: why you cannot check it. If the task rests on no claim, the list is one bullet: \`- none: <why>\`.
A claim is something about current code or data that the task would go wrong without: one the brief states, or the assumption that nothing else depends on what the task changes or removes. Open the file and check each claim before you list it.
The hook counts a call only once its result is back, so make the reads and searches in an earlier turn than the list, and write the list in an earlier turn than your first edit. Every bulleted line in the claims file is read as a claim, so put notes in as plain prose, not as bullets.`;

const deny = (reason) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: `claim-gate: ${reason}`,
  },
});
const gateOff = (why) => ({
  systemMessage: `claim-gate is off for this call: ${why}. The harness should have written it; an implementer's edits are not being checked.`,
});

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** The output for this payload, or null to let the call run silently. */
function decide(raw) {
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object') return null;
  const {
    tool_name: tool,
    agent_id: agentId,
    agent_type: type,
    transcript_path: transcriptPath,
  } = payload;
  const input = payload.tool_input ?? {};
  if (
    (tool !== 'Edit' && tool !== 'Write') ||
    typeof input.file_path !== 'string'
  )
    return null;
  if (!agentId && type !== 'implementer') return null; // the main session
  if (typeof transcriptPath !== 'string' || !agentId)
    return gateOff('the payload has no agent_id or transcript_path');

  const agent = join(
    transcriptPath.replace(/\.jsonl$/i, ''),
    'subagents',
    `agent-${agentId}`,
  );
  const meta = readJson(`${agent}.meta.json`);
  if (!meta) return gateOff(`${agent}.meta.json is missing or unreadable`);
  if (![type, meta.spawnedAgentType, meta.agentType].includes('implementer'))
    return null;

  let calls;
  try {
    calls = succeededCalls(`${agent}.jsonl`);
  } catch {
    return gateOff(`${agent}.jsonl is missing or unreadable`);
  }

  if (tool === 'Write' && isClaimsFile(input.file_path)) {
    const problems = listProblems(input.content, runFacts(calls));
    return problems.length === 0
      ? null
      : deny(
          `your claims list was not written, because:\n${problems.map((p) => `- ${p}`).join('\n')}\n\n${HOW_TO}`,
        );
  }
  const listed = calls.some(
    (c) =>
      c.name === 'Write' &&
      typeof c.input.file_path === 'string' &&
      isClaimsFile(c.input.file_path),
  );
  if (listed || isExempt(input.file_path)) return null;
  return deny(
    `you may not edit ${input.file_path} yet: this run has no claims list. Check the claims your task rests on against the code, then write them down.\n\n${HOW_TO}`,
  );
}

try {
  const output = decide(readFileSync(0, 'utf8'));
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
} catch {
  // fail open
}
