# A gate area for the Claude Code tooling

**Goal:** a commit that changes only the Claude Code tooling (`.claude/hooks/`, `.claude/scripts/`, `.claude/settings.json`) stops paying for a full gate, and keeps every check that full gate gives it today.

**Status:** APPROVED by the owner on 2026-12-28 at about 00:35 CT: option 1, a Prettier check in the small lane, with the open questions at their defaults. That approval is the narrow exception to small-lane decision 4. The spec had two reviews, the most allowed. Option 1's Design was written after review 2, so the build's code review is its check.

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

**A guard file that can't be parsed turns itself off.** Several `.mjs` guards fail open. `.claude/hooks/readonly-agent-guard.sh` says "Fails open, and always exits 0" and runs its `.mjs` with `2>/dev/null; exit 0`. `.claude/settings.json` registers `claim-gate.mjs` and seven more hooks with `"onFailure": "continue"`. So a syntax error in one of them doesn't fail loudly: the guard stops guarding in every session once `main-ff-after-push` brings it into the main folder. Today the full gate's Prettier pass stops that file before its commit. The `.sh` guards have no local check today, and none of the options below adds one.

**What Prettier costs** (`2026-12-23-gate-small-lane-design.md`, "What tsc, ESLint and Prettier cost a small plan", quoting the gate-tiers "As built" notes): 41.3 s on a cold cache and 2.0 s warm; 34 s uncached on 12-23. It is one thread, so beside a full gate it adds about one busy core.

**The small lane keeps lint stages out by decision.** `isSmallPlan` lets into the lane only plans whose stages are Vitest stages and the seal. The small-lane spec's decision 4 says "No tsc, ESLint or Prettier in the lane until the `app` tier exists". The owner revisited it on 12-25, after the `app` tier shipped, and kept them out until the lane's real hold times are known.

**The precedent for a Prettier ignore, and where it differs.** `2026-12-05-ci-test-split-design.md`, "Folders the local gate never formats", took the JS and TS under `docs/`, `pine/`, `ml/` and `nightly/` out of Prettier's reach, because their plans run no JS checks. Its premise was that "nothing formatted or linted today stops being": no tracked JS sat in those folders. Here, 83 tracked JS files that get edited would stop being formatted. `format-staged`, `npm run format` and editors all honor `.prettierignore`. That spec left `none` out only because "no JS or TS sits under `.github/`", and `scripts/_lib/ci-split.test.mjs` keeps that exemption.

**What it costs today.** A full gate takes about 12 minutes on a quiet box and 23 on a busy one (`2026-12-04-gate-tiers-design.md`, Facts), and a busy evening has stretched one to 37 (`2026-12-23-gate-small-lane-design.md`). It holds the main gate lock all that time, so other sessions' gates queue behind it. The small-lane spec records two one-file gates waiting about 47 minutes behind full gates.

How often: on `origin/main` (`d65644c32`) since 2026-12-23, 8 of 471 commits touched these paths. One is `f494847b6`, the commit that published the tooling, which also changed `global` files and stays full under any option. That leaves 7. Method: `classifyPath` over each commit's files in `git log --since=2026-12-23 --name-only`.
- `0eb4d3f77`, `fa790c230`, `6410aa23d` and `d858b40e3` changed only tooling. `9072f37b6` and `d6bd8f85c` changed tooling and docs. Each of the six needed a full gate before its commit. Under the change, none of them needs a gate. Two pairs share a push, so whether each commit ran its own gate isn't recorded.
- `e7adec2b8` also changed a `guarded` file. Under the change, it would run that file's RULES test only.

That comes to roughly 6 full gates in five days, 70 to 140 minutes, plus everyone else's waits behind them. The rate may fall once the work of publishing the tooling settles down. Landing the change costs one full gate, because it touches `gate-plan.mjs`.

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

## Design (option 1)

