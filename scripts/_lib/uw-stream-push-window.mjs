/**
 * The pre-push guard for the uw-stream Railway service. Railway redeploys
 * `uw-stream` whenever a push to main changes a file under its watch path, and
 * a redeploy drops every websocket and starts each futures bar afresh: outside
 * the CME futures break the handoff minute is stored short (2026-12-18: ES's
 * 15:02 CT bar kept 74% of its volume). The owner rule (CLAUDE.md, Deployment)
 * is to push `uw-stream/` changes only early in that break. `main` here
 * refuses a push to main that changes a file under `uw-stream/` outside the
 * push window below.
 *
 * The push window is read as a weekly clock in Central time, 16:00 to 16:45 CT
 * on a weekday, or from Friday 16:00 to Sunday 16:45 CT; see `inBreak`. It is
 * the CME break less its last 15 minutes before the 17:00 reopen, which leave
 * room for the build and the old process's drain. Holidays are not read: on
 * one that closes the market early or all day the guard refuses a push the
 * rule would allow, and the override covers it. It never allows a push the rule
 * forbids.
 *
 * Which paths a push changes, and which pushes are checked (only a push to
 * main), come from scripts/_lib/pushed-paths.mjs, shared with the nightly push
 * guard. It counts every pushed commit, a merge's changes against its first
 * parent included, so a merge of main into a branch cannot carry a uw-stream/
 * file past the guard; a refusal over a push with a merge says to rebase
 * instead. When that module cannot tell what a push changes, the push is
 * refused outside the window: a guard that waved those through would fail open
 * on the pushes that matter. The common cause, a remote commit this clone has
 * not fetched, is told apart and its message leads with `git fetch origin`.
 * Every refusal ends by naming the override, UW_STREAM_PUSH_WINDOW_OK=1, and
 * when it may be used.
 *
 * Git runs with the env it is given, in the repository the hook is run for.
 * Nothing in the messages comes from the environment.
 *
 * Spec: docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md.
 */
import {
  pushedPaths,
  REBASE_ADVICE,
  UnfetchedRemoteError,
} from './pushed-paths.mjs';

/**
 * A changed path is guarded when it starts with this. It must follow the
 * Railway uw-stream service's watch path, `/uw-stream/**`, which lives in
 * Railway's service settings and not in the repo, so no test can read it:
 * Railway redeploys on any file under it, a README and the tests included.
 */
const WATCHED_PREFIX = 'uw-stream/';

/**
 * The override a person sets for one push. An operational knob, not a
 * per-call-site constant: the guard has to be passable on the day a live feed
 * is down, with no code change, and the hook is run by git, which gives the
 * owner no flag to pass. A Claude session sets it only with the owner's go for
 * that push.
 */
const BYPASS_ENV = 'UW_STREAM_PUSH_WINDOW_OK';

/** The clock the window is read in. CST and CDT both hold, with no fixed offset. */
const ZONE = 'America/Chicago';

/** Paths in the block message before it says "and N more". */
const MAX_PATHS_SHOWN = 5;

const MS_PER_MINUTE = 60_000;

/**
 * The push window, as milliseconds into a Central day: it opens at 16:00, with
 * the CME break, and closes at 16:45, 15 minutes before the 17:00 reopen (the
 * owner's pick, 2026-12-22). The end is exclusive.
 */
const BREAK_OPENS = 16 * 60 * MS_PER_MINUTE;
const BREAK_CLOSES = (16 * 60 + 45) * MS_PER_MINUTE;

/**
 * Pinned to 'en-US' because the weekday names depend on the locale, and to
 * `hourCycle: 'h23'` so midnight is hour 0 and not 24.
 */
const CENTRAL_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE,
  weekday: 'short',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
});

/**
 * The weekday and the milliseconds into the day on the Central clock. The
 * milliseconds come from the Date itself: Chicago's offset is whole minutes.
 *
 * @param {Date} now
 */
