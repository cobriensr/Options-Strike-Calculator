/**
 * The review gate's locks, each one named pipe the OS holds, across every
 * worktree and session of this repo on the workstation:
 *
 * - the main lock (gatePipeName), which one gate that queued with a plan that
 *   is not small (and sync-deps) holds at a time. Spec:
 *   docs/superpowers/specs/gate-lock-2026-11-21.md;
 * - the small lane beside it (lanePipeName), a one-slot lock that a small
 *   plan's gate holds instead of the main lock, so a gate of a few test files
 *   runs beside a gate on the main lock and not behind it (sync-deps holds it
 *   too, with the main lock, while it replaces the shared install);
 * - a pipe per worktree (worktreePipeName, takeWorktreeLock), which a gate
 *   takes before it plans or queues for any other: a second gate in that
 *   worktree is refused at once, never queued;
 * - the GitHub lock (githubPipeName), which one gate that runs on GitHub
 *   holds at a time. It holds neither the main lock nor, but for its
 *   formatting, the lane. Spec:
 *   docs/superpowers/specs/2026-12-31-github-full-gates-design.md.
 *
 * Spec for the lane and the worktree's pipe:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 2, 5
 * and 6.
 *
 * Holding a lock means listening on its pipe. The OS frees the name the
 * moment the holding process exits, however it exits, so no stale lock file
 * or heartbeat exists to go wrong. A gate that finds the main lock, the lane or
 * the GitHub lock taken connects to the holder, reads one JSON line saying who
 * it is, and waits for the holder's socket to close (acquireGateLock). One that
 * would rather go elsewhere than wait tries once, reads that line and hangs up
 * (tryGateLock; spec: docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md,
 * Design 2).
 *
 * The holder also keeps the line of waiting gates, oldest first: a gate that
 * sends it a ticket (when it queued, its pid) is told its place, and told
 * again whenever the line moves. When the holder goes, the gate in first
 * place takes the lock at once and the others hold back for a few seconds,
 * so the gates take their turns in the order they queued. Spec:
 * docs/superpowers/specs/2026-12-23-gate-first-come-design.md, Design 1–5.
 *
 * Node builtins only: .githooks/pre-commit loads scripts/review-gate.mjs in
 * worktrees that have no node_modules.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/** How often a waiter reports that it is still waiting. */
export const PROGRESS_MS = 60_000;

/**
 * How often a waiter tries the name again whether or not it saw the holder
 * leave. Normally the holder's socket closing hands the lock over at once;
 * this is for a close event that never came.
 */
export const FALLBACK_MS = 15_000;

/**
 * How long a holder gets to send its identifying line, from the connect; a
 * holder that keeps a line has the same time to send a waiter's place. For a
 * waiter (acquireGateLock) a holder that is slow (a loaded machine) is named
 * when its line does arrive; this only bounds the wait for the first "waiting
 * for the gate" line, which would otherwise never print. takeWorktreeLock and
 * tryGateLock give a holder no longer than this: at the deadline they settle on
 * an unknown holder.
 */
export const HANDSHAKE_MS = 2_000;

/**
 * How long a waiter that was not first in line holds back when its holder
 * goes, so that the first one takes the lock: it connects in that time, and
 * never listens. Long enough for the first one's listen plus a few RETRY_MS
 * rounds on a loaded box; short enough that a first place that has died costs
 * only seconds on a handover that follows minutes of hold.
 */
export const HANDOVER_GRACE_MS = 5_000;

/**
 * The pause before a waiter tries again after a connect found nothing there,
 * or a holder hung up before it spoke. Without it a name that is taken but
 * unreachable (a holder mid-exit, something squatting on the name) would be
 * retried as fast as the CPU allows.
 */
export const RETRY_MS = 250;

/**
 * How many refused connects in a row make a waiter say it is waiting, on an
 * unknown holder (whoever it saw last has gone, or it would answer). One is
 * the blip a handover makes (the name is listed for a moment after its holder
 * went), two is still a blip; three in a row, about half a second at RETRY_MS,
 * is a name that is taken but answers nobody, and the waiter would otherwise
 * stay silent for the whole wait cap. The callers that don't wait settle at the
 * same count: tryGateLock on that third refusal, takeWorktreeLock on its third
 * blip.
 */
export const REFUSALS_BEFORE_ANNOUNCING = 3;

/** A waiter gives up after this long: about four gates of queue. */
export const WAIT_CAP_MS = 120 * 60_000;

/**
 * How long a holder of the main lock may run its chain before the runner kills
 * it. Owned by the runner (gate-runner.mjs); it lives here because the
 * wait-cap message tells the reader about it.
 */
export const HOLD_CAP_MS = 75 * 60_000;

/**
 * The same for a gate in the small lane, whose holds take seconds: a lane
 * chain still running at this is a hung test, or a plan that is not small.
 * Here for the same reason as HOLD_CAP_MS. Spec:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 5.
 */
export const SMALL_HOLD_CAP_MS = 5 * 60_000;

/**
 * The same for an `app` gate in the small lane, whose tests take minutes on the
 * lane's one worker. Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 8.
 */
export const APP_LANE_HOLD_CAP_MS = 8 * 60_000;

/**
 * The version of the line protocol, written as the holder line's `queue` field,
 * so a waiter can tell a holder that keeps a line from one that does not.
 */
export const QUEUE_VERSION = 1;

/** A line longer than this, from a holder or from a waiter, is not one of ours. */
export const MAX_LINE_LENGTH = 4_096;

const MINUTE_MS = 60_000;

/**
 * @typedef {{ pid: number, worktree: string, startedAt: number }} GateHolder
 *   Who holds the lock: the runner's pid, the worktree it runs in, and when
 *   it took the lock (epoch ms).
 *
 * @typedef {{ k: number, n: number }} GatePlace
 *   A waiting gate's place in its holder's line: k of n, first place 1.
 *
 * @typedef {{
 *   holder: GateHolder | null,
 *   runningMin: number | null,
 *   place: GatePlace | null,
 *   line: string,
 * }} GateWait
 *   What `onWait` gets. `holder` is null when the holder did not identify
 *   itself (no line, a cut-short one, or one that is not ours). `place` is null
 *   while the holder has told this gate none: it keeps no line, it has not
 *   ranked the gate yet, or the gate is between holders. `line` is the text to
 *   print, with `; place k of n in line` at its end while a place is known.
 */

