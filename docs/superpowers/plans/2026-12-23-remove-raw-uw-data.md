# Remove Raw UW Data from the Public Tree: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Take raw and row-level Unusual Whales data out of the public repo's current tree, keep the owner's local copies in a tar, and make the push scan refuse any newly added file that an ignore rule matches.

**Architecture:** Four phases, each pushed before the next.

1. Rule C goes into the push scan. Its matching lives in a new `scripts/_lib/ignored-adds.mjs`, called from `scanPushedRef`.
2. About 1,200 files are untracked. A tar is built first, narrow ignore rules are added, and the two tests that read removed files stop needing them: the chains schema test moves to a zero-row fixture, and the whale-plots test gets a temp default folder.
3. Raw readings in tracked `.md` files are replaced with made-up values.
4. The Take-It parity fixture gets synthetic rows, on its own branch, held for the owner's read.

**Tech Stack:** Node ESM (`scripts/_lib/`, vitest via `npm run test:scripts`), git plumbing, Python 3 + pyarrow (`scripts/test_eod_flow.py`, run with `F:/dev/strike-calculator/ml/.venv/Scripts/python`), xgboost/scikit-learn joblib (Phase 4).

**Spec:** `docs/superpowers/specs/2026-12-23-remove-raw-uw-data-design.md` (approved 2026-12-23). Read it before any task. It holds the removal set's table, the facts with their evidence, and the owner decisions.

## Global Constraints

- History is not rewritten: no force push, and the repo's visibility does not change.
- Never edit `.dockerignore`. It is a nightly watch path.
- No change to scoring code: `api/_lib/takeit-*`, and `ml/src/takeit/` other than `generate_parity_fixture.py`.
- The push scan may use only Node built-ins, git, and modules listed in `SCAN_FILES` in `.githooks/private-content-push.sh`.
- Rule C reads ignore rules only from the `.gitignore` files in the pushed tip commit.
  - Matching is case-sensitive.
  - The real clone's `core.excludesFile`, `core.ignorecase` and `.git/info/exclude` must not affect the result.
  - Known limit: on Windows, NTFS finds a nested `.gitignore` in any letter case. So `ML/out/a.csv` is matched there by `ml/.gitignore`, but not on Linux. It errs toward refusing; say so in `ignored-adds.mjs`.
