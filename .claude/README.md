# `.claude/`

This repo's Claude Code setup. Agents are instructions, hooks enforce them, and scripts watch what happens.

Run every command below from the repo root.

## What each folder holds

| Path                | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents/`           | The instructions. Twelve subagent definitions, one Markdown file each (`implementer`, `verifier`, `code-reviewer`, `spec-reviewer`, `security-reviewer` and others). `CLAUDE.md` at the repo root points at `implementer`, `verifier`, `code-reviewer` and `spec-reviewer`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `hooks/`            | The enforcement. Bash and Node scripts that Claude Code runs around tool calls, prompts and the end of a turn. Some deny or ask about a command, some block the end of a turn, some inject context or print a reminder. Each script's header says what it does, and most name the spec that has its design.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `hooks/tests/`      | The hooks' tests. `fixtures/` holds made-up hook payloads and a stub script.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `scripts/`          | What watches. `watch-agent.mjs` follows a background subagent's transcript and reports stalls. `weekly-review/` reads session transcripts and writes a weekly report and proposals (it applies nothing; see its own README). `ct-to-utc.mjs` converts a Central time to UTC. `follow-ups.mjs` keeps the list of checks due on a later day and reminds you of them ("Follow-up list" below). `astra-review.mjs` is a second reader on trial: it sends a spec or a change to OpenAI's Astra and a fresh Claude and merges their findings (its prompts are in `astra-review/`; design in `docs/superpowers/specs/2026-12-29-astra-second-reader-design.md`). `lsp-watch-fix/` is a local plugin that stops Claude's TypeScript servers from holding a CPU core ("TypeScript watch fix" below). `scripts/tests/` and `scripts/weekly-review/tests/` hold their tests. |
| `settings.json`     | Wires the hooks to Claude Code's events. Its one permission rule denies Edit under `.claude/state/`. It has no allow list, `env` block or plugin settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `skills/periscope/` | The one skill that is tracked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## What it needs

- Windows with Git Bash. The hooks are written for Windows with Git Bash, and they are bash and Node scripts. The tests run on Linux in CI, apart from three Windows-only cases (see "Running the tests"). CI runs no other test from this folder, and nothing here has been made portable to macOS.
- bash 4.3 or later. The review-log library uses `local -n` and `${var,,}`.
- Node 24 (`engines` in `package.json` says `24.x`).
- `python3` on the PATH. Several hooks run it: `market-hours.sh` on every prompt, `env-shell-guard.sh` (with `env-shell-guard.py`), `botid-check.sh`, `cron-registration-check.sh`, the helpers in `_hook-lib.sh` and `readonly-agent-guard.mjs`. On Windows `market-hours.sh` also needs Python's `tzdata` package, since it keeps site-packages.
- `ml/.venv` for one weekly-review test, `scripts/weekly-review/tests/backup.test.mjs`. `ml/README.md` says how to make it. A git worktree has no `ml/.venv`, so that file's venv case can't pass there.

## On a fresh clone

Run `mkdir .claude/state` first, from your own terminal: the spec-review guard denies a Claude shell command that names that folder. Git ignores it. The spec-review hooks keep their review log in it, and until it exists they write nothing and say `spec-review gate: no state folder at <dir>` on stderr. `question-prompt.sh` keeps its log there too: without the folder it never blocks either, and says so only on stderr. A git worktree doesn't get one from the checkout either; the spec `docs/superpowers/specs/2026-11-21-spec-review-gate-design.md`, "Known limits", says what that means for a session started in one. The tests below ran in a worktree that has no `.claude/state/`, and none failed for want of it.

## Running the tests

CI runs the files in `hooks/tests/` on Linux: the `Hook Tests` job in `.github/workflows/ci.yml` runs every `*.test.mjs` there, one file at a time with plain `node`. That job is outside the Deploy Gate, so a failure shows on the commit and holds no deploy. Nothing else below runs in CI, and `package.json` runs none of it. Locally, run one command at a time. Several spawn many shells or have timing budgets.

The commit gate (`npm run review`) runs Prettier and a syntax check over the hooks, the scripts and `settings.json`, but none of their tests. Prettier reads the JavaScript. The syntax check runs `bash -n`, `node --check`, a Python compile or a JSON parse, by file type, and skips the `tests/` folders. So after changing one of those files, run the tests that read it, from Git Bash:

- The comment on the `hooks` path filter in `.github/workflows/ci.yml` maps which hook test reads which file outside `hooks/`.
- `scripts/ct-to-utc.mjs`, `scripts/follow-ups.mjs`, `scripts/astra-review.mjs` (with its prompts), `scripts/lsp-watch-fix/` and `scripts/weekly-review/` have their own tests, in `scripts/tests/` and `scripts/weekly-review/tests/`; run those too. The `astra-review` tests use stand-ins for `codex` and `claude`, and take about a minute and a half. `scripts/tests/watch-fix.test.mjs` takes about 10 seconds and skips all but its manifest check off Windows; one of its cases holds a core for half a second on purpose.
- For a shared file (`hooks/_hook-lib.sh`, `hooks/_spec-review-lib.sh` or `settings.json`), run every hook test.
- For `agents/implementer.md`, run `claim-gate.test.mjs`, which checks its deny-text bullet against that file.

Three cases check Windows-only path rules and run only on Windows, so CI never runs them and they run only when someone runs the hook tests by hand on Windows: in `readonly-agent-guard.test.mjs`, a `..` climb from the Git Bash `/tmp` mount (the Git Bash root, not Temp's parent) and an upper-case temp path (Windows compares paths without case; on Linux the same file asserts the hook denies it), and in `spec-review-gate.test.mjs`, a path written with backslashes (only Windows reads a backslash as a separator).

Run them from Git Bash. Most hook tests start `bash`, and from PowerShell that resolves to WSL; several test headers say so (for example `hooks/tests/market-hours.test.mjs`).

42 test files import `node:test`: 30 in `scripts/weekly-review/tests/`, 8 in `hooks/tests/` and 4 in `scripts/tests/`. Six more files in `hooks/tests/` don't import it. They are plain scripts that print an `ok` or `FAIL` line per case, then `all N passed`, and exit 1 if any case failed.

Node 24 rejects a bare folder path (`node --test .claude/scripts/tests` fails with `Cannot find module`). Give it file paths, or a quoted glob so Node expands it on every shell.

```bash
node --test ".claude/scripts/tests/*.test.mjs"
node --test ".claude/scripts/weekly-review/tests/*.test.mjs"
node --test .claude/hooks/tests/agent-watch.test.mjs .claude/hooks/tests/claim-gate.test.mjs .claude/hooks/tests/market-hours.test.mjs .claude/hooks/tests/memory-index-check.test.mjs .claude/hooks/tests/pipe-exit-guard.test.mjs .claude/hooks/tests/question-prompt.test.mjs .claude/hooks/tests/readonly-agent-guard.test.mjs
node --test .claude/hooks/tests/main-ff-after-push.test.mjs
node .claude/hooks/tests/env-guard.test.mjs
node .claude/hooks/tests/env-shell-guard.test.mjs
node .claude/hooks/tests/spec-review-gate.test.mjs
node .claude/hooks/tests/spec-review-reminder.test.mjs
node .claude/hooks/tests/no-verify-guard.test.mjs
node .claude/hooks/tests/research-lock-guard.test.mjs
```

When everything passes, a `node --test` command prints a summary with `fail 0` and exits 0. A plain script prints `all <N> passed` and exits 0; on a failure it prints a `FAIL` line per case, then `<n> of <N> failed`, and exits 1. On a quiet machine the combined hook command takes a couple of minutes and `spec-review-gate.test.mjs` about half a minute. `no-verify-guard.test.mjs` takes a minute and a half to two and a half minutes under Git Bash, the longer when the machine is busy.

In a worktree the weekly-review run has one failure and a set of skips, and both are expected:

- The failing test is "the real venv interpreter, given the default arguments, imports `_cli_paths` and writes U+2026" in `backup.test.mjs`. It needs `ml/.venv` in the checkout you run from. Run that file from one that has it.
- `skill.test.mjs` skips its tests and prints why: the weekly-review skill isn't published.

Run these two alone, on a quiet machine, because both missed a timing budget under load and passed when run alone:

- `hooks/tests/no-verify-guard.test.mjs`: its per-case 5 s budget, the same-size comparison of a run of tab escapes (and of U+2003) against spaces, and the export comparison of a payload that exports the variable against the same payload with the name broken. All three time the hook.
- `hooks/tests/main-ff-after-push.test.mjs`: it has 8 s budgets. That is why the `node:test` hook files above leave it out of the combined command.

## What isn't published, and why

- `skills/`, except `periscope`. The other skills come from third-party sources under mixed licenses.
- `hooks/retired/`. It is dead code.
- Local state and logs: `state/`, `main-ff.log` and `worktree-prune.log`.
- `settings.local.json`, the per-clone settings file. `settings.json` carries no allow list, `env` block or plugin settings; those stay local.
- The `*.local.*` files under `hooks/`: the owner's local notes on the limits of the spec-review gate and of `no-verify-guard.sh`, and a local-only test of the second. The owner decided on 2026-11-21 and 2026-12-23 to keep them private.

`.gitignore` has the exact rules (the block under `# Claude`).

