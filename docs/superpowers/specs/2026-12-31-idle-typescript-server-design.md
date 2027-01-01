# Stop a Claude session's TypeScript server when it isn't used

**Goal:** a TypeScript server runs only while its Claude session is editing or looking up TypeScript or JavaScript. It stops 10 minutes after the last use and comes back on the next edit, so Claude keeps its type hints.

## Why

The `typescript-lsp` plugin starts one TypeScript server per Claude session, and the server lives until the session ends. The owner keeps about a dozen sessions open for a day or more.

Measured on the owner's PC (16 logical CPUs), 2026-12-31:

- 19:52 CT, two 12 s samples: 7 of the servers each held 0.8 to 0.9 of a core, about 36% of the whole machine, with total CPU at 100%. About a third belonged to no process alive at the end of a sample, most likely the short-lived test workers of a running gate (not measured directly).
- About 20:30 CT: those 7 made 30,000 to 120,000 file-system calls a second and read nothing. Four others were nearly idle.
- 20:49 CT: 7 servers unused for 13 minutes to almost 19 hours were stopped by hand. They held 15 GB. Five of them were busy ones.
- The same thing was seen on 2026-12-21 and 12-22.

**Owner's decisions, 2026-12-31:** keep the plugin's type hints; replace the plugin with our own version that stops the server after about 10 minutes without use; stop only servers Claude isn't using.

## What was tested first

