/**
 * Scratch-repo helpers for the tests of the pre-push guards that run real git
 * against the pushes a guard reads: nightly-push-window.test.mjs,
 * uw-stream-push-window.test.mjs and pre-push.test.mjs. A repo seeded with a
 * test's base files, and commits and merges on top of it, detached, so a test
 * builds the range a push would send and hands the guard a pre-push line for
 * it. The last two helpers, addBareRemote and hookedPush, are for the tests
 * that push through the real .githooks/pre-push (nightly-push-window.test.mjs
 * and pre-push.test.mjs). They sit on the generic temp-repo fixtures
 * (scratch-git.fixtures.mjs and initRepo from prune-worktrees.fixtures.mjs), so
 * a test file that uses them still calls setupScratchGit once. Not itself a
 * test file; vitest only collects *.test.mjs.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NODE_OPTIONS } from './clock-preload.fixtures.mjs';
import { initRepo } from './prune-worktrees.fixtures.mjs';
import { cleanEnv, git, makeTempDir } from './scratch-git.fixtures.mjs';
import { SLOW_CHILD_TIMEOUT, spawnChild } from './spawn-timeout.fixtures.mjs';

/**
 * Makes each commit's message its own, per test file (each file loads this
 * module afresh): see commitOn.
 */
let commitSeq = 0;

/**
 * The scratch repo's base: `baseFiles` (path -> body) in one commit on top of
 * initRepo's. Returns the repo and that commit.
 *
 * @param {string} prefix Prefix of the temp dir the repo is made in.
 * @param {Record<string, string>} baseFiles The files a push may change.
 */
export function seededRepo(prefix, baseFiles) {
  const repo = initRepo(makeTempDir(prefix));
  writeFiles(repo, baseFiles);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base files');
  return { repo, base: git(repo, 'rev-parse', 'HEAD') };
}

export function writeFiles(repo, files) {
  for (const [file, body] of Object.entries(files)) {
    const full = path.join(repo, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
}

/**
 * A commit on `parent` (detached) that writes `changes` (path -> body, or null
 * to delete the file) and moves each [from, to] pair; returns its SHA. Each
 * commit has its own message: fixture commits share one date, so two with the
 * same parent, tree and message would be one commit.
 */
export function commitOn(repo, parent, changes, moves = []) {
  git(repo, 'checkout', '-q', '--detach', parent);
  for (const [file, body] of Object.entries(changes)) {
    if (body === null) rmSync(path.join(repo, file));
    else writeFiles(repo, { [file]: body });
  }
  for (const [from, to] of moves) {
    mkdirSync(path.dirname(path.join(repo, to)), { recursive: true });
    git(repo, 'mv', from, to);
  }
  git(repo, 'add', '-A');
  commitSeq += 1;
  git(repo, 'commit', '-q', '--allow-empty', '-m', `case ${commitSeq}`);
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * A merge commit of `second` into `first` (detached, `first` as its first
 * parent, as `git merge` on a branch makes it); returns its SHA. The sides
 * must not conflict.
 */
export function mergeOn(repo, first, second) {
  git(repo, 'checkout', '-q', '--detach', first);
  commitSeq += 1;
  git(repo, 'merge', '-q', '--no-ff', '-m', `merge ${commitSeq}`, second);
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * One stdin line of git's pre-push hook, `<local ref> <local oid> <remote ref>
 * <remote oid>`. Pushes `local` to the remote's main unless told otherwise:
 * main is the one ref the guards check.
 */
export function pushLine(local, remote, remoteRef = 'refs/heads/main') {
  return `refs/heads/work ${local} ${remoteRef} ${remote}`;
}

/**
 * This repo's .githooks folder. vitest runs from the repo root (same
 * convention as review-gate.fixtures.mjs). Forward slashes: the hook finds its
 * entry with `dirname "$0"`, and sh's dirname splits on `/` only.
 */
const HOOKS_DIR = path.join(process.cwd(), '.githooks').replaceAll('\\', '/');

/**
 * The override of each push guard. A test that pushes through the hook drops
 * both from the child's environment, so a shell that exports one cannot turn a
 * "refused" case green.
 */
const BYPASS_VARIABLES = ['NIGHTLY_PUSH_WINDOW_OK', 'UW_STREAM_PUSH_WINDOW_OK'];

/**
 * A fresh bare remote with main at `base`, made the `origin` of `work`; returns
 * its path. A test that calls this in beforeEach never sees an earlier test's
 * push make its own a non-fast-forward. No hooks run for this push (they are
 * passed per push, in hookedPush), and it leaves refs/remotes/origin/main at
 * `base`.
 *
 * @param {string} work A repo that holds `base`.
 * @param {string} base
 */
export function addBareRemote(work, base) {
  const remoteParent = makeTempDir('push-remote-');
  git(remoteParent, 'init', '--bare', '-q', '-b', 'main', 'remote.git');
  const remote = path.join(remoteParent, 'remote.git');
  if (git(work, 'remote') === 'origin') git(work, 'remote', 'remove', 'origin');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-q', 'origin', `${base}:refs/heads/main`);
  return remote;
}

/**
 * `git push origin <refspec>` from `work` through this repo's .githooks, at the
 * clock's time `at`: the hook's node process gets a fixed clock (NODE_OPTIONS
 * and FIXED_NOW_MS), the only way to run the unchanged entry inside or outside
 * a guard's window whatever the time of day. Both guards' overrides are
 * dropped from the child's environment; `env` (cleanEnv's `extra`) can set one.
 * `executable` is the git to run, by its full path when `env` changes the PATH.
 *
 * @param {string} work
 * @param {string} refspec
 * @param {object} options
 * @param {Date} options.at
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.executable]
 */
export function hookedPush(
  work,
  refspec,
  { at, env = {}, executable = 'git' },
) {
  return spawnChild(
    executable,
    ['-c', `core.hooksPath=${HOOKS_DIR}`, 'push', 'origin', refspec],
    {
      cwd: work,
      env: cleanEnv(
        { NODE_OPTIONS, FIXED_NOW_MS: String(at.getTime()), ...env },
        BYPASS_VARIABLES,
      ),
      encoding: 'utf8',
      timeout: SLOW_CHILD_TIMEOUT,
      windowsHide: true,
    },
  );
}