## What opening this repo in Claude Code does

Once you accept Claude Code's folder trust prompt for a clone, `settings.json` runs these hooks in your sessions, as you, on your machine. Read `settings.json` and `hooks/` before you accept.

- Before a shell command (Bash or PowerShell), six guards run:
  - `env-shell-guard.sh` asks first when the command writes a `.env` file.
  - `no-verify-guard.sh` denies `--no-verify` and a one-command override of git's hook configuration, and asks first when a command sets a push-window override variable.
  - `research-lock-guard.sh` denies the research ledger's `lock` and `init-signer` commands and signing with `ssh-keygen`, which are the owner's to run.
  - `pipe-exit-guard.sh` denies a piped git or gate step that is chained on with `&&`.
  - `spec-review-guard.sh` denies a command that names the spec-review log. It also runs before CronCreate, ScheduleWakeup, RemoteTrigger and SendMessage, and denies any of their inputs that holds the owner's review-waiver phrase, so a prompt that Claude wrote can't start with it.
  - `readonly-agent-guard.sh` denies shell writes from a read-only subagent. It also runs before Monitor and Agent calls: a read-only subagent's Monitor call is denied (as is its PowerShell, which the guard can't read), and so is dispatching a read-only agent with a `name`.
- The env guards are set to block when they fail to start, crash or time out. For `env-shell-guard.sh`, a failure to start blocks every shell call: on a machine with no bash, none runs until `settings.json` is fixed.
- Before an Edit or Write, `env-guard.sh` asks first for a `.env` file, and `claim-gate.mjs` stops an `implementer` subagent from editing before it has written a claims list. To judge that list it reads the subagent's own transcript and its `.meta.json` file, which Claude Code keeps under `~/.claude/projects/`.
- After a Write or Edit, reminders and checks print a warning (tests, bot protection, cron registration, migrations, spec review). Only the spec-review one also writes a line to the review log.
- After an Edit or Write of a `memory/MEMORY.md`, or a Bash command that names `MEMORY.md`, `memory-index-check.mjs` reads the index and keeps a copy of its long project lines in the temp folder. When a project line has grown past 150 characters, it tells Claude to shorten it. It blocks nothing and leaves the index as it is.
- On every prompt, hooks inject a live git snapshot, the market status and a one-line reminder. At most once every 3 hours across all sessions, a prompt also gets the follow-up list's reminder, when a check is due, stuck or misnamed. `spec-review-waive.sh` and `agent-watch.sh` also read and append to logs in `.claude/state/`: the first to the review log, where it records the owner's review waiver, the second to its own agent-watch log. Both warn about a gate that let a turn end.
- After an Agent call, when a subagent stops and when a teammate goes idle, `spec-review-record.sh` logs `spec-reviewer` runs in the review log. After an Agent or SendMessage call, `agent-watch-remind.mjs` prints the Monitor command to arm for a background agent. Both it and `agent-watch.sh` put instructions in Claude's context: arm that Monitor, and on a pending approval prompt send a push notification and lead the reply with an approval banner.
- At the end of a turn, `spec-review-stop.sh`, `agent-watch.sh` and `question-prompt.sh` can block it: a spec or plan was written without a review, a background subagent runs with no watcher, or the last message asks you something in text instead of in a prompt. `question-prompt.sh` does nothing in a headless run, and logs each block in `.claude/state/`.
- At session start, three things run. The first two run only for a new session; the third also on resume, clear and fork:
  - `node scripts/prune-merged-worktrees.mjs`, in the background. It removes finished worktrees under `.worktrees/` (not locked, every commit already in local `main`, clean, idle for 24 hours or more; the rules are in `scripts/_lib/prune-worktrees.mjs`). For each one it removes, it also deletes the local branch (`git branch -D`, only if the branch still points at the commit it checked). Removing a worktree deletes that worktree's ignored files with it (for example a `.env.local`, or a `node_modules` folder; a `node_modules` junction is unlinked, never followed). Only the gitignored `.superpowers/` ledger is copied out first, if the worktree has one, into `docs/tmp/worktree-ledgers/`; a worktree with ignored files under `docs/tmp/` is kept instead. At the end of a run it also runs `git worktree prune`, which clears the admin entry of any unlocked worktree whose folder is already gone. It appends its output to `.claude/worktree-prune.log`.
  - The weekly-review reminder, which prints one line when no report under `docs/tmp/weekly-review/` is newer than 7 days, but only in a checkout that has the weekly-review skill (`.claude/skills/weekly-review/SKILL.md`). That skill isn't published, so a fresh clone or a worktree gets nothing from it.
  - The follow-up reminder (`scripts/follow-ups.mjs remind`), which lists the checks that are due, stuck or misnamed and otherwise prints nothing. When it prints, it also writes the empty file `docs/tmp/follow-ups/.reminded` in the main checkout, whose time holds the prompt reminder back for 3 hours.
