/**
 * The gate runner: runs the review chain (the `review:steps` script) while
 * holding the machine-wide gate lock from gate-lock.mjs, and gives the lock
 * back however the chain ends. Spec: docs/superpowers/specs/gate-lock-2026-11-21.md,
 * Design 1, 6 and 7; the Windows kill: docs/superpowers/specs/gate-kill-pid-reuse-2026-12-03.md.
 *
 * Node builtins only (and gate-lock.mjs, which has none either):
 * .githooks/pre-commit loads scripts/review-gate.mjs in worktrees that have no
 * node_modules.
 */
import childProcess from 'node:child_process';
import path from 'node:path';
import { HOLD_CAP_MS } from './gate-lock.mjs';

const MINUTE_MS = 60_000;

/**
 * How long the runner waits, from the moment it decides to kill the chain, for
 * the chain to report that it is gone. The kill calls are synchronous, but a
 * chain whose shell survives them (a refused kill, a shell that cannot be
 * stopped) must not keep the runner, and so the lock, for ever. Past it the
 * runner stops waiting and carries on (the lock frees when the runner exits,
 * however the chain is doing).
 */
export const KILL_WAIT_MS = 10_000;

/**
 * How long reading the process list may take. The list feeds the cap line and,
 * on Windows, decides which processes the kill stops: past this limit the
 * runner stops only the chain's shell and says its children may survive.
 */
const LIST_TIMEOUT_MS = 10_000;

/** A process list is a few hundred lines; this is far above any real one. */
const MAX_LIST_BYTES = 16 * 1024 * 1024;

/** The longest command line the hold-cap message quotes. */
const MAX_COMMAND_LENGTH = 200;

/** A path under Windows' System32, from the system root and not from PATH. */
function systemPath(...parts) {
  return path.win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    ...parts,
  );
}

/**
 * The processes under `rootPid` that belong to the chain, from one listing
 * (`{ pid, ppid, cmd, created }` each; `created` is the start time as a
 * Windows file time, or null when the platform gives none or the process had
 * none). Spec: docs/superpowers/specs/gate-kill-pid-reuse-2026-12-03.md.
 *
 * Windows reports a process's parent by pid alone, and reuses pids: a process
 * whose real parent died can name the pid of an unrelated process that took
 * it over, which makes its whole subtree look like that process's. With
 * `checkCreation` (Windows) a process counts as a child of a chain member only
 * when both start times are known and the child's is not earlier than its
 * parent's: a process cannot predate its parent, so an earlier one is an
 * impostor that inherited a reused pid, and it and everything below it are
 * left out. Equal times pass (the clock may not tell them apart). Without
 * `checkCreation` (Linux, where an orphan is reparented and a parent pid is
 * never stale) the parent pid alone decides.
 *
 * The root is the runner's own child and is never checked against a parent.
 * With `checkCreation` it must itself be listed with a start time, or nothing
 * below it can be checked and the set is empty (`rootProblem` says which).
 *
 * `descendants` is in breadth-first order, so it never goes from a deeper
 * process to a shallower one: reversed, it is the order to kill in, each
 * process before the one it runs under. `noStartTime` counts the children the
 * walk left out for a missing start time, which it could not check; impostors
 * are not counted, they are not the chain's.
 *
 * @param {number} rootPid
 * @param {Array<{ pid: number, ppid: number, cmd: string, created: number | null }>} processes
 * @param {{ checkCreation: boolean }} options
 * @returns {{
 *   descendants: Array<{ pid: number, ppid: number, cmd: string, created: number | null, depth: number }>,
 *   rootProblem: 'missing' | 'no-start-time' | null,
 *   noStartTime: number,
 * }}
 */
export function chainProcesses(rootPid, processes, { checkCreation }) {
  const childrenOf = new Map();
  let root;
  for (const proc of processes) {
    if (proc.pid === rootPid) root = proc;
    const siblings = childrenOf.get(proc.ppid) ?? [];
    siblings.push(proc);
    childrenOf.set(proc.ppid, siblings);
  }
  if (checkCreation && root === undefined) {
    return { descendants: [], rootProblem: 'missing', noStartTime: 0 };
  }
  if (checkCreation && root.created === null) {
    return { descendants: [], rootProblem: 'no-start-time', noStartTime: 0 };
  }
  const descendants = [];
  let noStartTime = 0;
  const seen = new Set([rootPid]);
  const queue = [{ pid: rootPid, created: root?.created ?? null, depth: 0 }];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of childrenOf.get(next.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (checkCreation) {
        if (child.created === null) {
          noStartTime += 1;
          continue;
        }
        if (child.created < next.created) continue;
      }
      const depth = next.depth + 1;
      descendants.push({
        pid: child.pid,
        ppid: child.ppid,
        cmd: child.cmd,
        created: child.created,
        depth,
      });
      queue.push({ pid: child.pid, created: child.created, depth });
    }
  }
  return { descendants, rootProblem: null, noStartTime };
}

