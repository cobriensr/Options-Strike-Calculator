/**
 * The gate runner: runs the review chain (the `review:steps` script, or the
 * chain a plan builds) while holding a gate lock from gate-lock.mjs, and gives
 * the lock back however the chain ends. The chain runs at below-normal CPU
 * priority (lowerPriority). Each caller gives the hold cap its lock runs under
 * and any environment its chain needs on top of the runner's own, and hears
 * whether the cap was hit and the kill confirmed.
 * Spec: docs/superpowers/specs/gate-lock-2026-11-21.md, Design 1, 6 and 7; the
 * Windows kill: docs/superpowers/specs/gate-kill-pid-reuse-2026-12-03.md; the
 * cap and environment per call, and `jointLock`:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3 to 5;
 * the confirmed kill:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 8.
 *
 * Node builtins only: .githooks/pre-commit loads scripts/review-gate.mjs in
 * worktrees that have no node_modules.
 */
import childProcess from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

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
 * runner stops only the chain's shell and says its children may survive. After
 * the kill a second list says whether any of the chain is left: one past the
 * limit, or one without the runner itself in it, leaves the kill unconfirmed.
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
 * The pids of a killed chain that are still there. `first` is the chain as the
 * list at the kill had it: the shell it was started as and everything under it
 * (`chainProcesses`' `descendants` leaves the shell out, so the caller adds
 * it). `second` is a list taken after the chain's exit.
 *
 * A pid in `second` survives when it is a `first` process that is still alive
 * (the same pid and, with `checkCreation`, the same start time) or descends
 * from one by parent pids, each child started no earlier than its parent, as
 * `chainProcesses` checks. A parent counts whether it is alive or gone, so what
 * the shell started after the first list is found. An orphan is found by
 * descent on Windows only, where it keeps its dead parent's pid. Elsewhere it
 * is reparented, so it is found by its own pid if the first list had it, and
 * the group kill covers the rest of the group.
 *
 * Unlike that walk, a missing start time rules nothing out here: a process that
 * cannot be shown to be somebody else's counts as the chain's. So does what a
 * later owner of a dead process's pid has started. Both err towards "still
 * there".
 *
 * @param {Array<{ pid: number, created: number | null }>} first
 * @param {Array<{ pid: number, ppid: number, created: number | null }>} second
 * @param {{ checkCreation: boolean }} options
 * @returns {number[]}
 */
