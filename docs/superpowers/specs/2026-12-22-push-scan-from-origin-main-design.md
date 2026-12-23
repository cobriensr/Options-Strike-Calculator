# Push scan runs from origin/main

**Goal:** every push runs the private-content push scan as `refs/remotes/origin/main` holds it, read straight from git's objects, so the state of the main folder (its branch, edits, lag or divergence) can no longer block a push or change what the scan does.

**Status:** built and shipped, 2026-12-23 (see the two "As built" notes). APPROVED by the owner, 2026-12-22, after one adversarial review, to be built right after the uw-stream push guard's last phase, before Tier 2 Task 5. Owner request, 2026-12-22: "write a spec to fix the diverged main folder case". The owner picked this approach out of three (see Approaches). Owner, same night: the push guards stay hooks-folder files, and their open question 3 is not reopened (see Phase 3).

## Why

The push scan is a config hook in the shared `.git/config` (`hook.private-content-push.command`, `scripts/README.md`, "Push scan setup"). Its command runs the main folder's copy of `.githooks/private-content-push.sh` from disk. That wrapper refuses the push unless the main folder is on `main` and its three scan files (`SCAN_FILES`) equal `refs/remotes/origin/main` (owner decision, 2026-12-21, in `docs/superpowers/specs/2026-12-20-publish-claude-tooling-design.md`, "The main folder's copy must match `origin/main`"). The rule exists because an edit in the main folder would otherwise govern every session's pushes.

The wrapper has one escape: a main folder that is strictly behind gets "fast-forward it", and the after-push hook (`.claude/hooks/main-ff-after-push.sh`, local-only) fast-forwards it after each Claude push. A main folder that has **diverged** gets neither.

On 2026-12-22:

- A session committed its research-integrity spec on `main` in the main folder (557a0940a, a5acb87fc) and did not push. It also left an uncommitted edit and an untracked plan there.
- At about 20:10 CT another session pushed 8bc81ea89, which changed `.githooks/private-content-push.sh`.
- The after-push hook logged `skip: main (a5acb87f) is not an ancestor of origin/main (8bc81ea8)` and could do nothing.
- Every push from every session was then refused with "the push scan in the main folder differs from origin/main … put those files back as origin/main has them". That fix is wrong for this case, because the files were never edited.
- The block lasted until about 22:42 CT. Then, with the owner's go, origin/main's copy of the wrapper was written by hand into the main folder's working tree, unstaged.

The block happens whenever two things coincide: a session holds unpushed commits on `main` in the main folder, and a push-scan change lands. Both are ordinary.

## Goals

- A push runs the scan files as `refs/remotes/origin/main` holds them. Every file comes from one commit, resolved once per push.
- The main folder's branch, uncommitted edits, local commits, lag and divergence neither refuse a push nor change which scan runs.
- An edit to a scan file anywhere but a pushed commit has no effect on any push. That makes the 12-21 rule ("change the push scan only in a worktree") true by construction, not by a check.
- The scan stays fail-closed. A push is refused, with one `pre-push:` line, when the scan can't be read from origin/main or can't run.
- The setup change is one re-run of the README's command line per clone. Until it runs, the old command still runs the main folder's wrapper from disk. So a push works only while that disk copy passes its own old checks (see Transition). Pre-commit warns that the command differs (it does so already). The rollout re-registers in the same shell command as the push that lands this, so in this clone that gap is seconds long.

## Non-goals