function centralClock(now) {
  const parts = Object.fromEntries(
    CENTRAL_CLOCK.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const ms = ((now.getTime() % 1000) + 1000) % 1000;
  const sinceMidnight =
    ((Number(parts.hour) * 60 + Number(parts.minute)) * 60 +
      Number(parts.second)) *
      1000 +
    ms;
  return { weekday: parts.weekday, sinceMidnight };
}

/**
 * True when a push may go: Monday to Friday from 16:00:00.000 up to, not
 * including, 16:45:00.000; Friday from 16:00 on; all of Saturday; Sunday up
 * to, not including, 16:45. Every other time is the futures session, or the 15
 * minutes before a reopen, when a redeploy could land after it. The edges are
 * exact to the millisecond.
 *
 * @param {Date} now
 */
export function inBreak(now) {
  const { weekday, sinceMidnight } = centralClock(now);
  if (weekday === 'Sat') return true;
  if (weekday === 'Sun') return sinceMidnight < BREAK_CLOSES;
  if (sinceMidnight < BREAK_OPENS) return false;
  return weekday === 'Fri' || sinceMidnight < BREAK_CLOSES;
}

/**
 * The changed paths under the watched prefix, in the order of `changed`.
 *
 * @param {string[]} changed
 * @returns {string[]}
 */
export function touchedStreamPaths(changed) {
  return changed.filter((file) => file.startsWith(WATCHED_PREFIX));
}

/** "16:45", for a time given as milliseconds into the day. */
function clock(msIntoDay) {
  const minutes = msIntoDay / MS_PER_MINUTE;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * Both windows, in one phrase. ASCII only ("to", not an en dash): a Windows
 * PowerShell 5.1 console on an OEM code page prints a non-ASCII character
 * garbled, and the nightly refusal and the hook's header are ASCII too.
 */
function windows() {
  return `${clock(BREAK_OPENS)} to ${clock(BREAK_CLOSES)} CT on a weekday, or from Friday ${clock(BREAK_OPENS)} to Sunday ${clock(BREAK_CLOSES)} CT`;
}

/** The last line of every refusal. */
function overrideAdvice() {
  return `To push anyway, set ${BYPASS_ENV}=1, only with the owner's go for this push: a fix for a broken live feed, or a holiday when the market is already closed.`;
}

/**
 * @param {string[]} paths
 * @param {boolean} hasMerge A pushed commit is a merge.
 */
function blockedMessage(paths, hasMerge) {
  const shown = paths.slice(0, MAX_PATHS_SHOWN).map((file) => `  ${file}`);
  if (paths.length > MAX_PATHS_SHOWN) {
    shown.push(`  and ${paths.length - MAX_PATHS_SHOWN} more`);
  }
  return [
    `uw-stream-push-window: push refused. It changes files under ${WATCHED_PREFIX}:`,
    ...shown,
    'Railway would redeploy uw-stream and drop every websocket, which stores the futures bar being built short.',
    `Push ${windows()}.`,
    ...(hasMerge ? [REBASE_ADVICE] : []),
    overrideAdvice(),
  ].join('\n');
}

/** @param {unknown} err */
function unverifiedMessage(err) {
  if (err instanceof UnfetchedRemoteError) {
    return [
      'uw-stream-push-window: origin has commits this clone has not fetched; run `git fetch origin`, rebase, and push again.',
      `(${err.message}, so the push cannot be checked, and it is outside the push window, ${windows()}.)`,
      overrideAdvice(),
    ].join('\n');
  }
  const why = err instanceof Error ? err.message : String(err);
  return [
    `uw-stream-push-window: could not check this push (${why}).`,
    `It is refused because it is outside the push window (${windows()}) and may change files under ${WATCHED_PREFIX}.`,
    overrideAdvice(),
  ].join('\n');
}

/**
 * The guard's decision: 0 lets the push go, 1 refuses it (the reason is on
 * stderr). The override and the clock are checked first, so a push inside the
 * window or with the override reads neither git's lines nor the repository.
 *
 * @param {object} input
 * @param {string} input.pushText git's pre-push lines, read once by the caller.
 * @param {NodeJS.ProcessEnv} input.env Read for the override, and handed to git.
 * @param {Date} input.now
 * @returns {0 | 1}
 */
export function main({ pushText, env, now }) {
  if (env[BYPASS_ENV] === '1' || inBreak(now)) return 0;

  let pushed;
  let touched;
  try {
    pushed = pushedPaths(pushText, env);
    touched = touchedStreamPaths(pushed.paths);
  } catch (err) {
    console.error(unverifiedMessage(err));
    return 1;
  }

  if (touched.length === 0) return 0;
  console.error(blockedMessage(touched, pushed.hasMerge));
  return 1;
}
