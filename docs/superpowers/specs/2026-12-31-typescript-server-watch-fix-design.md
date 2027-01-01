# Stop Claude's TypeScript servers from spinning after a folder is deleted

**Goal:** a Claude session's TypeScript server uses almost no CPU between edits, even after a folder it watches is deleted, and Claude keeps its type hints.

**Status:** approved by the owner on 2026-12-31 as "just the small fix". Phases 1 and 2 are done: it has been on since 2027-01-01, 00:01 CT. Phase 3 is in the follow-up list for 2027-01-02.

## Why

The `typescript-lsp` plugin starts one TypeScript server per Claude session. On the owner's PC (16 logical CPUs) some of them get stuck and hold a CPU core each until their session ends:

- 2026-12-31, 19:52 CT: 7 servers each held 0.8 to 0.9 of a core, about 36% of the machine.
- 21:22 CT: two servers in sessions still in use held 0.99 and 0.98 of a core. They had used 26.9 and 20.9 hours of CPU. Six fresh ones used 0.00 to 0.05.
- The same was seen on 2026-12-21 and 12-22.

## The cause

It is a known bug in Node on Windows, [nodejs/node#65837](https://github.com/nodejs/node/issues/65837). When a watched folder is deleted, `fs.watch` should report one `EPERM` error. Instead it reports the same `rename` event, naming the watched folder itself, about 170,000 times a second until the watcher is closed. libuv, the library underneath, fixed it in 1.53.0. No Node release has that yet: the newest ones ship 1.52.1, and so do the PC's 24.22.1 and VS Code's 24.22.3. That issue is closed as a duplicate of [#61398](https://github.com/nodejs/node/issues/61398), the one to follow.

Folders go away all the time here, above all when a worktree is removed. (`npm ci` is a weaker suspect: it empties `node_modules` but keeps the folder.) TypeScript already has code for the `EPERM` error. It never gets one. Watchers on single files don't have the bug.

| Test (2026-12-31)                                                    | Without the add-on             | With it                                    |
| -------------------------------------------------------------------- | ------------------------------ | ------------------------------------------ |
| A plain watcher, its folder deleted                                  | about 170,000 events/s, 1 core | one `EPERM`, then nothing                  |
| The same, the folder made again at once                              | 179,946 events/s               | one `EPERM`, then nothing                  |
| A real TypeScript server, an opened project deleted                  | 0.65 to 0.73 core              | 0.01 to 0.02 core                          |
| The same, the project made again                                     | 0.69 core                      | 0.00 core                                  |
| A real Claude Code 2.1.358 session: a change in `a.ts` breaks `b.ts` | not run again                  | both errors reported, in `a.ts` and `b.ts` |

In both server tests the server still answered afterwards and reported a new error. The test project was tiny, so Phase 2 measures a whole worktree (results in "As built").

**What is inferred:** that the live stuck servers have this bug. A 10 second profile of one showed 70% of its time in TypeScript's handler for folder events, with 3,217 `fs.watch` watchers open (it doesn't say how many are on folders), while only 9 real file events happened under the repo in 6 seconds. That fits, but the folder that set it off is unknown.

## Approaches

1. **Our own copy of the plugin setup, plus a small add-on that turns the endless event into the `EPERM` it should have been. Picked by the owner.** It cures servers in use as well as forgotten ones.
2. **Stop a server after 10 minutes without use.** The first version of this spec. It needs a wrapper that speaks the protocol and reopens files, and it can't help a server in use. The owner dropped it once the cause was known. What is lost: unused servers stay open, at almost no CPU but about 2 GB of memory each.
3. **Turn the plugin off.** The owner said no: its hints catch easy type errors.
4. **TypeScript's own setting to poll folders and files instead** (`TSC_WATCHDIRECTORY`, `TSC_WATCHFILE`). No code of ours, but it doesn't work: 0.66 and 0.67 core after the delete.
5. **Set `NODE_OPTIONS` for every session in the user settings.** No plugin needed, but the add-on would load into every Node program a session starts, gates included.
6. **Wait for Node.** No release date is known.