/**
 * The command line of the deepest of the chain's `descendants` (from
 * `chainProcesses`): what the chain was doing when it was stopped. The deepest
 * one, because the chain's own shell and the shells and wrappers between it
 * and the tool (npm, a bash fork) say nothing; among equally deep ones the
 * newest (highest pid). Whitespace is collapsed and the text cut to
 * MAX_COMMAND_LENGTH. Null when none has a command line.
 *
 * @param {Array<{ pid: number, cmd: string, depth: number }>} descendants
 * @returns {string | null}
 */
export function deepestCommand(descendants) {
  let best = null;
  for (const { pid, cmd: raw, depth } of descendants) {
    const cmd = raw.replaceAll(/\s+/g, ' ').trim();
    if (cmd === '') continue;
    if (
      best === null ||
      depth > best.depth ||
      (depth === best.depth && pid > best.pid)
    ) {
      best = { depth, pid, cmd };
    }
  }
  return best === null ? null : best.cmd.slice(0, MAX_COMMAND_LENGTH);
}

/**
 * The OS's process list as `{ pid, ppid, cmd, created }` entries. On Windows
 * `created` is the process's start time as a UTC file time (100 ns ticks): a
 * process with no CreationDate gets an empty field, and so null, without
 * costing its line or the rest of the listing. Elsewhere it is null.
 */
function listProcesses(platform) {
  const windows = platform === 'win32';
  // The system's own tools, by absolute path: nothing here comes from PATH.
  // The fields go pid, parent pid, start time, command line: the command line
  // stays last, so one that holds a tab still parses whole. A command line
  // that holds a line break would end its own line there and leave the rest as
  // a line that could parse as a process of its own, and the listing decides
  // kills; so the breaks are flattened to a space in the listing command
  // itself (a missing command line stays empty). The parser still ignores any
  // line that is not a whole entry, as a second line of defence.
  const [file, args, line] = windows
    ? [
        systemPath('WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Get-CimInstance Win32_Process | ForEach-Object { $created = $null; if ($_.CreationDate) { $created = $_.CreationDate.ToFileTimeUtc() }; ($_.ProcessId, $_.ParentProcessId, $created, ($_.CommandLine -replace '[\\r\\n]+', ' ')) -join [char]9 }",
        ],
        /^(?<pid>\d+)\t(?<ppid>\d+)\t(?<created>\d*)\t(?<cmd>.*)$/,
      ]
    : [
        '/bin/ps',
        ['-e', '-o', 'pid=,ppid=,args='],
        // ps pads with runs of spaces; the command line starts at a non-space.
        /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<cmd>\S.*)$/,
      ];
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: LIST_TIMEOUT_MS,
        maxBuffer: MAX_LIST_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        const processes = [];
        for (const text of String(stdout).split('\n')) {
          const groups = line.exec(text.replace(/\r$/, ''))?.groups;
          if (groups) {
            processes.push({
              pid: Number(groups.pid),
              ppid: Number(groups.ppid),
              // Absent (ps) or empty (no CreationDate): not known.
              created: groups.created ? Number(groups.created) : null,
              cmd: groups.cmd,
            });
          }
        }
        resolve(processes);
      },
    );
  });
}

/**
 * The chain's processes at the moment the cap fires: `{ listed, walk }`.
 * `listed` is false when the process list could not be read at all (`walk` is
 * then null); otherwise `walk` is `chainProcesses` over that one listing, which
 * the cap line and the Windows kill both read, so what is named is what is
 * killed. Only Windows checks start times.
 */
async function readChain(pid, platform) {
  try {
    const processes = await listProcesses(platform);
    return {
      listed: true,
      walk: chainProcesses(pid, processes, {
        checkCreation: platform === 'win32',
      }),
    };
  } catch {
    return { listed: false, walk: null };
  }
}

/** What a Windows kill that reaches only the shell leaves behind. */
const SHELL_ONLY =
  "only the chain's shell was stopped, so commands it started may still be running";