1. **The area.** `AREAS` in `scripts/_lib/gate-plan.mjs` gains `tooling`, after `python` and before `none`, and so does the `Area` typedef. `AREA_PATTERNS.tooling` is `.claude/hooks/**`, `.claude/scripts/**` and `.claude/settings.json`, with a comment saying why it runs Prettier.
   - `SEALED_AREAS` gains `tooling`, so the seal records it and the pre-commit asks for a seal that covers it. `needsMarker` and `decidePlanCoverage` follow `UNCHECKED_AREAS`, which comes from `AREAS` minus `SEALED_AREAS` (review 2 read them).
   - Three patterns, not `.claude/**`. Any other path under `.claude/` stays `unknown`, so a new tracked folder there gets a full plan until someone gives it an area.
   - `matchesPath` handles these dot-folder paths: `PREFIX_FORM` (`dir/**`) and a literal path are forms it matches itself. Review 2 probed it: `.claude/settings.local.json` and a bare `.claude/hooks` don't match.
   - `*.md` under these folders still matches `docs` first and `*.py` (`env-shell-guard.py`) `python` first. Both run nothing, as today.
2. **The stages.** `stagesFor` gives a plan whose areas include `tooling` the `prettier` stage. A full, `app` or `scripts` plan already has it. Then come the Vitest stages its rules need, then the seal.
3. **The chain.** `chainFor` adds `segmentFor(steps, 'prettier')` when the stages include `prettier` and not `type-check`. A plan with nothing but `tooling` (beside `docs`, `python` or `none`) has no Vitest stage, and is not refused for it, since `tooling` stays out of `TESTED_AREAS`.
4. **The lane.** `isSmallPlan` lets `prettier` join the Vitest stages and the seal as stages a small plan may have. `stagesFor` adds Prettier alone only for `tooling`: a `scripts` plan also gets type-check and ESLint, and an `app` plan gets everything. So this lets only tooling plans in. The other rules stand: at most three test files, no folder filter, no spawn test. The lane's line (`running in the small lane: Vitest on 1 worker, 5 min hold cap`) stays as it is.
5. **The plan line.** The label is `tooling`, from `labelOf`. A test checks that `formatPlanLine` and `parsePlanLine` round-trip it: a label with no `TESTED_AREAS` area carries no brackets.
6. **The summary.** The builder checks that `scripts/review-summary.mjs` reports a plan of Prettier and the seal with the other stages skipped, and adds a fixture if it doesn't.
7. **Tests:**
   - `gate-plan.test.mjs`, classification rows. These become `tooling`: `.claude/settings.json`, `.claude/hooks/no-verify-guard.sh`, `.claude/hooks/tests/no-verify-guard.test.mjs`, `.claude/hooks/tests/fixtures/x.json`, `.claude/scripts/watch-agent.mjs` and `.claude/scripts/weekly-review/lib/x.mjs`. `.claude/launch.json` stays `unknown`. The `AREAS` and `SEALED_AREAS` expectations update.
   - `gate-plan.test.mjs`, plan cases:
     - Only tooling paths: not full, areas `['tooling']`, stages `prettier` and `seal`, `isSmallPlan` true, `isNothingToCheck` false, chain `clear && <prettier segment> && seal`.
     - Tooling plus `scripts/README.md`: its RULES test is a spawn test, so the plan is not small. Stages `prettier`, `scripts-vitest`, `seal`.
     - Tooling plus a `scripts/` file: the `scripts` lint stages, with Prettier once.
     - Tooling plus a `src/` file: the `app` chain.
     - Tooling plus `package.json`: full.
   - `scripts/_lib/review-gate.test.mjs`, the `needsMarker` table: a commit of only a `.claude/hooks/` file needs a seal.
   - `scripts/_lib/review-gate.cli.test.mjs`: the same commit with no seal is refused, and passes after a `tooling` gate.
