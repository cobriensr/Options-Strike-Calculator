# uw-stream push guard

**Goal:** refuse a local push to `main` that changes a file under `uw-stream/` outside the CME futures break, the way `.githooks/pre-push` already refuses a nightly image change during the nightly run.

**Status:** APPROVED by the owner, 2026-12-22, after two adversarial reviews; built and shipped, 2026-12-23 (see "As built" at the end). Owner request, 2026-12-22: "add the pre-push hook for the uw-stream window". Owner decisions, 2026-12-22, after review 1:

- The allowed time ends at 16:45 CT, not 17:00.
- A Claude push that sets either override needs the owner's go each time.

## Why

The owner rule (CLAUDE.md, Deployment, 2026-12-22) is to push `uw-stream/` changes only in the CME futures break: 16:00–17:00 CT on a weekday, or from Friday 16:00 to Sunday 17:00 CT. Railway redeploys uw-stream on any change under its watch path, `uw-stream/**` (docs/DEPLOYMENT.md, "Railway"), a README included. A redeploy drops every socket, and the new process starts each futures bar afresh. So outside the break, the handoff minute is stored short. On 2026-12-18, Railway deploy 4e6d2f7e left ES's 15:02 CT bar at 74% of its volume. That push held about 30 commits, the last of them `c70779e2c`, which changed `uw-stream/README.md` and `uw-stream/src/utils/numbers.py`. Today the rule lives only in prose. A session that forgets it, or reads an older copy, ships a short bar.

## Goals

- A push to `main` that changes any path under `uw-stream/` is refused unless it is made between 16:00 and 16:45 CT on a weekday, or between Friday 16:00 and Sunday 16:45 CT. The 15 minutes before the 17:00 reopen leave room for the build and the old process's drain. The message names the paths, both windows and the override.
- An override for one push, `UW_STREAM_PUSH_WINDOW_OK=1`, for the rule's own exception: a fix for a broken live feed goes out at once. A Claude session uses either override only with the owner's go for that push (see "The override").
- Both guards see every file a pushed commit changes, a merge's included (see "The paths"). This also closes the nightly guard's known gap. On 2026-11-22, a push of `7dd131e4d`, a merge of main into a branch, redeployed nightly through it (owner memory `merge-commit-railway-redeploy`, "Queued fix").
- Otherwise the nightly guard keeps its window and its override. Its refusal gains the owner's-go wording (see "The override").

## Non-goals

- **CME holidays.** The guard reads a weekly clock only. On a holiday that closes the market early (12-24) or all day, it refuses a push the rule would allow, and the override covers that. It never allows a push the rule forbids: every holiday schedule keeps the 16:00–17:00 CT break closed.
- **The sidecar rule** (push after 15:00 CT). It is a different rule on a different folder. It could join later as a third guard (see Approaches).
- **Pushes that are not local.** A GitHub merge, a Dependabot PR applied on GitHub, or `railway up` never runs the hook. The same holds for the nightly guard.
- **The Railway watch path itself.** It lives in Railway's service settings, not in the repo, so no test can read it. The guard holds the prefix as a constant, and its doc comment says it must follow the service's watch path.

## Approaches

1. **A second guard module that copies the nightly guard's git code.** Rejected. About 80 lines would be duplicated: parsing git's pre-push stdin, the `remote..local` and new-branch diffs, the unfetched-remote error. Those exist to be right once.
2. **Shared push-path code, two guards, one entry (picked).**
   - The "what does this push change on main" code moves out of `nightly-push-window.mjs` into its own module.
   - Each guard keeps its own window and path rule.
   - One entry reads git's stdin once and runs every guard.
3. **One generic guard driven by a table of services.** Not now. The two rules share nothing past the push paths.
   - Nightly derives its paths from `nightly/Dockerfile` and its window from a UTC clock.
   - uw-stream has a fixed prefix and a weekly Central-time calendar.
   - A table would only hold two unlike rows. If the sidecar rule ever joins, the entry's guard list (approach 2) is where it goes.

## Design

### The window (`inBreak`)

Read the clock in `America/Chicago` through `Intl.DateTimeFormat('en-US', …).formatToParts` (weekday, hour, minute, second, `hourCycle: 'h23'`), never through a fixed offset, so CST and CDT both hold. The locale is pinned to `'en-US'` because the weekday names depend on it. Milliseconds come from the `Date` itself, since Chicago's offset is whole minutes. The push is **allowed** when one of these is true:

