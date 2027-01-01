// scripts/takeit-rollback.mjs
// Usage:
//   make takeit-rollback                                       (show current manifest)
//   make takeit-rollback FEED=lottery PATH_OVERRIDE=takeit/lottery_classifier_<version>.json
//   make takeit-rollback FEED=silentboom PATH_OVERRIDE=takeit/silentboom_classifier_<version>.json
//
// The bundle loader reads takeit/latest.json from Vercel Blob to discover
// the active bundle paths. This script reads-modifies-writes that manifest
// so the next cron tick (within 15 min — the loader's cache TTL) picks up
// the rollback target.
//
// The target is downloaded and checked before the new manifest is printed or
// written, dry run included: a file is there, it is a FEED model, and its
// version has the accepted form and gives that path. A refusal exits 1, and
// there is no override.
// Runbook: docs/runbooks/takeit-rollback.md
//
// Pre-flight: source .env.local so BLOB_READ_WRITE_TOKEN is exported.

import { list, put } from '@vercel/blob';
import {
  identityProblem,
  MANIFEST_PATH,
  readBlob,
} from './_lib/takeit-bundles.mjs';

/** Prints why the run stops and makes the process exit 1. */
function refuse(message) {
  console.error(message);
  process.exitCode = 1;
}

/** Why `path` must not become the `feed` entry, or null when it may. */
async function targetProblem(feed, path, token) {
  const bytes = await readBlob(path, token);
  if (bytes === null) return `no blob at ${path}`;
  let bundle;
  try {
    bundle = JSON.parse(bytes.toString('utf8'));
  } catch {
    return `${path} is not JSON`;
  }
  const problem = identityProblem(bundle, feed, path);
  return problem && `${path}: ${problem}`;
}

async function main() {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    return refuse('BLOB_READ_WRITE_TOKEN not set — source .env.local first');
  }

  const feed = process.env.FEED;
  const newPath = process.env.PATH_OVERRIDE;
  const dryRun = process.env.DRY_RUN === '1';

  if (feed && !['lottery', 'silentboom'].includes(feed)) {
    return refuse('FEED must be "lottery" or "silentboom"');
  }

  const listed = await list({ prefix: MANIFEST_PATH, token, limit: 1 });
  const entry = listed.blobs.find((b) => b.pathname === MANIFEST_PATH);
  if (!entry) {
    return refuse(`Manifest not found at ${MANIFEST_PATH}`);
  }

  const res = await fetch(entry.downloadUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    return refuse(`Failed to fetch manifest: ${res.status}`);
  }
  const manifest = await res.json();

  console.log('Current manifest:');
  console.log(JSON.stringify(manifest, null, 2));

  if (!feed && !newPath) {
    // Read-only mode: print and exit.
    return;
  }

  if (!feed) {
    return refuse('FEED must be "lottery" or "silentboom"');
  }
  if (!newPath) {
    return refuse('PATH_OVERRIDE not set (the bundle path to flip to)');
  }

  const problem = await targetProblem(feed, newPath, token);
  if (problem) {
    return refuse(`Refused, nothing written: ${problem}`);
  }

  const updated = {
    ...manifest,
    [feed]: newPath,
    rolled_back_at: new Date().toISOString(),
  };
  console.log('\nUpdated manifest:');
  console.log(JSON.stringify(updated, null, 2));

  if (dryRun) {
    console.log('\nDRY_RUN=1 set — not writing.');
    return;
  }

  const body = new Blob([JSON.stringify(updated, null, 2)], {
    type: 'application/json',
  });
  // Manifest is stored as a PRIVATE blob in the strike-calculator Vercel Blob
  // store; bundle bodies are private too. Read paths use Authorization: Bearer
  // on the downloadUrl; writes use access: 'private' on put().
  const result = await put(MANIFEST_PATH, body, {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true, // idempotent: re-running the same rollback is safe
    token,
  });
  console.log(`\nWrote new manifest to ${result.url}`);
  console.log('New bundle picks up on next cron tick (cache TTL = 15 min).');
}

try {
  await main();
} catch (err) {
  console.error('Rollback failed:', err);
  process.exitCode = 1;
}