/** The main lock's name starts with this (gatePipeName). */
export const MAIN_PIPE_PREFIX = 'strike-calc-review-gate-';

/** The small lane's name starts with this (lanePipeName). */
export const LANE_PIPE_PREFIX = 'strike-calc-review-gate-small-';

/** The GitHub lock's name starts with this (githubPipeName). */
export const GITHUB_PIPE_PREFIX = 'strike-calc-review-gate-github-';

/** The worktree lock's name starts with this (worktreePipeName). */
export const WORKTREE_PIPE_PREFIX = 'strike-calc-review-gate-wt-';

/**
 * The first words of the refusal a gate gets in a worktree whose pipe another
 * gate holds (takeWorktreeLock).
 */
export const WORKTREE_BUSY = 'review-gate: another gate holds this worktree';

/**
 * A pipe name: `prefix` and the first 12 hex of the sha1 of the real path of
 * `rawDir` (resolved from `cwd`), as the platform spells a pipe. Throws
 * (ENOENT) when that directory does not exist.
 *
 * A pipe path on Windows, a Linux abstract socket (the leading NUL): neither
 * leaves a file behind to go stale. Any other platform throws, so a gate there
 * fails at once and says why, not after two hours of listens that cannot work.
 *
 * @param {string} prefix
 * @param {string} rawDir
 * @param {string} cwd
 * @returns {string}
 */
function pipeNameFor(prefix, rawDir, cwd) {
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'linux') {
    throw new Error(
      `review-gate: the gate lock supports Windows and Linux, not ${process.platform}`,
    );
  }
  const real = realpathSync.native(path.resolve(cwd, rawDir));
  // realpath already returns the on-disk case on Windows, which does not tell
  // `C:` from `c:`; lowercasing too keeps the name from depending on that.
  const key = windows ? real.toLowerCase() : real;
  // A name, not a secret: sha1 is only a short stable spelling of the path.
  const id = createHash('sha1').update(key).digest('hex').slice(0, 12);
  const name = `${prefix}${id}`;
  return windows ? `\\\\.\\pipe\\${name}` : `\0${name}`;
}

/**
 * The lock's name. `rawCommonDir` is what `git rev-parse --git-common-dir`
 * printed in `cwd`: `.git` in the main checkout, `../.git` in a subfolder of
 * it, an absolute path in a linked worktree. All three resolve to one real
 * directory, so every worktree of the repo gets the same name. Throws (ENOENT)
 * when that directory does not exist, and on a platform with no pipe name
 * (pipeNameFor).
 *
 * @param {string} rawCommonDir
 * @param {string} cwd
 * @returns {string}
 */
export function gatePipeName(rawCommonDir, cwd) {
  return pipeNameFor(MAIN_PIPE_PREFIX, rawCommonDir, cwd);
}

/**
 * The small lane's name: gatePipeName's, with the lane's prefix in place of the
 * main one and the same id, so every worktree of the repo gets one lane as it
 * gets one main lock. Throws as gatePipeName does.
 *
 * @param {string} rawCommonDir What `git rev-parse --git-common-dir` printed
 *   in `cwd`.
 * @param {string} cwd
 * @returns {string}
 */
export function lanePipeName(rawCommonDir, cwd) {
  return pipeNameFor(LANE_PIPE_PREFIX, rawCommonDir, cwd);
}

/**
 * The GitHub lock's name: gatePipeName's, with a prefix of its own and the same
 * id, so the repo sends one full gate to GitHub at a time, whichever worktree it
 * is from. Throws as gatePipeName does.
 *
 * @param {string} rawCommonDir What `git rev-parse --git-common-dir` printed
 *   in `cwd`.
 * @param {string} cwd
 * @returns {string}
 */
export function githubPipeName(rawCommonDir, cwd) {
  return pipeNameFor(GITHUB_PIPE_PREFIX, rawCommonDir, cwd);
}

/**
 * The worktree lock's name. `rawGitDir` is what `git rev-parse
 * --absolute-git-dir` printed in `cwd`: the worktree's own admin directory,
 * the same from any folder of that worktree and different in every other one.
 * It is made as gatePipeName makes its own, so a gate started from `f:` and
 * one from `F:` get one name.
 *
 * The prefix is its own. In a main checkout (or any lone clone) the git dir
 * and the common dir are one folder, and on gatePipeName's prefix this would
 * be the main lock's name: the gate would hold it as its worktree pipe, then
 * wait on itself for the main lock.
 *
 * @param {string} rawGitDir
 * @param {string} cwd
 * @returns {string}
 */
export function worktreePipeName(rawGitDir, cwd) {
  return pipeNameFor(WORKTREE_PIPE_PREFIX, rawGitDir, cwd);
}

/** The pipe name as a log line can show it (the abstract form starts with NUL). */
function shown(pipeName) {
  return pipeName.replaceAll('\0', '@');
}

function codeOf(err) {
  return String(err?.code ?? err?.name ?? 'unknown error');
}

function warn(message) {
  console.warn(`review-gate: ${message}`);
}

/**
 * The holder's line, or null for anything else: not JSON, not an object, or
 * the wrong fields. The line comes from another process, so nothing in it is
 * trusted until it has the shape. `queue` is whether the holder keeps a line
 * of waiting gates: its line's `queue` is this protocol's QUEUE_VERSION.
 * `holdCapMin` is the hold cap the holder runs under, when its line gives one
 * as a whole number of minutes above 0, and null otherwise: older code wrote
 * none. `full` is whether the holder's plan is full, when its line says so
 * with a boolean, and null otherwise: older code and sync-deps write none.
 * `branch` is whether the line says the holder runs a branch gate, which is
 * only `true` itself: every other value is read as none, since a gate writes
 * no key for any other plan. All three stay out of `holder`, so what `onWait`
 * gets keeps its shape.
 *
 * @param {string} text
 * @returns {{ holder: GateHolder, queue: boolean, holdCapMin: number | null,
 *   full: boolean | null, branch: boolean } | null}
 */
function parseHolder(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (data === null || typeof data !== 'object') return null;
  const { pid, worktree, startedAt, holdCapMin, full, branch } = data;
  if (!Number.isInteger(pid)) return null;
  if (typeof worktree !== 'string') return null;
  if (!Number.isFinite(startedAt)) return null;
  return {
    holder: { pid, worktree, startedAt },
    queue: data.queue === QUEUE_VERSION,
    holdCapMin:
      Number.isInteger(holdCapMin) && holdCapMin > 0 ? holdCapMin : null,
    full: typeof full === 'boolean' ? full : null,
    branch: branch === true,
  };
}