/**
 * Whether the Windows kill has a checked set of processes to stop: the listing
 * was read and the shell was in it with a start time. Otherwise only the shell
 * can be stopped.
 */
const hasCheckedSet = (stage) =>
  stage.listed && stage.walk.rootProblem === null;

/**
 * The cap line: what was running, and what the kill could not reach. The same
 * line on every platform except where Windows can only stop the shell, or left
 * processes with no start time running; the rules are in the spec, Design 5.
 */
function capMessage(stage, platform) {
  const windows = platform === 'win32';
  let running;
  if (!stage.listed) {
    running = 'not known (the process list could not be read)';
    if (windows) running += `; ${SHELL_ONLY}`;
  } else if (stage.walk.rootProblem !== null) {
    running = `not known (the chain's shell was missing from the process list or had no start time); ${SHELL_ONLY}`;
  } else {
    running = deepestCommand(stage.walk.descendants) ?? 'not known';
  }
  let line =
    `review-gate: the chain hit the ${HOLD_CAP_MS / MINUTE_MS} min hold cap and is being killed. ` +
    `Running at that moment: ${running}.`;
  const unchecked = stage.walk?.noStartTime ?? 0;
  if (unchecked === 1) {
    line +=
      ' 1 process under the chain had no start time and was left running.';
  } else if (unchecked > 1) {
    line += ` ${unchecked} processes under the chain had no start time and were left running.`;
  }
  return line;
}

/**
 * Stop one process by pid (`SIGKILL` is `TerminateProcess` on Windows:
 * synchronous, with no child process that could hang). A process that is
 * already gone (ESRCH) is what the kill wants. Any other failure is printed
 * with its pid and code, and the caller goes on with the rest.
 */
function killPid(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error?.code === 'ESRCH') return;
    console.error(
      `review-gate: could not stop process ${pid} (${error?.code ?? error?.message ?? error})`,
    );
  }
}

/**
 * Kill the chain: its own processes, not just its shell, and never a process
 * that only looks like part of it.
 *
 * Linux: the chain was started as a group leader (`detached`) and the whole
 * group gets SIGKILL; the shell alone if that fails.
 *
 * Windows has no process groups, and a parent pid there can be a dead
 * process's, reused (see `chainProcesses`). So the kill is by explicit pid,
 * from the listing the cap line was made from: each process the walk found,
 * deepest first, then the shell. When there is no checked set (the list could
 * not be read, or the shell was not in it or had no start time) only the shell
 * is stopped, and the cap line says its children may survive. A process can
 * exit and its pid be reused between the listing and the kill; that window is
 * accepted (spec, "What this doesn't cover").
 *
 * Anywhere else (nothing supports the lock there, see gatePipeName) only the
 * shell can be stopped.
 */
function killChain(child, platform, stage) {
  if (platform === 'linux') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  if (platform === 'win32' && hasCheckedSet(stage)) {
    for (const { pid } of stage.walk.descendants.toReversed()) killPid(pid);
    killPid(child.pid);
    return;
  }
  child.kill('SIGKILL');
}

/**
 * Give the lock back. A failure is reported, not thrown: the chain's exit code
 * matters more. `runGate` does it when the chain ends; the CLI does it for a
 * lock it took and then could not hand to `runGate`.
 *
 * @param {{ release: () => Promise<void> }} lock
 */
export async function releaseLock(lock) {
  try {
    await lock.release();
  } catch (error) {
    console.error(
      `review-gate: could not release the gate lock: ${error?.message ?? error}`,
    );
  }
}

/**
 * Spawn the chain and resolve with its exit code. The hold cap (HOLD_CAP_MS)
 * stops a hung chain: the runner names what was running, kills the chain's own
 * processes (killChain) and resolves 1. Rejects when the chain cannot be
 * spawned.
 */