- Handoff files between tasks (Task 4's lists, the Task 3 dry-run output, the Task 8 hit list) go in `F:/dev/strike-calculator/docs/tmp/raw-uw-removal-2026-12-23/`, called `<handoff>` below. It is in the main folder, ignored, and survives a reboot. Create it if missing; never delete in it.
- Specs and plans (Tasks 7–9) are changed with Edit, never Write: the review gate counts a Write as a new doc.
- Phase 1 touches 8 files, over the soft 5-file rule. Accepted: Tasks 1–3 are separate commits, each reviewable alone.
- Command lines stay under Windows' 32,767 characters. Pass long path lists by file (`--pathspec-from-file`, `--stdin`, `tar -T`) or use folder pathspecs.
- The tar `ml/data/raw-uw-removal-2026-12-23.tar` and its list are never deleted by an agent.
- Disclaimer copy, exact:
  - "Figures in this document are illustrative, not real market readings." for a doc whose figures are now all made up;
  - "Raw market readings in this document are illustrative; aggregate statistics are real." for a doc that keeps real aggregates.
- Made-up values:
  - round, and not roundings of the real ones;
  - arithmetic inside the doc stays true;
  - SPX prices, strikes, dates and design constants stay.
- Phase 4 is an owner read (CLAUDE.md, trade math: `takeit/` under `ml/src/`). It lives on its own branch until the owner says yes.

## Review Focus

1. **Odd file names.** An added file under an ignored folder whose name has a space, a non-ASCII letter or a quote is refused, and the report shows the name unquoted. Test in Task 1 (`ignoredPaths` with such names) and Task 2 (report line).
2. **A tip `.gitignore` with CRLF line endings or an escaped `\#` pattern** matches as git matches it. Test in Task 1.
3. **A push that adds thousands of files** (for example a generator dump) is checked in one `check-ignore --stdin` call, with no argument overflow, and gives the right answer for each file. Test in Task 1 with 3,000 paths.
4. **A failure inside rule C** (git error, temp folder failure) refuses the push with a readable reason. It never lets the push through. Test the temp-folder cases in Task 1, and in Task 2 that any error from rule C refuses.
5. **A new branch with no merge base with `origin/main`** (an orphan) uses the empty tree as its base, so its ignored adds are refused. Test in Task 2.

---

## Phase 1: rule C in the push scan

Worktree `.worktrees/remove-raw-uw-data`, branch `chore/remove-raw-uw-data`. Read `docs/superpowers/specs/2026-12-20-publish-claude-tooling-design.md` (the push scan's spec) first.

### Task 1: `ignoredPaths`, git's ignore matching against one commit's rules

**Files:**

- Create: `scripts/_lib/ignored-adds.mjs`
- Test: `scripts/_lib/ignored-adds.test.mjs`
- Test: `scripts/_lib/ignored-adds.cleanup.test.mjs`. It mocks `node:fs` with `vi.mock`, so it lives in its own file.
- Modify: `vitest.scripts.config.ts`. Add both new tests to `SCRIPTS_SPAWN_TEST_FILES`: they spawn git, and `spawn-test-group.test.mjs` fails until they are listed.

**Interfaces:**

- Consumes: `git(args, env, { input, okStatuses })` and `GitError` from `scripts/_lib/git-run.mjs`.
- Produces:
  - `ignoredPaths(rev: string, paths: readonly string[], env: NodeJS.ProcessEnv): Array<{ path: string, pattern: string, source: string, folderRule: boolean }>`
    - One entry per input path that the `.gitignore` files in commit `rev` ignore, in input order.
    - `pattern` is the matching line as written.
    - `source` is the `.gitignore` path it came from.
    - `folderRule` is true when some folder above the path is excluded, so no `!` rule can re-include the file. Example: `dist` with `!dist/x.js`, or `.claude/skills/*` with `!.claude/skills/other/SKILL.md`. It is not "the pattern ends in `/`": both of those patterns lack the slash, and the file stays ignored.
    - Throws `GitError` on any git failure.
  - `netAddedPaths(base: string, tip: string, env): string[]`: the paths in `tip`'s tree that `base`'s tree lacks (`diff --name-only -z --no-renames --diff-filter=A`).
  - `netBase(remote: string, localSha: string, remoteSha: string | null, env): string`:
    - the merge base of `localSha` and `remoteSha` when `remoteSha` is given. On a fast-forward that is `remoteSha` itself;
    - else the merge base of `localSha` and `refs/remotes/<remote>/main`;
    - else, when git finds no common ancestor (exit 1, no output), the empty tree `4b825dc642cb6eb9a060e54bf8d69288fbee4904`;
    - a git error throws `GitError`. Unlike `resetBase`, which returns `''`, it fails closed.
    - Known limit: a force-push of a rebased branch to its own remote branch gets the old fork point as its base. Files `origin/main` added since then can be refused even though they are already public. It errs toward refusing; say so in a comment. Pushes to `main` are fast-forwards, where the base is exact.
    - Ruling: the spec says "the remote's old tip". The merge base equals it on a fast-forward. When the remote has moved on, the remote's tip would list files the remote deleted after the branch was cut, which the pusher never added. Example: a branch cut before Phase 2 would get about 200 such findings, and the remedy would reset onto the newer remote tip and undo its work. The modify/delete merge is still caught: the merge has the remote tip as a parent, so the merge base is that tip.

Approach for `ignoredPaths`:

1. Make a temporary repository with `git init -q --template=`. No template, so a user's `init.templateDir` can't add exclude rules.
2. Write each `.gitignore` blob of `rev` (from `ls-tree -r -z --full-tree`) at its path inside it. Read each with `git cat-file blob <oid>` through `git()`, which returns UTF-8 text, and write it back as UTF-8.
   - Ruling: `git-run.mjs` has no buffer mode, and adding one changes a shared module for no gain here. CRLF survives the round trip, and git strips the CR itself. A non-UTF-8 byte in a `.gitignore` would be replaced; out of scope, and say so in a comment.
3. Set that repository's own config: `core.ignorecase false`, and `core.excludesFile` pointing at an empty file inside it. This is `git config` on the temp repo, not a `-c` override. Local config outranks global and system config, and the temp-repo env drops `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT` (below), so a `git -c` on the outer push can't reach it.
4. Create every queried path's parent folders inside the temp repo (`mkdirSync`, recursive), so git sees them as folders.
5. Run one `check-ignore --no-index -v -n -z --stdin` there, with `okStatuses: [0, 1]`. Pass the paths, plus each distinct parent folder (no trailing slash), in the same stdin.
   - A path is ignored when it matches a pattern that doesn't start with `!`. Its `pattern` and `source` are the ones git reports for it.
   - A path's `folderRule` is true when any of its parent folders is ignored.
6. Remove the temp folder in `finally`:
   - Use `rmSync` with `{ recursive: true, force: true, maxRetries: 5, retryDelay: 100 }`, the policy `REMOVE_OPTIONS` in `scripts/_lib/vercel-build-file-set.mjs` uses for the same reason: on Windows a scanner can hold a fresh file for a moment. That module imports `typescript`, so copy the options rather than import them, and name the source in a comment.
   - A cleanup failure never replaces the error that caused it.
   - After a good result, a cleanup failure does not refuse the push: the answer is already known. Warn on stderr with the folder's path, and return the result.

Env:

- Every call aimed at the temp repo passes `-C <tmp>`, with the caller's `env` minus:
  - every name in `LOCAL_ENV_VARS`, matched in any letter case, as `gitEnv` does. A pre-push hook exports `GIT_DIR`; inherited, it would aim `-C <tmp>` back at the real repository. That is why the list exists; see the comment on `LOCAL_ENV_VARS`.
  - git's four pathspec variables, `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS`.
    - `git --literal-pathspecs push` exports the first to the hook, and `check-ignore` refuses every one of them with "pathspec magic not supported" (exit 128). That would refuse every such push.
    - Drop them in `ignored-adds.mjs`, not in `LOCAL_ENV_VARS`: that list must match the wrapper's `unset` line, and a hook test checks it.
  - The env comes from the caller's `env`, the `git-run.mjs` convention: every caller passes its own, and its header says why.
- Calls that read the real repository (`ls-tree`, `cat-file`, `diff`, `merge-base`) use the `env` the caller passes, unchanged. Each passes `--no-replace-objects`, as the `private-content.mjs` header requires for every read of pushed objects.

For `netBase`, read `resetBase` in `private-content.mjs` first: it picks the same refs for the remedy. Share the ref choice if it fits, but keep `netBase`'s fail-closed errors.

As built, 2026-12-24: the Phase 1 review folded `resetBase` into `netBase`, so the remedy's reset id is `netBase`'s merge base. Read `netBase` wherever this plan says `resetBase`.

- [ ] **Step 1: Write the failing tests** in `ignored-adds.test.mjs`, on real scratch repos (`setupScratchGit`, `makeTempDir`, `git` from `./scratch-git.fixtures.mjs`). Each case commits a `.gitignore` and asks about paths:
  - `refuses a file under a folder rule`: rule `docs/tmp/`, path `docs/tmp/a.md`. Expect `[{ path: 'docs/tmp/a.md', pattern: 'docs/tmp/', source: '.gitignore', folderRule: true }]`.
  - `refuses a file under a file-pattern rule`: `**/*.parquet` and `x/y.parquet`. Expect `folderRule: false`.
  - `passes a file that no rule matches`: `src/a.ts`. Expect `[]`.
  - `a ! rule re-includes under a file-pattern rule`: `**/*.parquet` and `!/scripts/fixtures/k.parquet`. Expect `[]` for that path.
  - `a ! rule does not re-include under a folder rule`: `docs/tmp/` and `!docs/tmp/keep.md`. Expect `docs/tmp/keep.md` still ignored by `docs/tmp/`.
  - `dir/* plus !dir/file re-includes`: `docs/tmp/*` and `!docs/tmp/keep.md`. Expect `[]`.
  - `a folder excluded by a slash-less pattern is a folder rule`: `dist` and `!dist/x.js`. Expect `dist/x.js` ignored by `dist`, with `folderRule: true`.
  - `a folder excluded by a star pattern is a folder rule`: `.claude/skills/*` and `!.claude/skills/other/SKILL.md`. Expect it ignored, with `folderRule: true`.
  - `dir/* does not re-include two levels down`: `docs/tmp/*` and `!docs/tmp/sub/keep.md`. Expect it ignored, with `folderRule: true`.
  - `nested .gitignore applies`: `ml/.gitignore` containing `out/`, path `ml/out/a.csv`. Expect `source: 'ml/.gitignore'`.
  - `reads the commit, not the working tree`: commit rule `a/`, then change the working-tree `.gitignore` to empty. Expect `a/x` still ignored; the reverse case is not ignored.
  - `ignores the clone's excludes and ignorecase`: in the scratch clone, set local `core.excludesFile` to a file listing `src/`, set `core.ignorecase true`, and write `.git/info/exclude` with `lib/`. Expect `src/a.ts` and `lib/b.ts` not ignored, and `Docs/Tmp/a.md` not ignored by the rule `docs/tmp/`.
  - `ignores the XDG excludes file`: pass an `env` whose `XDG_CONFIG_HOME` holds `git/ignore` listing `src/`, and no global `core.excludesFile`. Expect `src/a.ts` not ignored.
  - `ignores a global core.excludesFile and ignorecase`: a separate `env` whose `GIT_CONFIG_GLOBAL` file sets `core.excludesFile` to a file listing `lib/`, and `core.ignorecase true`. Expect `lib/b.ts` and `Docs/Tmp/a.md` not ignored.
    - Two envs, because a global `core.excludesFile` stops git from reading the XDG file at all.
    - These are the cases the temp repo's own `core.excludesFile` exists for.
  - `ignores the pathspec variables`: an `env` with each of `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS` set to `1`, one at a time. Expect the same result as without it, and no error.
  - `reads through no replace ref`: a replace ref that swaps the tip's `.gitignore` blob for one listing `src/`. Expect `src/a.ts` not ignored. This mirrors the push scan's existing replace-ref test.
  - `CRLF .gitignore`: a rule file written with `\r\n`. Expect the same results as with LF.
  - `escaped hash`: rule `\#notes.md`. Expect `#notes.md` ignored.
  - `odd names`: under `docs/tmp/`, `docs/tmp/a b.md`, `docs/tmp/é.md` and `docs/tmp/q"uote.md` are all returned as written.
  - `3,000 paths in one call`: 1,500 under `docs/tmp/` and 1,500 under `src/`. Expect exactly the 1,500.
  - `netAddedPaths`: a base with `a` and `d`; a tip with `a`, a new `b`, and `d` renamed to `c`. Expect `['b', 'c']`, sorted.
  - In `ignored-adds.cleanup.test.mjs`:
    - `mkdtempSync` throws: `ignoredPaths` throws an error naming the temp folder's parent;
    - `rmSync` throws after a good result: the result is returned, and stderr names the folder;
    - git fails, then `rmSync` throws: the git error is the one thrown.
  - `netBase`, four cases:
    - the remote sha is an ancestor of the tip: it is returned;
    - the remote sha is present but the remote moved on: the merge base, not the remote sha;
    - no remote sha: the merge base with `origin/main`;
    - an orphan: the empty tree id.
- [ ] **Step 2: Run them and see them fail.** Run `npm run test:scripts -- scripts/_lib/ignored-adds.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `ignoredPaths`, `netAddedPaths` and `netBase` in `scripts/_lib/ignored-adds.mjs` as above.
- [ ] **Step 4: Run them and see them pass.** Same command. Expected: PASS, every case.
- [ ] **Step 5: Gate and commit.** Run `npm run review` from PowerShell at `F:\dev\strike-calculator\.worktrees\remove-raw-uw-data`, then commit the four files by path: `feat(push-scan): Match a commit's own ignore rules for the push scan`.

### Task 2: rule C in `scanPushedRef`, its report and its remedy

**Files:**

- Modify: `scripts/_lib/private-content.mjs` (`scanPushedRef`, `WHAT`, `describeFinding`, `pushRemedy`, `report`/`pushBlockReport`)
- Modify: `.githooks/private-content-push.sh` (`SCAN_FILES` gains `scripts/_lib/ignored-adds.mjs`, and its comment)
- Test: `scripts/_lib/private-content.test.mjs` (mocked git, `vi.mock('./ignored-adds.mjs')`), `scripts/_lib/private-content.hook.test.mjs` (real pushes)

**Interfaces:**

- Consumes: `ignoredPaths`, `netAddedPaths` and `netBase` from Task 1.
- Produces, for Task 3's dry run:
  - `pushedNames(range: string[], env): Map<string, string[]>`, exported. It is `parsePushNames(git([...PUSH_NAME_ARGS, ...range], env))`, and `scanPushedRef` uses it in place of its inline call.
  - `ruleCFindings({ names, tip, base, env, scanner }): Finding[]`, exported. `scanner` is the one `scanPushedRef` already holds. It builds `shown` the way the module's other findings do, so a path that rule B masks is masked in a rule C line too: a report never prints the id. Each finding is `{ sha, file, shown, line: null, rule: 'C', masked: pattern, source, folderRule }`:
    - one per (commit, path) for a path the commit adds that the tip's rules ignore;
    - plus one with `sha: tip` per net-added ignored path that no commit's finding already names;
    - one `ignoredPaths` call per push, over every candidate path (each commit's adds plus the net adds, without repeats), and no call when there are none.
  - A push whose ref has no new commits (`pushedCommits` lists none) gets no rule C findings: it publishes no new content. Example: a new branch name pointing at a commit `origin` already has.

- [ ] **Step 1: Write the failing unit tests** in `private-content.test.mjs`, under `describe('rule C: ignored files')`. Mock `ignoredPaths`, `netAddedPaths` and `netBase`; the existing harness mocks git.
  - `a push with no new commits gets no rule C finding`: `netAddedPaths` would return an ignored path. No block, and `ignoredPaths` is never called.
  - `an added ignored file blocks the push`: the block has `kind: 'findings'`, a finding with `rule: 'C'`, `file: 'docs/tmp/x.md'` and `masked: 'docs/tmp/'`.
  - `an added file no rule matches passes`: no block.
  - `a modified ignored file passes`: the name call lists only ACR names, so `ignoredPaths` is never asked about it.
  - `one ignoredPaths call per push`: two commits that each add a path give one call, with both paths.
  - `a net-added ignored file with no adding commit is refused once`: one finding, `sha: TIP`.
  - `the same path from a commit and the net change is reported once`.
  - `a rule C failure refuses the push`, in two cases. `ignoredPaths` throws a `GitError`, or a plain `Error` (as a temp-folder failure would). Either way `main(['--push', 'origin'])` exits non-zero, and stderr names rule C and the error's message, not a bare stack trace.
  - `a rule C path that rule B would mask prints masked`: use the existing harness's made-up id. The rule C line shows the masked form.
  - `a tip-only rule C remedy amends without the made-up wording`: every rule C finding has `sha: tip`, the usual one-commit push. The remedy is `git rm --cached <file>` then `git commit --amend --no-edit`. The `MADE_UP` wording ("with made-up names and ids") appears only when a rule A or B finding is present.
  - `the report lists rule C in its own words`: the line reads `docs/tmp/x.md  rule C: ignored by .gitignore (docs/tmp/)`, and the header does not say "private value".
  - `the remedy keeps the file private first`: the text lists, in this order:
    1. `git reset --soft <id>`, where `<id>` is the commit id `resetBase` gives. That is the merge base, never the remote's tip by name, so a reset can't undo newer work on the remote. Then `git rm --cached <file>` and commit again;
    2. a `!` rule, only when some finding has `folderRule: false`;
    3. only when some finding has `folderRule: true`: move the file out of the folder, or rewrite the rules so that no folder above it is excluded. `dir/*` plus `!dir/file` re-includes a file one level down; each level below that needs its own `!dir/sub/` and `dir/sub/*`.
  - `the remedy resets to the merge base when the remote moved on`: with a remote sha that is not an ancestor of the tip, the reset id in the text is the merge base, not the remote sha.
  - `a block with rule A and rule C findings gives both remedies`.
- [ ] **Step 2: Write the failing real-git cases** in `private-content.hook.test.mjs`, under `describe('git push through the push scan')`. They reuse its scratch main folder, bare remote and linked worktree. Seed `origin`'s history (such as a file force-added before its rule) the way the existing push cases seed theirs, so the setup push is not scanned.
  - `rule C refuses a force-added ignored file`: commit `.gitignore` with `secret/` to origin, then `git add -f secret/a.txt`, commit and push. Refused; stderr names `secret/a.txt` and `secret/`.
  - `rule C refuses a rename into an ignored folder`.
  - `rule C refuses a file added and deleted in one push`.
  - `rule C refuses a merge that keeps an ignored file the other side deleted`:
    - origin tracks `secret/a.txt` and the rule `secret/`, with the file force-added before the rule existed;
    - a branch modifies the file;
    - origin's main runs `git rm --cached` on it;
    - the branch merges `origin/main`, resolves the conflict by keeping the file, and pushes;
    - refused by the net-change check.
  - `rule C passes a ! rule under a file-pattern rule in the same push`.
  - `rule C passes a branch cut before the remote untracked an ignored file`: origin's main untracks `secret/a.txt` after the branch is cut. The branch adds an unrelated file and pushes to a new branch name. No rule C finding.
  - `rule C refuses an orphan branch's ignored add`.
  - `a modified ignored file passes`.
- [ ] **Step 3: Run both test files and see the new cases fail.** Run `npm run test:scripts -- scripts/_lib/private-content.test.mjs scripts/_lib/private-content.hook.test.mjs`. Expected: the new cases FAIL; existing cases pass.
- [ ] **Step 4: Implement it.**
  - Add rule C to `scanPushedRef` after the existing findings. The base is `netBase(remote, localSha, remoteHere ? remoteSha : null, env)`.
  - Add `C` to `WHAT`, rule C wording to `describeFinding` and the header, and the remedy order above to `pushRemedy`.
  - Add `scripts/_lib/ignored-adds.mjs` to `SCAN_FILES`, keeping the comment true. Add `ignored-adds.mjs` to the hook test's hard-coded `SCRIPTS` list too (`private-content.hook.test.mjs`), which copies the scan's modules into its scratch repos.
- [ ] **Step 5: Run both test files and see them pass.** Same command. Expected: PASS. The hook test's `SCAN_FILES` check passes with the new module listed.
- [ ] **Step 6: Gate and commit.** Run `npm run review`, then commit the four files by path: `feat(push-scan): Refuse a pushed file that the repo's ignore rules match (rule C)`.

### Task 3: `.gitignore` comments, and the dry run over real history

**Files:**

- Modify: `.gitignore`. Rewrite the comments under `**/*.parquet`, `docs/tmp/` and `data/` that tell people to `git add -f`. Say instead how to opt a file in under rule C, with the folder-rule caveat. Drop the "147 already-tracked files" sentence. Rules themselves do not change in this task.

**Interfaces:**

- Consumes: `pushedNames` and `ruleCFindings` from Task 2.

- [ ] **Step 1: Rewrite the three comments.** Each names this plan's spec and the rule C remedies, in the order Task 2 prints them.
- [ ] **Step 2: Run the dry run.**
  - Write a throwaway ES module in `<handoff>/dry-run/` (never in the repo). It imports `pushedNames` and `ruleCFindings` from the worktree's `scripts/_lib/private-content.mjs`.
  - It makes one `pushedNames(['--since=2026-09-01', 'origin/main'], process.env)` call for the whole range.
  - Then, for each commit, it calls `ruleCFindings({ names, tip: sha, base: sha + '^', env: process.env })`, where `names` is a Map holding only that commit's entry.
  - It writes `sha path pattern` for each finding to `<handoff>/dry-run/findings.txt`.
  - Run it with `node <file>` from the worktree, in the background (`run_in_background`). It ends on its own.
    - Expect 20–40 minutes: about 4,000 commits, and a temp repo for each one that adds files.
    - Run no gate or test while it runs (CLAUDE.md, CPU load).
  - Expected: findings only for commits that force-added an ignored file (the spec's second review counted 8 such `docs/tmp` files since 2026-09-01), and none on any other commit.
  - A merge commit can also show a net finding, with `base` its first parent, for a force-added file its second parent brought in. That counts as the same force-add: name the commit that added it.
  - Any other finding is a bug: stop and report it.
- [ ] **Step 3: Gate and commit** `.gitignore` alone: `docs(gitignore): Say how to opt a file in now that the push scan refuses ignored adds`. Put the dry-run output in the report.

### Main session: land Phase 1

- [ ] Run the Full-tier `code-reviewer` over Tasks 1–3. Fix any findings, re-review and re-gate.
- [ ] `git fetch`, rebase onto `origin/main`, re-gate when the delta overlaps (memory `push-race-disjoint-rebase`), then `git push origin HEAD:main`.
- [ ] Confirm CI and the deploy statuses. No Railway service redeploys.
- [ ] From now on every push runs rule C, this session's included.

## Phase 2: untrack the removal set

Same worktree, rebased onto `origin/main` after Phase 1 lands.

### Task 4: classify row 8 and the charts (read and decide; no repo change)

**Files:** none in the repo. Output: the report, plus `<handoff>/removal-extra.txt` (extra paths to remove, one per line) and `<handoff>/removal-kept.md` (kept items with reasons).

- [ ] **Step 1: Row 8 candidates.** For each candidate in the spec's row 8, open the script that wrote it and name its data source, then decide:
  - remove it when it is row-level and built from UW data, which includes `uw-stream` futures bars;
  - keep it, and list it for the owner, when it is a summary or comes from a non-UW source.

  The four known per-fire files go without question.

- [ ] **Step 2: The chart sweep.** List the PNGs to open: every tracked PNG under an `ml/plots/` subfolder, and every top-level one not named in `PLOT_GROUPS` (`src/components/MLInsights/PlotCarousel.tsx`), whose name or folder suggests per-day, per-trade or per-contract content (a date, a strike, a ticker with a time, footprint, timeline, level map).
  - Skip `ml/plots/eod-flow-bursts/` and `ml/plots/whale-detection/`: they go whole.
  - Open each listed chart. It goes if it shows individual prints, fires or contracts with their readings, and stays if it shows distributions, rates or curves.
  - Write one line per chart: path, decision, reason.
- [ ] **Step 3: Write the two output files** and the report. The main session reviews the decisions before Task 6.

### Task 5: tests that read a file leaving git

The local gate can't catch this: `git rm --cached` leaves the files on disk in the worktree, so a test that reads one passes here and fails in CI after the push.

**Files:**

- Create: `scripts/fixtures/legacy-chains-schema.parquet` (zero rows; the schema of `scripts/eod-flow-analysis/output/by-day/2026-04-13-chains.parquet`)
- Modify: `scripts/test_eod_flow.py` (rename `TRACKED_BY_DAY` to `LEGACY_CHAINS_SCHEMA_FIXTURE` and point it at the fixture; fix the module docstring)
- Modify: `ml/tests/test_whale_plots.py`. `test_whale_plots_writes_only_to_out_dir` reads `REAL_PLOT_DIR` (`ml/plots/whale-detection`, row 9): `assert len(pngs(REAL_PLOT_DIR)) > 0`, and `snapshot()` calls `iterdir()`.
- Modify: `.gitignore` (add `!/scripts/fixtures/legacy-chains-schema.parquet` after `**/*.parquet`, with a one-line comment)
- Modify: `.github/workflows/ci.yml`. The path filter lists files one by one (`scripts/eod-flow-analysis/output/by-day/2026-04-13-chains.parquet` among them). Replace that entry with the fixture's path, and fix the comment that explains it.
  - Ruling: the spec says remove the entry. The test now reads the fixture, so a change to the fixture alone should still run the `ml` and `nightly` jobs.

- [ ] **Step 1: Search for every other reader.** Over the final removal list (spec rows 1–9 plus `<handoff>/removal-extra.txt`), search the five whole folders and each explicit file path:
  - `git grep -n -F -e '<folder or path>' -- '*.py' '*.ts' '*.mjs' '*.js' '*.yml' '*.toml' Makefile`
  - List every hit in a test or in CI, and fix each in this task.
  - The two known readers are the ones below. Report the search and its hits.
- [ ] **Step 2: Write the fixture** from the 2026-04-13 file's schema with no rows (pyarrow: the schema's empty table, written with `pq.write_table`). Run with `F:/dev/strike-calculator/ml/.venv/Scripts/python`.
- [ ] **Step 3: Update the chains test.**
  - Rename `test_chains_columns_match_a_tracked_legacy_by_day_file` to `test_chains_columns_match_the_legacy_by_day_schema`.
  - It asserts `pq.read_metadata(LEGACY_CHAINS_SCHEMA_FIXTURE).num_rows == 0`, `legacy == CHAINS_SCHEMA`, and that the built file's schema equals `legacy`.
- [ ] **Step 4: Update the whale-plots test.** In `test_whale_plots_writes_only_to_out_dir`:
  - before patching, assert `whale_plots.OUTPUT_DIR.resolve() == REAL_PLOT_DIR.resolve()`. This is a path comparison with no disk read, so the default stays pinned;
  - `monkeypatch.setattr(whale_plots, "OUTPUT_DIR", tmp_path / "default-out")`, with one seeded PNG in it. `_parse_args` reads `OUTPUT_DIR` at call time (`default=OUTPUT_DIR`);
  - run with `--out-dir` elsewhere, as today, and assert the patched default folder's snapshot is unchanged;
  - nothing in the test reads `REAL_PLOT_DIR` on disk.
- [ ] **Step 5: Run both.** From the worktree root, run two pytest calls, one per `ci.yml` step: `ml/` has its own pytest rootdir and conftest.
  - `F:/dev/strike-calculator/ml/.venv/Scripts/python -m pytest -q -p no:cacheprovider scripts/test_eod_flow.py`
  - `F:/dev/strike-calculator/ml/.venv/Scripts/python -m pytest -q -p no:cacheprovider ml/tests/test_whale_plots.py`

  Expected: both PASS.

- [ ] **Step 6: Prove neither test needs the removed files.** Move `ml/plots/whale-detection/` and `scripts/eod-flow-analysis/output/by-day/2026-04-13-chains.parquet` aside into `<handoff>/moved-aside/`, run Step 5 again (expected PASS), then move them back. Don't delete either.
- [ ] **Step 7: Check the fixture is not ignored.** `git check-ignore --no-index scripts/fixtures/legacy-chains-schema.parquet` prints nothing and exits 1. With `-v`, git would print the `!` line and exit 0.
- [ ] **Step 8: Gate and commit** the five files by path: `test: Stop two tests from reading raw outputs that leave git`.

### Task 6: the tar, then untrack, then the ignore rules

**Files:**

- Modify: `.gitignore` (the new rules)
- Remove from the index: the removal set (spec rows 1–9, plus `<handoff>/removal-extra.txt` from Task 4)
- Write outside the repo's tracked files: `F:/dev/strike-calculator/ml/data/raw-uw-removal-2026-12-23.txt` and `.tar` (main folder; `ml/data/` is ignored)

- [ ] **Step 1: Record `B`.** `git status --porcelain` is empty, and `B` is `git rev-parse HEAD`, the commit the removal commit will sit on. Its tree still holds every file.
- [ ] **Step 2: Write the list.**
  - Read `git ls-tree -r -z --name-only B` and filter it in a small Node script to the removal set:
    - everything under the whole folders (`docs/tmp/`, `ml/plots/eod-flow-bursts/`, `ml/plots/whale-detection/`, `ml/exports/`, `scripts/eod-flow-analysis/output/`);
    - the 16 `ml/plots/eod-flow-forward-returns/**/candidates_with_returns.csv`;
    - `outliers_with_outcomes.csv`, row 7, row 8, and Task 4's extras.

    Filter in the script because `ls-tree` path arguments are prefixes, not globs.

  - The script fails if any path holds a character outside `[A-Za-z0-9._/=+,@-]`. None did on 2026-12-23.
  - Write the result, one path per line, to the main folder's `ml/data/raw-uw-removal-2026-12-23.txt`, and report its line count against the spec's counts.
- [ ] **Step 3: Write the tar** with `git archive --format=tar -o <main>/ml/data/raw-uw-removal-2026-12-23.tar B -- <pathspecs>`.
  - The pathspecs are the five folders plus the explicit non-folder files, which stays well under the command-line limit.
  - `.gitattributes` has `* text=auto` and no `export-ignore` or `export-subst` (checked 2026-12-23). So `git archive` writes text as a checkout would, and the landing check's `hash-object` reverses that.
  - Check that `tar -tf` lists exactly the list's paths: sorted comparison, files only (git archive also writes folder entries).
    - In Git Bash, pass `--force-local`: GNU tar reads `C:/…` or `F:/…` as a remote host.
    - Or run Windows' `tar.exe` from PowerShell.
- [ ] **Step 4: Untrack.** Run `git --literal-pathspecs rm --cached --quiet --ignore-unmatch --pathspec-from-file=<main>/ml/data/raw-uw-removal-2026-12-23.txt`.
  - `--literal-pathspecs` is a git option, not a config override.
  - `--ignore-unmatch` lets the redo below run over paths already untracked.
  - Check: `git diff --cached --name-only --diff-filter=D` lists exactly the list's paths, and the files stay on disk.
- [ ] **Step 5: Add the ignore rules** from spec Phase 2 step 3, each anchored and with a one-line comment naming the spec, plus one rule per folder or file that Task 4 removed.
- [ ] **Step 6: Check the leftovers.** `git ls-files -ci --exclude-standard` lists exactly the spec's expected set: the four `ml/experiments/phase2_early_*_v2.json` files, `ml/experiments/sweeps/20260420T194521Z/acceptance_snapshot.yml`, `data/vix_family_daily.parquet`, and the row-8 candidates Task 4 kept. `git status --short --ignored` shows no removed path as untracked.
- [ ] **Step 7: Gate and commit** `.gitignore` and the removals: `chore(data): Stop tracking raw Unusual Whales data in the public tree`.

**The redo after a rebase.** Until Phase 2 lands, nothing stops another session from adding or changing a file in a removal folder. So when `origin/main` has moved since `B`:

1. Rebase onto `origin/main`. A modify/delete conflict on a removal-set file is resolved as a delete (`git rm --cached <file>`, working copy kept), then the rebase continues.
2. `B` is now the removal commit's new parent. Redo Steps 2–6 against it:
   - Steps 2–3 rebuild the list and the tar;
   - Step 4 untracks any file added since;
   - Step 6 re-checks the leftovers.
3. With the changes staged, run `npm run review`: the commit gate needs a passing seal first. Then fold them into the removal commit with `git commit --amend --no-edit` on this branch.

### Task 7: text that became wrong

**Files:**

- Modify:
  - `CLAUDE.md`, Architecture, `ml/` line. "plots/ is tracked in git: do NOT gitignore it" becomes "plots/ is tracked in git: do NOT gitignore it, apart from the raw per-row outputs .gitignore names".
  - `ml/README.md`, the same rule.
  - `.claude/agents/ml-pipeline-analyst.md`, the same rule.
  - `Makefile`: the header and the `clean` echo.
  - `scripts/eod-flow-analysis/README.md`, "Local runs".
  - `docs/INDEX.md`: both `tmp/README.md` links become plain text.
  - `.gitignore`: the "Lottery Finder backtest (docs/tmp/options-flow-analysis/)" block.
  - `docs/superpowers/specs/2026-10-28-nightly-pipeline-automation-design.md`, owner answer 4. Add one dated line: superseded on 2026-12-23 by `2026-12-23-remove-raw-uw-data-design.md` for the paths in its removal set.
- Local only, outside the commit: `F:/dev/strike-calculator/.codex/agents/ml-pipeline-analyst.toml`, the same rule wording.

- [ ] **Step 1: Make the edits.** Each says what is true after Task 6, in one sentence or less where it can.
- [ ] **Step 2: Check.** `git grep -n -e 'tracked by-day' -e 'add -f docs/tmp' -e 'tmp/README.md'` finds nothing stale outside history-only specs. Report what it still finds and why each hit stays.
- [ ] **Step 3: Gate and commit** by path: `docs: Say which raw outputs stay out of git now that they are untracked`.

### Main session: land Phase 2

- [ ] Review Task 4's decisions. Any non-UW row-level file goes to the owner as an open item and is not removed.
- [ ] Run the Full-tier `code-reviewer` over Tasks 5–7. Fix any findings and re-gate.
- [ ] In the main folder, `git status --porcelain --untracked-files=no -- <Task 6 Step 3's pathspecs>` must be empty.
  - `git status` has no `--pathspec-from-file`; the folder pathspecs keep the command short.
  - `--untracked-files=no` keeps a stray untracked file from causing a needless stop.
  - If the output isn't empty, stop and ask the owner.
- [ ] `git fetch`. If `origin/main` moved since `B`, have the Task 6 implementer run Task 6's redo, then re-review its diff.
- [ ] Push.
- [ ] Decide whether the main folder's copies are gone by asking git, not by reading the log.
  - The fast-forward hook is async (`main-ff-after-push.sh`: `"async": true`, 60 s timeout).
  - It writes nothing when the main folder is already current, for example when another session's push fast-forwarded it first.
  - So, with a background until-loop of at most 3 minutes, wait until `git -C F:/dev/strike-calculator merge-base --is-ancestor <removal commit> HEAD` succeeds. Then read `.claude/main-ff.log` for the record.
- [ ] **If the removal commit is in the main folder's `HEAD`:**
  - extract the tar at the main folder's root. Run tar from that folder with the relative path `ml/data/raw-uw-removal-2026-12-23.tar`, or use `--force-local`;
  - check every listed file with `git hash-object --stdin-paths` against `git ls-tree -r B`, and the count against the list;
  - `git status` stays clean;
  - report the count and any mismatch.
- [ ] **If it is not, after 3 minutes:** do nothing more. The tar is the copy (owner answer, spec Landing step 4). Record in memory `project_repo_packaging_job_search.md` that the main folder's working copies will go at the next fast-forward, and where the tar is.
- [ ] Tell the owner this worktree now holds the removal set as ignored files, so the pruner will refuse it. Ask before removing it.

## Phase 3: raw readings in docs

### Task 8: scrub raw readings from tracked `.md` files

**Files:** `.claude/skills/periscope/SKILL.md`, and the tracked `.md` files the search finds. Start from the survey's Tier A top-15 and runners-up in the main folder's `docs/tmp/uw-exposure-survey-2026-12-23.md`.

- [ ] **Step 1: Search.** Run the spec's Phase 3 patterns over every tracked `.md` with `git grep -n -i -E '<pattern>' -- '*.md'`, one run per pattern. Starting patterns; tune them and say how:
  - OCC symbols: `\b(SPXW?|SPY|QQQ|NDXP?|IWM)\s?[0-9]{6}[CP][0-9]{8}\b`
  - a strike with C/P near a time or a dollar size: `\b[0-9]{3,5}(\.[0-9]+)?\s?[CP]\b.{0,40}(\b[0-9]{1,2}:[0-9]{2}\b|\$\s?[0-9])`, and the same with the two halves swapped
  - a flow word near a dollar amount or a signed K/M/B number: `\b(net flow|ncp|npp|premium|gamma|charm|vanna|gex)\b.{0,30}(\$\s?-?[0-9]|[+-][0-9]+(\.[0-9]+)?\s?[kmb]\b)`
  - Periscope near a per-strike value: `periscope.{0,80}\b[0-9]{4}\b.{0,30}[+-]?[0-9]`

  Save the commands and the hits to `<handoff>/phase3-hits.txt`, and report both.

- [ ] **Step 1b: Keep Railway paths out.** Leave any hit under `uw-stream/` or `sidecar/`, or on a nightly watch path (`nightly/README.md`), out of this commit. List it in the report for a separate push in its window (CLAUDE.md, Deployment). On 2026-12-23 the only such hit was a date, in `uw-stream/README.md`.
- [ ] **Step 2: Read and replace.** Read each hit, and replace each raw reading (named contracts with tape stats, net-flow values on named days, Periscope per-strike readings, cone bounds read off a UW chart) with made-up values under the Global Constraints. Aggregates stay.
- [ ] **Step 3: Add the disclaimer.** Add the right line under each changed file's H1. Run Prettier on the files outside `.prettierignore`.
- [ ] **Step 4: Check.** Re-run the Step 1 search. Every remaining hit is listed in the report as aggregate, already made up, or not UW, with a reason.
- [ ] **Step 5: Gate and commit** by path: `docs: Replace raw UW readings in docs and the periscope skill with made-up values`.

### Main session: land Phase 3

- [ ] Read each changed file for a leftover raw reading. The tier is None, but this check isn't optional. Then push.

## Phase 4: synthetic rows in the Take-It parity fixture (owner read)

New worktree `.worktrees/takeit-synthetic-fixture`, branch `test/takeit-synthetic-fixture`, cut from `origin/main` after Phase 3 lands.

### Task 9: the synthetic-row generator and the new fixture

**Files:**

- Modify:
  - `ml/src/takeit/generate_parity_fixture.py` (owner read);
  - `ml/tests/fixtures/takeit_parity_fixture.json` (regenerated; same path, file name and JSON shape);
  - `api/__tests__/takeit-score.parity.test.ts` (docstring only);
  - Create: `api/__tests__/takeit-parity-fixture-shape.test.ts`. A test of the generator's row rules that needs no bundle, so it runs in the gate and in CI; the parity test skips there. A vitest, so `ci.yml`'s named list of ml test files needs no change.
  - `docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md` (Resolved Decisions item 5: one dated line, superseded by synthetic rows).
- Local only: copy `F:/dev/strike-calculator/ml/data/takeit/` into the new worktree's `ml/data/takeit/`. It is ignored, so it is never committed.

**Interfaces:**

- Consumes: `{alert}_classifier.joblib` (`model`, `calibrator`, `feature_cols`, `top_tickers`) and `{alert}_classifier.json` (`version`, `categorical_cols`, `isotonic.x_thresholds`).
- Produces: the fixture `{ lottery, silentboom }`, each `{ alert_type, bundle_version, n_rows, rows: [{ features, expected_prob_raw, expected_prob_calibrated }] }`.

- [ ] **Step 1: Derive the null groups.** From the current fixture (structure only: which columns are null together, and how often), write the null groups as constants in the generator. Report them as column names and rates, with no values.
- [ ] **Step 2: Rewrite the generator** to build synthetic rows under the spec's Phase 4 rules:
  - exact `feature_cols`;
  - one-hot groups from `categorical_cols` plus `ticker_bucket`:
    - at most one active column per categorical group, with at least one all-zero row per group;
    - exactly one active `ticker_bucket_*` column;
  - the null groups, with nulls added to silent-boom;
  - values near the model's split thresholds;
  - a candidate pool scored to cover both knot ends, an even spread of knots and the clip region;
  - a fixed seed, and at least 50 rows per alert type.

  Expected values come from `model.predict_proba(...)[:, 1]` then `calibrator.transform`, never from the JSON. The generator stops reading the training parquet.

- [ ] **Step 2b: Write the shape test**, `api/__tests__/takeit-parity-fixture-shape.test.ts`. It reads the tracked fixture, and for each alert type asserts:
  - `n_rows === rows.length`, and `rows.length >= 50`;
  - every row has the same feature keys;
  - exactly one `ticker_bucket_*` column is 1 in each row;
  - for each categorical group, at most one active column per row, and at least one row with all zero. Hard-code the group list in the test from the current bundle's `categorical_cols`. Fail with the column's name if a one-hot column belongs to no listed group;
  - silent-boom has at least one null, and lottery has each hard-coded null group;
  - every `expected_prob_raw` and `expected_prob_calibrated` is a finite number in [0, 1].

  Write it first and watch it fail on the current fixture (silent-boom has no nulls today).

- [ ] **Step 3: Regenerate.** From the worktree root, run `F:/dev/strike-calculator/ml/.venv/Scripts/python -m ml.src.takeit.generate_parity_fixture`, the CLI the generator's docstring gives. `DATA_DIR` (`ml/data/takeit`) and `FIXTURE_DIR` (`ml/tests/fixtures`) are relative to the working folder, which is why the bundle is copied in. Report the row counts and the knot coverage: how many knots have a row near them, and the number of clip-region rows.
- [ ] **Step 4: Run the parity test where the bundle exists, and the shape test.** Run `npx vitest run api/__tests__/takeit-score.parity.test.ts api/__tests__/takeit-parity-fixture-shape.test.ts`. Expected: every test PASSES, none skipped. Report the count. A skip means the bundle copy is missing: fix that and run again.
- [ ] **Step 5: Docstrings and the spec line,** then gate and commit by path: `test(takeit): Build the parity fixture from synthetic rows instead of real fires`.

### Main session: Phase 4 owner read

- [ ] Run the Strict-tier `code-reviewer` on Sonnet, and re-review every fix until it returns `pass`.
- [ ] Show the owner one message:
  - what the generator does today and what it will do, with one example row described in words;
  - what goes wrong if it's mistaken (the parity test passes while the TypeScript scorer drifts from Python);
  - the generator diff.
- [ ] Hold the branch until the owner says yes. Then push, and confirm the deploy statuses.