- Monday to Friday, from 16:00:00.000 up to, not including, 16:45:00.000;
- Friday from 16:00 on;
- all of Saturday;
- Sunday up to, not including, 16:45.

Every other time is blocked. The edges are exact to the millisecond. 16:45 is the owner's pick (2026-12-22). The guard sees the push, but the socket handoff comes later: about 1–2 minutes for a code push on 12-18, plus up to the 40 s drain (`RAILWAY_DRAINING_SECONDS`), and longer for a `requirements.txt` rebuild. A push at 16:59 could hand off after the 17:00 reopen and leave that bar short. Examples:

- Tue 15:59:59.999 CT is blocked.
- Tue 16:00 is allowed.
- Tue 16:44:59.999 is allowed.
- Tue 16:45 is blocked, and so is Tue 16:59.
- Fri 16:45 is allowed.
- Fri 23:00 is allowed.
- Sun 16:44:59.999 is allowed.
- Sun 16:45 is blocked.
- Sat 00:00 is allowed.
- Sun 23:59 is blocked.
- Mon 00:00 is blocked.
- Both DST change Sundays (2026-03-08 and 2026-11-01) give the same Sunday-evening answer.

### The paths

A changed path is guarded when it starts with `uw-stream/`. That is the watch path, not the image's COPY list: Railway redeploys on any file there, README and tests included.

Paths come from the shared module's `pushedPaths`. In Phase 2 it gains a per-commit list on top of today's tree diff, and both guards use it:

- Only lines that push to `refs/heads/main` count. A deletion adds nothing.
- The commits are `remote..local` when main exists on the remote, and `origin/main..local` when the remote has no main.
- The paths are the union of two lists, with each path kept once:
  - **Today's tree diff:** `remote..local`, or `origin/main...local` for a new main.
  - **Each pushed commit's diff against its first parent:** `git log --format= --name-only --no-renames -z --diff-merges=first-parent <range>`.
- What the per-commit list adds:
  - A merge of main into a branch shows everything main brought in. The tree diff `remote..local` hides that (`7dd131e4d`: 22 `nightly/` paths against its first parent, 0 in the tree diff).
  - An edit and its revert in one push both count, though the tree diff would be empty.
- What the tree diff keeps:
  - A force push that drops a remote commit. The dropped commit is not in `remote..local`, but its files change on main.
  - A merge whose tree takes the branch's side (`-s ours`, or a conflict resolved to the branch). Its first-parent diff is empty, but main loses changes.
- Because the union includes the old tree diff, no push the guards refused before gets through.
- `pushedPaths` returns `{ paths, hasMerge }`. `hasMerge` is true when a pushed commit has more than one parent.
  - A refusal with `hasMerge` adds one line: "If these paths came in through a merge of main, rebase onto origin/main instead of merging, and push again."
  - Rebasing leaves only the branch's own commits, so the push no longer carries main's `uw-stream/` changes. The merge workflow is the owner's choice to save CPU (memory `merge-commit-railway-redeploy`), and that memory names the rebase as its remedy.
- `--no-renames`, so a file moved out of `uw-stream/` counts under both names. `-z`, so odd names come through unquoted.

How Railway itself reads a merge or a revert inside one push is unchecked beyond the 11-22 incident. Taking the union makes the guard refuse whenever any reading would redeploy.

### Failure behaviour

These match the nightly guard:

- The bypass and the clock are checked first. A push in the break, or with the override, reads neither git's lines nor the repository.
- Outside the break, a push the guard cannot read is refused. That covers a malformed stdin line, a git failure, and a remote main this clone has not fetched. The unfetched case leads with `git fetch origin`.
- Every refusal ends by naming `UW_STREAM_PUSH_WINDOW_OK=1` and when it may be used: "only with the owner's go for this push: a fix for a broken live feed, or a holiday when the market is already closed".
- Only the exact value `1` is the bypass.

### The override

Owner decision, 2026-12-22: a Claude session sets either override only with the owner's go for that push. Prose alone does not hold that, so two settings enforce it, one for each permission mode:

