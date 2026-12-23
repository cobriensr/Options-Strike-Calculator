# Publish the Claude Code tooling in `.claude/`, behind a private-content guard

Date: 2026-12-20. Status: revised after two adversarial reviews (2026-12-21); Phase 1b revised after three more the same day. Owner answered all eight questions on 2026-12-21 (below). Phase 1 shipped 2026-12-21; the owner then added Phase 1b, a pre-push scan, registered once per clone so that every worktree runs it.

## Goal

Track `.claude/agents/`, `.claude/hooks/`, `.claude/scripts/` and `.claude/settings.json` in this public repo, scrubbed of private content. Add a pre-commit guard so later commits can't leak the owner's home-folder path or real Claude Code session ids, and a push scan (Phase 1b) that applies the same rules to everything a push sends.

## Why

Owner decision, 2026-12-20: the repo is part of a job search, and the agent harness (gates, hooks, the verifier, the claim gate) is its strongest evidence for agent and platform roles. None of it is visible today, because `.gitignore` ignores `.claude/*` apart from the periscope skill. The owner chose to publish agents, hooks and settings together. After a side note pointed out that new files in these folders would go public with no full read, the owner also asked for a lasting guard.

## What stays out

- `.claude/skills/`. The skills come from third-party sources under mixed licenses, which the `agents-md` skill records. The periscope skill stays tracked as today.
- `.claude/hooks/retired/`, which is dead code.
- Local state and logs: `state/`, `main-ff.log`, `worktree-prune.log`, `settings.local.json` and its backups, `settings.json.bak-*`, `projects/`, `docs/`, `scheduled_tasks.lock`, `RISK_REPORT.txt`.
- The spec-review gate's list of known workarounds. Owner decision 2026-11-21 (`2026-11-21-spec-review-gate-design.md`, "Known limits") keeps it out of public files, so it moves to a local-only file (Task 2.0).

**As built (2026-12-23):** by owner decision the same day, no-verify-guard.sh's accepted-gap lists and the test cases that pin them also stay out: they live in the main folder's `.claude/hooks/KNOWN-WORKAROUNDS.local.md` and a local-only test, and the ignore pattern under hooks became `.claude/hooks/**/*.local.*`. Lines below that call the header's gap list local-only, or name `hooks/*.local.md`, describe the plan as first written.

## Facts this rests on (read 2026-12-20 and 2026-12-21)

- **`.gitignore`** ignores `.claude/*` and un-ignores only `skills/periscope` (the block under the "# Claude" comment).
- **Lint and tests won't pick the files up.**
  - `eslint.config.ts` lists `.claude` in its global `ignores`.
  - `TEST_INCLUDE` in `vite.config.ts` covers only `src/` and `api/`.
  - `SCRIPTS_TEST_INCLUDE` in `vitest.scripts.config.ts` covers only `scripts/_lib/**`.
  - Of the 41 test files under `.claude/`, 37 use `node:test` and 4 are plain scripts.
  - No npm script or workflow runs them (checked `package.json`, `.github/workflows/` and `scripts/*.mjs`).
- **Prettier will.**
  - Prettier 3.10.2 reads `.gitignore`, and that is the only reason CI's `prettier --check "**/*.{ts,tsx,js,jsx,mjs,cjs}"` (`.github/workflows/ci.yml`) skips `.claude/` today.
  - Of the 82 JS files to publish, 81 fail that check.
  - Step 0 of `.githooks/pre-commit` (`scripts/format-staged.mjs`) formats staged JS and TS on commit.
- **`scripts/_lib/gate-plan.mjs` (`classifyPath`)** sorts `.claude/` files by extension:
  - `.md` files (agents, READMEs) go to `docs`, so they need no seal;
  - `env-shell-guard.py` goes to `python`;
  - `.sh`, `.mjs` and `.json` files, `settings.json` and fixtures included, go to `unknown`. Editing one therefore needs a full `npm run review`, which runs none of the `.claude/` tests (the CI choice under "Settled by the author", and owner question 7).
- **GitHub secret-scanning push protection is on** for this repo (`gh api repos/:owner/:repo`: `secret_scanning_push_protection: enabled`). A full-shape provider token in a commit blocks the push.
- **A session started in a worktree loads that worktree's `.claude/`.** The Known-limits section of `2026-11-21-spec-review-gate-design.md` already records this; today a worktree's `.claude/` holds only `skills/`.
- **Scripts can't stay behind if hooks and settings ship.**
  - `settings.json` runs `.claude/scripts/weekly-review/reminder.mjs` at SessionStart.
  - `hooks/pipe-exit-guard.mjs` imports `.claude/scripts/weekly-review/lib/matchers.mjs`.
  - The agent-watch hooks run `.claude/scripts/watch-agent.mjs`.
- **A fast-forward overwrites ignored files without warning.** The main folder's copies of these files are ignored, not just untracked. Git treats ignored files as disposable, so the post-push fast-forward (`main-ff-after-push.sh`) silently replaces them with the tracked versions (scratch probes, 2026-12-20/21). It refuses only for untracked files that aren't ignored.
- **Git hook behavior.**
  - `git status` and `git diff` don't report changes to ignored files.
  - Merges, cherry-picks and rebases that commit cleanly don't run pre-commit at all. A conflicted merge finished with `git commit` does run it, and its staged diff then holds the other branch's lines.
  - `git commit -a` and `git commit -- <paths>` hand pre-commit a temporary index through `GIT_INDEX_FILE`.
- **The local `.claude` history** (`git --git-dir="$HOME/.claude/config-history/strike-calculator-dotclaude.git" --work-tree=.claude`) starts 2026-10-28. On 2026-12-20 the published paths were clean in it.
- **The full read.** Seven read-only reviewers read every file in full (2026-12-20). They found no live secret, no infrastructure id and no licensed market data, and found eight kinds of content to scrub (Task 2.3). The file-and-line detail lives in the local, gitignored `docs/tmp/publish-claude-audit-2026-12-20/findings.md`. The builder works from that file, and this public doc doesn't repeat it.

## Phase 1: the private-content guard (ships alone, first)

It ships before the files, so the publishing commit already passes through it.

**Files**

Six files. That's one past the soft five-file rule; the spawn test has to be a file of its own.

- Create `scripts/_lib/private-content.mjs`: pure functions plus a CLI entry when run directly.
- Create `scripts/_lib/private-content.test.mjs` (TDD). It tests the pure functions on diff text and file text it's given, and never spawns `git`, so it stays in the main scripts project.
- Create `scripts/_lib/private-content.hook.test.mjs`: the spawn test. It copies `scripts/_lib/private-content.mjs` into its scratch repo, because the hook step runs only where that file exists.
- Modify `vitest.scripts.config.ts`: add the spawn test to `SCRIPTS_SPAWN_TEST_FILES`. `spawn-test-group.test.mjs` requires that.
- Modify `.githooks/pre-commit`: add a step after step 0 and before the `CLAUDECODE` check.
- Modify `CLAUDE.md`: one line under Testing.

**Wiring.** The hook runs the script from the repository being committed, as step 0 does:

