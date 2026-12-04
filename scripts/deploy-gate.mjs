#!/usr/bin/env node
/**
 * The CI "Deploy Gate" job's command. Logic and its tests live in
 * scripts/_lib/deploy-gate.mjs. Reads APP_RESULT, E2E_RESULT, E2E_FILTER and
 * GITHUB_TOKEN from the job's `env:`, and GITHUB_API_URL, GITHUB_EVENT_NAME,
 * GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT from the runner.
 * Exit 0 lets Vercel promote the build, 1 holds it.
 */
import { runDeployGate } from './_lib/deploy-gate.mjs';

process.exitCode = await runDeployGate(process.env);
