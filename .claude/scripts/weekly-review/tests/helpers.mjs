// Builders for synthetic transcripts. Everything here is invented: no session
// text from real transcripts goes into a fixture. Records follow the real
// layout (one JSON object per line, one assistant record per content block).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadRuns } from '../lib/transcripts.mjs';

/** Tue 2026-11-03 11:00 CT (17:00 UTC, CST). A weekday inside market hours. */
export const T0 = Date.UTC(2026, 10, 3, 17, 0, 0);
export const iso = (min, sec = 0) =>
  new Date(T0 + min * 60_000 + sec * 1000).toISOString();
export const ms = (min, sec = 0) => T0 + min * 60_000 + sec * 1000;

let counter = 0;
const nextId = (prefix) => `${prefix}_${(counter += 1)}`;

export class Transcript {
  constructor(sessionId = 'sess-1') {
    this.sessionId = sessionId;
    this.lines = [];
  }

  base(type, ts) {
    return {
      type,
      uuid: nextId('uuid'),
      timestamp: ts,
      sessionId: this.sessionId,
      isSidechain: false,
    };
  }

  /** One assistant record carrying a single tool_use block. */
  use({
    ts,
    id,
    name = 'Bash',
    input = { command: 'echo hi' },
    msgId = nextId('msg'),
    model = 'claude-sonnet-5-5',
    usage,
    cwd,
  } = {}) {
    this.lines.push(
      JSON.stringify({
        ...this.base('assistant', ts),
        ...(cwd === undefined ? {} : { cwd }),
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          stop_reason: 'tool_use',
          usage: usage ?? {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: [{ type: 'tool_use', id, name, input }],
        },
      }),
    );
    return this;
  }

  /** An assistant text record that ends the turn. */
  endTurn(
    ts,
    { model = 'claude-sonnet-5-5', msgId = nextId('msg'), text = 'done' } = {},
  ) {
    this.lines.push(
      JSON.stringify({
        ...this.base('assistant', ts),
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text }],
        },
      }),
    );
    return this;
  }

  /** An attachment record: hook output, a queued command, a reminder. */
  attachment(ts, attachment) {
    this.lines.push(
      JSON.stringify({ ...this.base('attachment', ts), attachment }),
    );
    return this;
  }

  /** A plain assistant record that does not end the turn. */
  assistant(
    ts,
    {
      model = 'claude-sonnet-5-5',
      msgId = nextId('msg'),
      usage,
      stop = 'tool_use',
    } = {},
  ) {
    this.lines.push(
      JSON.stringify({
        ...this.base('assistant', ts),
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          stop_reason: stop,
          usage: usage ?? { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: 'thinking' }],
        },
      }),
    );
    return this;
  }

  result({
    ts,
    id,
    text = 'ok',
    pd,
    bgTask = false,
    isError = false,
    resolvedModel,
  }) {
    const rec = {
      ...this.base('user', ts),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: text,
            ...(isError ? { is_error: true } : {}),
          },
        ],
      },
      toolUseResult: {
        stdout: text,
        ...(bgTask ? { backgroundTaskId: 'bg1' } : {}),
        ...(resolvedModel ? { resolvedModel } : {}),
      },
    };
    if (pd) rec.permissionDecision = pd;
    this.lines.push(JSON.stringify(rec));
    return this;
  }

  /** A user text record. origin: 'human' | 'task-notification' | 'peer' | 'coordinator' | null. */
  user(ts, text, origin = 'human') {
    const rec = {
      ...this.base('user', ts),
      message: { role: 'user', content: text },
    };
    if (origin) rec.origin = { kind: origin };
    if (origin === 'human') rec.promptSource = 'typed';
    this.lines.push(JSON.stringify(rec));
    return this;
  }

  raw(line) {
    this.lines.push(line);
    return this;
  }

  toString() {
    return `${this.lines.join('\n')}\n`;
  }
}

/** A call and its result in one go. */
export function call(
  tx,
  {
    id,
    startMin,
    endMin,
    name = 'Bash',
    input,
    pd,
    bgTask,
    text,
    msgId,
    endSec = 0,
  },
) {
  tx.use({
    ts: iso(startMin),
    id,
    name,
    input: input ?? { command: 'echo hi' },
    msgId,
  });
  if (endMin !== null && endMin !== undefined)
    tx.result({ ts: iso(endMin, endSec), id, pd, bgTask, text });
  return tx;
}

export const USER_OK = {
  decision: 'accept',
  source: 'user_temporary',
  reasonType: 'rule:userSettings',
};
export const RULE_OK = {
  decision: 'accept',
  source: 'config',
  reasonType: 'classifier',
};

/**
 * Write transcripts into a temp projects folder and load them with the real
 * reader. files: { 'rel/path.jsonl': Transcript | string | object (for .json) }.
 */
export async function loadFixture(
  files,
  {
    project = 'F--dev-strike-calculator',
    fromMs = T0 - 2 * 86_400_000,
    toMs = T0 + 3 * 86_400_000,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, project, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      typeof body === 'string'
        ? body
        : rel.endsWith('.json')
          ? JSON.stringify(body)
          : body.toString(),
    );
  }
  try {
    const loaded = await loadRuns({ root, projectName: project, fromMs, toMs });
    return { ...loaded, root };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Runs only, for signal tests. */
export async function runsOf(files, opts) {
  return (await loadFixture(files, opts)).runs;
}

export const WINDOW = { start: T0 - 86_400_000, end: T0 + 86_400_000 };
