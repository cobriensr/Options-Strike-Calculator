// Shared transcript reader for the weekly review.
//
// Claude Code writes one JSON object per line to
//   ~/.claude/projects/<project>/<session>.jsonl                      (main session)
//   ~/.claude/projects/<project>/<session>/subagents/agent-<id>.jsonl (+ .meta.json)
// The folder holds ~1.5 GB, so files are streamed line by line, filtered by file
// mtime and event timestamp, and reduced to small normalised events. Read-only.
//
// The format is not a public contract. Unknown record types, unknown content
// block types and malformed lines are skipped and counted, never thrown. So is a
// transcript that vanishes or is locked mid-run.
//
// A run has two lists, each in file order:
//   events       use / result / assistant / user: what the stall, correction,
//                repeat, flaky and model signals read (a use also keeps the
//                directory it ran in, `cwd`). A queued command the owner typed
//                while the agent was mid-turn is a user event.
//   texts        assistant text blocks (capped) with the stop reason of their
//                message, for rule matchers
// Every free-text field is capped, and when a cap cuts it drops the unbroken run
// of token characters at the cut (a cap can land inside a token, and the masker
// would no longer recognise half of one), so memory grows with the number of
// events, not with how long any one message was. It does grow: a 14-day load
// (642 runs) held 382 MB live when measured on 2026-11-06, up from 288 MB (+33%)
// before assistant text, raw tool input and hook attachments were kept. The
// attachments have since been removed (nothing read them): 680 runs held 379 MB.

import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

/** Record types that carry nothing the review needs; skipped without parsing. */
const IGNORED_TYPES = new Set([
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'file-history-snapshot',
  'file-history-delta',
  'last-prompt',
  'mode',
  'permission-mode',
  'atis-latch',
  'ai-title',
  'tools-used',
  'cost-state',
  'queue-operation',
  'summary',
  'custom-title',
  'agent-name',
]);
/** Record types that are understood and parsed (or understood and ignored after parsing). */
const PARSED_TYPES = new Set(['user', 'assistant', 'system', 'attachment']);
const KNOWN_BLOCKS = new Set([
  'text',
  'thinking',
  'redacted_thinking',
  'tool_use',
  'tool_result',
  'image',
  'document',
  'server_tool_use',
  'web_search_tool_result',
  'mcp_tool_use',
  'mcp_tool_result',
]);
/** A file that disappears or is locked while we read is counted, not fatal. */
const VANISHED = new Set(['ENOENT', 'EBUSY', 'EPERM']);

const MAX_COMMAND = 2000;
const MAX_RAW_INPUT = 2000;
const MAX_RESULT_HALF = 4000;
const MAX_USER_TEXT = 2000;
const MAX_ASSISTANT_TEXT = 1000;
const PREFIX_TYPE = /^\{"type":"([^"]{1,40})"/;

const COUNT_KEYS = [
  'files',
  'lines',
  'understood',
  'malformed',
  'badShape',
  'noTimestamp',
  'unreadable',
  'toolResults',
  'toolResultsWithDecision',
];
const BAG_KEYS = ['ignored', 'unknownTypes', 'unknownBlocks'];

export function emptyCounters() {
  return {
    ...Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])),
    ...Object.fromEntries(BAG_KEYS.map((k) => [k, {}])),
  };
}

/** What a wide read (a signal's own scanRuns over older transcripts) could not use, from its counters, or zeros when nothing was read. */
export function wideReadOf(counters) {
  return {
    files: counters?.files ?? 0,
    unreadable: counters?.unreadable ?? 0,
    malformed: counters?.malformed ?? 0,
  };
}

function mergeCounters(into, from) {
  for (const k of COUNT_KEYS) into[k] += from[k];
  for (const k of BAG_KEYS) {
    for (const [name, n] of Object.entries(from[k]))
      into[k][name] = (into[k][name] ?? 0) + n;
  }
  return into;
}

const bump = (bag, key) => {
  bag[key] = (bag[key] ?? 0) + 1;
};

