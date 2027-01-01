#!/usr/bin/env node
// Stop hook: finds what the last message asks the owner for, and blocks the turn end so that the session asks
// it with AskUserQuestion. Register question-prompt.sh, not this file: it starts Node only for a payload that
// could hold such a sentence. Design: docs/superpowers/specs/2026-12-31-question-prompt-check-design.md.
// Tests: .claude/hooks/tests/question-prompt.test.mjs.
//
// A sentence is sent back once per turn (the payload's prompt_id), and a turn is blocked at most twice. The
// hook's only memory is <.claude>/state/question-prompt.tsv, found from this file's location: one line per
// block, holding the time, the session id, the prompt_id and a hash of each sentence the reason quoted. It
// never makes that folder, so a session started in a git worktree, which has none, isn't checked.
//
// It fails open: a payload it can't use, a log it can't read or write, or any error lets the turn end. It
// exits 0 in every case. Importing it (a test, a replay over transcripts) runs nothing.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WAITS = /\b(?:wait(?:s|ing)? (?:on|for)|on hold for) your?\b/i;
const NEEDS =
  /\bneeds? your (?:yes|no|go|ok|okay|answers?|approval|decisions?|read|reply|choice|pick)\b/i;
// Nothing waits, or the need is only a possibility. Tested on one clause.
const NOT_NOW =
  /^\W*(?:if|once|when|until)\b|\b(?:nothing|nobody|none|neither)\b|\bno (?:\w+ ){1,2}(?:(?:is|are) )?(?:wait|need)|(?:n['’]t|\bnot|\bwithout) (?:\w+ )?(?:wait|need)|\b(?:something|anything|whatever|any|findings?|ones?|points?|questions?) (?:that )?needs? your\b|\b(?:was|were) waiting\b/i;
// Both somewhere in the message: what asks_for in spec-review-stop.sh takes for a waiver request.
const WAIVER = [/waive review/i, /(?:specs|plans)[\\/]+\w/i];

/** The sentences of `message` that ask the owner for something, in order. */
export function findAsks(message) {
  if (message.includes('APPROVAL NEEDED')) return [];
  if (WAIVER.every((part) => part.test(message))) return [];
  // Code, quoted text and links can't ask. Each is a number between two NULs until the end.
  const taken = [];
  const take = (text) => `\0${taken.push(text) - 1}\0`;
  const putBack = (text) =>
    text.replace(/\0(\d+)\0/g, (_mark, n) => putBack(taken[n]));
  return message
    .replaceAll('\0', '')
    .replace(/```[\s\S]*?(?:```|$)/g, take)
    .replace(/`[^`\n]*`/g, take)
    .replace(/^[ \t]*(?:>|\||#+ ).*$/gm, '')
    .replace(/"[^"\n]{0,400}"|“[^”\n]{0,400}”/g, take)
    .replace(/https?:\/\/\S*[^\s?!.,;:)*_]/g, take)
    .split(/\n+|(?<=[.!?:][*_)]{0,9})\s+/)
    .map((sentence) => sentence.trim())
    .filter(
      (sentence) =>
        /[^\s?!(]!*\?[?!]*[*_)]*$/.test(sentence) ||
        sentence
          .split(/[,;:]\s|\s(?:but|and|so|because)\s/i)
          .some(
            (part) =>
              (WAITS.test(part) || NEEDS.test(part)) && !NOT_NOW.test(part),
          ),
    )
    .map((sentence) => putBack(sentence));
}

const LOG = new URL('../state/question-prompt.tsv', import.meta.url);
const BLOCK_LIMIT = 2; // blocks in one turn; after that it ends, whatever the message holds
const QUOTE_LIMIT = 5; // sentences a reason quotes

const hashOf = (sentence) =>
  createHash('sha256').update(sentence).digest('hex').slice(0, 16);

/** The sentence hashes of each block already made in this turn. A missing log holds none. */
function earlierBlocks(session, turn) {
  let text;
  try {
    text = readFileSync(LOG, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .map((line) => line.trimEnd().split('\t'))
    .filter(([, by, during]) => by === session && during === turn)
    .map(([, , , hashes = '']) => hashes.split(','));
}

/** What Claude is told. A one-time wake is named, because an open prompt would hold it up. */
function reasonFor(asks, crons) {
  const quotes = asks.map((sentence) => `"${sentence}"`).join(', ');
  const reason = `Your message asks the owner for something in text: ${quotes}. They miss questions in text. Ask each one with AskUserQuestion now, in plain words that make sense on their own, with your recommendation first. If there is work you can finish in this turn without the answer, do that first. A running agent or build is no reason to leave a question in text. If a sentence isn't a question for the owner, or they have already answered it or put it off in a prompt, don't ask it again: leave it as it is and end your turn.`;
  const wakes = Array.isArray(crons)
    ? crons.filter((cron) => cron?.recurring === false)
    : [];
  if (wakes.length === 0) return reason;
  const schedules = wakes.map((wake) => wake.schedule).join(', ');
  return `${reason} You have a wake scheduled (${schedules}), and an open prompt would hold it up. If it is due before the owner is likely to answer, leave the question in text for now, and open the prompt right after the wake has run.`;
}

function check() {
  // A headless run (claude -p) has nobody to answer and no AskUserQuestion tool.
  if (process.env.CLAUDE_CODE_SESSION_ATTENDED === '0') return;
  const {
    session_id: session,
    prompt_id: turn,
    last_assistant_message: message,
    session_crons: crons,
  } = JSON.parse(readFileSync(0, 'utf8'));
  // Without the turn's id a retry looks like a new turn, and the block would repeat.
  if (typeof message !== 'string' || !session || !turn) return;
  const asks = [...new Set(findAsks(message))];
  if (asks.length === 0) return;

  const blocks = earlierBlocks(session, turn);
  if (blocks.length >= BLOCK_LIMIT) return;
  const sentBack = new Set(blocks.flat());
  const fresh = asks.filter((sentence) => !sentBack.has(hashOf(sentence)));
  if (fresh.length === 0) return;
  // Only a quoted sentence counts as sent back: one past the limit is new at the next stop.
  const quoted = fresh.slice(0, QUOTE_LIMIT);

  // The line goes first: a block that left none would come again at every stop.
  // The line break is ahead of it, so that a line cut off by a crash or an edit can't swallow this one.
  const now = Math.floor(Date.now() / 1000);
  appendFileSync(
    LOG,
    `\n${now}\t${session}\t${turn}\t${quoted.map(hashOf).join(',')}`,
  );
  process.stdout.write(
    `${JSON.stringify({ decision: 'block', reason: reasonFor(quoted, crons) })}\n`,
  );
}

/** Whether node was started on this file, and not on a module that imports it. */
function isEntryPoint() {
  try {
    return (
      realpathSync.native(process.argv[1]) ===
      realpathSync.native(fileURLToPath(import.meta.url))
    );
  } catch {
    return false; // no script argument (node -e), so this is an import
  }
}

if (isEntryPoint()) {
  try {
    check();
  } catch (error) {
    // Fail open: the turn ends, and stderr (the debug log) says why.
    process.stderr.write(`question-prompt: not checked: ${error.message}\n`);
  }
}