- **Default mode: a prompt.** `.claude/hooks/no-verify-guard.sh` (local-only, PreToolUse on Bash and PowerShell) gains a third rule. A command that sets `NIGHTLY_PUSH_WINDOW_OK` or `UW_STREAM_PUSH_WINDOW_OK` gets `permissionDecision: "ask"`, with a reason that names the variable. The owner sees a prompt and approves or denies that one push.
  - "Sets" means an assignment at the start of the command, or right after `;`, `&&`, `||`, `|`, a newline, `env ` or `export `, and PowerShell's `$env:VAR =` anywhere.
  - The match ignores case, because Windows env names do: in Git Bash, a lower-case assignment reaches node as the upper-case name. Rule 2 already matches `GIT_CONFIG_*` in either case, for the same reason.
  - A command that only names the variable passes without a prompt: a `grep`, a `cat` of a file, or a `git commit -m "…"` whose text mentions it mid-line. That follows the hook's existing rule 1, which matches the flag `--no-verify` and not the bare words.
  - A multi-line message with a line that starts with the assignment, such as a heredoc commit body, gets a prompt it did not need. That is accepted, and documented in the hook's header.
  - The shell tools keep no environment between calls (Bash and PowerShell tool descriptions: shell state does not persist). So one approved override cannot carry over to a later push.
- **Auto mode: a soft deny.** The hook's own header records that auto mode may settle an "ask" without showing a prompt (owner, 2026-10-29). So `autoMode.soft_deny` in `~/.claude/settings.json` gains one entry, worded as its own action: "a shell command that sets NIGHTLY_PUSH_WINDOW_OK or UW_STREAM_PUSH_WINDOW_OK (skips a push-window guard; needs the owner's go for that override, separate from any go to push)".
  - An action on that list is blocked unless the owner asks for that specific action. In practice the session asks in an AskUserQuestion dialog and pushes after a yes.
  - The list has three project entries today. Besides prod `railway run` and destructive Vercel commands, there is "git push to classifier-production-e873 / production Railway deploy triggers for this project".
  - A push to main that touches `uw-stream/` is such a trigger. So in auto mode every uw-stream push already needs the owner's go, in the break or out of it.
  - The new entry does not replace that one. It makes the override a second, separate yes: a go to push in the break is not a go to skip the guard.
  - This spec leaves the existing entry as the owner wrote it.
- The nightly guard's refusal gains the same "with the owner's go" wording (Phase 4b). Its last line still contains `NIGHTLY_PUSH_WINDOW_OK=1`, which the nightly test checks.
- CLAUDE.md does not name either variable. The refusal and the guards' READMEs do.

### The entry

- `.githooks/pre-push` execs `scripts/pre-push.mjs`. That entry calls `main` in `scripts/_lib/pre-push.mjs`.
- `main` reads git's stdin once, then runs every guard in `PUSH_GUARDS` order (nightly, then uw-stream). It runs all of them even after one refuses, so one push shows every reason.
- It returns 1 when any guard refused. A guard that throws counts as a refusal: the entry prints `pre-push: <guard name> failed (<message>); push refused` and still runs the next guard.
- Each guard's `main` takes the stdin text (`pushText`), not a stream.
- `scripts/nightly-push-window.mjs` is deleted; the hook was its only caller.
- With no node on the PATH, the hook keeps skipping with one stderr line, now `pre-push: node not found, push window guards skipped`.

### Test discipline

- **Clock.** A test that pushes through the real `.githooks/pre-push` must fix the clock with `FIXED_NOW_MS` (`clock-preload.fixtures.mjs`), as the nightly tests do. Otherwise its result depends on the time of day once both guards run.
  - Today the only push through that hook outside the nightly test is in `scripts/_lib/private-content.hook.test.mjs`: "still gives the ref lines to the hooks folder pre-push…". It already fixes the clock, at Tue 03:00 CT, and changes no `uw-stream/` path.
  - That file's other pushes go through the push-scan config hook only. `makePushRepo` does set `core.hooksPath`, to the scratch main folder's own `.githooks`, which holds the push-scan wrapper and no `pre-push` file, so a push through it runs no hooks-folder hook.
- **Bypass variables.** Every test that pushes through the hook drops both bypass variables from the child's environment: `cleanEnv(…, ['NIGHTLY_PUSH_WINDOW_OK', 'UW_STREAM_PUSH_WINDOW_OK'])`. A shell that happens to export either one must not turn a "refused" case green.
  - Two files drop only `NIGHTLY_PUSH_WINDOW_OK` today, and Phase 4b adds the other variable to both:
    - the nightly test's real-hook block;
    - `scripts/_lib/private-content.hook.test.mjs`, in "still gives the ref lines to the hooks folder pre-push…".

