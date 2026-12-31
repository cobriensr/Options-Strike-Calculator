/**
 * The pre-push hook's logic: .githooks/pre-push execs scripts/pre-push.mjs,
 * which calls `main` here with git's stdin. `main` reads that stream once, as
 * text, then runs every push guard in PUSH_GUARDS on the same text, in order:
 * the nightly guard (scripts/_lib/nightly-push-window.mjs), the uw-stream one
 * (scripts/_lib/uw-stream-push-window.mjs), then the full-gate one
 * (scripts/_lib/full-gate-push.mjs). Each guard decides for itself whether a
 * push to main may go and prints its own refusal; `main` here prints nothing of
 * its own except two lines, below. The two window guards have an override each;
 * the full-gate guard has none.
 *
 * Every guard runs, even after one refuses, so one push shows every reason.
 * The push is refused (1) when any guard returns anything other than 0. It is
 * also refused when a guard throws or rejects: a guard that cannot answer is
 * not one that said yes. The line then names the guard
 * (`pre-push: <name> failed (<message>); push refused`) and the next guard
 * still runs. The guards answer at once today; `main` awaits each one in its
 * own try/catch, so a sync return, a sync throw and a rejection are all
 * handled, and a guard can become async with no change here.
 *
 * Failing to read git's stdin refuses the push too, in or out of a guard's
 * window, and runs no guard: nothing can be checked without the lines, and a
 * guard that waved the push through on an unreadable stdin would fail open on
 * the pushes that matter.
 *
 * A guard is added to PUSH_GUARDS with its own spec line (the sidecar's rule
 * could join this way). `name` is the guard's own message prefix.
 *
 * Spec: docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md.
 */
import { text } from 'node:stream/consumers';
import { main as fullGatePush } from './full-gate-push.mjs';
import { main as nightlyPushWindow } from './nightly-push-window.mjs';
import { main as uwStreamPushWindow } from './uw-stream-push-window.mjs';

/** The guards `main` runs, in this order. */
export const PUSH_GUARDS = [
  { name: 'nightly-push-window', main: nightlyPushWindow },
  { name: 'uw-stream-push-window', main: uwStreamPushWindow },
  { name: 'full-gate-push', main: fullGatePush },
];

/** @param {unknown} err */
function describeError(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The hook's decision: 0 lets the push go, 1 refuses it (the reasons are on
 * stderr).
 *
 * @param {object} input
 * @param {import('node:stream').Readable} input.stdin git's pre-push lines.
 * @param {NodeJS.ProcessEnv} input.env Handed to every guard.
 * @param {Date} input.now Handed to every guard.
 * @returns {Promise<0 | 1>}
 */
export async function main({ stdin, env, now }) {
  let pushText;
  try {
    pushText = await text(stdin);
  } catch (err) {
    console.error(
      `pre-push: could not read the refs being pushed (${describeError(err)}); push refused`,
    );
    return 1;
  }

  let refused = false;
  for (const guard of PUSH_GUARDS) {
    try {
      if ((await guard.main({ pushText, env, now })) !== 0) refused = true;
    } catch (err) {
      console.error(
        `pre-push: ${guard.name} failed (${describeError(err)}); push refused`,
      );
      refused = true;
    }
  }
  return refused ? 1 : 0;
}
