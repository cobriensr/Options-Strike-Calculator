/**
 * Does the installed node_modules match this checkout's package-lock.json?
 * And when it doesn't, whose install is it and which side is behind?
 * Design: docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 1: the
 * check").
 *
 * Why it exists: on 2026-12-02 the main folder's install lagged the lock by a
 * major SDK version, and the failures it caused looked like code bugs. The
 * main folder's node_modules is shared: every worktree under `.worktrees/`
 * reaches it through a junction or by Node's walk up the parent folders.
 *
 * Node builtins and ./git-run.mjs (which is builtin-only) only: it must run
 * when node_modules is half deleted.
 *
 * Terms:
 * - root: the checkout being checked.
 * - install: the nearest node_modules at or above root that holds a package
 *   (an entry whose name doesn't start with "."), the one Node resolves
 *   packages from.
 * - owner: the checkout holding the install, the folder that contains
 *   `realpath(install)`. Root itself for the main folder, CI and a worktree
 *   with its own install; the main folder for a junction worktree or one with
 *   no node_modules of its own (none, or a real folder of tool caches).
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { GitError, gitEnv, runGit } from './git-run.mjs';

/** Stale packages named in one message; the rest are counted. */
const MAX_NAMED = 10;

const LOCK_FILE = 'package-lock.json';

/** npm's hidden lockfile: what it installed, in the lock's own format. */
const RECORD_FILE = '.package-lock.json';

const NODE_MODULES = 'node_modules';

/** A key of a `packages` map, as a package name: without the leading folder. */
function nameOf(key) {
  const prefix = `${NODE_MODULES}/`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

/**
 * Compare the lock's `packages` map with the installed one (npm's hidden
 * lockfile), both keyed by path (`node_modules/a`, `node_modules/a/node_modules/b`).
 * Pure; the root project (key '') is not a package.
 *
 * Stale: an installed version that differs from the lock; a lock entry that
 * isn't installed and isn't `optional` or `devOptional`; an installed entry
 * the lock doesn't have. A missing optional or devOptional entry is skipped
 * and counted: platform fields can't tell "other platform" from "missing"
 * (five wasm fallbacks carry none), only those flags can. The lock's entries
 * come first, in lock order, then the installed extras.
 *
 * @param {Record<string, { version?: string, optional?: boolean, devOptional?: boolean }>} lockPackages
 * @param {Record<string, { version?: string }>} installedPackages
 * @returns {{
 *   stale: Array<{ name: string, installed: string | null, wanted: string | null }>,
 *   skipped: number,
 * }} `installed` is null for a package that isn't installed, `wanted` for one
 *   the lock doesn't have.
 */
export function compareInstall(lockPackages, installedPackages) {
  const stale = [];
  let skipped = 0;
  for (const [key, wanted] of Object.entries(lockPackages)) {
    if (key === '') continue;
    const installed = installedPackages[key];
    if (installed === undefined) {
      if (wanted.optional || wanted.devOptional) {
        skipped += 1;
      } else {
        stale.push({
          name: nameOf(key),
          installed: null,
          wanted: wanted.version,
        });
      }
    } else if (installed.version !== wanted.version) {
      stale.push({
        name: nameOf(key),
        installed: installed.version,
        wanted: wanted.version,
      });
    }
  }
  for (const [key, installed] of Object.entries(installedPackages)) {
    if (key !== '' && lockPackages[key] === undefined) {
      stale.push({
        name: nameOf(key),
        installed: installed.version,
        wanted: null,
      });
    }
  }
  return { stale, skipped };
}

/**
 * Read a lockfile's `packages` map.
 *
 * @param {string} file
 * @returns {{ packages: Record<string, object> } | { problem: string }}
 *   `problem` completes "<file> ...": is missing, can't be read, can't be
 *   parsed (with the parse error), has no packages map, or has a malformed
 *   entry (the first value in the map that is not an object, named by its
 *   key), so that compareInstall only ever reads object entries.
 */
function readPackages(file) {
  let body;
  try {
    body = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { problem: 'is missing' };
    return { problem: `can't be read: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    return { problem: `can't be parsed: ${err.message}` };
  }
  const packages = parsed?.packages;
  if (
    packages === null ||
    typeof packages !== 'object' ||
    Array.isArray(packages)
  ) {
    return { problem: 'has no packages map' };
  }
  for (const [key, entry] of Object.entries(packages)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { problem: `has a malformed entry "${key}"` };
    }
  }
  return { packages };
}

/**
 * Does `folder` hold a package: an entry whose name doesn't start with "."?
 * Package names can't, so a folder with only dot entries (`.vite`,
 * `.vite-temp` and `.cache`, which Vite and Vitest write into a worktree that
 * has no install of its own) is no install, and Node resolves past it. A
 * half-deleted install still holds a package folder, so it counts. Only a
 * folder that is not there (ENOENT: absent, or a link whose target is gone) or
 * is not a folder (ENOTDIR: a file) is skipped, as Node's resolver skips it. A
 * folder that exists but can't be listed (EACCES, EPERM, EBUSY, EMFILE) counts
 * as the install: skipping it would judge a different install than the one
 * Node uses, and the check then fails naming the read error (step 2, or the
 * failed `realpath` of the folder in checkDepsSync).
 */
function holdsPackage(folder) {
  try {
    return readdirSync(folder).some((name) => !name.startsWith('.'));
  } catch (err) {
    return err.code !== 'ENOENT' && err.code !== 'ENOTDIR';
  }
}

/**
 * The nearest node_modules at or above `dir` that holds a package, or null. The
 * gate's warm check (review-gate.mjs) judges this one too.
 */
export function findInstall(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    const candidate = path.join(at, NODE_MODULES);
    if (holdsPackage(candidate)) return candidate;
    if (path.dirname(at) === at) return null;
  }
}