## Phases

Each phase ships on its own and passes `npm run review`. None touches `uw-stream/`, so none waits for the break.

### Phase 1: move the push-path code (refactor, no behaviour change)

- Create `scripts/_lib/pushed-paths.mjs`. Move into it, unchanged, from `scripts/_lib/nightly-push-window.mjs`:
  - `pushedPaths(pushText, env)` and `UnfetchedRemoteError`;
  - their helpers `parsePushLine`, `isZeroOid`, `changedPaths`, `OBJECT_ID`, `DEPLOY_REF` and `NEW_BRANCH_BASE`.
- Modify `scripts/_lib/nightly-push-window.mjs` to import them. Its `main` keeps the `stdin` stream in this phase.
- `scripts/_lib/nightly-push-window.test.mjs` passes unchanged. It drives this code through `main` against real git, so it is the shared code's coverage.

### Phase 2: count every pushed commit (closes the merge gap)

- Modify `scripts/_lib/pushed-paths.mjs` to add the commit list to the tree diff and return `{ paths, hasMerge }`, as described in "The paths" above.
- Modify `scripts/_lib/nightly-push-window.mjs`:
  - read `.paths`;
  - add the rebase line to a refusal when `hasMerge` is true.
- Modify `scripts/_lib/nightly-push-window.test.mjs`. Add, inside the nightly window:
  - a merge of main into a branch, where main's side touched `nightly/src/`, is refused; the refusal names that path and carries the rebase line;
  - an edit to an image file and its revert, in one push, is refused;
  - a force push that drops a remote commit which touched an image file is refused;
  - two commits that touch the same file list it once;
  - a merge whose main side touched no image file is let through.
- Every existing case stays green.

### Phase 3: the uw-stream guard (not yet wired)

- Create `scripts/_lib/uw-stream-push-window.mjs`, exporting `inBreak(now)`, `touchedStreamPaths(changed)` and `main({ pushText, env, now })`.
- Create `scripts/_lib/uw-stream-push-window.test.mjs`. It covers:
  - the window table above, with both DST Sundays and a date written in another zone;
  - the prefix: `uw-stream/README.md` is guarded; `uw-streamer/x` and `docs/uw-stream/x` are not;
  - `main` against a scratch repo, outside the break:
    - a range, a new branch, a merge (its refusal carries the rebase line), a force push that drops a `uw-stream/` commit, a deletion, a rename out of `uw-stream/`, and a non-main ref;
    - an unfetched remote, a malformed line, and a git failure (a new main with no `origin/main`);
    - the refusal lists five paths, then "and N more";
    - no environment value appears in any message;
  - the bypass: only `'1'` passes; `'0'`, `'true'` and `''` still block;
  - in the break, `main` reads no lines.
- Modify `vitest.scripts.config.ts` to add the test to `SCRIPTS_SPAWN_TEST_FILES`.

### Phase 4a: the nightly guard takes text

- Modify `scripts/_lib/nightly-push-window.mjs` so that `main` takes `pushText`.
- Modify `scripts/nightly-push-window.mjs`, the old entry, so that it reads stdin and passes the text. It is deleted in 4b.
- Modify `scripts/_lib/nightly-push-window.test.mjs`: `runMain` passes text.

### Phase 4b: wire both guards into the hook

- Create `scripts/pre-push.mjs` and `scripts/_lib/pre-push.mjs`. `PUSH_GUARDS` runs nightly, then uw-stream.
- Create `scripts/_lib/pre-push.test.mjs`. It covers:
  - every guard runs even when the first refuses;
  - the entry exits 1 when either guard refuses;
  - a guard that throws counts as a refusal, and the next guard still runs. Make it throw with `vi.mock` of the guard's module, not with a `guards` parameter on `main` (R3);
  - the hook-file checks, moved here from the nightly test: the shebang, the `exec` line, the node-missing line, and mode 100755;
  - real pushes through the hook, with `FIXED_NOW_MS` and both bypass variables dropped:
    - a `uw-stream/` change outside the break is stopped, and main does not move;
    - the same change is let through in the break;
    - the same change is let through with the override;
    - one push that changes both `nightly/src/` and `uw-stream/`, at a time inside the nightly run and outside the break, prints both refusals.