- **The after-push fast-forward.** A diverged main folder still won't fast-forward, so code started from it (`npm run dev`, scripts, dry runs) still runs stale. That is `main-ff-after-push.sh`'s problem, not the push scan's. This spec only stops it from blocking pushes.
- **Sessions committing on `main` in the main folder.** It stays allowed (the `commit` skill: "Commits go straight to main").
- **A determined bypass.** As today, the checks catch mistakes, not a session set on getting around them (the wrapper's header). A local `git update-ref refs/remotes/origin/main <other commit>` would point the scan at other code, just as an edit on disk can today.
- **What the scanner checks.** `scripts/_lib/private-content.mjs` doesn't change.
- **The hooks folder's own `pre-push`** (the nightly window guard, and the uw-stream guard being built). Those are branch files that git runs from the pushing checkout. They are not touched.

## Approaches

1. **Run the scan from origin/main (picked by the owner, 2026-12-22).** The registered command and the wrapper read the scan files from git's objects at `refs/remotes/origin/main`, into a temp folder, and run them there. Nothing on the main folder's disk is read. This drops the whole class of main-folder refusals (another branch, detached, edited, behind, diverged).
2. **The after-push hook heals a diverged main folder.** It would write origin/main's scan files into the main folder's working tree when the local commits didn't touch them: tonight's manual fix, automated. Rejected. It edits a checkout another session works in, and that session's next rebase then needs `--autostash`.
3. **A clearer refusal only.** The wrapper would name the diverged case and say who must push. Rejected. Every push stays blocked until a person acts.

## Design

### What runs

- **The registered command** (the README's setup line) resolves `refs/remotes/origin/main` to a commit once, with `git --no-replace-objects rev-parse --verify --quiet refs/remotes/origin/main^{commit} </dev/null`. It writes that commit's `.githooks/private-content-push.sh` into a new temp folder (`mktemp -d`), with `git --no-replace-objects cat-file blob <sha>:.githooks/private-content-push.sh </dev/null`, and runs it with `sh`. It passes the commit as the first two arguments (`--scan-commit <sha>`), then git's arguments: the remote's name and URL. It removes the temp folder after the wrapper exits, keeps the wrapper's exit code, and leaves stdin to the wrapper, because the ref lines are on it.
  - `--no-replace-objects` on both calls: the command chooses the code that runs, so a local replace ref must not be able to swap it (the same reason as the wrapper's reads, below). `</dev/null` keeps git off the ref lines.
  - Its two git calls run with the hook's own environment. That reaches the same object store as the main folder, because linked worktrees share it. The command must not name any `GIT_CONFIG_*` variable, for example by copying `main_git`'s `unset` line: rule 2 of `.claude/hooks/no-verify-guard.sh` denies any Bash command that names one, so the rollout's setup line could not run.
  - The command stays one line between single quotes, with no single quote inside. Step 0b of `.githooks/pre-commit` extracts it with `sed`, and the hook test "gives the command in a line step 0b can read: between single quotes, with none inside" pins that.
  - It still ends in a function call, because git appends the remote's name and URL to the command.
  - An interrupted push (Ctrl-C) can leave the command's temp folder, which holds only the wrapper, in the OS temp folder. That is harmless and accepted: a `trap` would need quoting the single-quote rule makes awkward.
  - When the ref is missing, the wrapper isn't in that commit, `mktemp` fails or the read fails, it prints one line and exits 1: `pre-push: the push scan could not be read from origin/main, push refused; run git fetch origin, then push again`.
- **The wrapper** reads every other scan file (today the scanner and `git-run.mjs`; `SCAN_FILES` stays the list) from the same commit into a temp folder of its own (`mktemp -d`). It runs `node <that folder>/scripts/_lib/private-content.mjs --push <remote>` as a child, not with `exec`, so a `trap` on exit, INT and TERM can remove the folder. It exits with node's code.
  - The commit is the one after `--scan-commit` when given. Otherwise (the old command, see Transition) the wrapper resolves `refs/remotes/origin/main` itself, once.
  - The wrapper never writes beside itself and never reads beside itself. Under the old command it is the main folder's file on disk, and writing scan files next to it would overwrite the main folder's copies.
  - Reads use `git --no-replace-objects … cat-file blob <sha>:<path>`. `--no-replace-objects` follows the scanner's own rule (publish spec, "The scan reads the objects as they are"), so a local replace ref can't swap the code that runs. `cat-file blob` applies no textconv or filter.
  - The reads run through `main_git`, with one change. Today it aims git at `-C "$(dirname "$0")/.."`, which under the new command is the temp folder's parent: no repository at all, or some other one. It now aims at the main folder, which the wrapper finds first, once, from `git rev-parse --path-format=absolute --git-common-dir` (the common dir's parent), run with the hook's own environment. Everything else in `main_git` stays: the hook variables that tie git to one repository are cleared, `core.fsmonitor` is off, and stdin is `/dev/null`. The hook test that compares the `unset` line with `LOCAL_ENV_VARS` in `git-run.mjs` keeps holding.
  - A missing value after `--scan-commit`, or one that names no commit (`rev-parse --verify --quiet <value>^{commit}` through `main_git` fails), refuses with the wrapper's line.
- **What goes:** the "on `main`" check, the "differs from origin/main" check, the "behind" check, and their messages. Nothing reads the main folder's disk any more.
- **The main folder, where a check still needs it.** The `core.hooksPath` check (the pushing worktree's `.githooks`, or the main folder's) uses the same main folder, the common dir's parent, not `$(dirname "$0")/..`. Under the new command, `$0` is in a temp folder. That check is otherwise unchanged.
  - This assumes the common dir is `<main folder>/.git`, which holds for this clone. A clone made with `--separate-git-dir` is out of scope.
- **One commit for every file.** The command resolves the commit once and hands it to the wrapper. So another session's push or fetch, which can move the shared `refs/remotes/origin/main` mid-push, can't pair one version's wrapper with another version's scanner.

### What a push that changes the scan runs

- As today, it runs the old scan, the one `origin/main` holds before the push, and the next push runs the new one.
- No fast-forward is needed in between, because the ref moves when the push succeeds.

### Transition

- After this lands and before this clone re-runs the README's command line, the old command still runs the main folder's wrapper from disk:
  - **Main folder fast-forwarded (it holds the new wrapper):** the new wrapper reads the scanner from origin/main and has no main-folder checks, so pushes work.
  - **Main folder stale or diverged (it holds the old wrapper):** the old checks still run. Once this lands, origin/main's wrapper differs from that disk copy, so every push is refused with the old "differs … put those files back as origin/main has them" line. That line tells sessions to edit the main folder, which is the move Approach 2 was rejected for. The rollout therefore re-registers in the same shell command as the push that lands this (Phase 2), so in this clone the window is seconds long, not a matter of when someone gets to it.
- Pre-commit already warns on every commit while the registered command differs from the README's line on origin/main (`.githooks/pre-commit`, step 0b). That is the reminder to re-register. No new check is needed.

### Failure behaviour

All of these refuse the push with one `pre-push:` line on stderr and exit 1:

- no `refs/remotes/origin/main`;
- a scan file missing from that commit;
- a missing or bad `--scan-commit` value;
- `mktemp` failing;
- a `git` read failing;
- node missing (as today).

The temp folders are removed after a pass, a block by the scanner, and every refusal. The one exception is the command's folder after an interrupted push (see "What runs").

## Phases

### Phase 1: the wrapper and the command (one commit)

- Modify `.githooks/private-content-push.sh` as in "Design". Its header no longer says it runs from the main folder or checks the main folder's copy. It says what it reads and why, and that the scanner's import graph must stay on `SCAN_FILES` (the hook test still enforces that).
- Modify `scripts/README.md`, "Push scan setup":
  - the new command line;
  - the bullets that say the command runs the main folder's copy, and that the wrapper refuses while the main folder isn't on main or differs, rewritten to "Design";
  - the "Change the push scan only in a worktree" sentence becomes "an edit outside a pushed commit changes no push".
- Modify `scripts/_lib/private-content.hook.test.mjs`:
  - Replace the describe "the main folder's copy of the push scan" with one for the new rule. Each case pushes for real through the README's registered line, from a linked worktree and, where noted, from the main folder itself:
    - main folder on another branch, and detached: a clean push passes and a leak is blocked;
    - the main folder's scanner edited on disk to pass everything: a leak is still blocked (the edit doesn't run). The same for the wrapper on disk;
    - a diverged main folder: a local commit on its `main`, then a scan change lands from a worktree. The next push runs the new scan, without a fast-forward (tonight's case);
    - a scan change pushed from a worktree: that push runs the old scan, and the next push runs the new one;
    - `--scan-commit` wins over a moved ref: the wrapper is given a commit whose scanner blocks a pattern that origin/main's scanner allows, and the push is blocked;
    - the old registered command (the 12-21 line, running the wrapper from disk) with the new wrapper on disk: it still scans with origin/main's scanner (Transition);
    - the same, with the main folder's scan files hashed before and after: the new wrapper under the old command leaves every one of them as it was ("never writes beside itself");
    - no `refs/remotes/origin/main`, and an origin/main without the wrapper: refused with the command's one line;
    - a scan file missing from the commit, a failing `cat-file`, and a missing or bad `--scan-commit` value: refused with the wrapper's line;
    - a replace ref on origin/main's commit that swaps in a wrapper which passes everything: a leak is still blocked (the command's `--no-replace-objects`);
    - temp folders: none is left after a pass, a block and a refusal. Point `TMPDIR` at a folder per test, and count what is in it;
    - the `core.hooksPath` cases still pass, from a worktree and from the main folder. The exception is "refuses for the main folder's state first when it is off main as well", whose premise is gone. It becomes: a main folder off main with a bad `core.hooksPath` is refused for `core.hooksPath`.
  - Existing tests that pin removed lines change with them:
    - "runs every git call of the check without fsmonitor, from the main folder, with standard input closed" now pins `main_git`'s new `-C` target and the reads;
    - "is a sh script … then execs the scanner" now pins node run as a child, with the trap;
    - "compares the scan files with origin/main in the working tree" is removed with the compare;
    - "reads core.hooksPath … after the main-folder checks" is re-anchored on the scan-file reads.
  - "refuses the push with one line naming the push scan and the fix when the main folder holds no wrapper to run", and its main-folder twin, become the origin/main-has-no-wrapper cases above.
  - "has the three config lines and the check" and "gives the command in a line step 0b can read" keep passing against the new line.
- Modify `.claude/hooks/tests/no-verify-guard.test.mjs` (local-only; its own history): `SCAN_COMMAND`, the case "setup: register the push scan command", becomes the new setup line, and it must stay `silent`. That proves the line runs past `no-verify-guard.sh` before the rollout depends on it. Commit it to the local-only `.claude` history.
- Modify `CLAUDE.md`, "Commit gate" bullet: replace "Change the push scan only in a worktree: every push runs the main folder's copy, and the scan refuses while that copy differs from `origin/main`." with "Every push runs the push scan as `origin/main` holds it: change it only through a pushed commit."
- Modify `docs/superpowers/specs/2026-12-20-publish-claude-tooling-design.md`: a status note at "The main folder's copy must match `origin/main`", saying this spec replaced it on (landing date). A status-only edit.
- Name both push-window guards, the nightly one and the uw-stream one, wherever the push scan lists the hooks that stop running when `core.hooksPath` is off. Today those places say "the nightly push window" alone, though `.githooks/pre-push` runs both guards. They are the comment above the `core.hooksPath` check in `.githooks/private-content-push.sh` and its `hooks_off` line, the `core.hooksPath` bullet in `scripts/README.md`, "Push scan setup", and the pinned `HOOKS_OFF` string in `scripts/_lib/private-content.hook.test.mjs`. These three are files this phase already changes, so the bullet adds no file. Carried from the push guard's final review, 2026-12-23, which left all three for this phase.
- Measure the scan's cost before and after: the time of a push of one new commit from a linked worktree to a scratch bare remote, through the registered line, five runs each, on this machine. Record the medians in an "As built" note here.

Six files in the public repo, counting this spec's As-built note, plus one local-only test. That is over the soft 5-file guideline: the wrapper, the command and their tests only work together. This phase touches `.githooks/` and `scripts/README.md`, so its gate covers the scripts area, which runs every `scripts/_lib/` test.

**As built, 2026-12-23,** in `b9c403547` (`feat(hooks): Run the push scan as origin/main holds it, from git's objects`) on 72149f35f, its review fix `1d3dd52c8` (the wrapper's traps set before `mktemp`; the README's transition bullet names the old wrapper's refusal), and the local-only test `258f446` in the `.claude` history.

- The wrapper's refusal line, which this spec left open: `pre-push: push refused: the push scan could not be read from origin/main (any message from git is above); run git fetch origin, then push again`. It covers a missing or bad `--scan-commit` value, a scan file missing from the commit, `mktemp` failing and a failed read.
- Timing, a push of one new commit from a linked worktree to a scratch bare remote through the registered line, five sequential runs each on this machine: before (72149f35f's wrapper under the 12-21 command), median 1020 ms (900 to 1067); after, median 1086 ms (1033 to 1412). A run on a draft that still called `dirname` twice more gave 919 and 1284 ms, so the difference is about the size of this machine's run-to-run spread. The new path starts more small processes (three `rev-parse`, three `cat-file`, two `mktemp`, `rm` and `rmdir`), each tens of milliseconds on Git for Windows; open question 2's `cat-file` default stands.
- Tests: the old describe's cases "does not run a core.fsmonitor command of the main folder" and "is not aimed at the pushing worktree by an index file the hook inherits" went with it. The new reads are `rev-parse` and `cat-file`, which consult neither fsmonitor nor the index, so those cases could no longer fail; `core.fsmonitor=false` and the `unset` line stay, pinned.
- The cases that need a failing git (a `cat-file` read, the `core.hooksPath` read) push for real through a registered line that puts a shim git back first on the wrapper's PATH, instead of running the wrapper directly.

### Phase 2: rollout (no code)

1. Push Phase 1 from its worktree, and re-register in the same shell command, so no other session's push falls between them: `git push origin HEAD:main && git config --local hook.private-content-push.command '…'`, with the line exactly as the landed README gives it, run from Git Bash, not PowerShell, whose quoting can change the inner double quotes. The push itself runs the old command and the main folder's disk wrapper, and passes only if that disk copy equals origin/main before the push, as it does tonight. If it doesn't, the push is refused as tonight. Getting past that needs the owner's go for tonight's manual fix once more.
2. Check that `git hook list pre-push` lists `private-content-push`, and that a commit's step 0b prints no warning. In the seconds between the push and the `git config`, any push is refused with the old "differs" line; that is expected.
3. The next real push from any session is the live check. Record its result here.
4. Tonight's hand-written wrapper in the main folder (an unstaged change, equal to 8bc81ea89's blob) is no longer needed. If it is still there, still unstaged and still equal to that blob, ask the owner in an AskUserQuestion dialog before putting the file back to the main folder's `HEAD` with `git restore --worktree -- .githooks/private-content-push.sh`. That command is a permission ask, but auto mode may settle an ask without showing it (`no-verify-guard.sh` header), and the main folder holds another session's uncommitted work. Otherwise leave it: the session that owns the main folder's commits will fold it in when it rebases.
5. Update memory: the publish-claude-tooling and main-folder-ff-hook entries.

**As built, 2026-12-23:** step 1 pushed `72149f35f..1d3dd52c8` and re-registered in the same Git Bash command, at about 06:40 CT. Step 2: `git hook list pre-push` lists `private-content-push`, and the registered command equals the README line on origin/main. Step 3: the push of this note is the first through the new command, so its landing is the live check. Step 4 was moot: the main folder was on `main`, even with origin/main, and its scan files equalled origin/main's, so the hand-written wrapper had already been folded in.

### Phase 3: the push-guard spec's sentence (docs, with that work)

`docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md`, open question 3, says a shared config hook "ties every push to the main folder's copy of the guard". After Phase 1 that is no longer forced: a config hook can run from origin/main, as the push scan will. The push guard's Phase 5 (docs) gains an item to correct that sentence. The push-guard ledger carries it, and that phase's commit adds it to the push-guard spec's Phase 5 list. No separate commit here.

The push guards could also move to a config hook run from origin/main, which would close open question 3's gap (an old checkout runs its old `pre-push`). Owner, 2026-12-22: no. They stay hooks-folder files and the gap stays accepted. Only the sentence is corrected.

## Data dependencies

None: no table, env var, API or deploy. One `git config --local` line per clone (Phase 2, step 2).

## Constants

- The ref: `refs/remotes/origin/main`, as today.
- The flag from the command to the wrapper: `--scan-commit <sha>`. An argument, not an env var (CLAUDE.md R7). Only the new command passes it, always as the first two arguments, so the wrapper reads it by position. The old command passes the remote's name first.
- `SCAN_FILES`: unchanged, `.githooks/private-content-push.sh scripts/_lib/private-content.mjs scripts/_lib/git-run.mjs`.

## Open questions (default picks)

1. **Keep a refusal when the main folder isn't on `main`?** Default: no. The scan no longer reads it. Other tools that want it on `main` (the after-push hook, prune) log or skip on their own.
2. **Read the scan files with `git archive | tar` instead of one `cat-file` per file?** Default: `cat-file`. It needs no `tar`, reads exactly `SCAN_FILES`, and three calls are cheap. Phase 1 measures it.
3. **Sequence with the push-guard work,** which also edits `scripts/_lib/private-content.hook.test.mjs` (its Phase 4b drops both window-override variables in one push). Default: whichever lands second rebases onto the first. One implementer stream at a time, so they never run together.
