/**
 * What a local push would change in the remote's main: the shared half of the
 * pre-push guards. Each guard (so far the nightly one,
 * scripts/_lib/nightly-push-window.mjs; the uw-stream one joins it) decides
 * for itself which of these paths it guards and when a push may go. They share
 * this code so the git work (parsing git's pre-push lines, picking the right
 * diff for a range or a new branch, telling an unfetched remote from a git
 * failure) is done, and tested, once.
 *
 * Only a push to main is read: Railway deploys from main, so no other ref can
 * redeploy a service. That rests on Railway's source branch being main; if a
 * service is pointed at another branch, DEPLOY_REF must follow.
 *
 * Git runs with the env it is given, in the repository the hook is run for.
 * Nothing here reads the environment itself.
 */
import { git, hasCommit } from './git-run.mjs';

/** The one ref whose push Railway builds. */
const DEPLOY_REF = 'refs/heads/main';

/** What a main the remote lacks is compared with. */
const NEW_BRANCH_BASE = 'origin/main';

/** A git object id: SHA-1 or SHA-256. */
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/**
 * One line of git's pre-push stdin,
 * `<local ref> <local oid> <remote ref> <remote oid>`.
 *
 * @param {string} line
 * @returns {{ localOid: string, remoteRef: string, remoteOid: string }}
 */
function parsePushLine(line) {
  const fields = line.trim().split(/\s+/);
  const [, localOid, remoteRef, remoteOid] = fields;
  // The ids go into a git command line: only a real object id may.
  if (
    fields.length !== 4 ||
    !OBJECT_ID.test(localOid) ||
    !OBJECT_ID.test(remoteOid)
  ) {
    throw new Error(`unexpected pre-push line: ${line}`);
  }
  return { localOid, remoteRef, remoteOid };
}

const isZeroOid = (oid) => /^0+$/.test(oid);

/**
 * The remote's main is a commit this clone does not have: someone else pushed
 * to it and this clone has not fetched since. The diff cannot be made, and
 * the fix is `git fetch`, not the override.
 */
export class UnfetchedRemoteError extends Error {
  /** @param {string} oid */
  constructor(oid) {
    super(`the remote's main is at ${oid}, a commit this clone does not have`);
    this.name = 'UnfetchedRemoteError';
  }
}

/**
 * Paths that differ across `range`. `--no-renames` lists both names of a
 * rename: git's default shows only the new one, which would hide the
 * removal of an image file that moved somewhere else. `-z` keeps odd file
 * names unquoted.
 *
 * @param {string} range
 * @param {NodeJS.ProcessEnv} env
 */
function changedPaths(range, env) {
  const out = git(['diff', '--name-only', '--no-renames', '-z', range], env);
  return out.split('\0').filter((file) => file !== '');
}

/**
 * Every path the push would change in the remote's main. Only the lines whose
 * remote ref is DEPLOY_REF count (a line is still read and checked for form,
 * whatever its ref):
 *
 * - main exists on the remote: `<remote>..<local>`, the commits that would be
 *   added, which is what Railway sees in a push to main. Throws
 *   UnfetchedRemoteError when the remote commit is not in this clone.
 * - the remote has no main: `origin/main...<local>`, the changes since the
 *   local history left origin/main. Three dots, not two: with two, whatever
 *   main gained since the fork would count as this push's.
 * - a deletion: nothing.
 *
 * @param {string} stdinText
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function pushedPaths(stdinText, env) {
  const changed = [];
  for (const line of stdinText.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const { localOid, remoteRef, remoteOid } = parsePushLine(line);
    if (remoteRef !== DEPLOY_REF || isZeroOid(localOid)) continue;
    if (isZeroOid(remoteOid)) {
      changed.push(...changedPaths(`${NEW_BRANCH_BASE}...${localOid}`, env));
      continue;
    }
    if (!hasCommit(remoteOid, env)) throw new UnfetchedRemoteError(remoteOid);
    changed.push(...changedPaths(`${remoteOid}..${localOid}`, env));
  }
  return changed;
}