export function survivorsOf(first, second, { checkCreation }) {
  const childrenOf = new Map();
  for (const proc of second) {
    const siblings = childrenOf.get(proc.ppid) ?? [];
    siblings.push(proc);
    childrenOf.set(proc.ppid, siblings);
  }
  const startedAs = new Map(first.map(({ pid, created }) => [pid, created]));
  const stillAlive = second.filter(
    ({ pid, created }) =>
      startedAs.has(pid) &&
      (!checkCreation || created === null || created === startedAs.get(pid)),
  );
  const survivors = new Set(stillAlive.map(({ pid }) => pid));
  const queue = [...first];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of childrenOf.get(next.pid) ?? []) {
      if (survivors.has(child.pid)) continue;
      const older =
        child.created !== null &&
        next.created !== null &&
        child.created < next.created;
      if (checkCreation && older) continue;
      survivors.add(child.pid);
      queue.push(child);
    }
  }
  return [...survivors];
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
 * The chain's processes at the moment the cap fires: `{ listed, root, walk }`.
 * `listed` is false when the process list could not be read at all (`walk` is
 * then null); otherwise `walk` is `chainProcesses` over that one listing, which
 * the cap line and the Windows kill both read, so what is named is what is
 * killed. `root` is the shell's own entry in the list, undefined when it has
 * none (which Linux's walk does not notice). Only Windows checks start times.
 */
async function readChain(pid, platform) {
  try {
    const processes = await listProcesses(platform);
    return {
      listed: true,
      root: processes.find((proc) => proc.pid === pid),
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
 * Whether nothing that parent pids can reach is left of a capped chain, asked
 * once its exit has been seen. `stage` is what `readChain` gave at the cap. It
 * is 'unconfirmed', with no second list, when that one left something
 * unchecked: it could not be read, it had no shell in it (or none with a start
 * time, so only the shell was stopped), or a process under the shell was left
 * running for want of a start time. Otherwise a second list is taken, and the
 * answer is 'confirmed' only when it holds this gate's own process and nothing
 * of the chain (survivorsOf). A list that cannot be read is not an empty one,
 * and neither is one without this process: a real listing always holds the
 * process that took it, so one without it (an empty one included) means the
 * tool failed without saying so. Both are 'unconfirmed'.
 *
 * @returns {Promise<'confirmed' | 'unconfirmed'>}
 */
async function confirmKill(stage, platform) {
  if (
    !hasCheckedSet(stage) ||
    stage.root === undefined ||
    stage.walk.noStartTime > 0
  ) {
    return 'unconfirmed';
  }
  let second;
  try {
    second = await listProcesses(platform);
  } catch {
    return 'unconfirmed';
  }
  if (!second.some(({ pid }) => pid === process.pid)) return 'unconfirmed';
  const left = survivorsOf([stage.root, ...stage.walk.descendants], second, {
    checkCreation: platform === 'win32',
  });
  return left.length === 0 ? 'confirmed' : 'unconfirmed';
}

/**
 * The cap line: the cap that was hit (`holdCapMs`), what was running, and what
 * the kill could not reach, then the caller's `capHint`, if any, as the last
 * words. The same line on every platform except where Windows can only stop
 * the shell, or left processes with no start time running; the rules are in
 * the spec, Design 5.
 */
function capMessage(stage, platform, holdCapMs, capHint) {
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
    `review-gate: the chain hit the ${holdCapMs / MINUTE_MS} min hold cap and is being killed. ` +
    `Running at that moment: ${running}.`;
  const unchecked = stage.walk?.noStartTime ?? 0;
  if (unchecked === 1) {
    line +=
      ' 1 process under the chain had no start time and was left running.';
  } else if (unchecked > 1) {
    line += ` ${unchecked} processes under the chain had no start time and were left running.`;
  }
  if (capHint !== '') line += ` ${capHint}`;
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
 * One lock made of several, for a caller that holds more than one and hands
 * `runGate` a single `{ release }`: sync-deps holds the small lane and the main
 * lock while it replaces the shared install (spec:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 3). Its
 * `release` frees `locks` in the order given, each through `releaseLock` and
 * each only after the one before it is done, so a release that fails is
 * printed and the rest still run. It never rejects.
 *
 * @param {{ release: () => Promise<void> }[]} locks
 * @returns {{ release: () => Promise<void> }}
 */
export function jointLock(locks) {
  return {
    async release() {
      for (const lock of locks) await releaseLock(lock);
    },
  };
}

/**
 * Lower this process to below-normal CPU priority before it starts a chain, so
 * the chain and everything it starts inherit that, and the owner's other work
 * on the machine goes first. Windows passes a below-normal (or idle) class on
 * to children, Linux the nice value. The runner lowers itself rather than the
 * child once spawned, which would leave a gap in which the shell may already
 * have started a process at normal priority.
 *
 * Only ever lowers: a larger number is a lower priority, and a process already
 * at below normal or lower is left as it is. Nothing raises it again, so the
 * process lists the runner takes at the hold cap run there too. A failure is
 * printed and the chain runs anyway.
 */
function lowerPriority() {
  const { PRIORITY_BELOW_NORMAL } = os.constants.priority;
  try {
    if (os.getPriority() >= PRIORITY_BELOW_NORMAL) return;
    os.setPriority(PRIORITY_BELOW_NORMAL);
  } catch (error) {
    console.error(
      `review-gate: the gate runs at normal priority, as it could not be lowered: ${error?.message ?? error}`,
    );
  }
}

/**
 * Spawn the chain, with the runner's environment plus `env` and at the priority
 * lowerPriority leaves the runner at, and resolve with `{ code, cap }` (see
 * runGate). The hold cap (`holdCapMs`) stops a hung chain: the runner names
 * what was running, kills the chain's own processes (killChain), looks whether
 * any is left (confirmKill) and resolves code 1. Rejects when the chain cannot
 * be spawned.
 */
function runChain({
  stepsCmd,
  shell,
  platform,
  holdCapMs,
  env,
  capHint,
  onSpawn,
}) {
  return new Promise((resolve, reject) => {
    // The command is the chain the caller gives (a plan's chain, or
    // sync-deps' `--install` step), run through the shell the caller picks.
    // On Linux the chain leads a process group of its own, so the whole
    // group can be signalled; the kill and the signal forwarding below match
    // this.
    // windowsHide: a gate started from a terminal already has a console, so
    // nothing changes there; one started from a detached process (the sync
    // after a push, scripts/sync-deps.mjs) has none, and a shell child would
    // open a visible cmd.exe window for the whole run, which could be closed.
    // env: the runner's own, so `npm_lifecycle_event` and PATH reach the
    // chain, with what the caller adds on top (the small lane's worker cap).
    // The priority goes down first, so the shell starts with it.
    lowerPriority();
    const child = childProcess.spawn(stepsCmd, {
      shell,
      stdio: 'inherit',
      detached: platform === 'linux',
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    onSpawn(child);
    let exited = false;
    let capped = false;
    let gaveUp = false;
    /** What the process list showed when the cap fired. */
    let stage;
    let giveUpTimer;
    let capTimer;

    const finish = (code, cap) => {
      clearTimeout(capTimer);
      clearTimeout(giveUpTimer);
      resolve({ code, cap });
    };

    const onCap = async () => {
      stage = await readChain(child.pid, platform);
      // The chain may have finished while the process list was being read.
      // The kill below runs in this same turn, so the shell that was seen
      // running here is still the process that has its pid: Node holds its
      // handle until its exit is reported, and that is not reported mid-turn.
      if (exited) return;
      capped = true;
      // Armed before the kill, not after it: a chain that does not report its
      // exit must not keep the runner waiting.
      giveUpTimer = setTimeout(() => {
        gaveUp = true;
        finish(1, 'unconfirmed');
      }, KILL_WAIT_MS);
      console.error(capMessage(stage, platform, holdCapMs, capHint));
      killChain(child, platform, stage);
    };

    capTimer = setTimeout(() => {
      void onCap();
    }, holdCapMs);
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
      // The run is over: the give-up wait answered for this chain.
      if (gaveUp) return;
      if (!capped) {
        // A death by signal has no code.
        finish(code ?? 1, 'none');
        return;
      }
      // The exit was seen in time, so the give-up wait is over: the second
      // process list is bounded by its own timeout. After the cap the code is
      // 1 whatever the killed chain reports.
      clearTimeout(giveUpTimer);
      confirmKill(stage, platform).then((cap) => finish(1, cap), reject);
    });
  });
}

/**
 * Run the review chain `stepsCmd` under `shell` while holding a gate lock, and
 * resolve with `{ code, cap }`. `code` is the chain's exit code (1 when it died
 * of a signal, or was killed at the hold cap). `cap` is 'none' when the chain
 * ended by itself, 'confirmed' when it was killed at the hold cap and nothing
 * that parent pids can reach is left (its exit seen after the kill, and
 * confirmKill), and
 * 'unconfirmed' for every other capped end, one whose exit was not seen within
 * KILL_WAIT_MS of the kill included. The chain inherits stdio and the runner's
 * environment, so `npm_lifecycle_event` stays `review` and `seal` keeps
 * working; `env` is added on top of it (the small lane's `VITEST_MAX_WORKERS`),
 * for the chain only. It also inherits the runner's CPU priority, lowered to
 * below normal before the spawn, and the calling process stays there after the
 * run (lowerPriority).
 *
 * `lock` is the `{ release }` handle `acquireGateLock` (gate-lock.mjs)
 * resolved to, or a `jointLock` of several. The lock rules from there hold
 * here, restated (R6): there is no renew or TTL, because the OS ties the lock
 * to the process, so a runner that dies in any way frees it. The runner is
 * called only with the lock already held, and releases it in a `finally`: on
 * pass, on fail, on a spawn failure (which rejects), at the hold cap, and on a
 * bad `holdCapMs` (which rejects before anything is spawned).
 *
 * `holdCapMs` is the hold cap of the lock the caller holds, and it is
 * required: HOLD_CAP_MS (75 min) for the main lock and for sync-deps,
 * SMALL_HOLD_CAP_MS (5 min) for the small lane. It is what keeps a hung chain
 * from holding every other session's gate for ever, so anything but a
 * positive finite number of ms rejects, and so does one past the longest
 * timer Node keeps (2 ** 31 - 1 ms), which would fire at once. The worst case
 * of one hold is the cap plus about 30 s: up to 10 s to read the process list
 * (which feeds the cap message and, on Windows, the kill), then the kill,
 * which takes no time worth counting (each process is stopped by a direct
 * call), the wait for the chain's exit, up to 10 s (KILL_WAIT_MS), and up to
 * 10 s for the second list that confirms the kill. Even at the main lock's
 * 75 min that is well under the wait cap (120 min) a queued gate gives up at.
 * A chain that outlives the runner (a hard kill of the runner) is not stopped:
 * that is the known gap in the spec. `capHint` is what the cap line ends with,
 * when the caller has something to add to it.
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
 *   holdCapMs: number,
 *   env?: Record<string, string>,
 *   capHint?: string,
 * }} options
 * @returns {Promise<{ code: number, cap: 'none' | 'confirmed' | 'unconfirmed' }>}
 */
export async function runGate({
  stepsCmd,
  shell,
  lock,
  holdCapMs,
  env = {},
  capHint = '',
}) {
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
    // Inside the `try`, so a caller that passed no cap still gets its lock
    // back: a chain with no cap could hold it for ever, so none is started.
    // Nor one with a cap past the longest timer Node keeps (2 ** 31 - 1 ms,
    // about 24.8 days): Node fires a longer one after 1 ms, with a
    // TimeoutOverflowWarning, so the chain would be killed at once.
    if (
      !Number.isFinite(holdCapMs) ||
      holdCapMs <= 0 ||
      holdCapMs > 2 ** 31 - 1
    ) {
      throw new TypeError(
        `runGate: holdCapMs must be a positive number of ms, at most ${2 ** 31 - 1}, not ${String(holdCapMs)}`,
      );
    }
    return await runChain({
      stepsCmd,
      shell,
      platform,
      holdCapMs,
      env,
      capHint,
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
