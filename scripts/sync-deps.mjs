#!/usr/bin/env node
/**
 * Bring this checkout's node_modules in step with its package-lock.json, under
 * both machine-wide gate locks, the main lock and the small lane. After a push
 * fast-forwards the main folder, the post-push hook runs it there, so the
 * shared install every worktree resolves packages from never lags the lock.
 * Design: docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 2: sync the
 * main folder after a push"); the small lane:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3; the
 * check it starts from is scripts/_lib/deps-sync.mjs.
 *
 *   node scripts/sync-deps.mjs                      check, and sync if stale
 *   node scripts/sync-deps.mjs --detach --log FILE  the same, in the background
 *   node scripts/sync-deps.mjs --install            internal: runGate's step
 *
 * `--install` is not for people and is not in the usage line. It runs the
 * install step alone and assumes the caller holds both gate locks, which a
 * direct run does not: it would replace node_modules under a running gate.
 *
 * Never `npm run`: npm exports the user npmrc's `allow-scripts` into the
 * commands it starts, and npm 11 rejects it in a project install (EALLOWSCRIPTS).
 *
 * The checkout it syncs is the one this file sits in, whatever the working
 * folder is, so the hook can start the main folder's copy from a worktree.
 *
 * 1. Own install only. A `node_modules` that is a link (a worktree's junction
 *    to the shared install) is refused: `npm ci` through it would rewrite the
 *    shared folder. An absent one, or a real folder of tool caches, is not a
 *    link: `npm ci` creates or replaces it.
 * 2. Quick check (about 8 ms, no lock). In step: log `deps in sync`, exit 0.
 * 3. Take the main gate lock, then the small lane, each as holder `<root> (npm
 *    ci after a lockfile change)` with the 75 min hold cap. Gates in every
 *    worktree share the install, a small-lane gate's Vitest included, so none
 *    may run while it is replaced; they queue behind the holder and print its
 *    name. The order is the main lock, then the lane, and they go back the
 *    other way round, the lane first. That cannot deadlock: a lane gate holds
 *    only the lane while it runs, and gives the lane back before it ever
 *    queues for the main lock, so nothing holds the lane while it waits for
 *    the main lock. A lane that cannot be taken (the wait cap) gives the main
 *    lock back before the failure is logged.
 * 4. Run `--install` through the gate runner (gate-runner.mjs), holding both
 *    as one lock, so its 75 min hold cap, its hold-cap kill and the release of
 *    both are the gate's own, and what waiting gates are told stays true.
 *    `--install`:
 *    - checks again (another sync may have run while this one waited);
 *    - removes the `.npm-ci-moved/` folders earlier syncs left (not when
 *      `.npm-ci-moved` is a link: it is logged and left alone);
 *    - runs `npm ci --no-audit --no-fund --include=dev --color=false`, up to 3
 *      attempts (`--include=dev` so that NODE_ENV=production or `omit=dev` in
 *      the environment cannot strip vitest, eslint and tsc from the install
 *      every worktree shares; `--color=false` so that `color=always` cannot
 *      color the failure line the scan looks for). A failure whose own failure
 *      line (`npm error code`) names EPERM, EBUSY or ENOTEMPTY (npm names only
 *      the first held file it hit, and others may be held too) is followed by
 *      a sweep of what is left of node_modules (npm-sweep.mjs): files that can
 *      be deleted are, and each that cannot is moved to
 *      `.npm-ci-moved/<timestamp>-<attempt>/`, which works on a held file. Any
 *      other failure stops at once;
 *    - checks once more, and exits 0 when in step, 1 when not.
 * 5. Log `synced` with the number of packages that changed, or the failure
 *    and then the check's lines (its `Fix:` advice too), and exit with the
 *    install step's code. Every failure of the install step does that: npm
 *    failing for another reason, all attempts used up, a sweep that refuses
 *    (a linked `.npm-ci-moved`), and an install still out of step after npm.
 *
 * Every line it writes is on stdout, timestamped and prefixed `sync-deps: `
 * the way the hook's own lines in .claude/main-ff.log are (`YYYY-MM-DD
 * HH:MM:SS message`), so both can share that file. npm's output is echoed
 * as it comes.
 *
 * Exit codes: 0 in step or synced, 1 refused or failed, 2 bad arguments.
 *
 * Node builtins and this repo's own scripts/_lib modules only: it must run
 * when node_modules is half deleted.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDepsSync } from './_lib/deps-sync.mjs';
import {
  HOLD_CAP_MS,
  acquireGateLock,
  gatePipeName,
  lanePipeName,
} from './_lib/gate-lock.mjs';
import { jointLock, releaseLock, runGate } from './_lib/gate-runner.mjs';
import { git, gitEnv } from './_lib/git-run.mjs';
import { removeOldMoved, sweepInstall } from './_lib/npm-sweep.mjs';
import { npmEnv, runShell, startDetached } from './_lib/sync-spawn.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');

// --include=dev: the install is shared by every worktree's gate, which needs
// the dev dependencies whatever NODE_ENV or `omit` the process that started
// this sync had in its environment.
// --color=false: with `color=always` in an npmrc or `npm_config_color=always`
// in the environment (npmEnv passes it through), npm 11 wraps every word of its
// failure line in escape codes (`ESC[1mnpmESC[22m ESC[31merrorESC[39m ...`),
// and the scan for `npm error code EPERM` (sync-spawn.mjs) would miss it: no
// sweep, no retry. A flag on the command line beats both.
const NPM_CI = 'npm ci --no-audit --no-fund --include=dev --color=false';

/** Attempts at `npm ci`, each after the first following a sweep. */
const MAX_ATTEMPTS = 3;