/**
 * A place line from the holder, `{"place":k,"of":n}`, checked: whole numbers
 * with 1 ≤ k ≤ n, or null for anything else, so a waiter never shows a place
 * it was not validly told.
 *
 * @param {string} text
 * @returns {GatePlace | null}
 */
function parsePlace(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (data === null || typeof data !== 'object') return null;
  const { place: k, of: n } = data;
  if (!Number.isInteger(k) || !Number.isInteger(n)) return null;
  if (k < 1 || k > n) return null;
  return { k, n };
}

/** Whole minutes the holder has been running, never negative. */
function minutesRunning(holder) {
  return Math.max(0, Math.floor((Date.now() - holder.startedAt) / MINUTE_MS));
}

/** `in wt (pid 7, running 3 min)`, or `by an unknown holder`. */
function describeHolder(holder) {
  if (holder === null) return 'held by an unknown holder';
  return `in ${holder.worktree} (pid ${holder.pid}, running ${minutesRunning(holder)} min)`;
}

/**
 * The hold cap a give-up message quotes for `holder`: the one its line named
 * (`holdCapMin`), or the main lock's when it named none, since only the main
 * lock ever had such a holder (code from before the small lane). For an
 * unknown holder every cap is named, `75 min, or 5 min in the small lane (8
 * for an app gate)`, because acquireGateLock does not know which lane its pipe
 * serves: it serves the main lock and the lane alike, by name. (A pipe's holder
 * is always a gate of that pipe's own lane, or sync-deps, which holds both
 * pipes at 75 min, so on the main pipe the cap is always 75 min.)
 *
 * @param {GateHolder | null} holder
 * @param {number | null} holdCapMin
 * @returns {string} "Every cap" above means the main lock's and the lane's.
 *   acquireGateLock serves a third lock by name, the GitHub lock
 *   (githubPipeName). Its cap is left out, so the text does not fit an unknown
 *   holder of that one.
 */
function describeHoldCap(holder, holdCapMin) {
  const main = HOLD_CAP_MS / MINUTE_MS;
  if (holder === null) {
    const small = SMALL_HOLD_CAP_MS / MINUTE_MS;
    const app = APP_LANE_HOLD_CAP_MS / MINUTE_MS;
    return `${main} min, or ${small} min in the small lane (${app} for an app gate)`;
  }
  return `${holdCapMin ?? main} min`;
}

/** Whether `a` and `b` name the same holder. */
function sameHolder(a, b) {
  if (a === null || b === null) return a === b;
  return (
    a.pid === b.pid && a.worktree === b.worktree && a.startedAt === b.startedAt
  );
}

/** `place 2 of 3 in line`. */
function describePlace(place) {
  return `place ${place.k} of ${place.n} in line`;
}

/** Whether `a` and `b` are the same place, or both none. */
function samePlace(a, b) {
  if (a === null || b === null) return a === b;
  return a.k === b.k && a.n === b.n;
}

/**
 * One `listen` on the pipe: `onListening` gets the server once this process
 * holds the name, with `onError` taken off it; `onError` gets any listen error,
 * EADDRINUSE among them.
 *
 * @param {string} pipeName
 * @param {(err: NodeJS.ErrnoException) => void} onError
 * @param {(server: import('node:net').Server) => void} onListening
 */
function listenOnce(pipeName, onError, onListening) {
  const server = net.createServer();
  server.once('error', onError);
  server.listen(pipeName, () => {
    server.removeListener('error', onError);
    onListening(server);
  });
}

/**
 * @typedef {(
 *   | { kind: 'line', parsed: ReturnType<typeof parseHolder> }
 *   | { kind: 'silent' }
 *   | { kind: 'hung-up' }
 *   | { kind: 'refused', code: 'ENOENT' | 'ECONNREFUSED' }
 *   | { kind: 'error', err: NodeJS.ErrnoException }
 * )} FirstLine
 *   What one connect to a holder found: its first line (`parsed` is null for a
 *   line that is not a holder's, or for text longer than MAX_LINE_LENGTH); no
 *   line within HANDSHAKE_MS; a connection that ended before the line; a
 *   connect that found nobody there; or any other error before the connection
 *   opened.
 */

/**
 * Connect to the holder of `pipeName`, read its first line (utf8, joined until
 * `\n`) and hang up, sending nothing. `done` is called once. A connection that
 * opens and then fails before the line (an ECONNRESET, say) is a hang-up, not
 * a connect error.
 *
 * @param {string} pipeName
 * @param {(found: FirstLine) => void} done
 */
function readFirstLine(pipeName, done) {
  let connected = false;
  let finished = false;
  let text = '';
  const socket = net.connect(pipeName);
  socket.setEncoding('utf8');
  /** Settle this connection once: stop it, then tell `done`. */
  const finish = (found) => {
    if (finished) return;
    finished = true;
    clearTimeout(handshakeTimer);
    socket.destroy();
    done(found);
  };
  // From the connect, as acquireGateLock counts it: a connect that hangs is
  // bounded too.
  const handshakeTimer = setTimeout(
    () => finish({ kind: 'silent' }),
    HANDSHAKE_MS,
  );
  socket.once('connect', () => {
    connected = true;
  });
  socket.on('data', (chunk) => {
    text += chunk;
    const end = text.indexOf('\n');
    if (end === -1 && text.length <= MAX_LINE_LENGTH) return;
    // A line, or text longer than any line of ours: not ours.
    const parsed = end === -1 ? null : parseHolder(text.slice(0, end));
    finish({ kind: 'line', parsed });
  });
  socket.on('error', (err) => {
    // Connected, then failed: a hang-up, which the close below settles.
    if (connected) return;
    const code = codeOf(err);
    if (code === 'ENOENT' || code === 'ECONNREFUSED') {
      finish({ kind: 'refused', code });
    } else {
      finish({ kind: 'error', err });
    }
  });
  // Gone before its line: the holder hung up.
  socket.on('close', () => finish({ kind: 'hung-up' }));
}