```sh
if [ -f scripts/_lib/private-content.mjs ]; then
  if command -v node >/dev/null 2>&1; then
    node scripts/_lib/private-content.mjs || exit 1
  else
    echo 'pre-commit: node not found, private-content check skipped' >&2
  fi
fi
```

The `node not found` branch copies `.githooks/pre-push`, which skips the same way so a GUI client without Node on PATH isn't blocked. Owner question 2 decides whether it stays.

- In this repo the file is always there, because it's tracked.
- The scratch repos in the existing hook tests reach `.githooks/` through an absolute `core.hooksPath` (`review-gate.fixtures.mjs`, `initRepo`). They don't carry the script, so the step skips there. That keeps CI green: on CI the user is `runner` and checkouts live under `/home/runner/`, so Rule A would otherwise fire on scratch commits that hold absolute paths.
- Once the script runs, it fails closed. A `git diff` failure or an exception blocks the commit and prints the reason.
- It prints nothing when it passes. Several existing hook tests assert an empty stderr on a passing commit.

**What it reads**

- The added lines of the staged diff. It runs `git -c core.quotePath=false diff --cached -U0 --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/`.
  - The explicit flags and prefixes keep it independent of the user's git config (`diff.noprefix`, `diff.mnemonicPrefix`, textconv drivers).
  - `core.quotePath=false` makes file names arrive unquoted.
  - It keeps lines that start with `+` and not `+++`, along with each line's file and new line number.
  - It also checks the path of every added or renamed file, so a file named after a real id or holding a home path in its name is caught.
  - It skips the contents of binary files.