function toMs(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Text blocks of a content value (string, or an array of blocks), joined. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

// A cap can land inside a token (a key, a long id), and the masker works by shape: half of a token no longer has
// one. So when a cap cuts, the run of token characters at the cut is dropped as well. Nothing is lost that matters:
// it is the last (or, from the end, first) fragment of a field that was being cut anyway.
const TOKEN_TAIL = /[A-Za-z0-9+/=_.-]+$/;
const TOKEN_HEAD = /^[A-Za-z0-9+/=_.-]+/;

/** The first `max` characters of `text`; if that cuts, without the unbroken run of token characters at the cut. */
export function cut(text, max) {
  return text.length <= max ? text : text.slice(0, max).replace(TOKEN_TAIL, '');
}

/** The last `max` characters of `text`; if that cuts, without the unbroken run of token characters at the cut. */
function cutFromEnd(text, max) {
  return text.length <= max ? text : text.slice(-max).replace(TOKEN_HEAD, '');
}

function resultText(content) {
  const text = textOf(content);
  if (text.length <= MAX_RESULT_HALF * 2) return text;
  return `${cut(text, MAX_RESULT_HALF)}\n…\n${cutFromEnd(text, MAX_RESULT_HALF)}`;
}

function pickInput(name, input) {
  if (!input || typeof input !== 'object') return {};
  const out = {};
  if (typeof input.command === 'string')
    out.command = cut(input.command, MAX_COMMAND);
  if (typeof input.description === 'string')
    out.description = cut(input.description, 200);
  if (input.run_in_background === true || input.run_in_background === 'true')
    out.background = true;
  if (name === 'Agent' || name === 'Task') {
    if (typeof input.subagent_type === 'string')
      out.subagentType = input.subagent_type;
    if (typeof input.model === 'string') out.model = input.model;
    if (typeof input.name === 'string') out.name = input.name;
  }
  if (name === 'Skill' && typeof input.skill === 'string')
    out.skill = input.skill;
  return out;
}

/** The whole input as JSON, capped: rule matchers can look for anything in it without editing this reader. */
function rawInput(input) {
  try {
    return cut(JSON.stringify(input) ?? '', MAX_RAW_INPUT);
  } catch {
    return '';
  }
}

function permissionOf(r) {
  const p = r.permissionDecision;
  if (!p || typeof p !== 'object') return null;
  return {
    decision: typeof p.decision === 'string' ? p.decision : null,
    source: typeof p.source === 'string' ? p.source : null,
    reason:
      typeof p.reasonType === 'string'
        ? p.reasonType
        : typeof p.reasonCode === 'string'
          ? p.reasonCode
          : null,
  };
}

/** The kind of sender behind a user record: 'human', 'task-notification', 'peer', 'coordinator', 'meta' or 'other'. */
function originOf(r) {
  const kind = r.origin && typeof r.origin === 'object' ? r.origin.kind : null;
  if (typeof kind === 'string') return kind;
  if (r.turnOrigin === 'peer') return 'peer';
  if (r.turnOrigin === 'task_notification') return 'task-notification';
  return r.isMeta ? 'meta' : 'other';
}

/**
 * An attachment record. A queued command from the owner is something typed
 * while the agent was mid-turn: it is the owner talking, so it becomes a user
 * event. Every other attachment (hook output, reminders, listings) is read for
 * its shape and dropped: nothing in the review reads one.
 */
function attachmentEvents(r, line, counters) {
  const a = r.attachment;
  const ts = toMs(r.timestamp);
  if (!a || typeof a !== 'object' || typeof a.type !== 'string') {
    counters.badShape += 1;
    return [];
  }
  if (ts === null) {
    counters.noTimestamp += 1;
    return [];
  }
  if (
    a.type !== 'queued_command' ||
    !a.origin ||
    typeof a.origin !== 'object' ||
    a.origin.kind !== 'human'
  )
    return [];
  const text = textOf(a.prompt);
  if (!text) return [];
  const uuid = typeof r.uuid === 'string' ? r.uuid : null;
  const id =
    typeof a.source_uuid === 'string'
      ? a.source_uuid
      : typeof a.delivery_id === 'string'
        ? a.delivery_id
        : uuid;
  return [
    {
      kind: 'user',
      line,
      ts,
      uuid: id,
      origin: 'human',
      source: 'queued',
      text: cut(text, MAX_USER_TEXT),
    },
  ];
}

/**
 * Turn one parsed record into zero or more events. `counters` receives the
 * counts of anything unrecognised.
 */
function eventsFromRecord(r, line, counters) {
  if (r.type === 'attachment') return attachmentEvents(r, line, counters);
  const ts = toMs(r.timestamp);
  if (r.type !== 'user' && r.type !== 'assistant') return [];
  const message = r.message;
  if (!message || typeof message !== 'object') {
    counters.badShape += 1;
    return [];
  }
  if (ts === null) {
    counters.noTimestamp += 1;
    return [];
  }
  const content = message.content;
  const out = [];

  if (r.type === 'assistant') {
    const usage =
      message.usage && typeof message.usage === 'object' ? message.usage : {};
    const msgId =
      typeof message.id === 'string'
        ? message.id
        : (r.requestId ?? r.uuid ?? null);
    out.push({
      kind: 'assistant',
      line,
      ts,
      msgId,
      model: typeof message.model === 'string' ? message.model : null,
      stopReason:
        typeof message.stop_reason === 'string' ? message.stop_reason : null,
      usage: {
        input: Number(usage.input_tokens) || 0,
        output: Number(usage.output_tokens) || 0,
        cacheRead: Number(usage.cache_read_input_tokens) || 0,
        cacheCreate: Number(usage.cache_creation_input_tokens) || 0,
      },
    });
    if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (!KNOWN_BLOCKS.has(b.type))
          bump(counters.unknownBlocks, String(b.type));
        if (b.type === 'tool_use' && typeof b.id === 'string') {
          out.push({
            kind: 'use',
            line,
            ts,
            msgId,
            id: b.id,
            name: String(b.name),
            input: pickInput(b.name, b.input),
            raw: rawInput(b.input),
            cwd: typeof r.cwd === 'string' ? r.cwd : null,
          });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          out.push({
            kind: 'text',
            line,
            ts,
            msgId,
            stopReason:
              typeof message.stop_reason === 'string'
                ? message.stop_reason
                : null,
            text: cut(b.text, MAX_ASSISTANT_TEXT),
          });
        }
      }
    }
    return out;
  }

  // user record: tool results and/or text
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (!KNOWN_BLOCKS.has(b.type))
        bump(counters.unknownBlocks, String(b.type));
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        const tur =
          r.toolUseResult && typeof r.toolUseResult === 'object'
            ? r.toolUseResult
            : {};
        out.push({
          kind: 'result',
          line,
          ts,
          toolUseId: b.tool_use_id,
          isError: b.is_error === true,
          text: resultText(b.content),
          pd: permissionOf(r),
          bgTask: typeof tur.backgroundTaskId === 'string',
          resolvedModel:
            typeof tur.resolvedModel === 'string' ? tur.resolvedModel : null,
        });
      }
    }
  }
  const text = textOf(content);
  if (text) {
    out.push({
      kind: 'user',
      line,
      ts,
      uuid: typeof r.uuid === 'string' ? r.uuid : null,
      origin: originOf(r),
      source: typeof r.promptSource === 'string' ? r.promptSource : null,
      text: cut(text, MAX_USER_TEXT),
    });
  }
  return out;
}