/**
 * Take the lock, waiting for it if another gate holds it, in the order the
 * gates queued. It serves the main lock, the small lane and the GitHub lock
 * alike: the pipe name says which. The give-up message leaves out the GitHub
 * lock's cap when it names an unknown holder: "every cap" below means the main
 * lock's and the lane's (describeHoldCap).
 *
 * Resolves to `{ release }` once this process listens on the pipe. Rejects
 * after WAIT_CAP_MS of waiting. A waiter is always in one of three states, and
 * only one attempt runs at a time:
 *
 * - trying: `listen`. Success wins. EADDRINUSE sends it to connecting, or back
 *   to waiting when it already has a connection to the holder. Any other
 *   error is warned about by code and retried at the next fallback tick; it
 *   is never read as "the name is free".
 * - connecting: `connect`, then read the holder's line. A refused or missing
 *   pipe means the holder just left (try again after RETRY_MS). A holder that
 *   hangs up before it speaks is an unknown holder (same pause). Any other
 *   error is warned about and retried at the next fallback tick.
 * - waiting: the connection is open and the holder is named. Its socket
 *   closing is the waiter's turn (below); the fallback tick sends it to
 *   trying, and that never opens a second connection.
 *
 * The line (spec: docs/superpowers/specs/2026-12-23-gate-first-come-design.md,
 * Design 2, 4, 5 and 9):
 *
 * - The ticket. A holder whose line has `queue` keeps a line of waiting gates.
 *   The waiter sends it one ticket per connection: when this gate queued
 *   (`queuedAt`, the same for every holder it meets) and its pid. The holder
 *   tells it its place, and tells it again whenever the line moves. A holder
 *   without `queue` cannot read a ticket and is sent none.
 * - The waiting line. A connection's first one waits for the place, or for
 *   HANDSHAKE_MS, whichever comes first (a holder without `queue` is shown at
 *   once), and a place that moves prints again. A line that would say just
 *   what the last one said is not printed twice, and the progress lines keep
 *   their minute through it: one every PROGRESS_MS from the last line printed.
 * - The turn. When the holder's connection closes, the waiter drops its place,
 *   since a place from one holder never counts for the next, and holds its
 *   progress lines until the next connection's first line. With the go-ahead
 *   (it was first in line, or its holder kept no line or never said who it
 *   was) it tries `listen` at once. Any other waiter holds back for
 *   HANDOVER_GRACE_MS: every attempt connects and none listens, the fallback
 *   tick's included, so the first in line takes the name. A connection that
 *   opens ends the hold-back, because someone holds the name, and the waiter
 *   waits on it. The grace running out means the first in line is gone, and
 *   the waiters left race for the name.
 * - A gate that stops loses its place: its ticket goes with its process.
 *
 * The give-up message (spec:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 5)
 * names the holder as last shown, and the hold cap that holder's line gave
 * (`holdCapMin`), or the main lock's for a line that gave none. Between a
 * close and the next line shown, the holder last shown has gone, so the
 * message names an unknown holder, as it does a holder that never said who it
 * was, and gives every cap (describeHoldCap), since this function does not
 * know which lane its pipe serves.
 *
 * The lock rules (R6):
 *
 * - No renew and no TTL. The OS ties the lock to this process: it is held for
 *   as long as the process lives and has not released, and a process that dies
 *   in any way frees it at once.
 * - It fails closed. It resolves only after a successful `listen`. Every other
 *   outcome (an error, a name that answers nobody, a holder that hangs up) is
 *   reported or waited out and retried, and the wait cap rejects. Nothing is
 *   ever read as "free" without a `listen` that said so.
 * - The wait cap (120 min) is longer than one hold cap (75 min), so a queue
 *   that is moving is not cut off by it.
 * - The caller must exit non-zero on a rejection and must never run its chain
 *   without the lock.
 *
 * @param {{
 *   pipeName: string,
 *   holder: { worktree: string, holdCapMin?: number, full?: boolean,
 *     branch?: boolean },
 *   onWait: (wait: GateWait) => void,
 *   label?: string,
 *   queuedAt?: number,
 * }} options `onWait` is called when the holder is first known (or found to be
 *   unknown) and every PROGRESS_MS after, and again when this gate's place
 *   moves or a different gate takes over. `holder` is what this process tells
 *   its own waiters once it holds: its worktree, the hold cap its chain runs
 *   under, in minutes, when it gives one, whether its plan is full, when it
 *   says, and `branch: true` when it runs a branch gate. `label` names the
 *   lock in the waiting line and the give-up
 *   message, `the gate (small lane)`; with none, it is `the gate`. `queuedAt`
 *   is when this gate first queued, in epoch ms, for a gate that has queued
 *   before and keeps its arrival time; with none, it is now. It is the
 *   ticket's, so it must be a number.
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
export function acquireGateLock({
  pipeName,
  holder,
  onWait,
  label = '',
  queuedAt = Date.now(),
}) {
  /** The lock as the waiting line and the give-up message name it. */
  const gate = label === '' ? 'the gate' : `the gate (${label})`;
  return new Promise((resolve, reject) => {
    /** 'idle' | 'trying' | 'connecting' */
    let phase = 'idle';
    let done = false;
    /** The open connection to the holder, if any. */
    let client = null;
    /** Whether `client` has delivered its line, or the wait for it ran out. */
    let handshaken = false;
    /** The holder as last shown; null while unknown. */
    let known = null;
    /** The hold cap `known`'s line gave, in minutes; null when it gave none. */
    let knownCapMin = null;
    /**
     * This gate's place in the line of the holder it is connected to, as last
     * told; null while it has none.
     */
    let place = null;
    /** The place the last waiting line showed, for `announce`. */
    let shownPlace = null;
    /** Whether anything has been shown yet, for `announce`. */
    let announced = false;
    /**
     * The holder whose hang-up was last answered with an immediate retry
     * (undefined: none yet; null: an unknown holder).
     */
    let lastRetried;
    /**
     * Refused connects in a row. A listen or connect that fails some other way,
     * or a connection that opens, starts the count again; a refusal during a
     * hold-back does not count.
     */
    let refusals = 0;
    /**
     * Whether this gate is holding back after a handover it was not first in
     * line for: every attempt connects, and none listens.
     */
    let holdingBack = false;
    let fallbackTimer;
    let retryTimer;
    /** The progress lines' interval, counted from the last line printed. */
    let progressTimer;
    /**
     * Whether the progress lines are held: from a close to the next
     * connection's first line, so that none names a holder that has left.
     */
    let progressHeld = false;
    /** Whether a progress line fell due while they were held. */
    let progressMissed = false;
    let handshakeTimer;
    let holdBackTimer;
    let capTimer;

    function teardown() {
      clearInterval(fallbackTimer);
      clearTimeout(retryTimer);
      clearInterval(progressTimer);
      clearTimeout(handshakeTimer);
      clearTimeout(holdBackTimer);
      clearTimeout(capTimer);
      client?.destroy();
      client = null;
    }

    function printWait() {
      shownPlace = place;
      const where = place === null ? '' : `; ${describePlace(place)}`;
      onWait({
        holder: known,
        runningMin: known === null ? null : minutesRunning(known),
        place,
        line: `review-gate: waiting for ${gate} ${describeHolder(known)}${where}`,
      });
    }

    /** A progress line; while they are held, one is owed instead. */
    function progressTick() {
      if (progressHeld) progressMissed = true;
      else printWait();
    }

    /** Count the progress lines from a line just printed. */
    function restartProgress() {
      clearInterval(progressTimer);
      progressHeld = false;
      progressMissed = false;
      progressTimer = setInterval(progressTick, PROGRESS_MS);
    }

    /**
     * Let held progress lines go on in the minute they kept: one that fell due
     * in the hold prints now, and the count starts again from it.
     */
    function resumeProgress() {
      progressHeld = false;
      if (!progressMissed) return;
      printWait();
      restartProgress();
    }

    /**
     * Show `next` as the holder, with this gate's place as it is now. A line
     * that says something new (the first line, another holder, another place)
     * prints, and the progress lines count PROGRESS_MS from it. A line that
     * would say what the last one said is not printed again, or a holder that
     * hangs up and is connected to again, four times a second, would fill the
     * log. It only lets progress lines that a close held go on, in the minute
     * they kept, so such a holder is still named once a minute. `holdCapMin`
     * is the cap `next`'s line gave, kept for the give-up message.
     */
    function announce(next, holdCapMin = null) {
      const changed =
        !announced || !sameHolder(known, next) || !samePlace(shownPlace, place);
      known = next;
      knownCapMin = holdCapMin;
      announced = true;
      if (changed) {
        printWait();
        restartProgress();
      } else if (progressHeld) {
        resumeProgress();
      }
    }

    /**
     * Hold back for HANDOVER_GRACE_MS from now, so the gate in first place
     * takes the name. When the grace runs out with no connection opened, the
     * first in line is gone, and the gates left race for the name.
     */
    function startHoldBack() {
      holdingBack = true;
      clearTimeout(holdBackTimer);
      holdBackTimer = setTimeout(() => {
        holdingBack = false;
        tryListen();
      }, HANDOVER_GRACE_MS);
    }

    function endHoldBack() {
      holdingBack = false;
      clearTimeout(holdBackTimer);
    }

    function retrySoon() {
      phase = 'idle';
      clearTimeout(retryTimer);
      retryTimer = setTimeout(tryListen, RETRY_MS);
    }

    function onCap() {
      done = true;
      const waited = WAIT_CAP_MS / MINUTE_MS;
      // Progress lines held: the holder last shown has gone, and nobody has
      // been shown since. Whoever takes the name next is unknown, and the
      // message gives every cap, since this function does not know which
      // lane its pipe serves.
      // ("Every cap" means the main lock's and the lane's: describeHoldCap.)
      const holderNow = progressHeld ? null : known;
      const where = place === null ? '' : ` (${describePlace(place)})`;
      teardown();
      reject(
        new Error(
          `review-gate: gave up after waiting ${waited} min for ${gate} ` +
            `${describeHolder(holderNow)}${where}. The hold cap ends a hung ` +
            `holder at ${describeHoldCap(holderNow, knownCapMin)}, so a long ` +
            `wait is queue, not a hang. Do not stop another session's ` +
            `process; report to the owner.`,
        ),
      );
    }

    function tryListen() {
      if (done || phase !== 'idle') return;
      clearTimeout(retryTimer);
      if (holdingBack) {
        // Connect, never listen: the first in line is taking the name. A
        // connect still pending (its wait for a line ran out) is waited on,
        // not doubled.
        if (client === null) connectToHolder();
        return;
      }
      phase = 'trying';
      const onError = (err) => {
        if (done) return;
        if (err?.code === 'EADDRINUSE') {
          if (client !== null && handshaken) {
            phase = 'idle';
          } else {
            connectToHolder();
          }
          return;
        }
        // The warning says it. A "waiting for the gate" line here would name a
        // holder nobody has seen.
        warn(
          `cannot take the gate lock ${shown(pipeName)}: ${codeOf(err)}; ` +
            `trying again in ${FALLBACK_MS / 1000} s`,
        );
        phase = 'idle';
        refusals = 0;
      };
      listenOnce(pipeName, onError, (server) => {
        if (done) {
          // The cap fired while this listen was in flight. The caller has
          // been told "no", so nobody would ever release this lock.
          server.close();
          return;
        }
        won(server);
      });
    }

    function connectToHolder() {
      phase = 'connecting';
      handshaken = false;
      let connected = false;
      /** Whether the holder's line has been read. */
      let lineSeen = false;
      /** Whether this connection is still read (a holder that keeps a line). */
      let reading = true;
      /** The holder this connection's line named; null until it did. */
      let lineHolder = null;
      /** The hold cap that line gave, in minutes; null when it gave none. */
      let lineCapMin = null;
      /** Whether that line said the holder keeps a line of waiting gates. */
      let keepsLine = false;
      /** Whether this connection has shown its first waiting line. */
      let firstShown = false;
      let text = '';
      const socket = net.connect(pipeName);
      client = socket;
      socket.setEncoding('utf8');

      const current = () => !done && socket === client;

      /** This connection's first waiting line: its holder, and any place. */
      const showFirst = () => {
        firstShown = true;
        clearTimeout(handshakeTimer);
        announce(lineHolder, lineCapMin);
      };
      handshakeTimer = setTimeout(() => {
        if (!current() || firstShown) return;
        // No line in time, or a line but no place: show what is known.
        if (!handshaken) {
          handshaken = true;
          phase = 'idle';
        }
        showFirst();
      }, HANDSHAKE_MS);

      /** The holder's line: who it is, and whether it keeps a line. */
      const readHolderLine = (lineText) => {
        lineSeen = true;
        const parsed = lineText === null ? null : parseHolder(lineText);
        lineHolder = parsed === null ? null : parsed.holder;
        lineCapMin = parsed === null ? null : parsed.holdCapMin;
        keepsLine = parsed !== null && parsed.queue;
        // Only a holder that keeps a line has more to say: places.
        if (!keepsLine) reading = false;
        if (handshaken) {
          // Late: the wait for the line ran out and it was shown as unknown.
          if (lineHolder !== null) announce(lineHolder, lineCapMin);
        } else {
          handshaken = true;
          phase = 'idle';
          // No place will come from a holder that keeps no line.
          if (!keepsLine) showFirst();
        }
        if (keepsLine) {
          socket.write(`${JSON.stringify({ queuedAt, pid: process.pid })}\n`);
        }
      };

      /**
       * A place line. Before the first waiting line, it goes in that line;
       * after it, a place that moves is a line of its own.
       */
      const readPlaceLine = (lineText) => {
        const told = parsePlace(lineText);
        if (told === null) return;
        if (!firstShown) {
          place = told;
          showFirst();
        } else if (!samePlace(place, told)) {
          place = told;
          printWait();
          restartProgress();
        }
      };

      socket.once('connect', () => {
        connected = true;
        refusals = 0;
        // Someone holds the name, the first in line or a newcomer: wait on it.
        endHoldBack();
      });
      socket.on('data', (chunk) => {
        if (!reading || !current()) return;
        text += chunk;
        let end = text.indexOf('\n');
        while (end !== -1) {
          const lineText = text.slice(0, end);
          text = text.slice(end + 1);
          if (lineSeen) readPlaceLine(lineText);
          else readHolderLine(lineText);
          if (!reading) return;
          end = text.indexOf('\n');
        }
        if (text.length <= MAX_LINE_LENGTH) return;
        // Longer than any line of ours: not ours. Read no more from it.
        reading = false;
        if (lineSeen) place = null;
        else readHolderLine(null);
      });

      const gone = (err) => {
        if (!current()) return;
        client = null;
        clearTimeout(handshakeTimer);
        if (handshaken) {
          // The holder released, or died. Its place goes with it, and its
          // progress lines are held: nothing prints until the next
          // connection's first line, or a name that answers nobody (an
          // unknown holder, never the one that left). A first line that says
          // what the last one said prints only a progress line that fell due
          // in the hold, so the lines keep their minute.
          const first = place !== null && place.k === 1;
          place = null;
          progressHeld = true;
          // First in its line, or a holder that kept none: take its place if
          // we can, at once. Anyone else in a line holds back.
          if (keepsLine && !first) startHoldBack();
          // A holder that is still there to connect to after it hung up (not
          // a real gate, which never comes back) is retried after a pause the
          // second time, or the two would loop with nothing between them.
          if (phase === 'idle') {
            const again =
              lastRetried !== undefined && sameHolder(lastRetried, known);
            lastRetried = known;
            if (again) retrySoon();
            else tryListen();
          }
          return;
        }
        if (!connected && err !== undefined) {
          const code = codeOf(err);
          if (code === 'ENOENT' || code === 'ECONNREFUSED') {
            // In a hold-back nobody holds the name yet: that is expected, not
            // a name that answers nobody. Whoever has a name that answers
            // nobody is unknown, whoever was last shown.
            if (!holdingBack) {
              refusals += 1;
              if (refusals >= REFUSALS_BEFORE_ANNOUNCING) announce(null);
            }
            retrySoon();
            return;
          }
          warn(
            `cannot reach the gate lock ${shown(pipeName)}: ${code}; ` +
              `trying again in ${FALLBACK_MS / 1000} s`,
          );
          phase = 'idle';
          refusals = 0;
          return;
        }
        // Connected, then hung up before it said who it is.
        announce(null);
        retrySoon();
      };
      socket.on('error', gone);
      socket.on('close', () => gone(undefined));
    }

    function won(server) {
      done = true;
      teardown();
      resolve(hold(server, pipeName, holder));
    }

    fallbackTimer = setInterval(tryListen, FALLBACK_MS);
    capTimer = setTimeout(onCap, WAIT_CAP_MS);
    tryListen();
  });
}