## Design

All under `.claude/scripts/`, which the gate checks as `tooling` (`AREA_PATTERNS` in `scripts/_lib/gate-plan.mjs`):

| File                                                                | What it is                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `lsp-watch-fix/.claude-plugin/marketplace.json`                     | A local marketplace, `strike-local`, with one plugin                         |
| `lsp-watch-fix/typescript-lsp-watch-fix/.claude-plugin/plugin.json` | The plugin's name and description                                            |
| `lsp-watch-fix/typescript-lsp-watch-fix/.lsp.json`                  | The official plugin's server entry, unchanged, plus one environment variable |
| `lsp-watch-fix/typescript-lsp-watch-fix/watch-fix.cjs`              | The add-on, about 25 lines                                                   |
| `tests/watch-fix.test.mjs`                                          | Its tests                                                                    |

`.claude/README.md` gets a section: what it is, how to turn it on and undo it, when it can go, and its test file in "Running the tests".

**The server entry** is `typescript-language-server --stdio` with the official extension map, and `env` sets `NODE_OPTIONS` to `--require ${CLAUDE_PLUGIN_ROOT}/watch-fix.cjs`. Claude Code fills in the path. In a real session the add-on loaded in all four Node processes of the server. Nothing on the PC sets `NODE_OPTIONS` today (checked: user, machine, and both settings files), so nothing is overwritten.

**The add-on** replaces `fs.watch` with one that calls the real one with the same arguments and returns the same watcher. It changes one thing. When a watcher reports a `rename` whose name is the full path of the watched folder itself, the add-on closes the watcher and, in place of that event, emits one `error` with code `EPERM`, as Node's docs describe.

