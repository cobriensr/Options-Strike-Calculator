/**
 * A fixed clock for a child node process, for the tests that push through the
 * real hooks (nightly-push-window.test.mjs and pre-push.test.mjs, which push
 * through hookedPush in push-repo.fixtures.mjs, and
 * private-content.hook.test.mjs). `NODE_OPTIONS` is the one value to put in
 * the child's environment, next to `FIXED_NOW_MS` (epoch milliseconds): the
 * preload then makes `new Date()` and `Date.now()` answer that time. The only
 * way to run an unchanged hook script inside or outside the nightly window or
 * the uw-stream push window whatever the time of day. Not itself a test file;
 * vitest only collects *.test.mjs.
 */

/** The preload's source: replaces Date so that "now" is FIXED_NOW_MS. */
export const CLOCK_PRELOAD =
  'const t=Number(process.env.FIXED_NOW_MS);const D=Date;' +
  'globalThis.Date=class extends D{constructor(...a){super(...(a.length?a:[t]))}' +
  'static now(){return t}};';

/** `NODE_OPTIONS` for the child: imports CLOCK_PRELOAD as a data URL. */
export const NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(CLOCK_PRELOAD)}`;