/**
 * Same folder, from two `realpathSync.native` results. Windows paths differ in
 * case without differing in place, so they compare lowercased there (as
 * gatePipeName does). The native call already returns the on-disk case for
 * every part, so no fixture can make this the deciding line; it is the spec's
 * guard against a spelling that slips through.
 */
function sameFolder(a, b) {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * Run `git -C <dir> <args>`, with git-run.mjs's gitEnv(): this check aims git
 * at other folders, and a hook's GIT_DIR (set in a linked worktree's hook)
 * would override that `-C`. Returns the exit status and trimmed stdout when
 * the exit is one of `okStatuses` (an answer, as `diff --quiet`'s 1 is);
 * throws a GitError, whose message names the command, when git cannot run,
 * times out or exits with any other status.
 *
 * @param {string} dir
 * @param {string[]} args
 * @param {number[]} [okStatuses]
 * @returns {{ status: number, stdout: string }}
 */
function gitAt(dir, args, okStatuses = [0]) {
  const full = ['-C', dir, ...args];
  const { status, stdout, stderr } = runGit(full, gitEnv());
  if (!okStatuses.includes(status)) {
    throw new GitError(full, stderr.trim() || `exit code ${status}`);
  }
  return { status, stdout: stdout.trim() };
}

function fail(lines) {
  return { level: 'fail', lines };
}

/** `a: installed 0.102.0, package-lock.json wants 1.12.3`, one per package. */
function describeStale(stale) {
  const lines = stale.slice(0, MAX_NAMED).map(({ name, installed, wanted }) => {
    if (installed === null) {
      return `  ${name}: not installed, package-lock.json wants ${wanted}`;
    }
    if (wanted === null) {
      return `  ${name}: installed ${installed}, not in package-lock.json`;
    }
    return `  ${name}: installed ${installed}, package-lock.json wants ${wanted}`;
  });
  if (stale.length > MAX_NAMED) {
    lines.push(`  ... and ${stale.length - MAX_NAMED} more`);
  }
  return lines;
}

function whereLines({ root, owner }) {
  return [`  root:  ${root}`, `  owner: ${owner}`];
}

/**
 * The fix for an install that is stale for the folder that holds it (or has no
 * record): the sync script, which takes both gate locks (the main lock and the
 * small lane), so a gate or sync that is running in either finishes first. Not
 * a bare `npm ci`, which would race it. And not a foreground run: a tool with a
 * timeout (a Claude Bash call has 120 s) would cut `npm ci` off mid-install and
 * leave the shared install half-written, so it is started detached, which
 * returns at once and appends to the log. The wait names the failure line too:
 * a failed sync logs `sync-deps: failed: ...` and neither success line, so a
 * reader that waited only for those would wait forever.
 */
function syncFix(owner) {
  return `run \`node scripts/sync-deps.mjs --detach --log .claude/main-ff.log\` in ${owner} (it queues on both gate locks, the main lock and the small lane, so it waits for a running gate or sync instead of racing it, returns at once, and logs to that file: wait for \`sync-deps: synced\` or \`sync-deps: deps in sync\` there, or \`sync-deps: failed\` and the lines after it)`;
}

/**
 * Is `folder` a main folder: a checkout whose `.git` is a folder? A linked
 * worktree's `.git` is a file. Only a main folder has the `.claude/main-ff.log`
 * that the post-push hook's sync writes to.
 */
function isMainFolder(folder) {
  return lstatOrNull(path.join(folder, '.git'))?.isDirectory() === true;
}

/**
 * Give this worktree its own install. The junction goes first, and only the
 * link: `npm ci` through it would rewrite the shared folder. With no link in
 * root, there is no removal step, so the install step is not a "Then": either
 * root has no node_modules at all, or it holds a real folder of tool caches
 * (Node walked up past it to the shared folder). `unlink` and
 * Directory.Delete both fail on a real folder that holds files; `npm ci`
 * clears it itself. A link whose target is gone is still a link. A
 * node_modules that is a file is skipped as ENOTDIR and gets this "Run `npm
 * ci`" too, which can't replace a file: that state is out of scope.
 */
function ownInstallLines(root) {
  const link = path.join(root, NODE_MODULES);
  if (lstatOrNull(link)?.isSymbolicLink() !== true) {
    return [`Run \`npm ci\` in ${root}.`];
  }
  const quoted = link.replaceAll("'", "''");
  return [
    'Remove the link first, without touching the shared folder: `unlink node_modules` in Git Bash, ' +
      `or [System.IO.Directory]::Delete('${quoted}', $false) in PowerShell. Never \`rm -r\` or \`rmdir\`.`,
    `Then run \`npm ci\` in ${root}.`,
  ];
}

/** lstat without following a link, or null when nothing is there. */
function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/** Steps 6a and 6b: root's lock differs from a shared install. */
function checkSharedInstall(where, installed, rootStale) {
  const ownerLockFile = path.join(where.owner, LOCK_FILE);
  const ownerLock = readPackages(ownerLockFile);
  if ('problem' in ownerLock) {
    return fail([
      `${ownerLockFile} ${ownerLock.problem}, so the shared install can't be checked against it.`,
      ...whereLines(where),
      `Fix: restore ${ownerLockFile}, then run again.`,
    ]);
  }
  const vsOwner = compareInstall(ownerLock.packages, installed);
  if (vsOwner.stale.length > 0) {
    return fail([
      `The shared node_modules in ${where.owner} is out of step with ${ownerLockFile}.`,
      ...whereLines(where),
      ...describeStale(vsOwner.stale),
      `Fix: ${syncFix(where.owner)}.`,
    ]);
  }
  try {
    return whichSideIsNewer(where, rootStale);
  } catch (err) {
    // Every git call in there fails the same way: with a GitError naming the
    // command. Anything else is a bug, and reporting it as "git could not say"
    // would send the reader to git: let it throw.
    if (!(err instanceof GitError)) throw err;
    return fail([
      `This checkout's package-lock.json differs from the shared node_modules in ${where.owner}, and git could not say which side is newer: ${err.message}`,
      ...whereLines(where),
      ...describeStale(rootStale),
      'Fix: resolve the git error above, then run again.',
    ]);
  }
}

/**
 * Step 6b: the shared install matches its owner and root's lock differs.
 * Which side is newer comes from the commit the install came from, the
 * owner's HEAD, not from origin/main. Throws a GitError when git can't say.
 */
function whichSideIsNewer(where, rootStale) {
  const head = gitAt(where.owner, ['rev-parse', 'HEAD']).stdout;
  const base = gitAt(where.root, ['merge-base', 'HEAD', head]).stdout;
  // `diff --quiet` exits 0 for no difference and 1 for one; both are answers.
  const sinceBase = gitAt(
    where.root,
    ['diff', '--quiet', base, '--', LOCK_FILE],
    [0, 1],
  );
  if (sinceBase.status === 0) {
    // Root's lock, uncommitted changes included, is the one at the shared
    // base: the owner moved on, and the tests ran on its newer packages.
    return {
      level: 'warn',
      lines: [
        `This checkout's package-lock.json differs from the shared node_modules in ${where.owner}, ` +
          `but ${where.owner} is ahead of this branch. The tests ran on its newer packages, the ones CI will use once this branch is rebased.`,
        ...whereLines(where),
        ...describeStale(rootStale),
      ],
    };
  }

  const sinceOrigin = gitAt(
    where.root,
    ['diff', '--quiet', 'origin/main', '--', LOCK_FILE],
    [0, 1],
  );
  if (sinceOrigin.status === 0) {
    return fail([
      `${where.owner}'s checkout is behind origin/main: this checkout's package-lock.json is newer than the shared node_modules in ${where.owner}.`,
      ...whereLines(where),
      ...describeStale(rootStale),
      `Fix: once ${where.owner} has caught up with origin/main, ${syncFix(where.owner)}.`,
      `The next push from any session catches ${where.owner} up and syncs its node_modules. The post-push hook skips a main folder that is dirty, on another branch, mid-merge or diverged, so if it stays behind, look for a \`skip:\` line in .claude/main-ff.log.`,
      'To test before that, give this worktree its own install:',
      ...ownInstallLines(where.root),
    ]);
  }
  return fail([
    `This branch changes dependencies: its package-lock.json differs from the shared node_modules in ${where.owner}, and ${where.owner} is not behind origin/main.`,
    ...whereLines(where),
    ...describeStale(rootStale),
    'Fix: give this worktree its own install.',
    ...ownInstallLines(where.root),
  ]);
}

/**
 * Check root's node_modules against its package-lock.json. Never throws for
 * the cases below (git failures included); a root that does not exist does,
 * and so does an error that is a bug in this module, not a failure of git.
 *
 * 1. No install: fail. So is an install whose real path can't be resolved (a
 *    folder kept because listing it failed): the read error, root and a fix.
 * 2. No usable hidden lockfile in the install (missing, unreadable, not JSON,
 *    no packages map, a malformed entry): fail (it is incomplete, or being
 *    replaced).
 * 3. No usable root lock, by the same test: fail, naming the file and why.
 * 4. Install vs root's lock. In step: `ok`, whoever owns the install.
 * 5. Stale and root owns the install: fail.
 * 6. Stale and the install is shared: fail when it is stale for its owner too
 *    (6a); otherwise git says which side is newer (6b): `warn` when the owner
 *    has moved on past root, fail when root's lock is newer.
 *
 * `lines` are plain text, one per line, with no prefix; empty when `ok`.
 *
 * @param {string} root
 * @returns {{ level: 'ok' | 'warn' | 'fail', lines: string[] }}
 */
export function checkDepsSync(root) {
  const rootReal = realpathSync.native(path.resolve(root));
  const install = findInstall(rootReal);
  if (install === null) {
    return fail([
      `No installed packages in a node_modules at or above ${rootReal}.`,
      `Fix: run \`npm ci\` in ${rootReal}.`,
    ]);
  }
  let installReal;
  try {
    installReal = realpathSync.native(install);
  } catch (err) {
    // A folder that holdsPackage kept because listing it failed (EPERM, EACCES,
    // EBUSY) can fail here too. The owner is not known, so there is no owner line.
    // ENOENT is a race (`npm ci` deleted the folder after the listing), not a
    // permissions problem.
    return fail([
      `${install} can't be read: ${err.message}`,
      `  root:  ${rootReal}`,
      err.code === 'ENOENT'
        ? 'Fix: run again (a sync may be replacing it).'
        : `Fix: make ${install} readable (its permissions, or a process that holds it open), then run again.`,
    ]);
  }
  const owner = path.dirname(installReal);
  const where = { root: rootReal, owner };

  // By the real path: through a worktree's link, `install` names the root.
  const recordFile = path.join(installReal, RECORD_FILE);
  const record = readPackages(recordFile);
  if ('problem' in record) {
    const syncLog = isMainFolder(owner)
      ? ` (its log is .claude/main-ff.log in ${owner})`
      : '';
    return fail([
      `${recordFile} ${record.problem}. The install is incomplete, or a sync is replacing it right now${syncLog}.`,
      ...whereLines(where),
      `Fix: ${syncFix(owner)}.`,
    ]);
  }

  const lockFile = path.join(rootReal, LOCK_FILE);
  const lock = readPackages(lockFile);
  if ('problem' in lock) {
    return fail([
      `${lockFile} ${lock.problem}.`,
      ...whereLines(where),
      'Fix: restore it (finish or abort the rebase or merge that left it broken), then run again.',
    ]);
  }

  const { stale } = compareInstall(lock.packages, record.packages);
  if (stale.length === 0) return { level: 'ok', lines: [] };

  if (sameFolder(rootReal, owner)) {
    return fail([
      `node_modules in ${rootReal} is out of step with package-lock.json: this checkout holds its own install.`,
      ...whereLines(where),
      ...describeStale(stale),
      `Fix: ${syncFix(owner)}.`,
    ]);
  }
  return checkSharedInstall(where, record.packages, stale);
}
