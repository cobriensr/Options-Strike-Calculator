#!/usr/bin/env node
/**
 * One-shot script — upload the lottery + silentboom takeit bundles to
 * Vercel Blob and write the `takeit/latest.json` manifest that the
 * runtime loader reads first.
 *
 * Run from the repo root after `vercel env pull .env.local`:
 *
 *   set -a && source .env.local && set +a && \
 *   node scripts/upload_takeit_bundles.mjs
 *
 * In order:
 *   1. Both local files are read and checked before any Blob request: the
 *      `alert_type` inside is the one in the file's name, and `version` has an
 *      accepted form.
 *   2. A versioned path is written once. One that already holds the same bytes
 *      counts as uploaded, so a rerun after a partial failure works. Different
 *      bytes stop the run before anything is written.
 *   3. The manifest's old and new path is printed for each feed. An upload
 *      replaces both entries, so it also undoes a rollback.
 *   4. The manifest is written last, and only when both bundles are in place.
 *
 * To point a feed back at an earlier bundle, use `make takeit-rollback`, which
 * checks its target (docs/runbooks/takeit-rollback.md), rather than editing the
 * manifest by hand.
 *
 * Specs: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
 * and docs/superpowers/specs/2026-12-31-takeit-model-identity-design.md (D3)
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { put } from '@vercel/blob';
import {
  identityProblem,
  MANIFEST_PATH,
  pathnameForVersion,
  readBlob,
} from './_lib/takeit-bundles.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_DIR = resolve(REPO_ROOT, 'ml/data/takeit');
const ALERT_TYPES = ['lottery', 'silentboom'];

/** The local bundle of `alertType`, checked, with the path it goes to. */
function readLocalBundle(alertType) {
  const bundlePath = resolve(BUNDLE_DIR, `${alertType}_classifier.json`);
  if (!existsSync(bundlePath)) {
    throw new Error(
      `bundle missing at ${bundlePath}; regenerate with: ml/.venv/Scripts/python -m ml.src.takeit.train`,
    );
  }
  const raw = readFileSync(bundlePath);
  let bundle;
  try {
    bundle = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    throw new Error(`bundle at ${bundlePath} is not JSON`, { cause: err });
  }
  const problem = identityProblem(bundle, alertType);
  if (problem) throw new Error(`bundle at ${bundlePath}: ${problem}`);
  const { version } = bundle;
  const remotePath = pathnameForVersion(alertType, version);
  return { alertType, version, remotePath, raw };
}

/** False when the path already holds these bytes; throws on other bytes. */
async function needsUpload({ remotePath, raw }, token) {
  const existing = await readBlob(remotePath, token);
  if (existing === null) return true;
  if (!existing.equals(raw)) {
    throw new Error(
      `${remotePath} already holds different bytes. A versioned path is written once: export again to get a new version.`,
    );
  }
  console.log(`${remotePath} is already there with the same bytes`);
  return false;
}

async function uploadBundle({ alertType, version, remotePath, raw }, token) {
  console.log(
    `uploading ${alertType} ${version} (${(raw.length / 1024 / 1024).toFixed(1)}MB) → ${remotePath}`,
  );
  const result = await put(remotePath, raw, {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false, // deterministic path: the loader builds it from the version
    allowOverwrite: false, // Blob refuses a file that appeared since the check
    token,
  });
  console.log(`  ✓ ${result.url}`);
}

/**
 * The manifest in Blob: null when there is none, undefined when it isn't JSON
 * (this script is the only one that can repair it). A failed request throws.
 */
async function readManifest(token) {
  const bytes = await readBlob(MANIFEST_PATH, token);
  if (bytes === null) return null;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** What to print as the path `manifest` names for `alertType` now. */
function oldPath(manifest, alertType) {
  if (manifest === undefined) return 'unreadable';
  const named = manifest?.[alertType];
  return typeof named === 'string' && named ? named : 'none';
}

async function uploadManifest(bundles, token) {
  const current = await readManifest(token);
  console.log('manifest, old → new (this also undoes a rollback):');
  const manifest = {};
  for (const { alertType, remotePath } of bundles) {
    console.log(
      `  ${alertType}: ${oldPath(current, alertType)} → ${remotePath}`,
    );
    manifest[alertType] = remotePath;
  }
  const body = JSON.stringify(manifest, null, 2);
  console.log(`uploading manifest → ${MANIFEST_PATH}`);
  console.log(`  ${body.replace(/\n/g, '\n  ')}`);
  const result = await put(MANIFEST_PATH, body, {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true,
    token,
  });
  console.log(`  ✓ ${result.url}`);
}

async function main() {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    throw new Error(
      'BLOB_READ_WRITE_TOKEN env var not set.\n' +
        '  Run: set -a && source .env.local && set +a',
    );
  }
  // Every check comes before the first write.
  const bundles = ALERT_TYPES.map(readLocalBundle);
  const pending = [];
  for (const bundle of bundles) {
    if (await needsUpload(bundle, token)) pending.push(bundle);
  }
  for (const bundle of pending) {
    await uploadBundle(bundle, token);
  }
  await uploadManifest(bundles, token);
  console.log(
    '\ndone. Vercel functions pick up the new bundles within 15 minutes.',
  );
}

try {
  await main();
} catch (err) {
  console.error('upload failed:', err.message);
  process.exitCode = 1;
}
