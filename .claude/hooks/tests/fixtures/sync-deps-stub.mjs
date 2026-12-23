// Stand-in for scripts/sync-deps.mjs, copied into the fixture repos of
// main-ff-after-push.test.mjs as scripts/sync-deps.mjs. It never touches
// node_modules and never runs npm. It does what the real script does that the
// hook depends on: with `--detach --log FILE` it starts a copy of itself
// detached through the REAL startDetached (scripts/_lib/sync-spawn.mjs, the
// module the real script imports), logs one line and exits at once, and the
// detached copy goes on running and appends to the log.
//
// The spawn is not copied here: the test passes the path of the real module in
// SYNC_STUB_SPAWN, so a change to startDetached (its stdio, `detached`, the
// log opened for appending) changes what the hook tests exercise. Like the
// real script's `main`, a failure to start is caught, logged as
// `sync-deps: failed: <message>` and exits 1.
//
// startDetached runs `node <script>` with no arguments, so the detached copy is
// the run that has no `--detach`.
//
// Test knobs, all from the environment the hook passes on:
//   SYNC_STUB_SPAWN    path of sync-spawn.mjs, the module whose startDetached
//                      starts the detached copy
//   SYNC_STUB_MARKER   file the launch is recorded in, one JSON line per start:
//                      which copy of the script ran, its arguments and its cwd
//   SYNC_STUB_RELEASE  the detached copy ends once this file exists (and after
//                      30 s on its own, so a failed test leaves nothing behind)
//   SYNC_STUB_MODE     `fail`: print two lines on stderr and exit 3, as a
//                      script that cannot start does
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_LIFE_MS = 30_000;
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const log = (message) => console.log(`${stamp()} sync-deps: ${message}`);

const args = process.argv.slice(2);

if (!args.includes('--detach')) {
  // The detached sync: runs until released, appending to the log via stdio.
  log('stub child running');
  const started = Date.now();
  const poll = setInterval(() => {
    const released = existsSync(process.env.SYNC_STUB_RELEASE ?? '');
    if (released || Date.now() - started > MAX_LIFE_MS) {
      log('stub child done');
      clearInterval(poll);
    }
  }, 100);
} else if (process.env.SYNC_STUB_MODE === 'fail') {
  console.error('sync-deps stub: boom');
  console.error('  at the second line of the failure');
  process.exitCode = 3;
} else {
  try {
    const logFile = args[args.indexOf('--log') + 1];
    // The checkout this file sits in (scripts/ is one level below it): the
    // real script's ROOT, which it passes to startDetached as the cwd.
    const root = path.dirname(path.dirname(import.meta.filename));
    const spawnModule = process.env.SYNC_STUB_SPAWN;
    if (!spawnModule) throw new Error('SYNC_STUB_SPAWN is not set');
    const { startDetached } = await import(pathToFileURL(spawnModule).href);
    const pid = await startDetached(import.meta.filename, logFile, root);
    appendFileSync(
      process.env.SYNC_STUB_MARKER,
      `${JSON.stringify({
        script: import.meta.filename,
        args,
        cwd: process.cwd(),
      })}\n`,
    );
    log(`started in the background (pid ${pid}), logging to ${logFile}`);
  } catch (err) {
    log(`failed: ${err.message}`);
    process.exitCode = 1;
  }
}
