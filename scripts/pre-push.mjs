#!/usr/bin/env node
/**
 * The pre-push entry: .githooks/pre-push runs it with git's stdin, which
 * `main` reads once and hands, as text, to the push guards: the nightly one
 * (a push that would redeploy the nightly Railway service during its run,
 * 07:15-12:30 UTC), the uw-stream one (a push that would redeploy uw-stream
 * outside the CME futures break) and the full-gate one (a push of a gate file
 * no recorded full gate tested). Which guards run, in what order, and what a
 * guard that throws or a stdin that cannot be read does, are in
 * scripts/_lib/pre-push.mjs; each guard's rules, and its override if it has
 * one, are in its own module. Spec:
 * docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md.
 *
 * Exit codes: 0 the push may go, 1 refused (the reasons are on stderr).
 */
import { main } from './_lib/pre-push.mjs';

process.exitCode = await main({
  stdin: process.stdin,
  env: process.env,
  now: new Date(),
});