- Only a name that is already a full path can match. A relative one is never resolved: a child folder can have the same name as the watched folder.
- Both paths are made plain before they are compared. The watched one is resolved against the current folder when the watch starts. Then both have backslashes, no trailing slash, the `\\?\` prefix that Node puts in front, and without case. TypeScript passes `F:/dev/…` and the event says `\\?\F:\dev\…`, so without this the add-on would do nothing for it.
- It compares names and doesn't ask whether the folder exists. A folder that was deleted and made again exists, and its old watcher still spins.
- Every other event passes through as it came. A normal event carries a path relative to the folder, never the full one.
- **A limit, accepted:** after the error TypeScript waits for the folder to appear, and it doesn't notice one that is already back. So when a folder is deleted and made again at once, files added to it later aren't seen, and an import of one keeps a false "Cannot find module" until the session restarts. It is the same today without the add-on. A folder that comes back a second and a half later is fine.
- A wrong match would do the same to one folder. None is known: only a deleted folder reports its own full path.
- A fixed Node still sends that event, but once, and then an error. By its source the add-on then only replaces the error with its own, so nothing should break if it stays. It can be removed then.

### Turning it on

In the owner's user settings, so it covers every project, as the official plugin does now:

```bash
claude plugin marketplace add F:/dev/strike-calculator/.claude/scripts/lsp-watch-fix --scope user
claude plugin install typescript-lsp-watch-fix@strike-local --scope user
claude plugin disable typescript-lsp@claude-plugins-official --scope user
```

- The official plugin has to be off: with two plugins on one file type, Claude Code uses whichever registered first.
- A local marketplace runs in place, from the main checkout. **The risk, accepted:** while that checkout lacks `watch-fix.cjs`, a new session's server can't start and gives no hints. Whatever that checkout holds is what loads. A push usually brings it up to `origin/main`, where the file has passed the gate's syntax check, but not when it is off `main` or has changes, or when the pushing session started in a worktree.
- An open session keeps its old server until it is restarted. `/reload-plugins` may do it too, but the docs don't say whether it stops the old server, so a restart is the sure way.
- To undo: enable the official plugin and disable this one, with the same commands.

## Phases

1. **Build it:** the five files and the README. The tests run a small watcher in a child process, with and without the add-on. Neither CI nor the gate runs them, so the README says to run them by hand after a change. They cover:
   - a deleted folder, watched with and without `recursive`: one `EPERM`, then no event for half a second;
   - the same with its path given with forward slashes, with a trailing slash, as a relative path, and in another case;
   - a watched folder with a child folder of the same name made inside it, started from the folder above: no error;
   - the same with the folder made again at once;
   - ordinary changes (a file made, changed, renamed and deleted, a subfolder removed): the same events as without the add-on;
   - a removed junction to a folder that still exists: no error;
   - each way to call `fs.watch`: with and without options, with and without a listener;
   - the file named in `.lsp.json` exists;
   - **the bug itself, without the add-on:** more than 1,000 events in half a second, not just one. When this one fails, Node has fixed it, and its message says the add-on can go.
2. **Check it in a real session, turn it on, and check it again.** Use the extension's own binary, `claude.exe` under `~/.vscode/extensions/anthropic.claude-code-<version>-win32-x64/`: first with `--plugin-dir`, and the official plugin turned off for that run with `--settings`. Then, once the main checkout holds the pushed `watch-fix.cjs`, and not before, run the three commands and repeat both checks with neither flag, so it is the installed plugin that is tested. In one session:
   - edit a file in a throwaway git worktree, remove that worktree, wait 90 seconds, and add up the CPU of all the server's Node processes over the next 20: under 0.15 of a core (first set at 30 seconds and 0.05, see "As built"). Without the add-on this fails, so a pass also shows that the add-on is running;
   - then a change in `a.ts` that breaks `b.ts` still reports both errors.

   A failure after the three commands means undo.

3. **Check it after a day of normal use,** from the follow-up list: in sessions started after the turn-on, no server holds more than half a core for a minute between edits. A stuck one holds 0.8 or more, and each removed worktree that a session had a file open in adds about 0.08. It counts only if one of them has been open 8 hours or more and a worktree it worked in was removed. Otherwise the check moves a day. It can't be done sooner, because the servers that got stuck had been open for many hours. If one is stuck, take a CPU profile of it: the cause is then a second one.

## Questions for the owner

None. The Python plugin (`pyright-lsp`) also runs on Node. It wasn't among the busy processes, so it is left alone.

## As built

Differences from the design, and what the real-session checks showed (Claude Code 2.1.358, on 2026-12-31 before the push and on 2027-01-01 with the installed plugin):

- **The names are compared with the prefix on, not off.** Both go through `path.toNamespacedPath`, which is what Node itself does to a path before it watches it. Taking the prefix off would miss a network folder, whose event says `\\?\UNC\…`. A folder watched by a URL is handled too.
- **The fix works on a whole worktree.** 30 seconds after the delete, the server held 0.98 of a core with the official plugin and 0.07 with ours. Both errors, in `a.ts` and `b.ts`, were reported.
- **The limit of 0.05 was too tight, so it is now 0.15 after 90 seconds.** It came from a tiny project. In a whole worktree the server settles at about 0.08 of a core within about a minute, and a session without a delete at about 0.00. A count inside the server showed why: TypeScript looks for each deleted file twice a second, about 1,000 files here. That is its own design, and a Node without the bug would get the same. It adds up by about 0.08 for each removed worktree that a session had a file open in, and a restart ends it.
- **One thing was seen once and not explained:** in one of five sessions the server stayed busy, at 0.3 to 0.9 of a core, for a minute after the delete. Then it settled like the others. The last two sessions had counters inside the server, and neither showed a repeated event.
- **The installed plugin passed the same checks:** 0.07 of a core 90 seconds after the delete, and both errors reported.