In the session that wrote this (the VS Code extension's Claude Code, 2.1.358), on `.ts` files under `docs/tmp/`:

- **Claude Code restarts a server that was killed.** It was killed 5 times. Each time, the next edit of a project file started a new one, and after the fifth a type error in the edited file was still reported.
- **But it doesn't reopen the files it had open.** `probe-b.ts` called a function in `probe-a.ts`. With both edited in the session, changing the function's parameter type in A reported the new error in B. After a kill, the same change to A reported nothing for B.
- A file in the session's scratch folder never starts a server. Claude Code refuses to open files there.

The second point decides the design. An error in another file that an edit has just broken is one of the easy type errors the owner wants to keep catching.

## Approaches

1. **Turn the plugin off.** Simplest. The owner said no: the hints catch easy type errors.
2. **A script that stops unused servers from outside,** by reading each session's transcript for its last edit. It is how the 7 were found, but it guesses at use, has to run on a schedule, reaches into other sessions' processes, and loses the hints about other files.
3. **A wrapper that quits when unused,** leaving the restart to Claude Code. The smallest code, but it loses the hints about other files too, and it depends on how Claude Code counts restarts and treats exit codes, which its docs don't say.
4. **A wrapper that stays, stops only the real server, and reopens the files in the next one. Picked.** It sees every use, it only ever stops its own child, and Claude Code never learns that the server was gone. It costs more code: the wrapper has to know which files are open.

## Design

### Files

All under `.claude/scripts/`, which git tracks and the gate already checks as `tooling` (`AREA_PATTERNS` in `scripts/_lib/gate-plan.mjs`).

| File                                                      | What it is                                                                                                                                             |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `idle-lsp/.claude-plugin/marketplace.json`                | A local marketplace, `strike-local`, with one plugin                                                                                                   |
| `idle-lsp/typescript-lsp-idle/.claude-plugin/plugin.json` | The plugin's name and description                                                                                                                      |
| `idle-lsp/typescript-lsp-idle/.lsp.json`                  | One server: `node`, with `${CLAUDE_PLUGIN_ROOT}/idle-server.mjs --idle-minutes 10` as its arguments, and the same extension map as the official plugin |
| `idle-lsp/typescript-lsp-idle/idle-server.mjs`            | The wrapper                                                                                                                                            |
| `tests/idle-server.test.mjs`                              | Its tests                                                                                                                                              |

`.claude/README.md` gets a section: what it is, how to turn it on, how to undo it, how to run its tests.

### The wrapper

It speaks the protocol's framing (`Content-Length` headers) in both directions. Nothing of its own goes to stdout, because Claude Code counts any other output there as a crash.

**While the real server runs**

1. Every message passes through unchanged, both ways.
2. The wrapper remembers what a new server would need: the `initialize` request, the `initialized` notification, the last `workspace/didChangeConfiguration`, and each open file's `uri`, language and version. It follows `didOpen`, `didChange` and `didClose`, and it keeps no file text (rule 5 reads the files).
3. **Use** is a message from Claude Code that has a `method`, other than `$/cancelRequest`. A reply to one of the server's own questions is not use, so a busy server can't keep itself alive.
4. After 10 minutes without use, the wrapper stops the real server and everything under it. The wrapper itself stays. A request that is still unanswered doesn't hold it back: Claude Code gives up on one after 60 seconds by default (`requestTimeout` in its docs), and a server that no longer answers is the kind to stop.

**While it is stopped**

5. A message that counts as use starts a new server. The wrapper sends it the saved `initialize` under an id of its own, keeps that answer to itself, then sends `initialized`, the configuration and a `didOpen` for each open file with its text as it is on disk now. A file that is no longer there is left out. Then the new message goes through, and after it any others that arrived meanwhile, in order.
   - **Why from disk:** the wrapper sees only the edits Claude Code tells it about, so text it had kept would undo a rebase, a formatter or a shell edit. In the second review's test, a file already correct on disk was reopened with its older text, and the server reported an error that wasn't in the file.
   - **Why that is safe for the file being edited:** Claude Code writes the file first, and a change that carries the whole text can be applied to any earlier text. A change that carries only a range can't, so it falls under rule 11.
6. `shutdown` and `exit` don't start a server: the wrapper answers `shutdown` itself and ends on `exit`. Replies to the stopped server's questions are dropped.
7. A message that arrives while the old server is being stopped waits for the stop and then follows rule 5. The stop took about half a second in the review's test.

**When something goes wrong**

8. When Claude Code's side closes, because the session ended or died, the wrapper stops the real server and exits at once.
9. When the real server ends by itself, the wrapper exits with the same code. Claude Code then does what it does today. An end that the wrapper caused (rule 4) never counts as this, whichever of the two it hears about first.
10. When a new server doesn't start, or answers `initialize` with an error, or gives no answer within 30 seconds, the wrapper says why on stderr and exits with 1.
11. When it can't read a message from Claude Code, or a `didChange` carries a range or names a file it doesn't know, it stops remembering, passes everything through as it came, and never stops that server. If the server is stopped at that moment, it first starts one as rule 5 says. The server then runs too long, as today.

Stopping means the whole process tree: a `cmd.exe`, a Node process and two or three TypeScript processes. The wrapper uses `taskkill /T /F`. It supports Windows only, like the rest of `.claude/`, and says so and exits with 1 elsewhere. One of those processes, `typingsInstaller.js`, can be running an `npm install` into a cache that all the servers share. After 10 quiet minutes that is very unlikely. At the end of a session that has just started it is possible, and the cost is a type package fetched again.

The wrapper starts `typescript-language-server --stdio` by name through the shell, as the official plugin does. The tests put a stand-in `typescript-language-server.cmd` first on the `PATH`, so there is no argument that exists only for them. The 10 minutes is an argument in `.lsp.json`, in one place, and the tests pass a short one.

### Turning it on

From the main checkout, for the owner's user settings, so it covers every project, as the official plugin does now:

```bash
claude plugin marketplace add F:/dev/strike-calculator/.claude/scripts/idle-lsp --scope user
claude plugin install typescript-lsp-idle@strike-local --scope user
claude plugin disable typescript-lsp@claude-plugins-official --scope user
```

- The official plugin has to be off: with two plugins on one file type, Claude Code uses whichever registered first.
- A local marketplace runs in place, from the main checkout. A session loads the wrapper once, when its server first starts, and keeps that copy in memory until it ends. So a later change reaches a session the next time it starts a wrapper.
- **The risk in that, accepted:** while the main checkout lacks the file or holds a broken one, a session that starts a wrapper gets no hints. It isn't worse off than with the plugin turned off, and the main checkout follows `origin/main`, where the file has passed the gate's syntax check.
- **A session that is already open keeps the official server** until it is restarted. `/reload-plugins` should do it too; whether that command works in the VS Code panel is checked in Phase 2.
- To undo: enable the official plugin and disable this one, with the same commands.

## Phases

1. **Build the wrapper and its tests** (the five files above, and the README; the sixth file is docs).
   - **First, log what one real session sends** on an edit, with a pass-through version of the wrapper loaded as in Phase 2. The design needs whole-text changes. If Claude Code sends ranges, rule 11 would keep every server running, so stop and bring the design back.
   - **The README** gets the new section, and its "Running the tests" part gets the new test file: the counts there, and the list of scripts that have tests. Neither CI nor the gate runs these tests, so the section says to run them by hand after any change to the wrapper.

   The tests run the wrapper as a child process against a stand-in server, never the real one. They cover each rule above by its number, and among them:
   - a message split across chunks, two in one chunk, and text with characters outside ASCII, whose length in bytes isn't its length in characters;
   - a file changed on disk while the server is stopped is reopened with the text on disk, and one that was deleted isn't reopened;
   - a range change stops the remembering and the idle stop (rule 11), with the server running and with it stopped;
   - an unanswered request doesn't hold back the idle stop;
   - a closed file isn't reopened;
   - the saved `initialize` answer never reaches Claude Code twice;
   - two messages sent during a restart arrive in order;
   - the idle stop ends a grandchild too, and the wrapper is still there after it;
   - `shutdown` while stopped starts nothing.

2. **Check it in a real session before it is on for every project.** Use the extension's own binary, `claude.exe` under `~/.vscode/extensions/anthropic.claude-code-<version>-win32-x64/`, not the older `claude` on the PATH (2.1.346 on 2026-12-31): load the plugin with `--plugin-dir`, turn the official one off for that run with `--settings`, and set a short idle time in a copy of the plugin. Wait up to 60 seconds for a hint after a restart, because a busy machine is slow (see "Is 10 minutes right?"). It passes when, in one session:
   - with no edits, the real server is gone after the idle time, so Claude Code sends nothing by itself;
   - after an idle stop, a change to A reports the new error in B, as in "What was tested first";
   - the same holds after four more idle stops;
   - an `LSP` lookup after an idle stop gets its answer;
   - ending the session leaves no wrapper and no server behind.
3. **Turn it on** with the commands above, and repeat the A and B check once in a new VS Code session. A failure means undo.
4. **Find out why a server in use gets stuck.** The idle stop doesn't fix that: at 21:14 CT two servers in active sessions still held a core each, and had averaged about 0.92 of one since they started 22 and 29 hours earlier. Fresh servers are quiet, so this needs one that is already stuck.
   - **It doesn't wait for Phases 1 to 3.** The two stuck servers are there now, and the evidence goes when their sessions end. They belong to other live sessions, so the owner says yes first.
   - **How:** take a 10 second CPU profile of one of them through Node's inspector, and read which watcher is running. tsserver reads `TSC_WATCHFILE` and `TSC_WATCHDIRECTORY`, and `.lsp.json` can set them, so a fix may be one line.
   - **Done when** the cause is named with a profile, and, if there is a fix, an in-use server stays under a tenth of a core between edits for a working day. That day's check goes in the follow-up list, not in an open session.
   - **If the two servers are gone first,** or the owner says no, a follow-up entry looks for a stuck server after a day of normal use with the new plugin. None by then means the idle stop is enough.

## Open questions, with default picks

- **Is 10 minutes right?** Default: yes, the owner's number. Because the restart is hidden, a stop costs only time. The first hints of a new server took about 6 seconds on this repo in the first review's test, and 9 to 24 seconds in the second's, on real source files with the CPU at 90 to 100%. A running server answers in about half a second. So a much shorter time would be felt.
- **Does a restart repeat hints Claude has already seen?** The new server reports on every reopened file. Default: accept it. Phase 2 shows how much of it Claude Code passes on.
- **The Python plugin (`pyright-lsp`) has the same shape.** Default: leave it. It wasn't among the processes using CPU in the samples. The wrapper could serve it later by taking the command as an argument.