8. **Docs:**
   - `CLAUDE.md`, Commit gate: "A gate whose plan is a few non-spawn tests, or a Prettier check of the Claude Code tooling, runs at once in a small lane beside it."
   - `scripts/README.md`: the area list gains `tooling`, and the `isSmallPlan` description gains Prettier. This file is `guarded`, so its edit runs `private-content.hook.test.mjs`.
   - `.claude/agents/implementer.md`: the same small-lane sentence, and the hand-run line (9).
   - `.claude/README.md`, "Running the tests": the commit gate runs Prettier over these files but not their tests; the hand-run line.
   - `.claude/agents/code-reviewer.md`: for a tooling change, the review checks that the report names the tooling tests that were run and their result.
   - `2026-12-23-gate-small-lane-design.md`, decision 4: a status line recording the owner's exception for Prettier.
9. **The hand-run line.** The gate runs Prettier, not the tooling's tests. So after changing a tooling file, run the tests that read it from Git Bash, with the commands in `.claude/README.md`, "Running the tests":
   - The comment on the `hooks` path filter in `ci.yml` maps which test reads which file outside its own. For example, `watch-agent.mjs` is run by `agent-watch.test.mjs`, and `weekly-review/lib/` is read by `pipe-exit-guard.test.mjs` as well as its own tests.
   - A shared file (`_hook-lib.sh`, `_spec-review-lib.sh`, or `settings.json`, which five hook test files read): run every hook test.
   - `.claude/agents/implementer.md`: run `claim-gate.test.mjs`, which checks its deny-text bullet against that file.
   - If `no-verify-guard.test.mjs` or `main-ff-after-push.test.mjs` misses a time limit, run it again alone before calling it a failure, as the README already says.

## Phases

1. **Area, stages, lane and tests:** `gate-plan.mjs`, `gate-plan.test.mjs`, `review-gate.test.mjs` and `review-gate.cli.test.mjs`, plus `review-summary.mjs` and its test if Design 6 needs them. One commit, one full gate (gate tooling), then push.
2. **Docs:** the six files in Design 8. That's one over the five-file guide. `scripts/README.md` makes it a `guarded` plan, which runs a spawn test in the main lock. After the `implementer.md` edit, run `claim-gate.test.mjs` by hand from Git Bash. Then push.

Phase 1 alone stops the full gates. Phase 2 makes the docs match.

### If the owner picks another option

- **Option 2:** drop Design 4, and the lane sentences in Design 8.
- **Option 3:** no `tooling` area: the paths go to `none`.
  - Add a pre-commit `node --check` step for staged `.claude/**/*.{mjs,js,cjs}`, with its test.
  - Add a check-only ignore file, wired into `review:steps` (`package.json`) and the `checks` job's Prettier step (`ci.yml`), and checked by `ci-split.test.mjs`.
  - Change the docs' "needs no seal" lines in `CLAUDE.md`, `docs/LOCAL_DEV.md`, `implementer.md`, `session-reviewer.md`, `code-reviewer.md` and `.claude/README.md`.
- **Option 4:** the paths go to `none`, and `.prettierignore` gains the precedent's three extension patterns for each of `.claude/hooks/` and `.claude/scripts/`.
  - `ci-split.test.mjs` probes those two folders explicitly. Its `NON_JS_PROBES` takes one-segment `dir/**` patterns from `docs` and `python` only, so widen its regex and add the two folders to `NON_JS_DIRS`. Never add the `none` area itself: its `.github/**` would produce probes that fail.
  - The same docs as option 3.

## Data dependencies

None: no tables, migrations, env vars or APIs.

## Open questions (defaults in bold)

1. Option 1, 2, 3 or 4: **1**.
2. Include `.claude/scripts/**` (`watch-agent.mjs`, `weekly-review/`, `ct-to-utc.mjs`) with the hooks: **yes**. Nothing checks them locally other than Prettier, as with the hooks.
3. The hand-run line: **yes**.

## Not in scope

- Running `.claude/scripts/tests/` and `.claude/scripts/weekly-review/tests/` in CI. Nothing runs them today. It's a separate question.
- A JSON parse check of `.claude/settings.json` at commit. Today, only the hook tests that read it would notice a bad edit, and only in CI.
