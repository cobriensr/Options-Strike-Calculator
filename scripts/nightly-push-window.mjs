#!/usr/bin/env node
/**
 * The pre-push guard for the nightly Railway service: .githooks/pre-push runs
 * it with git's stdin, which it reads whole and hands to `main` as text, and a
 * push that would redeploy nightly during its run (07:15-12:30 UTC) is refused.
 * Logic, the rules and the override are in scripts/_lib/nightly-push-window.mjs.
 *
 * Exit codes: 0 the push may go, 1 refused (the reason is on stderr).
 */
import { text } from 'node:stream/consumers';
import { main } from './_lib/nightly-push-window.mjs';

process.exitCode = main({
  pushText: await text(process.stdin),
  env: process.env,
  now: new Date(),
});
