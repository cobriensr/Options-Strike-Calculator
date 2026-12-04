/**
 * What scripts/sync-deps.mjs does to node_modules around a failed `npm ci`.
 * Design: docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 2: sync the
 * main folder after a push", step 4).
 *
 * `npm ci` deletes every top-level node_modules entry in parallel and stops at
 * the first error, so a run that fails on a file Windows will not delete
 * (EPERM or EBUSY: a native `.node` or an `.exe` that a dev server, Vitest or
 * VS Code holds open) names that one file and leaves node_modules half
 * deleted, with other held files perhaps still in it. A held file cannot be
 * deleted but can be renamed on the same drive, so the sweep deletes what it
 * can and moves each file it cannot to `<root>/.npm-ci-moved/<stamp>/`, where
 * it keeps its path below node_modules. Then `npm ci` runs again. (A failure
 * with ENOTEMPTY, a folder something wrote into while npm deleted it, gets
 * the same sweep; there is usually nothing in it to move.)
 *
 * Node builtins only: it must run when node_modules is half deleted.
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';

/** The folder below the checkout that holds the files a sweep moved aside. */
export const MOVED_DIR = '.npm-ci-moved';

/** Codes that mean "a process holds this file open". */
const HELD_CODES = new Set(['EPERM', 'EBUSY']);

function codeOf(err) {
  return String(err?.code ?? err?.name ?? 'unknown error');
}

/**
 * Delete or move one entry that is not a folder. A link counts as one: it is
 * removed itself and never followed, so nothing outside node_modules is read
 * or touched.
 */
function clearFile(file, ctx) {
  let code;
  try {
    unlinkSync(file);
    ctx.result.deleted += 1;
    return;
  } catch (err) {
    code = codeOf(err);
  }
  // Gone since it was listed: what was wanted.
  if (code === 'ENOENT') return;
  // Anything else than a held file is not the sweep's to work around: the
  // next `npm ci` names it.
  if (!HELD_CODES.has(code)) {
    ctx.result.stuck.push({ file, code });
    return;
  }
  const rel = path.relative(ctx.modules, file);
  const destination = path.join(ctx.target, rel);
  try {
    mkdirSync(path.dirname(destination), { recursive: true });
    renameSync(file, destination);
  } catch (err) {
    ctx.result.stuck.push({ file, code: codeOf(err) });
    return;
  }
  ctx.result.moved.push(rel);
  ctx.result.movedTo = ctx.target;
}

/**
 * What to do once `<root>/.npm-ci-moved` is dealt with: the sync again, the way
 * the install check says to start it. Detached, because a foreground run that
 * a tool's timeout cuts off mid-install leaves the shared install
 * half-written; and a detached run returns at once, so the text names the log
 * lines that end it (a failed sync logs `failed`, not either success line).
 */
const RERUN =
  'then run `node scripts/sync-deps.mjs --detach --log .claude/main-ff.log` in the main folder again (it returns at once and logs to that file: wait for `sync-deps: synced`, `sync-deps: deps in sync` or `sync-deps: failed` there).';

/**
 * Why `<root>/.npm-ci-moved` may not be used, or null when it may: it is a
 * link (a junction someone pointed at another folder would have the sweep
 * move files into it, and the cleanup delete what is in it) or something
 * other than a folder. Not existing is fine: the first move creates it.
 * `remedy` is what the person reading the error does about it.
 *
 * @returns {{ reason: string, remedy: string } | null}
 */
function movedDirProblem(root) {
  const base = path.join(root, MOVED_DIR);
  let info;
  try {
    info = lstatSync(base);
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT') return null;
    return {
      reason: `${base} cannot be inspected (${code})`,
      remedy: `Find out why, ${RERUN}`,
    };
  }
  if (info.isSymbolicLink()) {
    return {
      reason: `${base} is a link`,
      // Never `rm -r`: it would follow the link and delete what it points at.
      remedy: `Remove the link (\`unlink ${MOVED_DIR}\` in Git Bash, never \`rm -r\`), ${RERUN}`,
    };
  }
  if (!info.isDirectory()) {
    return {
      reason: `${base} is not a folder`,
      remedy: `Delete it, ${RERUN}`,
    };
  }
  return null;
}

