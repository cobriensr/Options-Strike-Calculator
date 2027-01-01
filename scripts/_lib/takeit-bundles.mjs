/**
 * What the two Take-It Blob scripts share (upload_takeit_bundles.mjs and
 * takeit-rollback.mjs): where a version's classifier JSON lives, which versions
 * are accepted, whether a file is the model asked for, and how to read a blob
 * by its exact path.
 *
 * Only `list` and Node built-ins may be imported here, because the retrain job
 * installs nothing but @vercel/blob. Nothing here writes: the uploads stay in
 * the two scripts.
 *
 * Spec: docs/superpowers/specs/2026-12-31-takeit-model-identity-design.md
 * (D3, D4, D6)
 */

import { list } from '@vercel/blob';

export const MANIFEST_PATH = 'takeit/latest.json';

/**
 * The versions the fill-shap cron sends and the sidecar loads:
 * `VERSION_PATTERN` in api/cron/takeit-fill-shap.ts and in
 * sidecar/src/takeit_bundles.py.
 */
export const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** The loader's path rule: `pathnameForVersion` in api/_lib/takeit-bundle-loader.ts. */
export function pathnameForVersion(alertType, version) {
  return `takeit/${alertType}_classifier_${version}.json`;
}

/**
 * Why the parsed file `doc` is not a usable `alertType` classifier, or null
 * when it is. With `path`, where it was read from, its version must also give
 * that path: the loader's identity check. The model's structure is not looked
 * at, which is the loader's job.
 */
export function identityProblem(doc, alertType, path) {
  const { alert_type: found, version } = doc ?? {};
  if (found !== alertType) {
    return `its alert_type is ${JSON.stringify(found)}, not ${alertType}`;
  }
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    return `its version ${JSON.stringify(version)} does not match ${VERSION_PATTERN.source}`;
  }
  if (path != null && pathnameForVersion(alertType, version) !== path) {
    return `its version ${version} belongs at ${pathnameForVersion(alertType, version)}`;
  }
  return null;
}

/**
 * The bytes of the blob at exactly `path`, or null when Blob has none. `list`
 * matches by prefix, so only an equal pathname is the file. A request that
 * fails throws: it never counts as absent.
 */
export async function readBlob(path, token) {
  const { blobs } = await list({ prefix: path, token });
  const entry = blobs.find((b) => b.pathname === path);
  if (!entry) return null;
  // The store is private, so the download needs the token too.
  const res = await fetch(entry.downloadUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`could not download ${path}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
