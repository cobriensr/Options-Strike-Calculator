// Preloaded into Claude's TypeScript language server by .lsp.json (NODE_OPTIONS).
//
// Why: on Windows, when a watched folder is deleted, fs.watch should report one
// EPERM error. It reports a `rename` naming the folder by its full path instead,
// about 170,000 times a second until the watcher is closed, so the server holds
// a CPU core until its session ends (nodejs/node#61398). libuv 1.53.0 fixed it,
// and no Node release ships that yet. This turns the first such event into the
// error.
//
// It can go once the Node that runs the server has libuv 1.53.0 or later: the
// "without the add-on" case in .claude/scripts/tests/watch-fix.test.mjs fails
// then.
//
// NODE_OPTIONS splits on spaces, so if the path to this file ever holds one, the
// server fails at start ("Cannot find module") and gives no hints.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const watchAsNodeDoes = fs.watch;

// One spelling for both sides, without case: the one Node gives a path before
// watching it, which the event repeats. It is full, with backslashes, no
// trailing slash, and `\\?\` in front (`\\?\UNC\` for a network folder).
const plain = (file) => path.toNamespacedPath(file).toLowerCase();

fs.watch = function watch(target, ...rest) {
  const watcher = watchAsNodeDoes.call(this, target, ...rest);
  // Resolved now: the current folder can change later.
  const watched = plain(
    target instanceof URL ? fileURLToPath(target) : String(target),
  );
  const { emit } = watcher;
  watcher.emit = function (type, kind, name) {
    const deleted =
      type === 'change' &&
      kind === 'rename' &&
      typeof name === 'string' &&
      path.isAbsolute(name) && // a relative name is never resolved
      plain(name) === watched;
    if (!deleted) return emit.apply(watcher, arguments);
    watcher.emit = emit;
    watcher.close();
    const details = { code: 'EPERM', syscall: 'watch', filename: target };
    const message = `EPERM: operation not permitted, watch '${target}'`;
    return watcher.emit('error', Object.assign(new Error(message), details));
  };
  return watcher;
};