/** What the files `logSweep` lists are cut to. */
const MOVED_LISTED = 10;

// No --install: runGate's step, which a person must not start (see the header).
const USAGE = 'usage: node scripts/sync-deps.mjs [--detach --log <file>]';

const pad = (n) => String(n).padStart(2, '0');

/** Local time as `date '+%F %T'` prints it: the hook's lines in the log. */
function timestamp() {
  const now = new Date();
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `${date} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function log(message) {
  process.stdout.write(`${timestamp()} sync-deps: ${message}\n`);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The command line, as the mode to run, or null for arguments no mode takes:
 * an unknown option, `--detach` without `--log` or the reverse, a `--log` with
 * no file, or `--install` together with either. (`--install` alone is a mode
 * though the usage line does not offer it.)
 *
 * @param {string[]} args
 * @returns {{ mode: 'sync' | 'install' } | { mode: 'detach', logFile: string } | null}
 */
function parseArgs(args) {
  let install = false;
  let detach = false;
  let logFile = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--install') {
      install = true;
    } else if (arg === '--detach') {
      detach = true;
    } else if (arg === '--log') {
      i += 1;
      logFile = args[i] ?? null;
      if (logFile === null) return null;
    } else {
      return null;
    }
  }
  if (install) return detach || logFile !== null ? null : { mode: 'install' };
  if (detach !== (logFile !== null)) return null;
  return detach ? { mode: 'detach', logFile } : { mode: 'sync' };
}

/**
 * Why this checkout's node_modules may not be synced, or null when it may: it
 * is a link. `npm ci` through a junction would delete and rewrite the shared
 * install the link points at. A missing node_modules is fine (npm ci creates
 * it); so is a real folder.
 */
function refusal(root) {
  const modules = path.join(root, 'node_modules');
  let info;
  try {
    info = lstatSync(modules);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!info.isSymbolicLink()) return null;
  try {
    const target = realpathSync.native(modules);
    return (
      `refused: ${modules} is a link to ${target}, and npm ci through it would rewrite that folder. ` +
      `Run \`node scripts/sync-deps.mjs\` in ${path.dirname(target)}, where the install lives.`
    );
  } catch {
    return (
      `refused: ${modules} is a link whose target is gone, and npm ci through it ` +
      'could write anywhere the link used to point. Remove the link first (`unlink node_modules` in Git Bash, never `rm -r`).'
    );
  }
}

/** The installed versions npm recorded: `{ 'node_modules/x': '1.0.0', ... }`. */
function installedVersions(root) {
  try {
    const record = JSON.parse(
      readFileSync(
        path.join(root, 'node_modules', '.package-lock.json'),
        'utf8',
      ),
    );
    return Object.fromEntries(
      Object.entries(record.packages ?? {}).map(([key, entry]) => [
        key,
        entry?.version,
      ]),
    );
  } catch {
    // Missing or unreadable (a half-deleted install): everything counts as
    // changed.
    return {};
  }
}