- After a shell command that ran `git push`, `main-ff-after-push.sh` fast-forwards the folder the session started in to `origin/main`. It does so only when that folder is on `main`, its tracked files are clean and the update is a pure fast-forward. After a fast-forward it starts `scripts/sync-deps.mjs`, which runs `npm ci` when `node_modules` is out of step with `package-lock.json`. It logs to `.claude/main-ff.log`.

## Follow-up list

Checks that are due on a later day, written down so that the session that booked one can be closed. The list is `docs/tmp/follow-ups/` in the main checkout: gitignored, on this machine only and not backed up. A worktree session sees the same list. Nothing runs by itself: a check waits until a session starts or gets a prompt, so anything urgent needs a Sentry alert instead. Design: `docs/superpowers/specs/2026-12-31-follow-up-list-design.md`.

### A check file

One file per check, named `<YYYY-MM-DD>-<slug>.md`. The date is the first Central-time day the check can run. If the name is taken, use another slug. The file holds, in this order:

```markdown
# <title>

Window: <CT times, or "any time">
If missed: <what to do once that day's window has closed>
Blocker: <why it can't run today>

## Steps

## Pass

## If it fails
```

- **`Window:`** is the widest window in which the check still works. Most checks can read stored data after the close, so a market-hours window is only for something that can't be seen later.
- **`If missed:`** is, for example, "run it anyway", "same window, next trading day" or "the data is gone, close it".
- **`## Steps`** has exact commands and paths, because the reader has none of the first session's context. The steps run from the main checkout and name a commit that is on `main`: `scripts/prune-merged-worktrees.mjs` can remove a merged, idle worktree and its branch after a day. If a worktree is needed, lock it with `git worktree lock` and say so.
- **`## Pass`** says what a good result looks like, in numbers.
- **`## If it fails`** says what to do, and quotes any go the owner already gave, with its date and limits.