/**
 * Stream one transcript. Returns its events (and assistant texts) with
 * timestamps inside [fromMs, toMs], plus counts of whatever was skipped.
 */
export async function readTranscript(
  file,
  { fromMs = -Infinity, toMs = Infinity } = {},
) {
  const counters = emptyCounters();
  counters.files = 1;
  const events = [];
  const extras = [];
  const seenUsers = new Set();
  const rl = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let line = 0;
  for await (const text of rl) {
    line += 1;
    if (!text) continue;
    counters.lines += 1;
    const m = PREFIX_TYPE.exec(text);
    if (m) {
      if (IGNORED_TYPES.has(m[1])) {
        bump(counters.ignored, m[1]);
        continue;
      }
      if (!PARSED_TYPES.has(m[1])) {
        bump(counters.unknownTypes, m[1]);
        continue;
      }
    }
    let r;
    try {
      r = JSON.parse(text);
    } catch {
      counters.malformed += 1;
      continue;
    }
    if (!r || typeof r !== 'object' || typeof r.type !== 'string') {
      counters.badShape += 1;
      continue;
    }
    if (IGNORED_TYPES.has(r.type)) {
      bump(counters.ignored, r.type);
      continue;
    }
    if (!PARSED_TYPES.has(r.type)) {
      bump(counters.unknownTypes, r.type);
      continue;
    }
    counters.understood += 1;
    for (const ev of eventsFromRecord(r, line, counters)) {
      if (!(ev.ts >= fromMs && ev.ts <= toMs)) continue;
      // A queued command can be delivered more than once under the same id; it is one message.
      if (ev.kind === 'user' && ev.uuid) {
        if (seenUsers.has(ev.uuid)) continue;
        seenUsers.add(ev.uuid);
      }
      if (ev.kind === 'text') extras.push(ev);
      else events.push(ev);
      // Canary: if the harness renames permissionDecision, this stays at zero while results keep coming.
      if (ev.kind === 'result') {
        counters.toolResults += 1;
        if (ev.pd) counters.toolResultsWithDecision += 1;
      }
    }
  }
  return { events, extras, counters };
}

/** readTranscript, but a file that vanished or is locked is counted and skipped. */
export async function tryReadTranscript(file, range) {
  try {
    return await readTranscript(file, range);
  } catch (err) {
    if (!VANISHED.has(err?.code)) throw err;
    const counters = emptyCounters();
    counters.unreadable = 1;
    return { events: [], extras: [], counters };
  }
}

/**
 * Transcript files for this project and its worktree siblings
 * (`<name>` and `<name>--worktrees-*`) written since `sinceMs`, oldest first.
 * Anything that vanishes while listing is added to `skipped` and left out.
 */
