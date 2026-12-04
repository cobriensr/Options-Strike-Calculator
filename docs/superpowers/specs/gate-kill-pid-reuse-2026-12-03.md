# Gate kill without PID reuse — 2026-12-03

## Goal

On Windows, the gate runner's hold-cap kill, and the gate-runner tests' own
clean-up, stop only the gate's own processes. Today they can also kill an
unrelated process tree that Windows makes look like a child of the gate
through a reused parent process ID.

## Facts

- **The kill.** `killTree` in `scripts/_lib/gate-runner.mjs` (~162-200) runs
  `taskkill.exe /T /F /PID <shell pid>`. `/T` finds children by
  `ParentProcessId` alone:
  - The strings in `C:\Windows\System32\taskkill.exe` show a single process
    query, `SELECT … ParentProcessId FROM Win32_Process`.
  - No `CreationDate` appears in it, and it imports no `GetProcessTimes`.
- **The naming walk.** `deepestCommand` (~56-84), which names "what was
  running" in the cap message, also matches on `ParentProcessId` only.
- **Microsoft documents the hazard.** The `Win32_Process` page, under
  `ParentProcessId`, says the value "may incorrectly refer to a process that
  reuses a process identifier", and to use `CreationDate` to tell.
  - <https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process>
- **This box has the condition** (read-only probe, 2026-12-03 17:20 CT):
  - 57 of 607 processes have a dead parent PID. Among them, `explorer.exe`
    [10564] points at a dead PID 4164 and has 199 descendants, including
    VS Code and the Claude sessions.
  - In 40 quick `cmd /c exit` spawns, one got PID 65368, the dead parent of a
    live `EpicOnlineServicesUserHelper.exe`.
  - Any gate process that gets such a PID makes that whole tree look like the
    gate's.
- **It has already happened.** On 2026-12-03 at about 17:00 CT, a gate failed
  `gate-runner.test.mjs` › "kills the whole chain at the hold cap, grandchild
  included, and names what was running".
  - The cap line named an `msedgewebview2.exe` command.
  - That test runs the real `killTree`, so its `taskkill /T` very likely
    killed that WebView2 tree.
- **The exposure is every gate on Windows, not only a real 75 min cap.**
  - The real-chain hold-cap test runs the real kill on every gate.
  - The test file's clean-up `killTreeNow` (~95-114, used ~858 and ~935)
    also runs `taskkill /T`.
  - The deps-sync spec (Phase 2) runs `npm ci` under `runGate`, so an
    unattended sync shares the cap path.
- **The root PID is safe.** Node (libuv) holds the chain shell's process
  handle until it exits, so the shell's own PID cannot be reused while the
  chain runs. Only the links below it can go wrong.
- **Linux is not affected.** An orphan is reparented to init (or a
  subreaper), so a parent PID is never stale. The kill there signals the
  chain's own process group (`kill(-pid, SIGKILL)`).
- **No other user.** `grep` for `taskkill` finds only `gate-runner.mjs`, its
  test and the gate-lock spec. `.claude/` has none.

## Decisions (owner, 2026-12-03)

1. **No process list, shell only.** When the process list can't be read at
   the cap, kill only the chain's shell, and say that its children may
   survive. This is the Windows kill; Linux needs no list (Design 6).
2. **No creation time, not killed.** A process whose creation time is
   missing is left out of the kill, and so is everything below it.

## Design

