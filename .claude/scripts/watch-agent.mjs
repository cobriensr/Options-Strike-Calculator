// Watch a background subagent and report what needs the main session's attention. Run it as a Monitor;
// each stdout line is one event, with its time in CT. Design:
// docs/superpowers/specs/2026-12-02-agent-watch-hook-design.md, section 1. Tests: .claude/hooks/tests/agent-watch.test.mjs.
//
//   node watch-agent.mjs <transcript.jsonl> [--root <project dir>] [--pending 4] [--quiet 10] [--poll 30]
//
// The transcript is <session transcript minus .jsonl>/subagents/agent-<id>.jsonl, not the tasks/<id>.output
// file the Agent result names (a 0-byte placeholder). --root is the project folder whose .worktrees/<name>
// the agent works in (default: the current folder). --pending and --quiet are minutes, --poll is seconds
// (30; shorter only in the tests).
//
// Events:
//   PENDING   a tool call with no result after --pending minutes: almost always a permission prompt waiting
//             on the owner. The command starts at its first ask-rule verb (rm, sudo, git restore, ...). Once per call.
//             A call queued behind an earlier call from the same message counts from that call's result.
//   resumed   a call reported PENDING got its result
//   QUIET     no transcript entries for --quiet minutes with nothing pending, once per quiet spell. It is also
//             the alarm for an agent that ended its turn to wait on a background command and never woke.
//   commit    a new commit on the worktree's first-parent line, oldest first. Nothing is read while a rebase or a
//             bisect is under way (HEAD is then on commits that are not the agent's), and a new HEAD is
//             reported once it has stayed the same for a second read at least 1 s later. A merge, cherry-pick
//             or revert only adds commits, so those are reported as they land.
//   HEAD moved  HEAD stopped descending from the last commit seen (a rebase, --amend); the new HEAD is the baseline
//   HELD      a rebase or bisect has held commit reports back for --quiet minutes, once per spell: the agent may
//             be stuck on a conflict, or have left the operation unfinished
//   (one watcher per agent) the last watcher started for an agent owns it: an older one prints that a newer
//             one took over and exits 0, so a quick re-arm does not print every line twice
//   DONE      agent-<id>.meta.json says "finished": true, and is not older than the transcript's last entry
//             (a resumed agent writes entries after the old meta), on two ticks in a row. The script then exits 0.
//             An end_turn alone is not done: the agent may be waiting on a background command.
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const USAGE =
  'usage: watch-agent.mjs <transcript.jsonl> [--root <project dir>] [--pending <min>] [--quiet <min>] [--poll <sec>]';

function parseArgs(argv) {
  const opts = {
    transcript: null,
    root: process.cwd(),
    pending: 4,
    quiet: 10,
    poll: 30,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') {
      opts.root = argv[++i];
      if (!opts.root) return null;
    } else if (a === '--pending' || a === '--quiet' || a === '--poll') {
      const n = Number(argv[++i]);
      if (!(n > 0)) return null;
      opts[a.slice(2)] = n;
    } else if (a.startsWith('--') || opts.transcript) {
      return null;
    } else {
      opts.transcript = a;
    }
  }
  return opts.transcript ? opts : null;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts) {
  console.error(USAGE);
  process.exit(2);
}
const transcript = opts.transcript;
const root = opts.root.replaceAll('\\', '/').replace(/\/+$/, '');
const PENDING_MS = opts.pending * 60_000;
const QUIET_MS = opts.quiet * 60_000;
const POLL_MS = opts.poll * 1000;
const SNIPPET_CHARS = 300;

const agentId = basename(transcript)
  .replace(/^agent-/, '')
  .replace(/\.jsonl$/, '');
const metaPath = transcript.endsWith('.jsonl')
  ? `${transcript.slice(0, -'.jsonl'.length)}.meta.json`
  : `${transcript}.meta.json`;
const stateDir = join(tmpdir(), 'claude-watch-agent');
const statePath = join(stateDir, `${agentId}.json`);
// Who owns this agent's watch: the last watcher started writes its token here and an older one stops.
const ownerPath = join(stateDir, `${agentId}.owner`);
const ownerToken = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;