/** Packages added, removed or at another version between two recordings. */
function countChanged(before, after) {
  let changed = 0;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] !== after[key]) changed += 1;
  }
  return changed;
}

/**
 * Log the check's lines, one `sync-deps:` line each. Before the install, its
 * "Fix:" lines (`dropFix`) say what to do by hand, which is what this run is
 * doing, so they are left out. After a failure they are what is left to do,
 * so they stay.
 */
function logLines(lines, { dropFix = false } = {}) {
  for (const line of lines) {
    if (!dropFix || !line.startsWith('Fix:')) log(`  ${line}`);
  }
}

/** What a sweep did: counts, then the files it moved (up to 10) and the stuck ones. */
function logSweep({ deleted, moved, movedTo, stuck }) {
  const to = movedTo === null ? '' : ` to ${movedTo}`;
  log(
    `swept node_modules: deleted ${plural(deleted, 'file')}, moved ${moved.length} aside${to}`,
  );
  for (const rel of moved.slice(0, MOVED_LISTED)) log(`  moved ${rel}`);
  if (moved.length > MOVED_LISTED) {
    log(`  ... and ${moved.length - MOVED_LISTED} more`);
  }
  for (const { file, code } of stuck) log(`  could not clear ${file}: ${code}`);
}

const errorMessage = (err) =>
  err instanceof Error ? err.message : String(err);

/**
 * End the install step in failure: log `message`, then what the install check
 * says is wrong with node_modules now, its `Fix:` advice included (that is
 * what is left to do), and return the exit code, 1. Every failure after the
 * first check ends here, so the log says what to do next whatever went wrong.
 * `check` defaults to a fresh `checkDepsSync(root)`.
 */
function failInstall(root, message, check = checkDepsSync(root)) {
  log(`failed: ${message}`);
  logLines(check.lines);
  return 1;
}

/** Step 4: the install, with the lock already held by the caller. */
async function install(root) {
  const blocked = refusal(root);
  if (blocked !== null) {
    log(blocked);
    return 1;
  }
  if (checkDepsSync(root).level === 'ok') {
    // Another sync ran while this one waited for the lock.
    log('deps in sync');
    return 0;
  }
  const before = installedVersions(root);
  const old = removeOldMoved(root);
  if (old.removed > 0) {
    log(
      `removed ${plural(old.removed, 'folder')} an earlier sync moved files to`,
    );
  }
  for (const name of old.kept) log(`kept .npm-ci-moved/${name}: still held`);
  if (old.refused !== null) {
    log(`left .npm-ci-moved alone: ${old.refused}`);
  }

  const stamp = new Date().toISOString().replaceAll(':', '-');
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    log(`npm ci, attempt ${attempt} of ${MAX_ATTEMPTS}`);
    const { code, held } = await runShell(NPM_CI, {
      cwd: root,
      env: npmEnv(),
      onOutput: (text) => process.stdout.write(text),
    });
    if (code === 0) break;
    if (!held) {
      return failInstall(
        root,
        `npm ci exited with code ${code}, and its failure line does not name EPERM, EBUSY or ENOTEMPTY, so it is not retried`,
      );
    }
    if (attempt === MAX_ATTEMPTS) {
      return failInstall(
        root,
        `npm ci hit EPERM, EBUSY or ENOTEMPTY on all ${MAX_ATTEMPTS} attempts`,
      );
    }
    log(
      'npm ci hit EPERM, EBUSY or ENOTEMPTY: a file in node_modules is held open, or something writes into it',
    );
    // A folder of its own per sweep, so a file held again at the same path
    // after the retry is not renamed over the one the first sweep moved.
    let swept;
    try {
      swept = sweepInstall(root, `${stamp}-${attempt}`);
    } catch (err) {
      // A link where the sweep must not go (node_modules, .npm-ci-moved): it
      // threw before it touched anything, with what to do about it.
      return failInstall(root, errorMessage(err));
    }
    logSweep(swept);
  }

  const after = checkDepsSync(root);
  if (after.level !== 'ok') {
    return failInstall(
      root,
      'npm ci finished, but node_modules is still out of step with package-lock.json:',
      after,
    );
  }
  const changed = countChanged(before, installedVersions(root));
  log(`synced, ${plural(changed, 'package')} changed`);
  return 0;
}

