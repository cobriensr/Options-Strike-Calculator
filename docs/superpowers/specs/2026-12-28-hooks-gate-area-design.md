# A gate area for the Claude Code tooling

**Goal:** a commit that changes only the Claude Code tooling (`.claude/hooks/`, `.claude/scripts/`, `.claude/settings.json`) stops paying for a full gate, keeps every check that full gate gives it today, and gains a syntax check of every hook before it can go live.

**Status:** APPROVED by the owner on 2026-12-28, in two answers:
- About 00:35 CT: option 1, a Prettier check in the small lane, with the open questions at their defaults. That approval is the narrow exception to small-lane decision 4.
- About 01:35 CT: "Add a syntax check" beside Prettier (Decision, "The owner's second decision"). That widens the exception to the syntax check.

The spec had two reviews, the most allowed. The Design for both answers was written after review 2, so the build's code review is its check.

## Facts (code read 2026-12-28, at `c36b1fe21`)

**These files are in no area.** `classifyPath` in `scripts/_lib/gate-plan.mjs` returns `unknown` for `.claude/hooks/no-verify-guard.sh`, `.claude/hooks/tests/x.test.mjs`, `.claude/scripts/x.mjs`, `.claude/scripts/weekly-review/lib/x.mjs` and `.claude/settings.json` (checked by calling it). `buildPlan` makes any plan with an `unknown` path full. `gate-plan.test.mjs` pins `.claude/settings.json` as `unknown`. Some files there are already in an area: the tracked Markdown under `.claude/` (`agents/*.md`, `README.md`, the periscope skill) is `docs`, and `.claude/hooks/env-shell-guard.py` is `python` through `*.py`.

**What a full gate checks in them today:**