const ct = (d = new Date()) =>
  d.toLocaleTimeString('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
const emit = (msg) => console.log(`${ct()} ${msg}`);

// --- the transcript -------------------------------------------------------------------------------------

const started = Date.now();
// tool_use id -> { at, messageId, name, snippet, alerted }, in the order recorded. `at` is where the PENDING
// clock starts: the call's own time, or the later result of an earlier call of its message.
const pending = new Map();
let offset = 0; // bytes consumed: only whole lines, so a partial last line is read again once complete
let lastEntryAt = 0; // the newest entry timestamp seen, ms; 0 before the first
let quietAlerted = false;
let firstUserSeen = false;
let worktreeName = null;
let lastHead = null; // the last HEAD reported (or taken as the baseline) in worktreeName; null until read

// The part of a command that needs approval: from its first ask-rule verb, not the cd/env preamble. The
// lookbehind keeps `--rm` and words that merely end in rm (perform) from counting.
const ASK_VERB =
  /(?<![\w-])(?:rm|sudo|chmod|sed -i|git (?:restore|checkout|reset|clean|push|branch (?:-D|--delete --force)|commit --amend|rebase (?:-i|--interactive)))(?![\w-])/;

function snippetOf(block) {
  const input = block.input ?? {};
  const text = String(
    input.command ?? input.file_path ?? input.pattern ?? JSON.stringify(input),
  ).replace(/\s+/g, ' ');
  const at = Math.max(0, text.search(ASK_VERB));
  return text.slice(at, at + SNIPPET_CHARS);
}

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
          .join('\n')
      : '';

// The worktree an agent works in is named in its dispatch prompt and in the cd of its commands; the last
// name seen wins. A trailing sentence period is not part of the name, and a name of dots alone is none.
const WORKTREE_RE = /[\\/]\.worktrees[\\/]([A-Za-z0-9._-]+)/g;
function noteWorktree(text) {
  for (const m of text.matchAll(WORKTREE_RE)) {
    const name = m[1].replace(/\.+$/, '');
    if (name && name !== worktreeName) {
      worktreeName = name;
      lastHead = null; // a new worktree: its first settled HEAD becomes the baseline
      candidate = null;
      readFailures = 0;
      heldSince = null;
      heldAlerted = false;
    }
  }
}

// The harness runs a call it doesn't treat as concurrency-safe only after the earlier calls of its message.
// So a result moves the clock of each call recorded after it in that message up to the result's time, never
// back (a result with no time parses to NaN, which moves nothing).
function moveQueuedClocks(answeredId, messageId, ts) {
  let later = false;
  for (const [id, p] of pending) {
    const queued = later && p.messageId === messageId;
    if (queued && !p.alerted && ts > p.at) p.at = ts;
    later ||= id === answeredId;
  }
}

function ingest(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (!entry || typeof entry !== 'object') return;
  const ts = Date.parse(entry.timestamp);
  if (ts > lastEntryAt) lastEntryAt = ts;
  // Only the conversation itself: `api-request-blob` entries replay earlier tool_use blocks whose results
  // came long ago, so counted they would read as pending.
  if (entry.type !== 'assistant' && entry.type !== 'user') return;
  const content = entry.message?.content;
  if (entry.type === 'user' && !firstUserSeen) {
    firstUserSeen = true;
    noteWorktree(textOf(content)); // the dispatch prompt
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type === 'tool_use') {
      pending.set(block.id, {
        at: ts || lastEntryAt || started,
        messageId: entry.message.id, // none: a message of its own
        name: block.name,
        snippet: snippetOf(block),
        alerted: false,
      });
      if (
        (block.name === 'Bash' || block.name === 'PowerShell') &&
        typeof block.input?.command === 'string'
      ) {
        noteWorktree(block.input.command);
      }
    } else if (block?.type === 'tool_result') {
      const p = pending.get(block.tool_use_id);
      if (p?.alerted) emit(`resumed: ${p.name} got its result`);
      if (p?.messageId) moveQueuedClocks(block.tool_use_id, p.messageId, ts);
      pending.delete(block.tool_use_id);
    }
  }
}

// Reads what was appended since the last call; true when it held a whole line.
function readNew() {
  const size = statSync(transcript).size;
  if (size <= offset) return false;
  const buf = Buffer.alloc(size - offset);
  const fd = openSync(transcript, 'r');
  try {
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, offset + got);
      if (n === 0) break;
      got += n;
    }
  } finally {
    closeSync(fd);
  }
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return false;
  offset += end + 1;
  for (const line of buf.subarray(0, end).toString('utf8').split('\n'))
    if (line.trim()) ingest(line);
  return true;
}

// --- done ------------------------------------------------------------------------------------------------

function metaSaysFinished() {
  try {
    if (JSON.parse(readFileSync(metaPath, 'utf8')).finished !== true)
      return false;
    return statSync(metaPath).mtimeMs >= lastEntryAt;
  } catch {
    return false;
  }
}

// --- commits ----------------------------------------------------------------------------------------------

// Where a re-armed watcher starts: the worktree and HEAD the last one had reported.
let saved = null;
try {
  saved = JSON.parse(readFileSync(statePath, 'utf8'));
} catch {
  // first run for this agent
}

// Saves in a row that did not land. While it is above 0 each tick saves again (after the last commit no HEAD
// change comes to do it), and DONE waits for up to MAX_FAILURES of those retries. On Windows a rename over a
// file another process has open fails (EPERM), a reader of the state included.
let saveFailures = 0;