/** `HH:MM` on a 24-hour clock in Chicago, as the refusal names a start. */
const CENTRAL_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * `pid 7, since 15:07 CT`, or `an unknown holder` for a holder that did not
 * say who it is or whose start no clock can show (JSON lets a line say
 * `1e16`, past the last date there is).
 *
 * @param {GateHolder | null} holder
 * @returns {string}
 */
function describeWorktreeHolder(holder) {
  if (holder === null || Number.isNaN(new Date(holder.startedAt).getTime())) {
    return 'an unknown holder';
  }
  return `pid ${holder.pid}, since ${CENTRAL_CLOCK.format(holder.startedAt)} CT`;
}

/**
 * The refusal for a worktree whose pipe `holder` holds.
 *
 * @param {GateHolder | null} holder
 * @returns {string}
 */
function worktreeBusy(holder) {
  return (
    `${WORKTREE_BUSY} (${describeWorktreeHolder(holder)}, queued or running); ` +
    'let it finish, then run npm run review again'
  );
}

/**
 * Take this worktree's lock, or be refused at once: a second gate in a
 * worktree whose pipe another gate holds, running or still queued, does not
 * wait. Spec: docs/superpowers/specs/2026-12-23-gate-small-lane-design.md,
 * Design 6. The gate takes it before it plans or queues for a lane, so a
 * refused gate has touched nothing of the running gate's: no marker, plan
 * record, `coverage/` or `.cache/`.
 *
 * Resolves to `{ release }` once this process listens on `pipeName`, which
 * then serves the same holder line as the main lock (`hold`). On EADDRINUSE it
 * connects and reads the holder's first line as acquireGateLock does (utf8,
 * joined until `\n`, no longer than MAX_LINE_LENGTH), and rejects with the
 * refusal, `WORKTREE_BUSY (pid <pid>, since <HH:MM> CT, queued or running)`
 * and what to do. A line that is not a holder's, runs past MAX_LINE_LENGTH or
 * does not come within HANDSHAKE_MS names an unknown holder.
 *
 * The blip: after EADDRINUSE, a connect that is refused (ENOENT,
 * ECONNREFUSED), or a holder that hangs up before its line, is the moment a
 * name is still listed after its holder went. A connection that opens and
 * then fails before the line (an ECONNRESET, say) is such a hang-up too: a
 * blip, not a connect error. The `listen` is tried again after RETRY_MS. The
 * REFUSALS_BEFORE_ANNOUNCING-th blip in a row (the third) refuses, naming an
 * unknown holder, so the `listen` runs at most that many times.
 *
 * The lock rules (R6):
 *
 * - No renew and no TTL. The OS ties the name to this process: it is held for
 *   as long as the process lives and has not released, and a process that dies
 *   in any way frees it at once. The caller releases it when its run ends, not
 *   at process exit, so a process that lingers does not refuse the next gate.
 * - It never waits for the holder. The longest it takes is the blips' two
 *   RETRY_MS pauses plus a HANDSHAKE_MS per connect, a few seconds at most.
 * - It fails closed. It resolves only after a successful `listen`. A listen
 *   error other than EADDRINUSE, or an error before the connection opens
 *   other than a refusal, rejects at once with `cannot take the worktree lock
 *   <name>: <code>`; nothing is ever read as "free" without a `listen` that
 *   said so.
 * - The caller must exit non-zero on a rejection and must never run its chain
 *   without the lock.
 *
 * @param {{ pipeName: string, holder: { worktree: string } }} options
 *   `holder.worktree` is what this process tells a gate it refuses.
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
export function takeWorktreeLock({ pipeName, holder }) {
  return new Promise((resolve, reject) => {
    /** Blips in a row; any other outcome settles the call. */
    let blips = 0;

    const refuse = (message) => reject(new Error(message));
    const cannot = (err) =>
      refuse(
        `review-gate: cannot take the worktree lock ${shown(pipeName)}: ${codeOf(err)}`,
      );

    function blip() {
      blips += 1;
      if (blips >= REFUSALS_BEFORE_ANNOUNCING) refuse(worktreeBusy(null));
      else setTimeout(tryListen, RETRY_MS);
    }

    function tryListen() {
      listenOnce(
        pipeName,
        (err) => {
          if (err?.code === 'EADDRINUSE') readHolder();
          else cannot(err);
        },
        (server) => resolve(hold(server, pipeName, holder)),
      );
    }

    /** Connect to the holder and settle on what it says, or a blip. */
    function readHolder() {
      readFirstLine(pipeName, (found) => {
        if (found.kind === 'line') {
          refuse(worktreeBusy(found.parsed?.holder ?? null));
        } else if (found.kind === 'silent') {
          refuse(worktreeBusy(null));
        } else if (found.kind === 'error') {
          cannot(found.err);
        } else {
          blip();
        }
      });
    }

    tryListen();
  });
}