| Check | Reads these files? |
|---|---|
| type-check | No. They are in no tsconfig (the comment on the `.claude` entry in `eslint.config.ts`'s ignores says so) |
| ESLint | No. `eslint.config.ts` ignores `.claude` |
| Prettier | Yes, and it is the only local check that can stop a bad one. `review:steps` runs `prettier --write` over `**/*.{ts,tsx,js,jsx,mjs,cjs}`. `.prettierignore` leaves out only `.claude/skills` and `.claude/worktrees`, so it reaches the 83 tracked JS files under `.claude/hooks/` and `.claude/scripts/`. It exits non-zero on a file it can't parse |
| Vitest | No. Searching every test file under `api/__tests__`, `src` and `scripts/_lib` for `.claude/(hooks\|scripts\|settings)` finds only `api/__tests__/vercel-ignore-command.test.ts` (made-up files with those names in a scratch repo) and the `gate-plan.test.mjs` row above. Nothing under `api`, `src`, `scripts` or `e2e` imports a `.claude` file |
| The hook tests | Never. `package.json` runs none of them (`.claude/README.md`, "Running the tests"). Only CI's `Hook Tests` job (`hooks` in `.github/workflows/ci.yml`) runs `.claude/hooks/tests/*.test.mjs`, on Linux, after the push and outside the Deploy Gate. `.claude/scripts/tests/` and `.claude/scripts/weekly-review/tests/` run nowhere automatically |

**The pre-commit format step does not stand in for that Prettier pass.** `scripts/format-staged.mjs` formats the staged JS and TS, but it always exits 0, including on a file Prettier can't parse. It also skips a `git commit -- <paths>`, which is the `commit` skill's usual form for a file that is entirely yours (its header says both).

**A bad tooling file that reaches main breaks the app pipeline.** CI's `checks` job runs `prettier --check` over the same glob on every push to `main`. The `app` job needs `checks`, and the Deploy Gate needs `app` (`ci.yml`). Every local plan that runs Prettier (full, `app`, `scripts`) copies that whole-repo segment from `review:steps`. So an unparseable or unformatted `.claude/**/*.mjs` on `main` would:
- turn CI red;
- hold every app deploy until someone fixes it;
- fail other sessions' gates at their Prettier step once they rebase.

**A guard file that can't be parsed turns itself off.** Several `.mjs` guards fail open. `.claude/hooks/readonly-agent-guard.sh` says "Fails open, and always exits 0" and runs its `.mjs` with `2>/dev/null; exit 0`. `.claude/settings.json` registers `claim-gate.mjs` and seven more hooks with `"onFailure": "continue"`. So a syntax error in one of them doesn't fail loudly: the guard stops guarding in every session once `main-ff-after-push` brings it into the main folder. Today the full gate's Prettier pass stops that file before its commit. The `.sh` guards have no local check today. Options 1 to 4 add none; the owner's second decision adds one.

**A pushed hook is live within seconds, and CI tests it minutes later.**
- Every hook in `.claude/settings.json` runs from `$CLAUDE_PROJECT_DIR`. For a session started in the main folder, that is the main folder.
- `main-ff-after-push.sh` fast-forwards the main folder to `origin/main` right after any push.
- CI's Hook Tests job starts after the push and sits outside the Deploy Gate. Its test step took 2 min 11 s on run 52241396790 (2026-12-28).
- Nothing waits on that job, and hooks don't deploy through Vercel anyway.

**Prettier reads only the JavaScript hooks.** Of the 26 tracked files directly in `.claude/hooks/`, 21 are bash, 1 is Python (`env-shell-guard.py`) and 4 are `.mjs`. Prettier's glob takes only the `.mjs`.

**What a broken hook does.**
- **Bash on a syntax error:** bash exits 2, after running the lines before the error. `bash -n` exits 2 without running anything. Checked with a made-up script with a stray `fi`, 2026-12-28.
- **How Claude Code reads exit 2:** for a PreToolUse hook, exit 2 means "block this call". This is unverified end to end: no real hook was broken to watch it.
- **Two hooks block when they fail:** `onFailure: "block"` is set on `env-guard.sh` (Edit, Write) and `env-shell-guard.sh` (Bash, PowerShell). This has happened: on 2026-12-28 at about 01:40 CT, under a gate's load, `env-shell-guard.sh` timed out and this session's Bash calls were refused with "timed out; blocking because onFailure is "block"".
- **So a typo in `env-shell-guard.sh`:** it would most likely refuse every shell command in every main-folder session, including the commands that would push a fix. A typo in a fail-open guard switches the guard off instead (above).
- **The Python hook:** `env-shell-guard.sh` runs `env-shell-guard.py` with `python3 -I -S -X utf8`. When Python fails, every command that looks like it touches `.env` gets an "ask".

**The gate's chain runs under Git Bash.** On Windows, npm runs `review:steps` under Git Bash, not WSL. `chainShell` in `scripts/_lib/review-gate.fixtures.mjs` mirrors that: `npm_config_script_shell`, else `C:\Program Files\Git\bin\bash.exe`. So `bash` inside the chain is the bash the hooks run under.

**`review:steps` is pinned against CI.**
- `scripts/_lib/ci-split.test.mjs` pins it at eleven segments, from `clear` to `seal`.
- The same file maps segments 2–6 to the `checks` job's steps, 7 to the shards, 8 to `app` and 10 to the `scripts-vitest` job.
- `gate-plan.test.mjs` pins that a full plan's chain is `review:steps` verbatim.

**What Prettier costs** (`2026-12-23-gate-small-lane-design.md`, "What tsc, ESLint and Prettier cost a small plan", quoting the gate-tiers "As built" notes): 41.3 s on a cold cache and 2.0 s warm; 34 s uncached on 12-23. It is one thread, so beside a full gate it adds about one busy core.

**The small lane keeps lint stages out by decision.** `isSmallPlan` lets into the lane only plans whose stages are Vitest stages and the seal. The small-lane spec's decision 4 says "No tsc, ESLint or Prettier in the lane until the `app` tier exists". The owner revisited it on 12-25, after the `app` tier shipped, and kept them out until the lane's real hold times are known.

**The precedent for a Prettier ignore, and where it differs.** `2026-12-05-ci-test-split-design.md`, "Folders the local gate never formats", took the JS and TS under `docs/`, `pine/`, `ml/` and `nightly/` out of Prettier's reach, because their plans run no JS checks. Its premise was that "nothing formatted or linted today stops being": no tracked JS sat in those folders. Here, 83 tracked JS files that get edited would stop being formatted. `format-staged`, `npm run format` and editors all honor `.prettierignore`. That spec left `none` out only because "no JS or TS sits under `.github/`", and `scripts/_lib/ci-split.test.mjs` keeps that exemption.

**What it costs today.** A full gate takes about 12 minutes on a quiet box and 23 on a busy one (`2026-12-04-gate-tiers-design.md`, Facts), and a busy evening has stretched one to 37 (`2026-12-23-gate-small-lane-design.md`). It holds the main gate lock all that time, so other sessions' gates queue behind it. The small-lane spec records two one-file gates waiting about 47 minutes behind full gates.

How often: on `origin/main` (`d65644c32`) since 2026-12-23, 8 of 471 commits touched these paths. One is `f494847b6`, the commit that published the tooling, which also changed `global` files and stays full under any option. That leaves 7. Method: `classifyPath` over each commit's files in `git log --since=2026-12-23 --name-only`.
- `0eb4d3f77`, `fa790c230`, `6410aa23d` and `d858b40e3` changed only tooling. `9072f37b6` and `d6bd8f85c` changed tooling and docs. Each of the six needed a full gate before its commit. Under the Design, each needs only a `tooling` gate in the small lane: Prettier and the syntax check, seconds. Two pairs share a push, so whether each commit ran its own gate isn't recorded.
- `e7adec2b8` also changed a `guarded` file. Under the Design, it would run that file's RULES test plus Prettier and the syntax check, in the main lock.

That comes to roughly 6 full gates in five days, 70 to 140 minutes, plus everyone else's waits behind them. The rate may fall once the work of publishing the tooling settles down. Landing the change costs two full gates (Phases 2 and 3, for `package.json` and `gate-plan.mjs`), a `scripts` gate and a `guarded` one.

## Decision for the owner: what checks a tooling-only commit

**Option 1, a Prettier check in the small lane (default).** The three paths get an area of their own, `tooling`, whose plan runs the Prettier stage and the seal, and that plan may use the small lane.
- Keeps everything today's full gate checks in these files, before the commit: a file Prettier can't parse (a fail-open guard included) or that isn't formatted is stopped.
- Costs about 2 s warm and 41 s cold, beside any full gate rather than behind it.
- Needs a narrow exception to small-lane decision 4: Prettier, and only Prettier, may run in the lane.

**Option 2, the same check in the main lock.** The same `tooling` plan, with decision 4 untouched.
- Keeps the same checks.
- The check itself takes seconds, but it queues behind any full gate. Waits of about 47 minutes behind full gates are on record (12-23).

**Option 3, a syntax check at commit, and CI stops reading the tooling.** The paths go to `none`, so no gate runs at all.
- The pre-commit runs `node --check` on staged `.claude/**/*.{mjs,js,cjs}`, with no lock, and stops a file that can't be parsed.
- A check-only ignore file, passed as a second `--ignore-path` to the Prettier steps of `review:steps` and CI's `checks` job, keeps unformatted tooling from turning anyone red.
- `format-staged` still formats tooling on commit, as best it can.
- Changes `.githooks/pre-commit`, `package.json`, `ci.yml`, the new ignore file and `ci-split.test.mjs`.

**Option 4, Prettier stops reading the tooling.** The paths go to `none`, and `.prettierignore` gains the precedent's extension patterns for `.claude/hooks/` and `.claude/scripts/`.
- The simplest option.
- A syntax error in a fail-open `.mjs` guard silently turns that guard off for every session, until someone notices a red Hook Tests run.
- The 83 files stop being formatted.

**Not offered on its own: the hook tests in the gate.** A `hooks` stage would catch a broken hook before the push, and it would still need one of the options above for Prettier. What it costs:
- A new gate stage: `STAGES` in `gate-stages.mjs`, `scripts/review-summary.mjs`, `chainFor`, and the CI-steps guard in `ci-split.test.mjs`.
- Git Bash. From PowerShell, `bash` resolves to WSL (`.claude/README.md`).
- A local run time nobody has measured. CI runs the 11 files in about 2.5 min on Linux.
- Two test files that miss their time limits under load.

By the owner rule of 2026-12-27, it would start with a timing run.

Default: **option 1**. It is the only option that keeps every check of today's full gate, the fail-open guards included, and it costs seconds. The exception to decision 4 is narrow: Prettier is one thread, and it is the cheapest of the three lint tools. The lane already runs a capped Vitest beside full gates, and its 5 min hold cap still applies.

### The owner's second decision: a syntax check (2026-12-28, about 01:35 CT)

The owner was asked what a hook change should be checked with before it is pushed: a syntax check, the syntax check plus the hook tests, or Prettier only. The owner picked **a syntax check beside Prettier**.
- **What it catches:** a typo that would block every session or switch a guard off. It takes seconds and can't flake.
- **What it misses:** logic mistakes. A regex that blocks too much still parses fine. The hook tests stay in CI and in the hand-run line (Design 10).
- **Not picked:** running the hook tests in the gate.

## Design (option 1 and the syntax check)

1. **The area.** `AREAS` in `scripts/_lib/gate-plan.mjs` gains `tooling`, after `docs` and before `python`, and so does the `Area` typedef. It goes ahead of `python` so that `.claude/hooks/env-shell-guard.py` lands in `tooling` and gets the syntax check, where `python` would run nothing. It goes after `docs` so that Markdown there stays `docs`. `AREA_PATTERNS.tooling` is `.claude/hooks/**`, `.claude/scripts/**` and `.claude/settings.json`, with a comment saying why it runs Prettier.
   - `SEALED_AREAS` gains `tooling`, so the seal records it and the pre-commit asks for a seal that covers it. `needsMarker` and `decidePlanCoverage` follow `UNCHECKED_AREAS`, which comes from `AREAS` minus `SEALED_AREAS` (review 2 read them).
   - Three patterns, not `.claude/**`. Any other path under `.claude/` stays `unknown`, so a new tracked folder there gets a full plan until someone gives it an area.
   - `matchesPath` handles these dot-folder paths: `PREFIX_FORM` (`dir/**`) and a literal path are forms it matches itself. Review 2 probed it: `.claude/settings.local.json` and a bare `.claude/hooks` don't match.
   - `*.md` under these folders still matches `docs` first. `env-shell-guard.py` now matches `tooling`, ahead of `python`'s `*.py`.
2. **The syntax check.** A new pair, `scripts/_lib/tooling-syntax.mjs` (the logic) and `scripts/check-tooling-syntax.mjs` (the command), on the model of `build-output.mjs` and `check-build-output.mjs`.
   - **Files:** every tracked file (`git ls-files`) that matches `AREA_PATTERNS.tooling`, except anything under a `tests/` folder. Test fixtures may be broken on purpose, and CI runs the tests. It checks all of them, not only the changed ones. That costs seconds, and it catches a file an earlier commit broke while skipping the gate.
   - **By extension:**
     - `.sh`: `bash -n <file>`.
     - `.mjs`, `.js`, `.cjs`: `node --check <file>`. It catches early errors that Prettier's parser lets through.
     - `.py`: Python's built-in `compile()` on the file's text, under `python3 -I -S -X utf8` as `env-shell-guard.sh` runs it. Nothing gets written, so no `__pycache__` appears.
     - `.json`: `JSON.parse`, in the same process.
     - Any other extension: no check.
   - **Which bash:** the shell `review:steps` runs under, by `chainShell`'s rule (`npm_config_script_shell`, else Git Bash on Windows, else `bash`). Never PowerShell's `bash`, which is WSL. Move `chainShell` into a module that both the checker and `review-gate.fixtures.mjs` import, rather than copying it. Python runs through that same bash, so it finds the same `python3` the hook does.
   - **Failures:** a missing interpreter fails the check by name; a file is never skipped silently. The command prints one line per failing file with the tool's message, then `tooling syntax: <n> files, <k> failed`, and exits 1 on any failure.
   - **`review:steps`:** `package.json` gains the segment `node scripts/check-tooling-syntax.mjs` right after Prettier, so a full plan runs it, and `gate-plan.test.mjs`'s "verbatim" pin still holds. `STAGES` in `gate-stages.mjs` gains `{ id: 'tooling-syntax', label: 'tooling syntax' }` after `prettier`.
   - **CI:** the `checks` job in `ci.yml` gains the same step right after its Prettier step. Edit `ci.yml` with the `gha-security-review` skill. `ci-split.test.mjs`'s pins move:
     - twelve segments;
     - `checks` mirrors segments 2–7;
     - the shards run segment 8 and `app` segment 9;
     - the scripts marker is segment 10, the scripts run 11 and the seal 12.
   - **Its tests** (`scripts/_lib/tooling-syntax.test.mjs`, test first), on made-up files in a fresh temp folder:
     - each kind, a good file passes and a broken one fails with its name;
     - a broken file under `tests/` is skipped;
     - a missing interpreter fails by name;
     - the real tree passes. If it doesn't today, report the file rather than fixing it in this work.
     
     The test starts processes, so check whether `SPAWN_RULE_TESTS` in `gate-plan.mjs` needs it.
   - **Cost:** estimated at a few seconds, about 45 short processes, unmeasured. Time one warm run on this box and record it in the As built notes.
3. **The stages.** `stagesFor` gives a plan whose areas include `tooling` the `prettier` and `tooling-syntax` stages. A full or `app` plan already runs every stage. A `scripts` plan without `tooling` runs no syntax check. Then come the Vitest stages its rules need, then the seal.
4. **The chain.**
   - `chainFor` adds the Prettier segment when the stages include `prettier` and not `type-check`. It adds the syntax segment (`segmentFor(steps, 'node scripts/check-tooling-syntax.mjs')`) when they include `tooling-syntax`.
   - `appChainFor` copies the syntax segment after Prettier, as it copies the others.
   - A full plan runs `review:steps` verbatim, which now holds the syntax segment.
   - A plan with nothing but `tooling` (beside `docs`, `python` or `none`) has no Vitest stage. It is not refused for that, since `tooling` stays out of `TESTED_AREAS`.
5. **The lane.** `isSmallPlan` lets `prettier` and `tooling-syntax` join the Vitest stages and the seal as stages a small plan may have. Only a `tooling` plan gets those two without type-check: a `scripts` plan also gets type-check and ESLint, and an `app` plan gets everything. So this lets only tooling plans in. The other rules stand: at most three test files, no folder filter, no spawn test. The lane's line (`running in the small lane: Vitest on 1 worker, 5 min hold cap`) stays as it is.
6. **The plan line.** The label is `tooling`, from `labelOf`. A test checks that `formatPlanLine` and `parsePlanLine` round-trip it: a label with no `TESTED_AREAS` area carries no brackets.
7. **The summary.** The builder checks that `scripts/review-summary.mjs` reports two plans correctly and adds a fixture for any it gets wrong:
   - a plan of Prettier, the syntax check and the seal, with the other stages skipped;
   - a full plan, with the new stage among the ones run.
8. **Tests:**
   - `gate-plan.test.mjs`, classification rows. These become `tooling`: `.claude/settings.json`, `.claude/hooks/no-verify-guard.sh`, `.claude/hooks/env-shell-guard.py`, `.claude/hooks/tests/no-verify-guard.test.mjs`, `.claude/hooks/tests/fixtures/x.json`, `.claude/scripts/watch-agent.mjs` and `.claude/scripts/weekly-review/lib/x.mjs`. `.claude/launch.json` stays `unknown`. The `AREAS` and `SEALED_AREAS` expectations update.
   - `gate-plan.test.mjs`, plan cases:
     - Only tooling paths: not full, areas `['tooling']`, stages `prettier`, `tooling-syntax` and `seal`, `isSmallPlan` true, `isNothingToCheck` false, chain `clear && <prettier segment> && <syntax segment> && seal`.
     - Tooling plus `scripts/README.md`: its RULES test is a spawn test, so the plan is not small. Stages `prettier`, `tooling-syntax`, `scripts-vitest`, `seal`.
     - Tooling plus a `scripts/` file: the `scripts` lint stages, with Prettier once, plus the syntax check.
     - Tooling plus a `src/` file: the `app` chain, which holds the syntax segment.
     - Tooling plus `package.json`: full.
     - An `app` plan with no tooling path: its chain holds the syntax segment too (Design 4).
   - `scripts/_lib/review-gate.test.mjs`, the `needsMarker` table: a commit of only a `.claude/hooks/` file needs a seal.
   - `scripts/_lib/review-gate.cli.test.mjs`: the same commit with no seal is refused, and passes after a `tooling` gate.
9. **Docs:**
   - `CLAUDE.md`, Commit gate: "A gate whose plan is a few non-spawn tests, or a Prettier and syntax check of the Claude Code tooling, runs at once in a small lane beside it."
   - `scripts/README.md`: the area list gains `tooling`; the `isSmallPlan` description gains Prettier and the syntax check; any list of `review:steps` segments gains the new one. This file is `guarded`, so its edit runs `private-content.hook.test.mjs`.
   - `.claude/agents/implementer.md`: the same small-lane sentence, and the hand-run line (10).
   - `.claude/README.md`, "Running the tests": the commit gate runs Prettier and a syntax check (`bash -n`, `node --check`, a Python compile, a JSON parse) over these files, but not their tests; the hand-run line.
   - `.claude/agents/code-reviewer.md`: for a tooling change, the review checks that the report names the tooling tests that were run and their result.
   - `2026-12-23-gate-small-lane-design.md`, decision 4: a status line recording the owner's exception for Prettier and the syntax check.
10. **The hand-run line.** The gate runs Prettier and the syntax check, not the tooling's tests. So after changing a tooling file, run the tests that read it from Git Bash, with the commands in `.claude/README.md`, "Running the tests":
   - The comment on the `hooks` path filter in `ci.yml` maps which test reads which file outside its own. For example, `watch-agent.mjs` is run by `agent-watch.test.mjs`, and `weekly-review/lib/` is read by `pipe-exit-guard.test.mjs` as well as its own tests.
   - A shared file (`_hook-lib.sh`, `_spec-review-lib.sh`, or `settings.json`, which five hook test files read): run every hook test.
   - `.claude/agents/implementer.md`: run `claim-gate.test.mjs`, which checks its deny-text bullet against that file.
   - If `no-verify-guard.test.mjs` or `main-ff-after-push.test.mjs` misses a time limit, run it again alone before calling it a failure, as the README already says.

## Phases

1. **The syntax check on its own** (Design 2, all but its last two bullets): `scripts/_lib/tooling-syntax.mjs`, its test and `scripts/check-tooling-syntax.mjs`. `chainShell` also moves out of `review-gate.fixtures.mjs` into a module both import. No chain runs the check yet. This is a `scripts` plan. Push.
   - The test's "real tree passes" case shows whether any hook is broken today.
2. **Into `review:steps` and CI** (Design 2's last two bullets, Design 4's `appChainFor` bullet, Design 7).
   - **Files:** `package.json`, `gate-stages.mjs`, `ci.yml`, `ci-split.test.mjs`, `gate-plan.mjs` (`appChainFor`) and `gate-plan.test.mjs`, plus `review-summary.mjs` and a fixture if Design 7 needs them.
   - **Stale text:** search the docs and comments for "eleven segments" and the old segment numbers, and update what's found.
   - **Gate:** `package.json` makes this a full plan.
   - **Push:** after pushing, watch the first CI run's `checks` job.
   - **Result:** from here, every full gate, every `app` gate and CI run the check.
3. **Area, stages, lane and tests** (Design 1, 3, 4, 5, 6 and 8): `gate-plan.mjs`, `gate-plan.test.mjs`, `review-gate.test.mjs` and `review-gate.cli.test.mjs`. One full gate, then push. From here, a tooling-only commit runs Prettier and the syntax check in the small lane, with no full gate.
4. **Docs:** the six files in Design 9. That's one over the five-file guide. `scripts/README.md` makes it a `guarded` plan, which runs a spawn test in the main lock. After the `implementer.md` edit, run `claim-gate.test.mjs` by hand from Git Bash. Then push.

The check comes first, so that every full gate runs it before tooling commits stop running full gates.

## Data dependencies

None: no tables, migrations, env vars or APIs.

## Open questions

Answered by the owner:
1. Option 1, 2, 3 or 4: **1**.
2. Include `.claude/scripts/**` (`watch-agent.mjs`, `weekly-review/`, `ct-to-utc.mjs`) with the hooks: **yes**.
3. The hand-run line: **yes**.
4. Syntax check, syntax check plus hook tests, or Prettier only: **syntax check**.

Calls the author made after the second decision. They are not owner questions; the build's code review checks them:
- The check sits in `review:steps` and CI as well as in tooling plans, so a full gate never skips it.
- It checks every tracked tooling file, not only the changed ones, and skips `tests/`.
- `tooling` goes ahead of `python`, for `env-shell-guard.py`.

## Not in scope

- Running `.claude/scripts/tests/` and `.claude/scripts/weekly-review/tests/` in CI. Nothing runs them today. It's a separate question.
- Running the hook tests in the gate. Not picked, 2026-12-28.
- Holding the main folder's fast-forward until CI's Hook Tests pass.

## As built (2026-12-28)

Built by `docs/superpowers/plans/2026-12-28-hooks-gate-area.md`. Its "Departures from the spec" says where and why the build differs from this spec.

- **Commits on `main`, before the docs:**
  - `59b7d63de` feat(gate): Add a syntax check of the Claude Code tooling
  - `3d9a40df6` feat(gate): Run the tooling syntax check in review:steps and CI
  - `d41999c3b` feat(gate): Give the Claude Code tooling its own gate area in the small lane
- **What the check costs** (Design 2), on the real tree of 61 files, 0 failed:
  - Task 1: 4.1 s on a quiet box, and 6.2 s on an earlier warm run under load.
  - Beside a full gate's app Vitest-with-coverage stage, 2026-12-28 21:13 CT: 20.5 s. The plan's stop number was 60 s, so Task 3 went ahead.
- **Docs:** more files changed than the six of Design 9. The reviews of Tasks 2 and 3 found more text that described the gate as it was before.