### Handing a check over

1. Write the file.
2. Cancel the session's own `CronCreate` job for it, or the check runs twice.
3. Point any memory note about it at the file.

### Moving a check

A check's state is its folder: waiting in `follow-ups/`, claimed in `running/`, finished in `done/`. Move it only with the script, never with a hand-typed `mv`: in Git Bash, `mv -n x.md done` with no `done` folder turns the check into a file called `done`, and the next one then silently stays put. Give each command the file's name, not a path.

```bash
node .claude/scripts/follow-ups.mjs claim <file>
node .claude/scripts/follow-ups.mjs finish <file>
node .claude/scripts/follow-ups.mjs release <file> <YYYY-MM-DD>
```

- **`claim`**, before the first step: from waiting to `running/`, then adds `Claimed: <CT date and time>` under the title. A second session's claim fails, so a check runs once.
- **`finish`**, after adding a `## Result` section: from `running/` to `done/`. It refuses a file with no `## Result`.
- **`release`**, when a claimed check turns out to be too early or needs another look: from `running/` back to waiting under the new date, without its `Claimed:` line. Add a note of what already ran first.

A move that is refused, for example because the name is taken, changes nothing, says why and exits 1. If `claim` moves the file but can't write `Claimed:`, it says so, and the file stays in `running/`, listed as `claim time unknown`.