- Modify `scripts/_lib/nightly-push-window.mjs`: the refusal's last line gains the owner's-go wording and keeps `NIGHTLY_PUSH_WINDOW_OK=1`.
- Modify `scripts/_lib/nightly-push-window.test.mjs`:
  - the hook-file block moves out;
  - the node-missing real-push test expects the new line;
  - the real-hook block drops both bypass variables.
- Modify `scripts/_lib/private-content.hook.test.mjs`: the one push through `.githooks` drops both bypass variables.
- Modify `.githooks/pre-push`: the new `exec` target, the new skip line, and a header comment that names both guards. Delete `scripts/nightly-push-window.mjs`.
- Modify `vitest.scripts.config.ts` to add `pre-push.test.mjs` to `SCRIPTS_SPAWN_TEST_FILES`.
- This phase touches 9 files, over the 5-file guideline, which the owner treats as soft. The hook change, the new entry and the deletion of the old one only work together, and the rest are their tests.
- `scripts/_lib/gate-plan.mjs` keeps its `.githooks/pre-push` rule as it is. `.githooks/**` is already in the scripts area, which runs every `scripts/_lib/` test. A gate-plan edit would make the gate run everything (`gate-plan` is in `GATE_LIB_PREFIXES`) and add no coverage. Only the rule's `why` text, "checks the hook file and its mode", goes stale; Phase 5 fixes it.

### Phase 5: docs

Already shipped, 2026-12-22, owner's request: the 16:45 wording.

- `2c3fd01f8` changed CLAUDE.md, `docs/DEPLOYMENT.md` and the Tier 2 plan and spec.
- The local-only history (`84595af`) changed the two skills.
- Memory was updated.

This phase adds:

- `CLAUDE.md`, Deployment, the uw-stream line: append "A pre-push hook enforces it." The override is not named there (see "The override").
- `docs/DEPLOYMENT.md`, the same paragraph: one sentence naming the hook.
- `nightly/README.md`, "Push guard":
  - the entry's new name;
  - merges are now counted;
  - the override needs the owner's go.
- `scripts/README.md`, "Push scan setup": the line that calls the hooks folder's `pre-push` "the nightly window check" now names both guards.
- `.github/workflows/ci.yml`: the paths-filter comment that names `nightly-push-window.test.mjs` as the test that runs the real hook names `pre-push.test.mjs` too.
- `scripts/_lib/clock-preload.fixtures.mjs`: its header comment names the uw-stream break and the new test file.
- `scripts/_lib/gate-plan.mjs`: the `why` text of the `.githooks/pre-push` rule. This edit makes this phase's gate a full one. It goes last for that reason.
- This spec's open question 3: its last sentence, corrected once the push-scan-from-origin-main spec landed.
- `uw-stream/README.md` is not part of this phase, because an edit there redeploys. Its 16:00–17:00 wording sits in the held commit `a45823aae` (branch `docs/uw-stream-push-window`), which is not pushed yet. That commit moves to 16:45 before it goes out, in the break.
- This phase touches 7 files, all docs or comments, over the 5-file guideline, which the owner treats as soft.

### Phase 6: the override needs the owner's go (local-only)

- `.claude/hooks/no-verify-guard.sh`: rule 3, as described in "The override". It returns "ask", not "deny", with a reason naming the variable.
- `.claude/hooks/tests/no-verify-guard.test.mjs`. It covers:
  - the forms that set the variable (`VAR=1 git push`, `export`, `env`, `$env:`) each ask;
  - a `grep` or `cat` that names the variable passes;
  - rules 1 and 2 are unchanged.
- `~/.claude/settings.json`: one `autoMode.soft_deny` entry, made through the `update-config` skill.
- These files are local-only. They commit to the local-only `.claude` history (`git --git-dir="$HOME/.claude/config-history/strike-calculator-dotclaude.git"`), or for `settings.json`, to no history at all. This phase can ship before or after the others. It should land no later than Phase 4b, so the refusal never names an override that nothing guards.

## Data dependencies

None: no table, migration, env var in `env.ts`, or API. `UW_STREAM_PUSH_WINDOW_OK` is read only by the hook, from the shell that pushes. Like `NIGHTLY_PUSH_WINDOW_OK`, it goes in no `.env` file and in no `docs/ENVIRONMENT.md` table. Nothing deploys it.