function runChain({ stepsCmd, shell, platform, onSpawn }) {
  return new Promise((resolve, reject) => {
    // The command is this repo's own `review:steps` script, run through the
    // shell npm itself would use, exactly as `npm run` runs it. On Linux the
    // chain leads a process group of its own, so the whole group can be
    // signalled; the kill and the signal forwarding below match this.
    // windowsHide: a gate started from a terminal already has a console, so
    // nothing changes there; one started from a detached process (the sync
    // after a push, scripts/sync-deps.mjs) has none, and a shell child would
    // open a visible cmd.exe window for the whole run, which could be closed.
    const child = childProcess.spawn(stepsCmd, {
      shell,
      stdio: 'inherit',
      detached: platform === 'linux',
      windowsHide: true,
    });
    onSpawn(child);
    let exited = false;
    let capped = false;
    let giveUpTimer;
    let capTimer;

    const finish = (code) => {
      clearTimeout(capTimer);
      clearTimeout(giveUpTimer);
      resolve(code);
    };

    const onCap = async () => {
      const stage = await readChain(child.pid, platform);
      // The chain may have finished while the process list was being read.
      // The kill below runs in this same turn, so the shell that was seen
      // running here is still the process that has its pid: Node holds its
      // handle until its exit is reported, and that is not reported mid-turn.
      if (exited) return;
      capped = true;
      // Armed before the kill, not after it: a chain that does not report its
      // exit must not keep the runner waiting.
      giveUpTimer = setTimeout(() => finish(1), KILL_WAIT_MS);
      console.error(capMessage(stage, platform));
      killChain(child, platform, stage);
    };

    capTimer = setTimeout(() => {
      void onCap();
    }, HOLD_CAP_MS);
    child.on('error', (error) => {
      if (child.pid !== undefined) {
        // Raised after the chain started (a kill or a signal that failed): the
        // chain is still running, so the runner keeps waiting for its exit.
        console.error(
          `review-gate: error from the chain process: ${error?.message ?? error}`,
        );
        return;
      }
      // No pid: the chain never started.
      exited = true;
      clearTimeout(capTimer);
      clearTimeout(giveUpTimer);
      reject(error);
    });
    child.once('exit', (code) => {
      exited = true;
      // A death by signal has no code. After the cap the answer is 1 whatever
      // the killed chain reports.
      finish(capped ? 1 : (code ?? 1));
    });
  });
}

/**
 * Run the review chain `stepsCmd` under `shell` while holding the gate lock,
 * and resolve with the chain's exit code (1 when it died of a signal, or was
 * killed at the hold cap). The chain inherits stdio and the environment, so
 * `npm_lifecycle_event` stays `review` and `seal` keeps working.
 *
 * `lock` is the `{ release }` handle `acquireGateLock` (gate-lock.mjs)
 * resolved to. The lock rules from there hold here, restated (R6): there is no
 * renew or TTL, because the OS ties the lock to the process, so a runner that
 * dies in any way frees it. The runner is called only with the lock already
 * held, and releases it in a `finally`: on pass, on fail, on a spawn failure
 * (which rejects) and at the hold cap. The hold cap (75 min) is what keeps a
 * hung chain from holding every other session's gate for ever. The worst case
 * of one hold is the cap plus about 20 s: up to 10 s to read the process list
 * (which feeds the cap message and, on Windows, the kill), then the kill,
 * which takes no time worth counting (each process is stopped by a direct
 * call), and the wait for the chain's exit, up to 10 s (KILL_WAIT_MS). That
 * is still well under the wait cap (120 min) a queued gate gives up at. A
 * chain that outlives the runner (a hard kill of the runner) is not stopped:
 * that is the known gap in the spec.
 *
 * While the chain runs, SIGINT and SIGTERM do not end the runner. On Linux the
 * chain is a process group of its own, so the signal is forwarded to the group;
 * on Windows Ctrl+C already reaches the chain through the console, and on any
 * other platform nothing is forwarded. Either way the runner waits for the
 * chain to exit, then releases. The listeners are removed when the run ends.
 *
 * @param {{
 *   stepsCmd: string,
 *   shell: string | true,
 *   lock: { release: () => Promise<void> },
 * }} options
 * @returns {Promise<number>}
 */
export async function runGate({ stepsCmd, shell, lock }) {
  const { platform } = process;
  let chain = null;
  const forwarders = ['SIGINT', 'SIGTERM'].map((signal) => {
    const listener = () => {
      // Only a Linux chain is a process group to forward to.
      if (platform !== 'linux' || chain?.pid === undefined) return;
      try {
        process.kill(-chain.pid, signal);
      } catch {
        // The group is already gone: the chain is exiting, which is the aim.
      }
    };
    process.on(signal, listener);
    return { signal, listener };
  });
  try {
    return await runChain({
      stepsCmd,
      shell,
      platform,
      onSpawn: (child) => {
        chain = child;
      },
    });
  } finally {
    for (const { signal, listener } of forwarders) {
      process.removeListener(signal, listener);
    }
    await releaseLock(lock);
  }
}