/** `'...'` on POSIX, `"..."` for cmd.exe: a path as one word of a command. */
function quote(arg) {
  if (process.platform === 'win32') return `"${arg}"`;
  const escaped = arg.replaceAll("'", "'\\''");
  return `'${escaped}'`;
}

/** Steps 1 to 5. */
async function sync(root) {
  const blocked = refusal(root);
  if (blocked !== null) {
    log(blocked);
    return 1;
  }
  const check = checkDepsSync(root);
  if (check.level === 'ok') {
    log('deps in sync');
    return 0;
  }
  log(
    'node_modules is out of step with package-lock.json; waiting for the gate lock and the small lane, then running npm ci',
  );
  logLines(check.lines, { dropFix: true });

  // Relative to root, which is what `git -C root` prints it relative to.
  const commonDir = git(
    ['-C', root, 'rev-parse', '--git-common-dir'],
    gitEnv(),
  ).trim();
  // Both names before either lock, so a name that cannot be made fails with
  // nothing held.
  const mainPipe = gatePipeName(commonDir, root);
  const lanePipe = lanePipeName(commonDir, root);
  // One holder on both pipes, with the cap the install runs under (runGate
  // below), so a gate waiting on either is told who holds it and how long
  // that can last. On the main lock the hold also covers the sync's wait for
  // the lane, before the install starts: every lane gate queued ahead of it,
  // each up to 5 min (SMALL_HOLD_CAP_MS), or 8 min for an `app` gate
  // (APP_LANE_HOLD_CAP_MS).
  const holder = {
    worktree: `${root} (npm ci after a lockfile change)`,
    holdCapMin: HOLD_CAP_MS / 60_000,
  };
  const onWait = ({ line }) => log(line);
  // Fails closed: a wait that hits the 120 min cap rejects, which `main` logs
  // and turns into exit 1, and no npm runs without both locks.
  //
  // The main lock first, then the lane (spec, Design 3:
  // docs/superpowers/specs/2026-12-23-gate-small-lane-design.md). No
  // deadlock: a lane gate holds only the lane while it runs and gives it back
  // before it ever queues for the main lock, so nothing holds the lane while
  // it waits for the main lock. While this sync waits for the lane, every gate
  // that needs the main lock queues behind it, which is the point: none may
  // start on an install about to be replaced.
  const main = await acquireGateLock({ pipeName: mainPipe, holder, onWait });
  let lane;
  try {
    lane = await acquireGateLock({
      pipeName: lanePipe,
      holder,
      onWait,
      label: 'small lane',
    });
  } catch (err) {
    // Given back here, not at the exit: the main lock must not stay held
    // while the failure is logged and the process winds down.
    await releaseLock(main);
    throw err;
  }
  // runGate releases both in a `finally`, whatever the install does: the lane
  // first, then the main lock, the reverse of the order they were taken in.
  const { code } = await runGate({
    stepsCmd: `${quote(process.execPath)} ${quote(SELF)} --install`,
    shell: true,
    lock: jointLock([lane, main]),
    holdCapMs: HOLD_CAP_MS,
  });
  if (code !== 0) log(`failed: the install step exited with code ${code}`);
  return code;
}

/** @param {string[]} args */
async function main(args) {
  const parsed = parseArgs(args);
  if (parsed === null) {
    process.stdout.write(`${USAGE}\n`);
    return 2;
  }
  try {
    if (parsed.mode === 'install') return await install(ROOT);
    if (parsed.mode === 'detach') {
      const pid = await startDetached(SELF, parsed.logFile, ROOT);
      log(
        `started in the background (pid ${pid}), logging to ${parsed.logFile}`,
      );
      return 0;
    }
    return await sync(ROOT);
  } catch (err) {
    log(`failed: ${errorMessage(err)}`);
    return 1;
  }
}

/** Resolve once what was written to `stream` has been handed to the OS. */
function flushed(stream) {
  return new Promise((resolve) => stream.write('', resolve));
}

const code = await main(process.argv.slice(2));
// After a give-up on an install step that would not die, its ChildProcess
// handle still holds the event loop open, so the sync ends the process itself,
// once everything it printed has gone out.
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(code);