// Written beside the state file and renamed over it, so a reader finds the old state or the new one, never part
// of a file. The temp name holds the process id: two watchers can briefly run for one agent.
function persist() {
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      tmpPath,
      JSON.stringify({ worktree: worktreeName, head: lastHead }),
    );
    renameSync(tmpPath, statePath);
    saveFailures = 0;
  } catch {
    // losing the state only costs a re-armed watcher its catch-up
    saveFailures++;
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // it can't be removed: the next save writes over it
    }
  }
}

// Every git call is wrapped: a failure (no such worktree yet, one removed, git missing) is skipped, never fatal.
function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  return { status: r.error ? null : r.status, out: (r.stdout ?? '').trim() };
}

// The markers of an operation that rewrites history, or walks HEAD through commits that are not the agent's:
// a rebase (either backend) and a bisect. A merge, cherry-pick or revert only ADDS commits on HEAD's
// first-parent line, so HEAD read part way through one is a real commit; and their markers (MERGE_HEAD,
// CHERRY_PICK_HEAD, REVERT_HEAD, sequencer) can outlive the operation (a cherry-pick finished with a plain
// `git commit` leaves sequencer/ behind for good), which would hold back every later report. Git keeps
// the markers per worktree, so a linked worktree's live under the main repo's .git/worktrees/<name>, which
// only `rev-parse --git-path` knows.
const OPERATION_MARKERS = ['rebase-merge', 'rebase-apply', 'BISECT_LOG'];

// HEAD, and the markers' names and absolute paths, from one git call; null when git can't say. HEAD and the
// paths come from the same process, and git sits in the worktree for as little time as it can (Windows
// can't delete a folder a process is running in). Whether a marker exists is checked after git has exited,
// so there is still a gap between git reading HEAD and that check: the single call shortens it to git's
// exit time, it does not remove it. The stability rule below covers what the gap leaves.
function readHead(dir) {
  const r = git(dir, [
    'rev-parse',
    'HEAD',
    ...OPERATION_MARKERS.flatMap((m) => ['--git-path', m]),
  ]);
  if (r.status !== 0) return null;
  const [head, ...paths] = r.out.split(/\r?\n/).filter(Boolean);
  const markers = paths.map((p, i) => ({
    name: OPERATION_MARKERS[i],
    path: resolve(dir, p),
  }));
  return head ? { head, markers } : null;
}

// While a rebase is under way HEAD sits on an intermediate commit, for as long as a conflict takes to
// resolve. Read then, it would be reported as a HEAD moved to a commit about to be replaced, and the next
// tick would list the replayed commits as new. Guards, because a git call takes about as long as a short
// rebase, so a rebase can start and stop between two of the watcher's own git calls:
//   1. a HEAD read while a marker exists, or with one that appeared by the time the read returned, is
//      thrown away and the baseline stays as it was. A marker that holds reads back for --quiet minutes is
//      said once (HELD): the agent may be stuck on it, or have left it unfinished;
//   2. a HEAD that is not the last one reported, and the very first HEAD (the baseline), must be seen
//      unchanged on a second read at least STABLE_MS later (one tick in production) before it counts: this
//      covers the window in which `rebase --apply` has detached HEAD and has not created its marker yet;
//   3. DONE waits for a HEAD that is still settling, and for up to MAX_FAILURES ticks after git failed
//      to read it (a spawn timeout under load), so the last commit is reported first.
// A HEAD that keeps changing on every read (commits faster than the tick) is reported once it pauses.
// Durations here use performance.now(), not the wall clock, so a clock change can't shorten or stretch them.
const STABLE_MS = 1000;
const MAX_FAILURES = 3; // failed git reads, or failed saves, in a row that DONE still waits through
const mono = () => performance.now();
let candidate = null; // { head, at }: a HEAD, not yet the last reported, first seen at `at`
let readFailures = 0; // consecutive ticks on which git could not read the worktree
let heldSince = null; // when a marker first held reads back in this spell
let heldAlerted = false;

// True once `head` has been read unchanged on two reads at least STABLE_MS apart; a first read starts the clock.
function settled(head) {
  const t = mono();
  if (candidate?.head !== head) {
    candidate = { head, at: t };
    return false;
  }
  return t - candidate.at >= STABLE_MS;
}