export function discoverTranscripts({
  root,
  projectName = 'F--dev-strike-calculator',
  sinceMs = 0,
  skipped = [],
}) {
  const wanted = projectName.toLowerCase();
  const found = [];
  if (!existsSync(root)) return found;
  const list = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (!VANISHED.has(err?.code)) throw err;
      skipped.push(dir);
      return [];
    }
  };
  for (const dir of list(root)) {
    if (!dir.isDirectory()) continue;
    const name = dir.name.toLowerCase();
    if (name !== wanted && !name.startsWith(`${wanted}--worktrees-`)) continue;
    const projectDir = join(root, dir.name);
    for (const entry of list(projectDir)) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        found.push({
          path: join(projectDir, entry.name),
          project: dir.name,
          kind: 'main',
          sessionId: entry.name.slice(0, -6),
          agentId: null,
        });
      } else if (entry.isDirectory()) {
        const subDir = join(projectDir, entry.name, 'subagents');
        if (!existsSync(subDir)) continue;
        for (const sub of list(subDir)) {
          if (!sub.isFile() || !sub.name.endsWith('.jsonl')) continue;
          found.push({
            path: join(subDir, sub.name),
            project: dir.name,
            kind: 'subagent',
            sessionId: entry.name,
            agentId: sub.name.slice('agent-'.length, -6),
          });
        }
      }
    }
  }
  const kept = [];
  for (const f of found) {
    try {
      const mtimeMs = statSync(f.path).mtimeMs;
      if (mtimeMs >= sinceMs) kept.push({ ...f, mtimeMs });
    } catch (err) {
      if (!VANISHED.has(err?.code)) throw err;
      skipped.push(f.path);
    }
  }
  return kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

function readMeta(path) {
  const metaPath = path.replace(/\.jsonl$/, '.meta.json');
  if (!existsSync(metaPath)) return {};
  try {
    const m = JSON.parse(readFileSync(metaPath, 'utf8'));
    return m && typeof m === 'object' ? m : {};
  } catch {
    return {};
  }
}

/** Dedupe key for an event that could be repeated in a copied file, or null. */
function dedupeKey(ev) {
  if (ev.kind === 'use') return `use:${ev.id}`;
  if ((ev.kind === 'assistant' || ev.kind === 'text') && ev.msgId)
    return `msg:${ev.msgId}`;
  if (ev.kind === 'user' && ev.uuid) return `user:${ev.uuid}`;
  return null;
}

/**
 * Visit every run whose file was written since `fromMs`, keeping events in
 * [fromMs, toMs], one run at a time and oldest file first. A run is one
 * transcript file: a main session or one subagent. The visitor may keep what it
 * needs; nothing is retained here beyond the dedupe keys, so a long range can be
 * read in bounded memory. Returns the counters.
 *
 * Forked or resumed sessions copy earlier history into a new file. A tool call,
 * assistant message or user message already seen in an older file is dropped
 * from the newer one, so nothing is counted twice.
 */
export async function scanRuns({ root, projectName, fromMs, toMs }, visit) {
  const skipped = [];
  const files = discoverTranscripts({
    root,
    projectName,
    sinceMs: fromMs,
    skipped,
  });
  const counters = emptyCounters();
  counters.unreadable += skipped.length;
  const owner = new Map(); // dedupe key -> run id
  const rel = (p) => p.slice(root.length + 1).replaceAll('\\', '/');
  for (const f of files) {
    const read = await tryReadTranscript(f.path, { fromMs, toMs });
    mergeCounters(counters, read.counters);
    const id = rel(f.path);
    const dedupe = (list) => {
      const kept = [];
      for (const ev of list) {
        const key = dedupeKey(ev);
        if (key) {
          const seenIn = owner.get(key);
          if (seenIn !== undefined && seenIn !== id) continue;
          owner.set(key, id);
        }
        kept.push(ev);
      }
      return kept;
    };
    const events = dedupe(read.events);
    if (events.length === 0) continue;
    const extras = dedupe(read.extras);
    const meta = f.kind === 'subagent' ? readMeta(f.path) : {};
    // A teammate's own agentType is its name; the definition it runs is customAgentType.
    const definition = [
      meta.customAgentType,
      meta.spawnedAgentType,
      meta.agentType,
    ].find((v) => typeof v === 'string');
    visit({
      id,
      kind: f.kind,
      project: f.project,
      sessionId: f.sessionId,
      agentId: f.agentId,
      agentType: f.kind === 'main' ? 'main' : (definition ?? 'unknown'),
      name:
        typeof meta.name === 'string'
          ? meta.name
          : typeof meta.agentType === 'string'
            ? meta.agentType
            : null,
      metaModel: typeof meta.model === 'string' ? meta.model : null,
      events,
      texts: extras,
    });
  }
  return counters;
}

/** scanRuns, keeping every run: what the signals that work on the 14-day load read. */
export async function loadRuns(range) {
  const runs = [];
  const counters = await scanRuns(range, (run) => runs.push(run));
  return { runs, counters };
}
