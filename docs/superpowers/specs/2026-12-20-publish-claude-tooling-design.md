# Publish the Claude Code tooling in `.claude/`, behind a private-content guard

Date: 2026-12-20. Status: revised after two adversarial reviews (2026-12-21). Owner answered all eight questions on 2026-12-21 (below); one detail open: which agent pack to credit.

## Goal

Track `.claude/agents/`, `.claude/hooks/`, `.claude/scripts/` and `.claude/settings.json` in this public repo, scrubbed of private content. Add a pre-commit guard so later commits can't leak the owner's home-folder path or real Claude Code session ids.

## Why

Owner decision, 2026-12-20: the repo is part of a job search, and the agent harness (gates, hooks, the verifier, the claim gate) is its strongest evidence for agent and platform roles. None of it is visible today, because `.gitignore` ignores `.claude/*` apart from the periscope skill. The owner chose to publish agents, hooks and settings together. After a side note pointed out that new files in these folders would go public with no full read, the owner also asked for a lasting guard.

## What stays out

- `.claude/skills/`. The skills come from third-party sources under mixed licenses, which the `agents-md` skill records. The periscope skill stays tracked as today.
- `.claude/hooks/retired/`, which is dead code.
- Local state and logs: `state/`, `main-ff.log`, `worktree-prune.log`, `settings.local.json` and its backups, `settings.json.bak-*`, `projects/`, `docs/`, `scheduled_tasks.lock`, `RISK_REPORT.txt`.
- The spec-review gate's list of known workarounds. Owner decision 2026-11-21 (`2026-11-21-spec-review-gate-design.md`, "Known limits") keeps it out of public files, so it moves to a local-only file (Task 2.0).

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
- An agent file whose id doesn't end in 16 hex digits isn't indexed, so its id passes. Named agent ids written bare (a prefix plus 16 hex, such as `aimpl-t2c-…`) are caught: every isolated run of 16 hex digits is a candidate.
- The contents of a file git treats as binary aren't read, UTF-16 text and `-diff`/`binary` attributes included.
- A commit made where the script is absent (a branch cut before it landed) or with the hooks skipped is never checked, and a clean merge, rebase or cherry-pick that brings it in doesn't run pre-commit.
- Copied session text with no id or path in it passes. The CLAUDE.md rule covers that, not the guard.
- The replay skip also passes lines written while resolving a conflicted merge or at a rebase edit stop.
- Commit messages aren't scanned (pre-commit can't see them). None leak today; a `commit-msg` hook is out of scope.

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

## Phase 2: scrub and track, on a worktree branch held until the owner's go

The branch is `.worktrees/publish-claude-tooling`, off `origin/main`. It lands as one commit of about 130 files. That's past the soft five-file rule, but every commit on main is public, so each one must already be clean. Splitting would leave unscrubbed content in a public commit. Reviewers read the commit by category.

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
- **3.3 Push to `origin/main`.**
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

**Owner answers, 2026-12-21, 13:05 CT:** the default on 1, 2, 3, 4, 6, 7 and 8. On 5, the agents started from a public pack, so the README credits that pack with its license notice; which pack is still to be confirmed.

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