/**
 * Try the lock named `pipeName` once, without waiting for it: a gate that would
 * rather go elsewhere than wait asks who holds it. It serves the main lock and
 * the small lane alike: the pipe name says which.
 *
 * Resolves to one of:
 *
 * - `{ lock }`, the same `{ release }` acquireGateLock gives, serving the same
 *   line of waiting gates, when the `listen` succeeds.
 * - `{ holder }` when the name is held. This process connects, reads the
 *   holder's line and hangs up without a ticket, so it takes no place in the
 *   holder's line.
 *   - `{ pid, worktree, startedAt }`, with `full` when the line says whether
 *     the holder's plan is full, and `branch: true` when it says the holder
 *     runs a branch gate.
 *   - `'unknown'`: the holder doesn't say what it is (no line within
 *     HANDSHAKE_MS, or a line that isn't a holder's).
 *   - `'gone'`: the holder is leaving, so the name is about to be free. It hung
 *     up before its line, or the last of the refused connects found no pipe.
 *
 * A refused connect (ENOENT, ECONNREFUSED) after EADDRINUSE is the blip of a
 * handover, as in takeWorktreeLock: the `listen` is tried again after
 * RETRY_MS, and the REFUSALS_BEFORE_ANNOUNCING-th refusal in a row settles.
 * That last one's code decides: ENOENT is `'gone'`, ECONNREFUSED is a name
 * that is taken but answers nobody, so `'unknown'`.
 *
 * The lock rules (R6): a lock it takes is the OS's, tied to this process, with
 * no renew and no TTL. It never waits: the longest it takes is the two
 * RETRY_MS pauses plus a HANDSHAKE_MS per connect, a few seconds at most. It
 * fails closed: `{ lock }` comes only from a `listen` that succeeded, and a
 * listen error other than EADDRINUSE (`cannot take the gate lock <name>:
 * <code>`) or a connect error other than a refusal (`cannot reach the gate
 * lock <name>: <code>`) rejects.
 *
 * @param {{
 *   pipeName: string,
 *   holder: { worktree: string, holdCapMin?: number, full?: boolean,
 *     branch?: boolean },
 * }} options `holder` is what this process tells its waiters if the lock is
 *   free and it takes it, as acquireGateLock's.
 * @returns {Promise<
 *   | { lock: { release: () => Promise<void> } }
 *   | { holder: (GateHolder & { full?: boolean, branch?: true }) | 'unknown'
 *       | 'gone' }
 * >}
 */