- **`--files <paths…>` mode** scans whole files instead of the staged diff: every line, with its line number. Phase 2 uses it on the tree before the first commit. It has its own tests (see Tests).
- It respects `GIT_INDEX_FILE`, so `commit -a` and `commit -- <paths>` are scanned correctly. It must not use `gitEnv()` from `scripts/_lib/git-run.mjs`, which strips that variable.
- It sets a large output buffer (64 MB, as `git-run.mjs` does), because Node's 1 MB default would throw on a big diff and block the commit.
- It skips when a replay is in progress: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge/` or `rebase-apply/` in the git dir. Step 1 skips the same way. Those lines were checked only if their own commit was made where the script existed and the hook ran (see Limits).

**Rule A: home-folder path**

It blocks a line that holds the current user's home-folder path in any of these spellings:

- `X:\Users\<name>` and `X:/Users/<name>`, with single or doubled backslashes (JSON and JS string escapes).
- `/x/Users/<name>` (the Git Bash form).
- Claude Code's project-folder slug: `X--Users-<name>` on Windows, `-Users-<name>` on macOS and `-home-<name>` on Linux.
- The split form: `Users`, then 1 to 6 quote, comma, space or slash characters, then `<name>` as a whole word. This catches `('C:', 'Users', '<name>')`.
- `/Users/<name>` and `/home/<name>` on macOS and Linux.

Matching is case-insensitive. `<name>` comes from `os.userInfo().username` and from the last segment of `os.homedir()`, both read at run time, so the public script holds no name.

**Rule B: real transcript ids**

Candidates are UUIDs (8-4-4-4-12 hex) and every isolated run of exactly 16 hex digits, with an optional `a` in front. That covers a bare agent id (`a` plus 16 hex), `agent-<id>` with or without a suffix, and a named id (a prefix, `-` and 16 hex). A hex digit on either side makes a run part of a longer one, such as a commit id, and rules it out. A candidate is blocked only if it names a transcript on this machine. The script indexes `~/.claude/projects/` once per run, and only when a candidate exists. It records:

- `*/<uuid>.jsonl` files and `*/<uuid>/` directories;
- `*/*/subagents/agent-<id>.jsonl` files, each by the last 16 hex digits of its id.

Made-up ids pass. A machine with no `~/.claude/projects/` has nothing to leak, so the rule passes there.

**Limits.** The doc and the script's header state these, so no one reads a clean pass as more than it is:

- Prompt, task and tool-use ids aren't checked. They name no file on disk.
- An id whose transcript Claude Code has already cleaned up passes.
- Paths split in other ways pass.
- An agent file whose id doesn't end in 16 hex digits isn't indexed, so its id passes.
- A UUID written without dashes (32 hex digits) isn't a candidate.
- The contents of a file git treats as binary aren't read, UTF-16 text and `-diff`/`binary` attributes included.
- A commit made where the script is absent (a branch cut before it landed) or with the hooks skipped is never checked at commit time, and a clean merge, rebase or cherry-pick that brings it in doesn't run pre-commit. Phase 1b's push scan checks it when it's pushed from a clone where the scan is registered, from any worktree; a push with the hooks skipped isn't checked.
- Copied session text with no id or path in it passes. The CLAUDE.md rule covers that, not the guard.
- The replay skip also passes lines written while resolving a conflicted merge or at a rebase edit stop. Phase 1b's push scan checks both when they're pushed from a clone where it's registered: a merge's own resolution through its remerge diff, a rebased commit like any other.
- Commit messages aren't scanned at commit time (pre-commit can't see them). Phase 1b's pre-push scan reads them; a `commit-msg` hook stays out of scope.

**Output.** A blocked commit prints the file, line and rule, with the matched name or id masked, then exits 1. There's no bypass flag. Claude never uses `--no-verify` (`no-verify-guard.sh`).

**Tests (R4 included)**

Unit tests mock `node:os` (`homedir`, `userInfo`) at the module boundary and build a fake `.claude/projects/` tree under the temp folder. Spawn tests set both `USERPROFILE` and `HOME`, because `HOME` alone doesn't change `os.homedir()` on Windows. Cases:

- Rule A: one row per spelling, including the split form. Another user's name passes.
- Rule B: a UUID, an `agent-<id>` (with or without a suffix), a bare agent id and a named agent id on disk are each blocked. The same shapes not on disk pass, and so does a 16-hex run inside a longer hex run.
- A binary file's contents are skipped; an added file whose path holds a real id or the home path is blocked.
- Line numbers are right.
- Diff parsing holds with `diff.noprefix=true` and with `diff.mnemonicPrefix=true` set in the scratch repo's config.
- `--files` mode: whole-file scan, right line numbers, same rules.
- `git diff` failing blocks the commit and prints why.
- A missing projects folder passes.
- Spawn test, scratch repo with the repo's hook:
  - plain commit with a home path: blocked;
  - `commit -a`: blocked;
  - `commit -- <path>`: blocked;
  - a conflicted merge finished with `git commit`: skipped;
  - a clean commit: passes with empty stderr;
  - `node` missing from PATH: skips with the warning (if owner question 2 keeps that branch).

**The rule line in CLAUDE.md, Testing:** "Test data is made up: never copy a real session's payload, id or home path into a fixture. `.githooks/pre-commit` blocks the home path and real transcript ids."

**Review tier:** full. Gate: `npm run review`.

**As built (2026-12-21):** shipped as `3327be575..16323620d`.

## Phase 1b: scan what a push sends (owner decisions 2026-12-21)

Phase 1's final review found the gap its Limits list names: pre-commit can't see a commit made where the script was absent (a branch cut before it landed) or with the hooks skipped, and a clean merge, rebase or cherry-pick that brings such a commit in never runs pre-commit. Pushing is what publishes, so the owner chose to scan there too.

Only Phase 3's push depends on it: Phase 2's Tasks 2–4 sit on a branch that nothing pushes before 3.3. It still ships after Phase 2's Task 1 (the agent definitions; see Phase 2) and before Tasks 2–4, because once it's registered it scans every session's pushes, and that's the gap the owner wanted closed.

**Where it runs (owner decision).** `core.hooksPath` is the relative `.githooks`, so each checkout runs the hook files of its own branch, and a branch cut before 1b would keep its older `pre-push`. Rebasing other sessions' worktrees to fix that would rewrite branches they're working in. So the scan isn't added to `.githooks/pre-push`. It's registered once per clone in the shared local git config as a config hook (`hook.<name>.command` and `hook.<name>.event`, new in git 2.54; this machine runs 2.55.0), and the command points at the main folder's copy:

```sh
git config --local hook.private-content-push.event pre-push
git config --local hook.private-content-push.command 'f() { p="$(git rev-parse --path-format=absolute --git-common-dir)/../.githooks/private-content-push.sh"; if [ -f "$p" ]; then sh "$p" "$@"; else echo "pre-push: the push scan (.githooks/private-content-push.sh) is missing from the main folder, push refused; put the main folder back on main" >&2; exit 1; fi; }; f'
git hook list pre-push   # must list private-content-push
```

- Every linked worktree reads the same `.git/config`, so every push from the main folder or any worktree runs the scan, whatever the pushed branch holds.
- Git runs config hooks first, then the hooks folder's own `pre-push` (the nightly window check, unchanged). Each gets git's arguments and the full ref list on stdin. A non-zero exit from either refuses the push.
- From any worktree, `--git-common-dir` is the main folder's `.git`, so the command always runs the main folder's wrapper and scanner. They're as current as the main folder, which `main-ff-after-push.sh` fast-forwards after each push. If the wrapper is missing, as when the main folder has a branch from before 1b checked out, the command prints one line naming the push scan and the fix (put the main folder back on main) and exits 1, so the push is refused. A bare `sh <missing file>` would refuse too, but with only sh's "No such file or directory", which names nothing. (Without the test, the owner or a session would have a push that fails and no clue why.)
- Git appends `"$@"` (the remote's name and URL) to the end of a config hook's command. A command that ends in `fi` would then be a syntax error, so the command defines a function and ends by calling it: `f` becomes `f "$@"`, and the function passes them on to the wrapper.
- `--local` only. A global entry would run in every repository on the machine, the tests' scratch repositories included.
- A git older than 2.54 ignores the entry without a word. That's why the setup ends with `git hook list`.
- Checked on this machine, in scratch repositories, on 2026-12-21. These hand checks ran with the earlier one-line form of the command (`sh "$(git rev-parse --path-format=absolute --git-common-dir)/../.githooks/private-content-push.sh"`). The spawn tests cover the current function form: `setupConfig` registers the very line `scripts/README.md` gives, and the cases push for real, from the main folder and from a linked worktree.
  - In a real `git push` with both a config hook and a hooks-folder `pre-push` installed, both got the arguments and every ref line. When the config hook exited 1, the hooks-folder hook still ran, and the push was refused.
  - From a linked worktree whose branch had no hooks folder, the one-line command found the main folder's script, got `origin <url>` as its arguments and every ref line on stdin, and its exit 1 refused the push.
  - `git hook run --to-stdin=<file> pre-push -- <remote> <url>` runs the same hooks from a file of ref lines.

**`node` missing (owner decision).** The push is refused. The wrapper prints one line saying node wasn't found, so the scan can't run, and exits 1. Pre-commit keeps its skip-with-warning (owner question 2): a push is the last check before content goes public.

**Lost setup (owner decision).** Nothing else would notice a lost registration: a fresh clone, a removed config section or a git older than 2.54 all turn the scan off without a word. So pre-commit's step 0b also checks that `git hook list pre-push` lists `private-content-push`.

- When it doesn't, step 0b prints one line pointing at the setup steps in `scripts/README.md`, and the commit goes ahead.
- On a git with no `git hook list`, the command fails, and that counts as missing too.

*Status, 2026-12-23: replaced by `2026-12-22-push-scan-from-origin-main-design.md` (Phase 1) on landing. Every push now runs the push scan as `refs/remotes/origin/main` holds it, read from git's objects, so the main folder's copy is no longer read and the checks below (on `main`, differs, behind) are gone.*

**The main folder's copy must match `origin/main` (owner decision, 2026-12-21, after 1b landed).** Every push runs the main folder's wrapper and scanner as they sit on disk. An edit there, by hand, by a session or left behind by a branch switch, would govern every session's pushes. A broken edit fails loudly. An edit that quietly lets everything through would go unnoticed. The rule: change the push scan only in a worktree, and land it on main from there. The wrapper enforces it before it starts node:

- It finds the main folder from its own path (`$(dirname "$0")/..`), and refuses unless:
  - the main folder's `HEAD` is `refs/heads/main`;
  - each scan file in the main folder's working tree equals the file in `refs/remotes/origin/main`. One working-tree-to-commit compare (`git diff --quiet <origin/main> -- <files>`) catches an uncommitted edit, a staged one, a local commit on `main` not yet pushed, and a deleted file.
- The scan files are the wrapper itself, `scripts/_lib/private-content.mjs`, and every local module it imports, directly or through another. The list lives in one place, the wrapper. A test reads the import graph from `private-content.mjs` and fails when a local import is missing from the list, so a new import can't escape the check.
- Inside a hook, git's environment (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE` and the like) can point at the pushing worktree. The check clears it, so its git calls read the main folder.
- A refusal prints one line on stderr. It names the push scan and what differs (the branch, or the files), and gives the fix: land scanner changes from a worktree, and put the main folder back on main. Then the wrapper exits 1.
  - A main folder that is behind gets its own line and fix. When the scan files equal the main folder's `HEAD` and `HEAD` is an ancestor of `origin/main` (a change landed and the main folder isn't fast-forwarded yet), the fix is `git merge --ff-only origin/main`, not "put the files back": checking them out of `origin/main` leaves staged changes, and `main-ff-after-push.sh` skips every fast-forward while the main folder has a tracked change. Any other result of those two probes, a git failure included, keeps the "differs" line.
- The check runs in the wrapper, in shell, not in the scanner, so an edit to the scanner can't also remove its own check. It catches mistakes, not a session set on getting around it. Editing the check out of the wrapper on disk is the same choice as skipping the hooks.
- A push that changes the scan runs the old copy, which still equals `origin/main` at pre-push time, and passes. `main-ff-after-push.sh` then fast-forwards the main folder. Between git updating `origin/main` and that fast-forward, another session's push is refused once, and passes on retry. If the fast-forward fails, every push is refused until the main folder is back on main. That's loud, by design.
- Files:
  - `.githooks/private-content-push.sh`: the check;
  - `scripts/_lib/private-content.hook.test.mjs`: spawn cases;
  - `scripts/README.md`: a "Push scan setup" bullet;
  - `CLAUDE.md`: one line on the commit-gate setup bullet.
  The spawn fixture's scratch main folder must commit the scan files and push them to its bare remote, so the existing cases keep passing.
- Spawn cases (R4), each asserting the refusal line by name and that the remote didn't move:
  - main folder on another branch;
  - an uncommitted edit to `private-content.mjs` in the main folder;
  - the same edit, staged;
  - an edit to an imported module;
  - a local commit on the main folder's `main` that changes a scan file;
  - a dirty main-folder scanner refusing a push from a linked worktree;
  - a scan change landing from a worktree passes, the next push is refused as behind, and it passes once the main folder is fast-forwarded;
  - behind plus an edit, and behind plus a local commit, keep the "differs" line;
  - a scan file with only a new modification time passes.
  The existing clean cases still pass. Removing either half of the check fails a case.
- **As built (2026-12-22):** the scan list is the wrapper's `SCAN_FILES` line (the wrapper, the scanner and every local module it imports), and the hook test fails when the scanner's import graph, or git-run.mjs's `LOCAL_ENV_VARS` against the wrapper's `unset` line, drifts from it. The check's git calls also run with `core.fsmonitor` off and read `/dev/null` for standard input: a `core.fsmonitor` command in the main folder's config could hang the push, vouch for an edited file, or read the ref lines meant for the scanner (a case shows it does). The spawn cases push from a linked worktree of the scratch main folder, which stays on main, as in real use.

**Setup drift (owner decisions, 2026-12-22).** The review of the `no-verify-guard.sh` change found three ways the push scan or the commit gate stops running while nothing says so. Each was probed on git 2.55 in a scratch repo. The owner chose the fix for each:

1. **A rewritten command: warn on each commit.** `git hook list pre-push` lists a hook by name. So a saved `git config` that swaps `hook.private-content-push.command` for a do-nothing command (`true`) passes step 0b's check, and every push goes out unscanned.
   - Step 0b compares the command git will run (`git config --get hook.private-content-push.command`, so a worktree-scope value counts) with the setup line in `scripts/README.md`.
   - It reads the README as `refs/remotes/origin/main` holds it (`git show`), not the working copy. Otherwise a branch cut before a change to that line would warn, and the registered command is the one copied from `main` anyway.
   - When they differ, one line says the registered command differs from the setup line and points at "Push scan setup".
   - When the line can't be read (no `origin/main`, or the file or the line is missing from it), one line says the command couldn't be checked.
   - The commit goes ahead either way.
2. **Another config scope: add an `enabled` line.** A global or system config file that sets `hook.private-content-push.enabled = false` turns the hook off. It can do so for good (`~/.gitconfig`) or for one command (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, or a `HOME`, `USERPROFILE` or `XDG_CONFIG_HOME` redirect). Git reads the clone's own config after those, so a local `enabled = true` beats both (probed).
   - "Push scan setup" gains `git config --local hook.private-content-push.enabled true`. It was run in the owner's clone on 2026-12-22.
   - Step 0b warns while `git config --local --get hook.private-content-push.enabled` isn't `true`.
   - The one-command `-c` form beats the local scope too. `no-verify-guard.sh` denies that form.
3. **A hooks folder that isn't `.githooks`: refuse the push.** With `core.hooksPath` unset or pointing elsewhere, git runs nothing in `.githooks/`: no commit gate, no step 0b, no nightly push window. Nothing says so, because the hook that would say it is the one not running. The push scan is a config hook and still runs.
   - In the wrapper, after the main-folder checks and before node starts, the push is refused unless `core.hooksPath` resolves to the `.githooks` folder of the pushing worktree or of the main folder.
   - The value is read in the pushing repository, with the hook's environment, so a one-command override shows up too.
   - A relative value is resolved against the pushing worktree's top level, where git runs hooks. A trailing slash and an absolute path to either folder are accepted.
   - Unset, empty, or any other folder is refused with one line naming `core.hooksPath` and the fix (`git config core.hooksPath .githooks` in the main folder). The line also says that commits made while it was off skipped the hooks, so check them before pushing again.
   - A git failure other than "unset" refuses, as the wrapper's other checks do.

- Cases (R4). Each warning case also asserts that the commit went ahead. Each refusal case asserts the line by name and that the remote didn't move.
  - Step 0b:
    - correctly registered (the README's command, local `enabled = true`) prints nothing;
    - a command rewritten to `true` prints the mismatch line;
    - a missing `enabled` line prints its line;
    - an unreadable README line prints the could-not-check line;
    - an unregistered hook prints only the existing not-registered line.
  - Wrapper:
    - `core.hooksPath` unset refuses;
    - another folder refuses;
    - `.githooks` and `.githooks/` pass;
    - an absolute path to the pushing worktree's `.githooks` passes;
    - from a linked worktree, an absolute path to the main folder's `.githooks` passes;
    - a one-command override in the hook's environment refuses.
  - The README test checks all three config lines.
- Files:
  - `.githooks/pre-commit`: step 0b's two new checks and its comment;
  - `.githooks/private-content-push.sh`: the hooks-folder check;
  - `scripts/_lib/private-content.hook.test.mjs`: the cases;
  - `scripts/README.md`: the setup line and bullets;
  - `CLAUDE.md`: "two more `git config` lines" becomes three.
  
  After it lands, the gap list in `no-verify-guard.sh`'s header (local-only) drops the two gaps this closes.
- **As built (2026-12-22):**
  - Step 0b runs both new checks inside the branch where the hook is listed. The could-not-check line covers a missing `origin/main`, README or setup line. A worktree-scope command counts as the command.
  - The wrapper reads `git config --type=path --get core.hooksPath` with the hook's environment and standard input from `/dev/null`. So `~/` expands as git expands it, and a one-command override is seen.
  - On Git for Windows' shell (`uname -s` matching `MINGW*` or `MSYS*`), a value that starts with `/` is refused. Git Bash treats `/f/…` as the folder, but `git.exe` reads it as a folder at the drive root and runs no hooks (probed: the push went through and `pre-push` never ran). A `//` UNC value is refused for the same reason. The three paths compare without regard to ASCII letter case.
  - A linked worktree whose checkout has no `.githooks` folder is refused, because git runs no hooks there. A valueless `hooksPath` line refuses as a git failure. The hooks-folder check's git failure has its own line.
  - The nightly-window spawn test reaches the real `pre-push` through a forwarder in the scratch `.githooks`, in place of a one-command override, which the new check would refuse.
  - The `no-verify-guard.sh` header was updated with this change (local-only).

**Files.** Nine. That's past the soft five-file rule, for three reasons: the wrapper is new, the clock preload becomes one shared fixture rather than a copy, and two docs carry the setup step.

- New `.githooks/private-content-push.sh`, the wrapper. It refuses when `node` is missing, then `exec`s `node "$(dirname "$0")/../scripts/_lib/private-content.mjs" --push "$1"`. It has the same line endings and mode (100755) as the other hooks. Its name matches no git hook, so the hooks folder never runs it on its own.
- Modify `scripts/_lib/private-content.mjs`: add the `--push <remote>` mode, and update its header's Limits.
- Modify `scripts/_lib/private-content.test.mjs` (unit) and `scripts/_lib/private-content.hook.test.mjs` (spawn).
- New `scripts/_lib/clock-preload.fixtures.mjs`: the `CLOCK_PRELOAD` / `NODE_OPTIONS` shim. Today it's a pair of local constants inside `describe('git push through the real hook')` in `scripts/_lib/nightly-push-window.test.mjs`. It moves here, following the repo's `*.fixtures.mjs` pattern (`scratch-git.fixtures.mjs`), so both test files import one copy.
- Modify `scripts/_lib/nightly-push-window.test.mjs`: import the shim from the fixture. Nothing else in it changes, and its `git push through the real hook` block must stay green as it is.
- Modify `.githooks/pre-commit`: step 0b gains the lost-setup warning, and its comment, which says such a commit is never checked, now points to the push scan.
- Modify `scripts/README.md`: the `private-content.mjs` entry, and the three setup lines above as a once-per-clone step.
- Modify `CLAUDE.md`. The Testing line names the push scan too. The Commit gate's setup bullet ("Hooks need `git config core.hooksPath .githooks` once per clone") adds the push scan's setup and points at `scripts/README.md`.

`.githooks/pre-push` doesn't change.

**What `--push` scans.** Stdin has one line per ref: `<local ref> <local sha> <remote ref> <remote sha>`. Git passes the local ref as it was typed, so it can hold spaces (`main@{2 hours ago}`). The parser takes the last three fields and treats the rest as the local ref. For each line:

- The local sha is all zeros (a delete): skip.
- `$1` must name a configured remote that has at least one remote-tracking ref (`refs/remotes/<remote>/…`). Otherwise the scan can't tell what's already public, so it blocks with that reason and a remedy. For a URL, the remedy is to push through a configured remote name instead. For a remote never fetched, it's `git fetch <remote>` first. A remote with no branches is blocked the same way. Only `origin` is configured today.
- The commits it would send: `git rev-list <local sha> ^<remote sha> --not --remotes=<remote>`. `^<remote sha>` is there only when the remote sha is non-zero and that commit exists here. It goes before `--not`, because `--not` flips every `^` after it. Leaving out everything the remote already has keeps a rebased, force-pushed branch from re-scanning main's public history.
- A merge with three or more parents in that set blocks. Git's remerge diff skips octopus merges, so their own edits can't be scanned. The repo has none today.
- For every commit in the set, merges included:
  - **Added lines**, with Phase 1's rules and binary skip. A merge shows only what the merge itself did (`--diff-merges=remerge`): lines resolved by hand in a conflict, and edits made during the merge. The other side's commits are scanned on their own when they're in the set. A first-parent diff of a merge from main would instead show every line main gained since the branch point. Those lines are already public, so a leak main published before the guard would block every later merge.
  - **Added, copied and renamed file names**, from a second call, `git log --name-only -z --diff-filter=ACR -M`, over the same set with the same merge mode. A `-p` stream has no `+++` line for an empty file, a binary file or a pure rename.
  - **The message**, every line, with the same rules.
- A commit that adds a leak and a later commit that removes it are both in the set, so the leak blocks: history is public too.
- The diff call is `git -c core.quotePath=false -c log.showRoot=true log --no-show-signature -p -U0 -M --irreversible-delete --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --diff-merges=remerge`, with a format that wraps each commit id and message in NUL bytes.
  - `-M` pins rename detection whatever `diff.renames` says, so a renamed file doesn't show its whole text as added.
  - `--irreversible-delete` drops the text of deleted files, which can't add anything.
  - A message can't hold NUL, so a message line that looks like `diff --git` can't end the message early. A file whose first NUL comes late can still put one in the diff body, so the parser also checks that each id field is a full 40-hex sha, and blocks when one isn't. It accepts remerge's extra header lines.
- Output is read whole, into the 64 MB buffer. That's enough for four reasons: binary files arrive as one line, deleted files' text is dropped, the remote exclusion keeps the set to the pushed commits, and remerge keeps merges small. A typical push is under 1 MB, and the largest tracked text file is 8.4 MB. A push over the buffer blocks with that reason (fail closed).

**Output.** A block prints "push blocked", then each finding as `<short sha> <file>:<line>  rule` or `<short sha> (message):<line>  rule`, with names and ids masked, then the remedy. The commit has to change before it's pushed:

- If only the last commit is affected, amend it.
- Otherwise, reset to the base and commit again: `git reset --soft <sha>`.
  - For an existing remote ref whose old commit is here, the sha is `git merge-base <local sha> <remote sha>`.
  - For a new ref, or a force push over a remote commit that was never fetched, it's `git merge-base <local sha> refs/remotes/<remote>/main`.
- The remedy prints the sha itself, never a ref name. Every worktree shares `origin/main`, and another session's push can move it. A reset to the name could then undo that session's work on the next push, where a reset to the sha leaves a push that git refuses as a non-fast-forward.
- Claude can't run an interactive rebase.

It prints nothing on a pass. Any failure (a git error, an unreadable projects folder, a malformed stdin line) blocks the push and prints why.

**What it doesn't change.** Pre-commit stays, because it stops a leak before it's committed, when it's cheaper to fix. A push made with the hooks skipped is the owner's own choice and isn't checked.

**Limits it adds.**

- A clone without the setup lines, or with a git older than 2.54, isn't scanned on push.
- Annotated tag messages aren't scanned. The commits a tag points at are.
- A push to a URL, to a remote never fetched or to a remote with no branches is blocked, not scanned.
- A push whose set holds an octopus merge is blocked, not scanned.
- A push of a ref that points at no commit (a tree or a blob, or a tag on one) is blocked, not scanned. `git rev-list` prints nothing and exits 0 for such an object, so without the check the push would pass with its content unread. The check is `rev-parse --verify --quiet <local sha>^{commit}`, which peels an annotated tag on a commit, so a normal tag is still scanned.
- A file with a NUL byte past its first 8000 bytes, which git still takes for text, puts the NUL in the diff and breaks the log's framing. The push is blocked with the advice to mark the file `binary` (or `-diff`) in `.gitattributes`, and a file marked that way is then not read.
- Merges are read through git's remerge diff. Git's docs say its output, and how it interacts with other options, may change. The scan checks the framing of what git prints, not each line: the NUL-separated records group in threes with a full sha for each id, the commits listed are the commits `git rev-list` named, and the name list has its shape. It skips a diff line it doesn't know without a word. So a change to what a merge prints could narrow coverage unseen, and the merge spawn cases (a clean merge that brings in a public leak, a conflicted merge's resolution, a merge-added file) are the canary: they run with the scripts tests on a git that has config hooks, and fail first.
- The scan reads the objects as they are: every git call that reads an object takes `--no-replace-objects` as a global option, because `pack-objects` sends objects without applying `refs/replace/*`. That is the `rev-list` call, the two `log` calls, and the two `rev-parse --verify --quiet <sha>^{commit}` checks (`hasCommit` in `git-run.mjs`: the pushed commit is a commit, the remote's commit is here). Without it on the check, `git replace -f <blob> <commit>` would make a blob read as a commit, the `rev-list` would list nothing, and the push would go out unread. The nightly window guard's `hasCommit` call gets it too.

**Tests (R4 included).** Unit tests:

- ref-line parsing: a delete, a new ref, an update, a local ref with spaces; a line with too few fields blocks;
- the range arguments: `^<remote sha>` before `--not`, and only when that commit is here;
- the log parser: NUL boundaries, a message line that looks like a diff header, a merge's remerge header, a root commit; an id field that isn't a full sha blocks;
- the name list;
- an octopus merge in the set blocks;
- the remedy's base sha for an update, a force push whose old remote commit is here, a force push whose old remote commit isn't, and a new ref;
- a git failure blocks with its reason;
- output over the buffer blocks.

Spawn tests use a scratch repo and a bare remote that holds a first commit and has been fetched.

- They register the scan with the setup lines, against copies of the wrapper, the scanner and `git-run.mjs` (which the scanner imports) in the scratch repo's main folder.
- Wherever the repo's real `pre-push` is installed, they set `NIGHTLY_PUSH_WINDOW_OK=1`, so the real clock can't make the nightly check refuse a push the case expects to pass. The case that tests the nightly check itself is the exception.
- When git is older than 2.54, `git hook list` doesn't show the entry. The config-hook cases then skip and print why. That may be the case on CI's Ubuntu image; the local gate runs them.
- No case reaches an outside host. A "URL" push uses the bare remote's file path.

Cases:

- a pushed commit with a home path in a file: blocked;
- a leak added in one commit and removed in the next, pushed together: blocked;
- a leak only in a commit message: blocked;
- an empty file, a binary file and a pure rename whose names hold a real id: each blocked;
- a conflicted merge whose resolution adds a leak: blocked;
- a merge that adds a new file, made during the merge, whose name holds a real id: blocked;
- a clean merge that brings in a leak already on the remote: passes;
- a new branch: only its commits not on the remote are scanned;
- a branch rebased onto a newer main and force-pushed: main's commits aren't scanned;
- several refs in one push, one of them with a leak: blocked;
- an annotated tag on a commit with a leak that isn't on the remote yet: blocked;
- a push to the bare remote's path given as a URL, and a push to a configured remote never fetched: each blocked, with its remedy;
- a delete push: passes;
- a clean push: passes with empty stderr;
- the owner's case: a push from a linked worktree whose branch has no `private-content.mjs`, no wrapper and no hooks folder is still scanned, and a leak blocks it;
- the second hook still gets the ref lines. The repo's real `.githooks/pre-push` is installed, with no bypass, and the clock is set inside the nightly window by the shared preload fixture. A clean commit that touches a nightly watch path is pushed. The scan stays silent, and the nightly check refuses, naming the path. If git fed stdin only to the first hook, the nightly check would read nothing and pass;
- a lightweight tag on a blob that holds a leak: blocked, since the object is no commit;
- a replace ref that shows a clean twin of a leaking commit: the leak is still found;
- a file with a NUL past its first 8000 bytes: blocked with the `.gitattributes` advice, and passes once the file is marked `binary`;
- the main folder holds no wrapper, from the main folder and from a linked worktree: the push is refused with the command's one line, not sh's "No such file or directory";
- `node` missing from PATH: the push is refused with the wrapper's line;
- the lost-setup warning, through the real pre-commit: with the entry missing, a clean commit prints the one warning line and succeeds. With it registered, a clean commit's stderr stays empty. Phase 1's existing pre-commit cases register the entry, so their empty-stderr checks hold. On a git without config hooks, they expect the warning line instead.

**Rollout.**

1. Land 1b on main. Its own push isn't scanned, since the entry isn't registered yet; its content passed pre-commit's scan.
2. Check the main folder fast-forwarded and holds the wrapper and the `--push` mode.
3. Before registering, run the scan read-only, from inside each worktree: `node <main folder>/scripts/_lib/private-content.mjs --push origin`, with one constructed ref line on stdin per worktree's unpushed branch (`<ref> <tip sha> refs/heads/<branch> <remote sha, or 40 zeros>`). It writes nothing and pushes nothing. Tell the owner which sessions' next push would be blocked, and for what.
4. Register the entry in this clone with the setup lines. From then on every session's next push runs it, which is the owner's choice.
5. Verify from a worktree cut before 1b, with no commit made for the check:
   - `git hook list pre-push` lists the entry;
   - `git hook run --to-stdin=<file> pre-push -- origin <url>`, with a line for that branch's unpushed commits, passes;
   - the same run with a URL as the remote name blocks, with the URL remedy. That proves the scan ran in that worktree. The spawn tests cover the leak cases.

**Review tier:** full. Gate: `npm run review`.

## Phase 2: scrub and track, on a worktree branch held until the owner's go

The branch is `.worktrees/publish-claude-tooling`, off `origin/main`. It lands as one commit of about 130 files. That's past the soft five-file rule, but every commit on main is public, so each one must already be clean. Splitting the landed commit would leave unscrubbed content in a public commit. Reviewers read the commit by category.

**As built (2026-12-21): four tasks on the branch, one commit on main.** The branch is built as four tasks, one folder each: Task 1 the agent definitions, Task 2 `scripts/`, Task 3 `hooks/` and `settings.json`, Task 4 the tracked docs and `.claude/README.md`. Each task's `.gitignore` change un-ignores only its own folder, so no commit on the branch holds unscrubbed content. That's the 2.1 `.gitignore` change, made a folder at a time. The branch is squashed into one commit before 3.3, so main still gets the single commit above. Task 1 is `ff025fdfd..97730906f`.

**2.0 Preserve and snapshot (main folder first)**

1. Copy the known-workaround list from the main folder's `hooks/spec-review-guard.sh` header, verbatim, into a new `.claude/hooks/KNOWN-WORKAROUNDS.local.md` in the main folder. Commit it in the local `.claude` history. The push later overwrites the live header (see the fast-forward fact), and a worktree's ignored files are deleted when the worktree is pruned, so this file has to live in the main folder.
2. If owner question 1 picks (A), write the moved settings into the main folder's `settings.local.json` now: the `env` block, the permission allow list and `enabledPlugins`. Merge them with what's already there. The push later overwrites the live `settings.json` with the trimmed one, so without this step every main-folder session would lose its auto-approvals. The local `.claude` history doesn't track `settings.local.json` today; start tracking it there (owner question 3), so the moved rules keep a backup.
3. Record the local `.claude` history's HEAD and its `git status` for the published paths. Copy only if those paths are clean there.
4. Copy `agents/`, `hooks/` (without `retired/`), `scripts/` and `settings.json` into the worktree.

**2.1 Git config**

- **`.gitignore`:** keep `.claude/*` and add negations for `agents/`, `hooks/`, `scripts/`, `settings.json` and `README.md` (without that last one, `git add .claude/README.md` refuses). Then re-ignore `hooks/retired/` and `hooks/*.local.md`. Rewrite the comment to say what's tracked and why skills aren't.
- **`.gitattributes`:** add `.claude/**/*.sh text eol=lf`. A Windows clone with `autocrlf=true` would otherwise check the hooks out with CRLF, and bash fails on them. With `onFailure: block` on the env guards, that clone would block every shell call.
- **File modes:** `core.filemode` is false here, so run `git update-index --chmod=+x` on each `.sh` file. All three `.sh` files already tracked are 100755.
- **Check:** `git status --ignored` shows every path under "What stays out" still ignored.

**2.2 First scan.** Run Phase 1's `--files <paths…>` mode over the copied tree.

- The hits are a subset of findings A and C in the local findings file.
- The scan is not proof the scrub is done: see Rule A and Rule B limits.
- The checklist pass in 2.6 is what proves it.

**2.3 Scrubs.** The letters in parentheses name sections of the local findings file.

- **a. Home-folder paths with the owner's username (A).** These are in agent docs, hook tests and weekly-review tests. Agent docs say `~/.claude/projects/<project-slug>/memory/`. Tests use a made-up user.
- **b. Captured hook payloads (B).** Rewrite the three `hooks/tests/fixtures/agent-watch.*.json` files as made-up payloads that keep only the fields the hooks read. Change the tests that assert on them at the same time. Each fixture's header says it's synthetic.
- **c. Real session, prompt, task and agent ids (C).** Replace them everywhere with obviously made-up ids. That includes the weekly-review incident refs and the tests that assert them. Incident text keeps its lesson and drops its date.
- **d. Secret-shaped test literals (D).** Required, not optional: push protection is on, and the full-shape Slack webhook and AWS key-id literals would block the push. Build them at run time from pieces, as `secret-shapes.mjs` already does for its Google key, so no whole provider-shaped token sits in the source. The masking tests still pass unchanged.
- **e. Spec-review gate workarounds (E).**
  - The `hooks/spec-review-guard.sh` header keeps a short "Known limits" note that points at the owner's local notes.
  - The other headers and the test comments state the behavior they pin without the how-to.
  - The pointer in `2026-11-21-spec-review-gate-design.md` ("Known limits") changes to the owner's local notes.
- **f. Statements that publishing makes false (F).**
  - `CLAUDE.md` says "(local-only)" twice: in the agent-definitions line and in the R1–R7 line.
  - The `.gitignore` comment.
  - The `.claude` ignore comment in `eslint.config.ts`.
  - The "local-only" comment in `scripts/_lib/spec-review-log.mjs`.
  - The weekly-review README's "local-only" line and its history-repo commit hash.
  - The "local only" line in `weekly-improvement-loop-2026-11-04.md`.
  - A dead `docs/tmp/` citation in `pipe-exit-guard.sh`.
  - A stale file name in `ml-pipeline-analyst.md`.
  - The Known-limits line in `2026-11-21-spec-review-gate-design.md` that says a worktree's `.claude/` holds only skills. After publishing, a session started in a worktree runs that branch's hooks. The worktree has no `.claude/state/`, so the review-log writer (`srl_append`) writes nothing and says so on stderr. Record that in the same section.
  - Older dated specs that call `.claude/` local-only stay as written: they're history.
- **g. Production figures and strategy values in examples (G).** Use round made-up values, and change each one together with the assertions that pin it.
- **h. `settings.json`.** Under owner question 1 (A), it keeps only `hooks` and the `deny` rule. The `env` block, the allow list and `enabledPlugins` move to `settings.local.json` (2.0 step 2).
- **i. Formatting.** Run `prettier --write` on the `.mjs` and `.js` files (see "Settled by the author").
- **j. Existing leaks in six tracked docs.** Three plans and three specs already hold the home path or real transcript ids. They are listed in the local findings file (section J), not here.

  Scrub the current copies (owner question 6). Git history keeps the old text, and rewriting history isn't proposed.

- **k. Two tests that read files a public clone won't have.**
  - `scripts/weekly-review/tests/skill.test.mjs` reads the local-only weekly-review skill. It skips, printing why, when that file is absent. Its pinned sentence ("the scripts are local-only …") changes together with the skill text, which is committed in the local `.claude` history.
  - `tests/backup.test.mjs` needs `ml/.venv`. It stays as is, and the README says so.

**2.4 `.claude/README.md` (new).** It covers:

- What each folder holds: agents are instructions, hooks enforce them, scripts watch what happens.
- Runtime assumptions: Windows with Git Bash, bash 4 or later, Node 24, python3, and `ml/.venv` for one weekly-review test.
- On a fresh clone, run `mkdir .claude/state` first.
- The exact test commands, each one verified by running it, for example `node --test ".claude/scripts/tests/*.test.mjs"`. Node 24 rejects a bare folder path. The four plain-script tests are run with `node <file>`.
- What isn't published, and why.
- What opening this repo in Claude Code does: once a visitor accepts the folder trust prompt, `settings.json` runs these hooks for them, including the worktree prune at session start and the fast-forward after a push.
- Agent attribution, if owner question 5 calls for it.

**2.5 Verify.** Run one heavy command at a time.

- Every `.claude/` test passes in the worktree, except the `ml/.venv` case in `backup.test.mjs`. No worktree has a venv, so that case runs in 3.5 from the main folder.
- Phase 1's `--files` scan over every published file reports zero hits.
- A grep for provider prefixes (`AKIA`, `ghp_`, `xoxb-`, `hooks.slack.com`, `BEGIN RSA PRIVATE`) finds only the run-time-built forms.
- `npm run review` passes.
- `git status --ignored` still matches 2.1.
- `git ls-files -s` shows 100755 on every `.sh` file.

**2.6 Review**

- A `code-reviewer` does a full review of the branch.
- A fresh `security-reviewer` gets the final diff plus the local findings file, and checks each finding off as scrubbed or still present. It also hunts for anything private that the findings missed.
- Neither reviewer gets this doc's reasoning.

## Phase 3: land (the push publishes, so it waits for the owner's go)

- **3.1** Show the owner what goes public: the file list by folder, the scrubs by category, and the settings change. Wait for the go.
- **3.2** Right before the push, check that nothing moved:
  - The local `.claude` history: `status` is clean for the published paths, and HEAD hasn't moved since 2.0.
  - The main folder: `.gitignore` and `.gitattributes` are clean.
  - Anything that changed gets ported into the branch and scrubbed, and 2.5 runs again. This check guards the live files, because the push's fast-forward overwrites them without warning.
- **3.3 Push to `origin/main`.** Phase 1b must be live on main and registered in this clone first (its Rollout), so this push runs through its scan.
  - Vercel builds, because `.gitignore`, `.gitattributes` and the `.claude/` `.mjs`, `.sh` and `.json` files aren't in its skip list.
  - None of these paths is a `nightly` watch path: `nightly/README.md` lists specific `scripts/*.py` files.
  - Railway's watch paths for `uw-stream` and `sidecar` live in the Railway UI. Check them before pushing, as unchecked.
- **3.4 The main folder.**
  - The post-push fast-forward (`main-ff-after-push.sh`) replaces the ignored live copies with the tracked files.
  - That fast-forward also replaces `main-ff-after-push.sh` itself while bash is running it. On Windows the replace can fail on that one file, which leaves a partial checkout and a `skip: fast-forward failed` line in `.claude/main-ff.log`. This is unchecked.
  - Check `git log -1` (it should be the pushed commit), `git status` (the published paths should be clean) and the last lines of `.claude/main-ff.log`.
  - If the fast-forward skipped or failed, run the Git Safety check (CLAUDE.md) and then `git merge --ff-only origin/main` by hand. If HEAD moved but some published files didn't update, run `git checkout HEAD -- <those paths>`. Never `reset --hard`: other sessions' work sits in this folder.
  - Once the main folder matches, stop tracking the published paths in the local `.claude` history (`git rm -r --cached` there for `agents`, `hooks`, `scripts` and `settings.json`). Keep `hooks/retired/`, `hooks/*.local.md`, `skills/` and `settings.local.json` there (owner question 3).
- **3.5 Verify.**
  - Run the `ml/.venv` case of `backup.test.mjs` from the main folder.
  - The next prompt fires the UserPromptSubmit hooks.
  - `node .claude/scripts/weekly-review/reminder.mjs` exits 0.
- **3.6 Local follow-ups.**
  - Update the `agents-md` skill. Its table says hooks and agents have "local-only history", and its checklist says to commit `.claude/` changes in the local history. Change both to the editing workflow from owner question 1, and say the local history now keeps only the unpublished files.
  - Commit that skill change in the local history.
  - Update memory.

**One behavior change to know about.** Once these paths are tracked, a worktree checks out its branch's copy of them. A Claude Code session started inside a worktree loads that worktree's `.claude/` (see Facts), so it will run that branch's hooks. Those hooks find no `.claude/state/` there and degrade as 2.3f records. Today such a session runs no project hooks at all. Subagents dispatched from the main folder keep using the main folder's copies.

## Owner questions (defaults in bold)

**Owner answers, 2026-12-21, 13:05 CT:** the default on 1, 2, 3, 4, 6, 7 and 8. On 5, the owner recalled a community pack but not which. A text comparison (2026-12-21) found the four shared agent names in affaan-m/ECC (formerly everything-claude-code, MIT) and Anthropic's pr-review-toolkit (Apache-2.0), with no shared line of 30 characters or more and one shared phrase in `silent-failure-hunter`'s description. Neither license requires a notice for that, and the owner chose one credit line in `.claude/README.md` anyway: "Four agent names (and the starting idea for them) come from public packs: affaan-m/ECC (MIT) and Anthropic's pr-review-toolkit (Apache-2.0); the text here is this repo's own."

**Owner answers, 2026-12-21, later the same day (Phase 1b):** register the push scan once per clone in the shared git config rather than rebasing other sessions' worktrees, and refuse a push when `node` is missing. Question 2's skip-with-warning stays for commits only. After the third review, the owner also chose a pre-commit warning whenever the push scan isn't registered. After 1b landed, the owner chose to change the push scan only in worktrees. The wrapper enforces it, refusing a push while the main folder isn't on main or its scan files differ from `origin/main` (see "The main folder's copy must match `origin/main`" in Phase 1b). On 2026-12-22 the owner chose to have `no-verify-guard.sh` deny one-command overrides of git's hook config. For three setup gaps the review of that change found, the owner chose: a pre-commit warning when the registered command differs from the README's; a local `enabled = true` line, with a pre-commit warning when it's missing; and a refused push while `core.hooksPath` isn't `.githooks` (see "Setup drift" in Phase 1b).

1. **How are `.claude/` files edited after publishing?**
   - Once tracked, an edit made in place in the main folder leaves uncommitted tracked changes. `main-ff-after-push.sh` then skips every fast-forward until someone commits, which brings back the "main folder days behind" problem it was built to fix.
   - Claude Code's own writes to the project `settings.json` do the same, for example `enabledPlugins`, or a permission added at project scope.
   - **(A, default)** Treat `.claude/` like code: edit in a worktree, commit, push, and the main folder fast-forwards. Move the `env` block, the permission allow list and `enabledPlugins` out of `settings.json` into `settings.local.json`, which is never published. `settings.json` then holds only hooks and the deny rule. That also keeps a visitor's Claude Code from inheriting the effort level, model pin and agent-teams flag.
   - (B) Edit in the main folder and commit straight away.
2. **Should the guard skip when Node isn't on PATH?** **Default: yes, with a warning**, as `.githooks/pre-push` already does, so the owner's commits from a GUI client without Node aren't blocked. The alternative is to block every commit until Node is found.
3. **What happens to the local `.claude` history?** Under (A), every push changes files that both histories track, so the local one goes dirty after each push and needs a manual commit. **Default: once published, stop tracking `agents`, `hooks`, `scripts` and `settings.json` there. Keep it for what stays private: skills, `hooks/retired/`, `hooks/*.local.md` and, newly, `settings.local.json`.** The alternative is to automate that commit.
4. **The weekly-review tool.** Its spec (`weekly-improvement-loop-2026-11-04.md`) recorded it as local-only, and publishing reverses that. It can't stay behind if hooks and settings ship (see Facts). **Default: publish it and update that spec.**
5. **Agent provenance.** Four agents share names with public agent packs: `code-reviewer`, `security-reviewer`, `silent-failure-hunter` and `build-error-resolver`. The local history starts on 2026-10-28, already in today's project-specific form. A line comparison found nothing shared over 30 characters between the first two and Anthropic's pr-review-toolkit (Apache-2.0). There's no copy of the packs behind the other two to compare against. **Default: if any started from a pack, the README credits it with the pack's license notice; if the owner wrote them, nothing is added.**
6. **Scrub the current copies of the six tracked docs that already leak (2.3j)?** **Default: yes.** Git history keeps the old text.
7. **A full `npm run review` for every hook or script edit.** That review runs none of the `.claude/` tests (see Facts). **Default: accept it for now. A `.claude` gate area that runs the `node --test` suites instead is a follow-up.**
8. **The two `railway variables` allow rules.** They auto-approve printing every production variable, secrets included, into a transcript, against the standing rule never to print Railway variables. Under (A) they move to `settings.local.json` and aren't published either way. **Default: leave them as they are.**

## Settled by the author

- **Formatting:** run `prettier --write` on the JS files rather than adding them to `.prettierignore`. The pre-commit formatter would reformat them anyway, and the repo checks its own JS formatting.
- **CI:** don't run the `.claude/` tests there. They assume Windows and Git Bash, and CI runs Ubuntu. The README says how to run them.
- **Memory names:** keep the owner's memory file names and paraphrased rules in weekly-review. They are the rules the tool measures, and nothing in them is sensitive.
- **No secret-string rule in the guard:** push protection is on (see Facts), and it covers provider tokens.

## Out of scope

- The README rewrite and the case studies, which are separate work.
- Publishing skills.
- Making the `.claude/` tests portable to macOS and Linux.
- A `commit-msg` scan.