## Constants

- `WATCHED_PREFIX = 'uw-stream/'`
- `BYPASS_ENV = 'UW_STREAM_PUSH_WINDOW_OK'`
- `ZONE = 'America/Chicago'`
- Allowed: Monday to Friday 16:00 to 16:45, plus Friday 16:00 to Sunday 16:45. End times are exclusive. The 16:45 end was the owner's pick on 2026-12-22.
- `MAX_PATHS_SHOWN = 5`, the same as nightly.

## Open questions (default picks)

1. **Holidays.** Default: leave them out. The guard can only over-refuse on a holiday, and the override covers it, with the owner's go.
2. **Sidecar.** Default: not in this work. If wanted, it becomes a third guard in `PUSH_GUARDS`, with its own spec line.
3. **A checkout cut before the hook lands runs its old `pre-push`.** Git runs the hook file in the working tree of the checkout that runs `git push`. A push to main must fast-forward `origin/main`, which by then holds the new hook. So a worktree that rebases or merges before pushing its HEAD already runs the new hook. The gap is a push of a ref other than the checked-out HEAD from an old checkout. Default: accept it, as the nightly guard does. A shared config hook, like the push scan, would cover it. The push-scan-from-origin-main spec (2026-12-22) shows such a hook can run `origin/main`'s copy instead of the main folder's, and the owner kept this default anyway (2026-12-22).

Decided after review 1 (owner, 2026-12-22):

- **Who may set the override:** only with the owner's go, each time. See "The override" and Phase 6.
- **When the window closes:** 16:45 CT, on the weekday edge and the Sunday edge. See "The window".

## As built

Commits by phase:

- Phases 1 and 2: `905de7d6b`, `3a8b924a0`, `08fcbf192`.
- Phase 3: `8536fb315`, `da1e19fff`.
- Phase 4a: `dc354d12b`.
- Phase 4b: `de47aee37` (the feature) and `be5111435` (its review fixes).
- Phase 5: three commits: `7c125bc0b`, the rename of `pushedPaths`' parameter to `pushText`; `90a323c4b`, the docs commit that adds this section; and `dcc25ad65`, which marks this spec shipped and untangles the gate-plan rule's wording.
- Phase 6: local-only. The hook and its test are in the local-only `.claude` history and the soft-deny entry is in `~/.claude/settings.json`, so it has no public SHA.
- Final review fixes, 2026-12-23, three commits, named by subject: "Count a pushed root commit whatever log.showRoot says" (`commitPaths` gains `--root`, so `log.showRoot=false` cannot drop an orphan history's root commit from the list); "Print the uw-stream push window in ASCII" (the refusal says "16:00 to 16:45 CT", not an en dash, which a Windows PowerShell 5.1 console on an OEM code page garbles); and the docs commit after them, "Say which module reads the hook's stdin and record the final review fixes" (the nightly guard's header, and the two corrections above: Phase 5's commits and `makePushRepo`).

Where the build differs from the text above:

- Phase 4a: nightly's `main` is synchronous. It had awaited only the stream read, which the entry now does.
- Phase 4b: a stdin that cannot be read refuses the push, in or out of either window, with one `pre-push:` line, and runs no guard. "The entry" does not say this. It is recorded here so it is not later undone as an oversight.
- Phase 4b touched 11 files, not the 9 its section counts: a shared test fixture (`push-repo.fixtures.mjs`) and a comment-only fix in `uw-stream-push-window.test.mjs`.
- Phase 5: the docs commit touches 9 files, not 7: `gate-plan.test.mjs` and this spec's status lines are the two more. Its `.githooks/pre-push` rule in `gate-plan.mjs` also gains `pre-push.test.mjs` in `tests`, not only a new `why`. Phase 4b left `tests` alone to avoid a full gate, and that reason went once this phase edited the file anyway.
- Phase 6: `env` and `export` count only at the start of a command, or after assignment, `env` or `export` words. That is narrower than "right after `env `" on purpose, so a message that mentions such an assignment mid-sentence gets no prompt. The hook's header lists the known gaps (a command before `env`, such as `sudo`; quoted names; `eval`).
- Phase 6: the current Claude Code docs (checked 2026-12-23) say a hook's "ask" normally reaches the prompt in auto mode, which "The override" says it may not. The soft-deny entry stays as a second guard.