export function tryGateLock({ pipeName, holder }) {
  return new Promise((resolve, reject) => {
    /** Refused connects in a row; any other outcome settles the call. */
    let refusals = 0;

    const cannot = (what, err) =>
      reject(
        new Error(
          `review-gate: cannot ${what} the gate lock ${shown(pipeName)}: ${codeOf(err)}`,
        ),
      );

    function tryListen() {
      listenOnce(
        pipeName,
        (err) => {
          if (err?.code === 'EADDRINUSE') askHolder();
          else cannot('take', err);
        },
        (server) => resolve({ lock: hold(server, pipeName, holder) }),
      );
    }

    function askHolder() {
      readFirstLine(pipeName, (found) => {
        if (found.kind === 'line') {
          resolve({ holder: toldBy(found.parsed) });
        } else if (found.kind === 'silent') {
          resolve({ holder: 'unknown' });
        } else if (found.kind === 'hung-up') {
          resolve({ holder: 'gone' });
        } else if (found.kind === 'refused') {
          refused(found.code);
        } else {
          cannot('reach', found.err);
        }
      });
    }

    function refused(code) {
      refusals += 1;
      if (refusals < REFUSALS_BEFORE_ANNOUNCING) {
        setTimeout(tryListen, RETRY_MS);
      } else {
        resolve({ holder: code === 'ENOENT' ? 'gone' : 'unknown' });
      }
    }

    tryListen();
  });
}