One move runs at a time: the script holds `.moving` in the list folder while it moves a check, so a second command run at that moment is refused. Run it again. A `.moving` that stays means a move stopped partway. Before deleting it, make sure no session is moving a check, then see which folder the check is in. A `claim` that stopped there may have left no `Claimed:` line, and a `release` may have left one behind.

### A stuck check

A check claimed over 24 hours ago and never finished may have died halfway. Read the file, work out which steps ran, and ask the owner before running any step that writes. To take it over, `release` it to today and `claim` it again, so only one session can.

## TypeScript watch fix

`scripts/lsp-watch-fix/` is a local plugin marketplace, `strike-local`, with one plugin, `typescript-lsp-watch-fix`: the official `typescript-lsp` server entry, plus an add-on, `watch-fix.cjs`, that the entry preloads through `NODE_OPTIONS`.

Why: on Windows, when a watched folder is deleted, Node should report one `EPERM` error. It repeats a `rename` event about 170,000 times a second instead, so Claude's TypeScript server holds a CPU core until its session ends ([nodejs/node#61398](https://github.com/nodejs/node/issues/61398)). The add-on closes that watcher at the first such event and sends the error. Design: `docs/superpowers/specs/2026-12-31-typescript-server-watch-fix-design.md`.

### Turning it on

Only once the main checkout holds `watch-fix.cjs`. The commands write to your user settings, so the plugin covers every project, as the official one does. Give the main checkout's own path, never a worktree's:

```bash
claude plugin marketplace add F:/dev/strike-calculator/.claude/scripts/lsp-watch-fix --scope user
claude plugin install typescript-lsp-watch-fix@strike-local --scope user
claude plugin disable typescript-lsp@claude-plugins-official --scope user
```

- The official plugin has to be off: with two plugins on one file type, Claude Code uses whichever registered first.
- A session that is open keeps its old server until it is restarted.
- The plugin runs in place: whatever the main checkout holds is what loads. While it lacks `watch-fix.cjs`, a new session's server can't start and gives no hints.
- `NODE_OPTIONS` splits on spaces. If the checkout's path ever holds one, the server fails at start (`Cannot find module`) and gives no hints. Then put `\"` around the path in `.lsp.json`. That works because Claude Code fills the path in with forward slashes; inside quotes a backslash would be read as an escape.

To undo:

```bash
claude plugin enable typescript-lsp@claude-plugins-official --scope user
claude plugin disable typescript-lsp-watch-fix@strike-local --scope user
```

Then restart the open sessions: each keeps its old server until then.

### What it leaves

- A folder deleted and made again at once gets the error, and TypeScript then doesn't notice the new folder. Files added to it later aren't seen until the session restarts, as without the add-on.
- After a worktree is removed, TypeScript looks for each of its deleted files twice a second, in case one comes back. For this repo that is about 1,000 files and 0.08 of a core (a stuck server held 0.98), for each removed worktree the session had a file open in, until it restarts. That is TypeScript's own design.
- It replaces `fs.watch` only, not `fs.promises.watch`, which TypeScript doesn't use.

### When it can go

Once the Node that runs the server ships libuv 1.53.0 or later (`node -p process.versions.uv`). The "without the add-on" case in `scripts/tests/watch-fix.test.mjs` then fails and says so. Undo the turn-on first. Then, before the folder goes, take the marketplace out of your user settings, or Claude Code reports a missing folder:

```bash
claude plugin marketplace remove strike-local
```

Then remove `scripts/lsp-watch-fix/`, its test, this section, and what this file says about them elsewhere: in the `scripts/` table row and under "Running the tests", the test count included.

## Credit

Four agent names (and the starting idea for them) come from public packs: affaan-m/ECC (MIT) and Anthropic's pr-review-toolkit (Apache-2.0); the text here is this repo's own.