/** Remove `dir` when nothing is left in it. */
function removeIfEmpty(dir) {
  try {
    rmdirSync(dir);
  } catch {
    // Not empty (something is stuck inside), or held itself: leave it, which
    // `npm ci` copes with, and the stuck entry has been reported.
  }
}

/** Clear everything below `dir`, and the folders that end up empty. */
function clearEntries(dir, ctx) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') {
      ctx.result.stuck.push({ file: dir, code: codeOf(err) });
    }
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    // Dirent.isDirectory() is false for a symlink or a junction.
    if (entry.isDirectory()) {
      clearEntries(file, ctx);
      removeIfEmpty(file);
    } else {
      clearFile(file, ctx);
    }
  }
}

/**
 * Empty `<root>/node_modules`: delete every file that can be deleted, and
 * move each one that fails with EPERM or EBUSY to
 * `<root>/.npm-ci-moved/<stamp>/<path below node_modules>`. The folders that
 * end up empty go too; node_modules itself stays. A file whose deletion fails
 * for another reason, or that can be neither deleted nor moved, is reported
 * as stuck and the sweep goes on. A file that has vanished is ignored.
 *
 * Throws when node_modules is a link, before touching anything: the shared
 * install a worktree's junction points at is never swept through it. Throws
 * the same way when `.npm-ci-moved` is a link or not a folder (or cannot be
 * inspected): files are never moved through it. That error ends with what to
 * do about it, then to run the sync again.
 *
 * @param {string} root
 * @param {string} stamp a folder name for this sync's moved files
 * @returns {{
 *   deleted: number,
 *   moved: string[],
 *   movedTo: string | null,
 *   stuck: Array<{ file: string, code: string }>,
 * }} `moved` holds the paths below node_modules; `movedTo` is the folder they
 *   went to, null when none did.
 */
export function sweepInstall(root, stamp) {
  const modules = path.join(root, 'node_modules');
  const result = { deleted: 0, moved: [], movedTo: null, stuck: [] };
  let info;
  try {
    info = lstatSync(modules);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return result;
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`${modules} is a link: not sweeping through it`);
  }
  const problem = movedDirProblem(root);
  if (problem !== null) {
    throw new Error(
      `${problem.reason}: not moving files into it. ${problem.remedy}`,
    );
  }
  clearEntries(modules, {
    modules,
    target: path.join(root, MOVED_DIR, stamp),
    result,
  });
  return result;
}

/**
 * Remove the folders earlier syncs left under `<root>/.npm-ci-moved`, skipping
 * any that are still held (a file in it that a process has open): that folder
 * is named in `kept` and the next sync tries again. Touches nothing, and says
 * why in `refused`, when `.npm-ci-moved` is a link or not a folder (what it
 * points at is not this sync's to delete), or cannot be inspected or read (the
 * code is in the reason): no folder in it was tried then, so `kept` is empty.
 * Never throws: this is housekeeping, and a failure here must not stop the
 * install.
 *
 * @param {string} root
 * @returns {{ removed: number, kept: string[], refused: string | null }}
 */
export function removeOldMoved(root) {
  const base = path.join(root, MOVED_DIR);
  const problem = movedDirProblem(root);
  if (problem !== null) {
    return { removed: 0, kept: [], refused: problem.reason };
  }
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch (err) {
    const code = codeOf(err);
    // No sync has moved anything yet.
    if (code === 'ENOENT') return { removed: 0, kept: [], refused: null };
    return {
      removed: 0,
      kept: [],
      refused: `${base} cannot be read (${code})`,
    };
  }
  let removed = 0;
  const kept = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      rmSync(path.join(base, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch {
      kept.push(entry.name);
    }
  }
  return { removed, kept, refused: null };
}