/**
 * What a holder's line says of it, as tryGateLock gives it: the holder, with
 * `full` when the line said and `branch: true` when it says that, or
 * `'unknown'` for a line that isn't a holder's.
 *
 * @param {ReturnType<typeof parseHolder>} parsed
 * @returns {(GateHolder & { full?: boolean, branch?: true }) | 'unknown'}
 */
function toldBy(parsed) {
  if (parsed === null) return 'unknown';
  const { holder, full, branch } = parsed;
  return {
    ...holder,
    ...(full === null ? {} : { full }),
    ...(branch ? { branch: true } : {}),
  };
}

/**
 * A waiter's first line, checked. It comes from another process, so nothing in
 * it is trusted until it has the shape: an object with a finite `queuedAt` and
 * an integer `pid`. Anything else (`null`, an array, JSON's `1e400`) is
 * refused, and `reason` is the text the holder's warning gives.
 *
 * @param {string} text
 * @returns {{ queuedAt: number } | { reason: string }}
 */
function parseTicket(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { reason: 'not JSON' };
  }
  if (
    data === null ||
    typeof data !== 'object' ||
    !Number.isFinite(data.queuedAt) ||
    !Number.isInteger(data.pid)
  ) {
    return { reason: 'wrong fields' };
  }
  return { queuedAt: data.queuedAt };
}

/**
 * The holding side: tell every connection who holds the lock, and keep each
 * one open until release. A connection can fail at any moment (a waiter
 * killed between connect and read gives EPIPE or ECONNRESET), and an
 * unhandled 'error' on one would crash this process and free the lock under
 * the chain it is running. So the server and every socket get a handler that
 * logs the error and drops it.
 *
 * The holder also keeps the line of waiting gates (spec:
 * docs/superpowers/specs/2026-12-23-gate-first-come-design.md, Design 3). A
 * connection may send one ticket line, `{"queuedAt":<ms>,"pid":<int>}`; a
 * valid one puts it in the line, oldest `queuedAt` first (a tie goes by
 * arrival), and every change to the line sends each waiter whose place or the
 * line's length changed `{"place":k,"of":n}`. A connection that sends no
 * ticket is never ranked, and a ranked one that closes leaves the line.
 * Nothing a waiter sends can throw here: a bad ticket is warned about once and
 * ignored, and the lock goes on.
 *
 * The holder line carries `holdCapMin` only when `holder` gives one, so a
 * waiter's give-up message can quote the cap this holder's chain runs under,
 * `full` only when `holder` says, and `branch` only when it is `true`, so a
 * gate that tries the lock (tryGateLock) knows what it would wait behind.
 *
 * @param {import('node:net').Server} server
 * @param {string} pipeName
 * @param {{ worktree: string, holdCapMin?: number, full?: boolean,
 *   branch?: boolean }} holder
 * @returns {{ release: () => Promise<void> }}
 */
function hold(server, pipeName, holder) {
  const line = `${JSON.stringify({
    pid: process.pid,
    worktree: holder.worktree,
    startedAt: Date.now(),
    queue: QUEUE_VERSION,
    ...(holder.holdCapMin == null ? {} : { holdCapMin: holder.holdCapMin }),
    ...(holder.full == null ? {} : { full: holder.full }),
    ...(holder.branch === true ? { branch: true } : {}),
  })}\n`;
  const sockets = new Set();
  /**
   * The line of waiting gates, first place first. `seq` is taken when the
   * ticket is accepted and breaks a tie on `queuedAt`.
   *
   * @type {{ socket: import('node:net').Socket, queuedAt: number,
   *   seq: number }[]}
   */
  const waiting = [];
  let nextSeq = 0;
  let releasing = false;

  /**
   * Tell every ranked waiter its place. Every join and every leave moves the
   * line's length, so each waiter's `{place, of}` is new after each change and
   * all of them are written.
   */
  function tellPlaces() {
    // release() is closing every socket: each close re-ranks the line, and
    // there is nobody left to tell.
    if (releasing) return;
    const of = waiting.length;
    for (const [index, entry] of waiting.entries()) {
      // A gate that has hung up but whose 'close' has not come is no longer
      // writable (nor is a destroyed socket): writing would only log an EPIPE.
      if (!entry.socket.writable) continue;
      // A failed write reaches the socket's 'error' handler, which logs it.
      entry.socket.write(`${JSON.stringify({ place: index + 1, of })}\n`);
    }
  }

  function rank(socket, queuedAt) {
    waiting.push({ socket, queuedAt, seq: nextSeq });
    nextSeq += 1;
    waiting.sort((a, b) => a.queuedAt - b.queuedAt || a.seq - b.seq);
    tellPlaces();
  }

  function leave(socket) {
    const index = waiting.findIndex((entry) => entry.socket === socket);
    if (index === -1) return;
    waiting.splice(index, 1);
    tellPlaces();
  }

  function ignored(reason) {
    warn(
      `gate lock ${shown(pipeName)}: ignored a waiting gate's ticket (${reason})`,
    );
  }

  /**
   * Read the first line a connection sends and nothing after it, whether the
   * line is a good ticket or not. Data is joined in utf8 until the first `\n`,
   * so a ticket split across writes (or inside a multi-byte character) is
   * read whole.
   */
  function readTicket(socket) {
    let text = '';
    let reading = true;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      if (!reading) return;
      text += chunk;
      const end = text.indexOf('\n');
      if (end === -1 && text.length <= MAX_LINE_LENGTH) return;
      reading = false;
      if (end === -1) {
        ignored(`longer than ${MAX_LINE_LENGTH} characters`);
        return;
      }
      const ticket = parseTicket(text.slice(0, end));
      if ('reason' in ticket) ignored(ticket.reason);
      else rank(socket, ticket.queuedAt);
    });
  }

  server.on('error', (err) => {
    warn(`gate lock ${shown(pipeName)}: server error ${codeOf(err)} ignored`);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      leave(socket);
    });
    socket.on('error', (err) => {
      warn(
        `gate lock ${shown(pipeName)}: a waiting gate's connection failed ` +
          `(${codeOf(err)}); ignored`,
      );
    });
    readTicket(socket);
    socket.write(line);
  });

  let released = null;
  return {
    release() {
      released ??= new Promise((resolve) => {
        releasing = true;
        // ERR_SERVER_NOT_RUNNING means it is already closed, which is the goal.
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
      return released;
    },
  };
}