1. **The listing carries creation time (Windows).** `listProcesses` adds each
   process's `CreationDate` as a UTC file time (`ToFileTimeUtc()`, 100 ns
   ticks) to the tab-joined line, and the parser reads it into
   `created: number | null`.
   - The field goes third, before the command line, which stays last:
     `^(\d+)\t(\d+)\t(\d*)\t(.*)$`. A command line holding a tab then still
     parses whole.
   - Line breaks in a command line are flattened to a space in the PowerShell
     command itself: `($_.CommandLine -replace '[\r\n]+', ' ')`, and a missing
     command line stays empty. Otherwise the break would end the process's own
     line, and the rest could parse as an entry of its own (a continuation
     that starts `<digits>\t<digits>\t<digits>\t`), with a parent of the
     command line's choosing, in a listing that now decides kills. The parser
     stays as a second line of defence: a line that is not a whole entry is
     no process, and a command line holding a break parses up to it instead of
     dropping its process and that process's subtree.
   - A process whose `CreationDate` is missing yields an empty field. It must
     not break its line or the listing. A bare
     `$_.CreationDate.ToFileTimeUtc()` throws on a null and drops that row, so
     test for the value first.
   - As a Number, the value (about 1.34e17, above 2^53) rounds to 16-tick
     (1.6 µs) steps. Rounding never reverses an order, so `>=` stays right;
     two times that round to the same value count as equal (Design 2).
   - On Linux `created` is `null` for every entry (`ps` is unchanged).
2. **One checked walk.** A new exported pure function,
   `chainProcesses(rootPid, processes, { checkCreation })`, returns the
   chain's descendants (each `{ pid, ppid, cmd, created, depth }`), walking
   breadth-first from `rootPid`.
   - With `checkCreation` (Windows), a process counts as a child of a chain
     member only when both creation times are known and
     `child.created >= parent.created`.
     - A process created before its "parent" is an impostor that adopted a
       reused PID. It is skipped, and the walk does not descend through it.
     - Equal times are accepted: a child cannot predate its parent, and the
       clock may not tell them apart.
   - Without `checkCreation` (Linux), the parent PID alone decides, as today.
   - The root itself is the runner's own child and is never checked.
     - On Windows, if the root has no creation time, nothing below it can be
       checked, so the set is empty.
     - If the root is missing from the listing, the set is empty too.
   - `seen` still guards cycles.
   - The result also tells the caller what the walk could not check: the root
     missing, the root without a creation time, or how many children it left
     out for a missing creation time. Design 5 words the cap line from it.
     Impostors (created before their matched parent) are not counted: they
     are not the chain's.
3. **Naming.** The deepest command comes from that walk. The rule is
   unchanged: the deepest, then the newest PID, whitespace collapsed, cut to
   200 characters. `deepestCommand` keeps its export (tests use it). Its
   signature may change to take the walk's result or the `checkCreation`
   flag; the builder chooses.
4. **The Windows kill, by explicit PID, no `/T`.** At the cap, the runner
   lists once, as it does today for the message.
   - It builds the set from that one listing, then kills each descendant,
     deepest first, and the shell last. Each kill is `process.kill(pid,
'SIGKILL')`: libuv's `TerminateProcess`, synchronous, with no child
     process that could hang.
   - `ESRCH` (already gone) is ignored. Any other error is printed once per
     PID with its code, and the kill goes on with the rest.
   - `taskkill.exe` is no longer run, so the "taskkill did not finish" and
     "could not stop the chain" messages and the ENOENT fallback go.
   - The give-up timer (`KILL_WAIT_MS` after the kill starts) stays, to wait
     for the chain's exit.
5. **What the kill can't reach is said in the cap line (Windows, decisions 1
   and 2).**
   - **No list.** If the listing fails or times out (`LIST_TIMEOUT_MS`,
     unchanged), the runner kills only the shell (`child.kill('SIGKILL')`).
     The cap line says
     `Running at that moment: not known (the process list could not be read); only the chain's shell was stopped, so commands it started may still be running.`
   - **A list, but the shell can't be checked.** The root is missing from the
     listing or has no creation time, so the set is empty. The runner kills
     only the shell, and the cap line says
     `Running at that moment: not known (the chain's shell was missing from the process list or had no start time); only the chain's shell was stopped, so commands it started may still be running.`
   - **Children with no start time.** When the walk left out children for a
     missing creation time, the cap line ends, after the usual naming, with
     `1 process under the chain had no start time and was left running.` or
     `N processes under the chain had no start time and were left running.`
   - A shell with no children also gives an empty set. That is not a
     shortfall, and the cap line is today's.