function checkCommits() {
  const dir = worktreeName ? `${root}/.worktrees/${worktreeName}` : null;
  // A linked worktree has a .git file. Without one (a folder a failed `git worktree remove` left behind),
  // `git -C` would walk up to the main repo and report main's commits as the agent's.
  if (!dir || !existsSync(`${dir}/.git`)) {
    candidate = null;
    readFailures = 0;
    heldSince = null;
    heldAlerted = false;
    return;
  }
  const read = readHead(dir);
  if (!read) {
    // Not there yet, or git could not say (a spawn timeout under load): keep what is pending and let the
    // tick hold DONE, for the first MAX_FAILURES failures in a row.
    if (++readFailures > MAX_FAILURES) candidate = null;
    return;
  }
  readFailures = 0;
  const held = read.markers.find((m) => existsSync(m.path));
  if (held) {
    candidate = null;
    const t = mono();
    heldSince ??= t;
    if (!heldAlerted && t - heldSince >= QUIET_MS) {
      heldAlerted = true;
      emit(
        `HELD: ${held.name} under way in ${worktreeName} for ${Math.round((t - heldSince) / 60_000)} min; commits are not reported until it ends`,
      );
    }
    return;
  }
  heldSince = null;
  heldAlerted = false;
  const head = read.head;
  if (lastHead === null) {
    const resume = saved?.worktree === worktreeName && saved.head;
    if (resume) {
      saved = null;
      lastHead = resume;
    } else {
      if (!settled(head)) return;
      candidate = null;
      saved = null;
      lastHead = head;
      persist(); // the first HEAD seen to settle is the baseline, silently
      return;
    }
  }
  if (head === lastHead) return void (candidate = null);
  if (!settled(head)) return;
  candidate = null;
  const anc = git(dir, ['merge-base', '--is-ancestor', lastHead, head]);
  if (anc.status === 0) {
    const log = git(dir, [
      'log',
      '--first-parent',
      '--reverse',
      '--format=%h %s',
      `${lastHead}..${head}`,
    ]);
    if (log.status !== 0) return;
    for (const l of log.out.split('\n')) if (l) emit(`commit: ${l}`);
  } else if (anc.status === 1 || anc.status === 128) {
    emit(`HEAD moved: ${lastHead.slice(0, 7)} -> ${head.slice(0, 7)}`);
  } else {
    return;
  }
  lastHead = head;
  persist();
}

// --- the loop ---------------------------------------------------------------------------------------------

let readFailure = null;
let doneTicks = 0;
let timer = null;

function tickBody() {
  let grew = false;
  try {
    grew = readNew();
    readFailure = null;
  } catch (err) {
    if (readFailure !== err.message) {
      readFailure = err.message;
      emit(`cannot read transcript: ${err.message}`);
    }
  }
  const now = Date.now();
  if (grew) quietAlerted = false;
  const finished = metaSaysFinished();

  for (const p of pending.values()) {
    if (!p.alerted && now - p.at >= PENDING_MS) {
      p.alerted = true;
      emit(
        `PENDING ${Math.round((now - p.at) / 60_000)} min, no result (likely a permission prompt): ${p.name} ${p.snippet}`,
      );
    }
  }
  const last = lastEntryAt || started;
  if (
    !quietAlerted &&
    !finished &&
    pending.size === 0 &&
    now - last >= QUIET_MS
  ) {
    quietAlerted = true;
    emit(
      `QUIET ${Math.round((now - last) / 60_000)} min: no transcript entries and nothing pending`,
    );
  }

  if (saveFailures > 0) persist();
  checkCommits(); // before DONE, so the last commit is not lost to the exit

  doneTicks = finished ? doneTicks + 1 : 0;
  const waiting =
    candidate !== null ||
    (readFailures > 0 && readFailures <= MAX_FAILURES) ||
    (saveFailures > 0 && saveFailures <= MAX_FAILURES);
  if (doneTicks >= 2 && !waiting) {
    emit('DONE: the agent finished');
    clearInterval(timer); // let the event loop drain: process.exit could cut a piped stdout short
  }
}

// Another watcher for this agent started after this one (a quick re-arm, or a second reminder after a resume):
// two would print every line twice, push notifications included, so the older one stops, saying why.
function newerOwner() {
  try {
    const token = readFileSync(ownerPath, 'utf8').trim();
    return token !== '' && token !== ownerToken;
  } catch {
    return false; // no file, or unreadable: nobody else is known to own the agent
  }
}

let failure = null;
function tick() {
  if (newerOwner()) {
    emit('a newer watcher took over for this agent; this one stops');
    clearInterval(timer);
    return;
  }
  try {
    tickBody();
    failure = null;
  } catch (err) {
    if (failure !== err.message) {
      failure = err.message;
      emit(`watcher error: ${err.message}`);
    }
  }
}

try {
  readNew(); // catch up silently; only state that is still open matters
} catch {
  // reported by the first tick
}
try {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(ownerPath, ownerToken); // the last watcher started for this agent owns it
} catch {
  // without the file no one can be told to stop: the worst case is the duplicate lines this prevents
}
timer = setInterval(tick, POLL_MS);
tick();
