/**
 * The two ways scripts/sync-deps.mjs starts a process that is not the gate
 * runner's: `npm ci` (and anything else run as one command string), and the
 * detached copy of the sync itself. Design:
 * docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 2: sync the main
 * folder after a push").
 *
 * Every spawn here has `windowsHide: true`. The sync is started by a hook's
 * detached process, which has no console, and a `shell: true` child of such a
 * process would get a new, visible console for the whole install: a `cmd.exe`
 * window the owner could close mid-install.
 *
 * Node builtins only: it must run when node_modules is half deleted.
 */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

/**
 * The codes npm fails with when it cannot delete what is in node_modules and
 * the cause is likely to be gone after a sweep: EPERM and EBUSY (a file that a
 * process holds open), and ENOTEMPTY (a folder something writes into while npm
 * deletes it, an unlocked Vite or Vitest cache: npm's delete is `fs.promises.rm`
 * with no retries). EACCES is not one of them.
 */
const HELD_NPM_CODES = ['EPERM', 'EBUSY', 'ENOTEMPTY'];

/**
 * npm's own failure line, `npm error code EPERM` (`npm ERR! code EPERM` in an
 * older npm), and nothing else: a warning that merely mentions EPERM is no
 * failure. npm 11's `ci` deletes node_modules only after it has read the lock
 * and built the tree, so an early failure that carries such a warning has
 * deleted nothing, and a sweep after it would empty an intact install.
 */
const HELD_OUTPUT = new RegExp(
  `\\bnpm (?:error|ERR!) code (?:${HELD_NPM_CODES.join('|')})\\b`,
);

/**
 * How much of the end of what has been scanned the next chunk's scan starts
 * with, so a failure line split across two chunks is still found: the longest
 * line the pattern matches, plus the one character before it that `\b` looks
 * at.
 */
const SCAN_OVERLAP =
  'npm error code '.length +
  Math.max(...HELD_NPM_CODES.map((code) => code.length)) +
  1;

/**
 * The environment `npm ci` runs in: this process's, without
 * `npm_config_allow_scripts`. `npm run` exports the user npmrc's
 * `allow-scripts` into the commands it starts as that variable, and npm 11
 * rejects it in a project install (EALLOWSCRIPTS). Names compare in upper case
 * with `-` read as `_`, since Windows environment names are case-insensitive.
 *
 * @returns {NodeJS.ProcessEnv}
 */
export function npmEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (
      name.toUpperCase().replaceAll('-', '_') !== 'NPM_CONFIG_ALLOW_SCRIPTS'
    ) {
      env[name] = value;
    }
  }
  return env;
}

/**
 * Run one command string through the shell and wait for it to end. A string
 * with `shell: true` and no argument array, which Node 24 deprecates next to a
 * shell. It is the form that finds `npm` on Windows: `spawnSync('npm')` fails
 * with ENOENT there and `spawnSync('npm.cmd')` with EINVAL.
 *
 * `onOutput` gets every piece of the command's stdout and stderr as it comes.
 * `held` is true when that output holds npm's failure line for EPERM, EBUSY or
 * ENOTEMPTY (`npm error code EPERM`): npm's way of saying a file it must
 * delete is held open. Rejects when the shell cannot be started.
 *
 * @param {string} command
 * @param {{
 *   cwd: string,
 *   env: NodeJS.ProcessEnv,
 *   onOutput: (text: string) => void,
 * }} options
 * @returns {Promise<{ code: number | null, signal: string | null, held: boolean }>}
 */
export function runShell(command, { cwd, env, onOutput }) {
  return new Promise((resolve, reject) => {
    // The command is a constant of the caller's own (`npm ci ...`), never input
    // from outside; the shell is what finds npm on Windows.
    // eslint-disable-next-line sonarjs/os-command
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let held = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      // One tail per stream: the end of a piece of stdout is not the start of
      // what stderr says next.
      let tail = '';
      stream.on('data', (text) => {
        onOutput(text);
        if (!held) {
          const scanned = tail + text;
          held = HELD_OUTPUT.test(scanned);
          tail = scanned.slice(-SCAN_OVERLAP);
        }
      });
    }
    child.once('error', reject);
    // 'close', not 'exit': the output has all been read by then.
    child.once('close', (code, signal) => resolve({ code, signal, held }));
  });
}

/**
 * Start `node <script>` as a detached process that outlives this one: its own
 * session (`detached`), no console window, and the log file, opened for
 * appending, as both stdout and stderr. The hook appends to the same log, so
 * the child must not truncate it. Resolves with the child's pid once it has
 * started, and lets this process end without waiting for it. Rejects when it
 * cannot be started.
 *
 * @param {string} script
 * @param {string} logFile
 * @param {string} cwd
 * @returns {Promise<number | undefined>}
 */
export async function startDetached(script, logFile, cwd) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, 'a');
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve(child.pid);
      });
    });
  } finally {
    // The child has its own copy of the descriptor.
    closeSync(fd);
  }
}