6. **Linux is unchanged:** a process-group kill, then the shell as the
   fallback. A failed `ps` there still runs the group kill and keeps today's
   text, `not known (the process list could not be read).` Every other
   platform, unchanged: the shell only.
7. **The tests' clean-up** stops running `taskkill /T`.
   - Every clean-up kills PIDs the test recorded itself, directly, each
     guarded by `isAlive` as today.
     - ~935-936: the outer and inner node of the real-chain test.
     - ~858: the waiter node. `waiter.cjs` writes its own `process.pid` (~838)
       and the step is `node "<waiter>" && echo never`, so that PID is a leaf,
       not the chain's root. No walk is needed there.
   - No helper is exported for the test: one whose only user is the test is
     the seam R3 forbids.
   - The clean-up's own test (~895-907) follows the new helper.
   - No file under `scripts/` names `taskkill` afterwards (Tests).

### What this doesn't cover

- **The listing-to-kill window (accepted, owner 2026-12-03; see Open questions).** A
  chain process can exit, and its PID be reused, between the listing and the
  kill.
  - The window is longer than `/T`'s. It runs from the CIM snapshot through
    the rest of the enumeration (`Get-CimInstance Win32_Process` took 487 ms
    for 627 processes in the spec-review probe), PowerShell's exit and
    Node's parse. `taskkill` queries and kills in one go.
  - It needs a chain process to exit inside that second. At a real cap the
    chain is hung, so that is rare.
  - Closing it needs no native code (spec-review probe, 2026-12-03). A second
    PowerShell call can open each process (`Get-Process -Id N`, then
    `.Handle`), compare its `StartTime.ToFileTimeUtc()` with the listing's
    (the two matched exactly), and kill through that same handle with
    `.Kill()`. A reused PID shows a different start time and is skipped. The
    cost is a child process at kill time (about 1 s, bounded by a timeout),
    which Design 4 removed.
  - A process the chain starts in that window survives as an orphan, as it
    would under `/T`.
- **Wall-clock creation times.** "A child cannot predate its parent" holds
  only while the clock doesn't step back.
  - A backward W32Time step between a parent's start and its child's makes
    the real child look older: it and its subtree are left out, survive the
    kill, and are not reported (they look like impostors).
  - The DST fall-back hour may also misorder two processes, if CIM's
    conversion to local time drops which pass of that hour a time fell in
    (unconfirmed). That can go either way, but it needs a reused PID and a
    process in each pass of that one hour.
  - Both are accepted as rare. Each needs a clock event on top of what
    today's `/T` needs to kill the wrong tree.
- **The known gap** (gate-lock spec, Design 6): a hard kill of the runner
  frees the lock while chain steps may keep running. This is unchanged. The
  deps-sync sync makes it reachable unattended (a killed sync's `npm ci`
  grandchild can outlive the lock).

## Phases

One phase, one or two commits, 5 files plus this spec's "As built" note:

| File | Change |
| --- | --- |
| `scripts/_lib/gate-runner.mjs` | Creation time in the Windows listing; `chainProcesses`; naming from the checked walk; the Windows kill by explicit PIDs, deepest first, no `taskkill`; the shortfall lines of Design 5; the doc comments (including `runGate`'s worst-case timing) updated |
| `scripts/_lib/gate-runner.test.mjs` | The tests below; the fake tools lose `taskkill` and gain the creation column; `killTreeNow` replaced as in Design 7; the real-chain test's inner node detached on Windows |
| `docs/superpowers/specs/gate-lock-2026-11-21.md` | Design 6 (~71) and the as-built lines on the tree kill (~191) and the 10 s `taskkill` limit (~192): the Windows kill is the checked PID set, pointing here |
| `docs/superpowers/specs/deps-sync-2026-12-02.md` | ~101 and ~345 say "process tree" kill: the hold-cap kill, pointing here |
| `CLAUDE.md` | Commit gate (~197), "is killed, whole process tree": the chain's own processes, on Windows those checked by start time, pointing here |

## Tests (`scripts/_lib/gate-runner.test.mjs`)

Write each test first and watch it fail.

- **`chainProcesses`, unit, Windows rules:**
  - Root 10 (created t0) → 11 (t1) → 12 (t2).
  - Plus a foreign 50, whose parent PID is 11 but which was created before
    11, with children 51 and 52 created after 50.
  - The set is {11, 12}, and 50, 51 and 52 are excluded.
  - Equal creation times between a parent and its child: accepted.
  - A child with no creation time is excluded, with its subtree.
  - A root with no creation time: empty set.
  - A root missing from the listing: empty set.
  - A cycle (two entries that are each other's parent): terminates.
- **`chainProcesses`, unit, Linux rules:** no creation times anywhere, and the
  parent PID alone decides.
- **`deepestCommand`:** with the foreign subtree above, deeper than the chain,
  it names 12's command, not 51's or 52's.
- **The listing parser:**
  - A Windows line with a creation time is parsed.
  - A line with an empty creation field gives `created: null`, and the rest
    of the listing still parses.
- **`runGate` on Windows at the cap (fake tools):**
  - The listing has the chain plus one stale-parent foreign subtree.
  - `process.kill` is called with `SIGKILL` for exactly the chain's PIDs,
    deepest first and the shell last, never for a foreign PID.
  - No `taskkill` is spawned.
  - The cap line names the chain's deepest command.
- **No listing (decision 1):** the listing fails. Only the shell is killed,
  and the cap line carries the new text.
- **A listing the shell can't be checked in:** the root is missing, and,
  separately, the root has no creation time. Only the shell is killed, and the
  cap line carries Design 5's text for it.
- **Children with no start time:** one child, then two, lack a creation time.
  The rest of the chain is killed, those are not, and the cap line ends with
  the singular and then the plural count line.
- **A shell with no children:** an empty set, the shell killed, and today's
  cap line, with no shortfall text.
- **Linux, no listing:** `ps` fails. The group kill (`kill(-pid, 'SIGKILL')`)
  still runs, and the cap line is today's `not known (the process list could
not be read).` The existing list-failure test (~442) is Windows-only.
- **Kill errors:**
  - `ESRCH` on one PID: ignored, and the rest are still killed.
  - `EPERM` on one PID: printed once with the PID and the code, and the rest
    are still killed.
- **The real-chain test** (shell → node → a grandchild node) proves on
  Windows that the grandchild dies at the cap through the PID set.
  - Today it can't: libuv puts every non-detached child in a kill-on-close
    job object, so the inner node dies with the outer whatever the set holds
    (spec-review probe, 2026-12-03). A kill loop that stopped at depth 2
    would still pass.
  - So `outer.cjs` (~921) spawns the inner node with
    `detached: process.platform === 'win32'` and `windowsHide: true`. Its
    death then proves the kill reached depth 3; the name check
    (`gate-runner-inner-marker`) already proves the walk did.
  - Not detached on Linux: there a detached child starts its own process
    group, and the group kill would miss it.
  - The inner node's own backstop and the recorded-PID clean-up still end it
    if the test fails.
- **No `taskkill` left:** a test reads every file under `scripts/` and expects
  none to contain the string `taskkill`. The test builds that string from
  pieces (`'task' + 'kill'`), so it needs no exception for itself. A
  line-based `/T` grep would miss today's runner, which puts
  `systemPath('taskkill.exe')` and `'/T'` on separate lines.

## Thresholds and constants

None new. `LIST_TIMEOUT_MS` (10 s), `KILL_WAIT_MS` (10 s) and `HOLD_CAP_MS`
(75 min) stay. A hold's worst case is still the cap plus about 20 s.

## Data dependencies

None: no tables, migrations, env vars or external APIs.

## Open questions

1. **Close the listing-to-kill window? Settled (owner, 2026-12-03): no.**
   Kill by PID with `process.kill` and accept the window, as Design 4 reads.
   The handle-checked PowerShell kill in "What this doesn't cover" stays a
   recorded option, not built.

The owner settled the two decisions above. The builder's choices, each to
be named in the report:

- the shape of `chainProcesses`'s options;
- whether `deepestCommand` takes the walk's result;
- the test clean-up helper's form.

## As built (2026-12-03)

`scripts/_lib/gate-runner.mjs` and its test follow the Design and the Tests
above. The three builder choices:

- **`chainProcesses(rootPid, processes, { checkCreation })`.** The options
  are one required object with a boolean (`checkCreation: true` on Windows,
  `false` elsewhere), so a call site reads as the rule it applies. It returns
  `{ descendants, rootProblem, noStartTime }`: `descendants` in breadth-first
  order (so reversed it is the kill order), `rootProblem` is `'missing'`,
  `'no-start-time'` or `null`, and `noStartTime` is the count of children left
  out for a missing start time. The Linux rule never sets `rootProblem`: the
  group kill does not need the shell in the listing.
- **`deepestCommand(descendants)`.** It takes the walk's `descendants`, not
  `(rootPid, processes)`. The runner walks once and the naming and the kill
  read the same result, so what the cap line names is what is killed, and
  `chainProcesses` is the only walker.
- **The test clean-up helper.** `killRecorded(pid)` replaces `killTreeNow`: if
  the pid is alive, `process.kill(pid, 'SIGKILL')`, and nothing else. It is
  private to the test file and spawns nothing.

Notes for a later reader:

- The listing's PowerShell line sets `$created = $null` and fills it only when
  `CreationDate` is set, then joins pid, parent pid, start time and command
  line with a tab. Read on this box it gave 639 parsed lines of 639, none
  without a start time. Line breaks in a command line are flattened to a space
  there (`-replace '[\r\n]+', ' '`, null staying empty), so a break cannot end
  a process's line or leave a continuation that parses as a process of its
  own. A test starts a real process whose command line holds a break followed
  by text shaped like a listing line, runs the runner's own listing command
  (taken from the call it makes at the cap) for real, and expects one line for
  that process holding both halves, no line for the forged entry, and a line
  for the System process, which has no command line. It runs on Windows only.
- The listing parser is private. It is tested through `runGate` at the cap
  (CRLF lines, an empty start-time field, a command line holding a tab or a
  line break), where its output decides which pids are killed and what the cap
  line names.
- The walk compares each child with the parent it names, never with the
  shell: a process started mid-chain that names a dead parent whose pid a
  newer process took is older than that parent but newer than the shell. The
  unit test and the `chainListing` fixture both hold such a process.
- The Windows kill calls `process.kill` for every pid in the set, the shell
  included and last, as Design 4 reads. The shell-only paths (no listing, no
  checked shell) use `child.kill('SIGKILL')`, as Design 5 reads.
- Under Git Bash the real chain is deeper than "shell, node, node": the
  launcher `bash.exe` (the runner's child), then a `conhost.exe` and the real
  `bash.exe` under it, a fork stub below that, then the outer node (depth 3)
  and the inner node (depth 4). The real-chain test's kill reaches depth 4
  only through the checked set. With the inner node left undetached, libuv's
  job object ends it with the outer node, so a kill that stopped at depth 3
  still passed that test; detached, it fails (checked by breaking the loop on
  purpose).
- A non-detached inner node under `windowsHide: true` also gets a
  `conhost.exe` child, which is then the deepest and newest command and hides
  the inner node's marker from the cap line. The detached inner node has none.
