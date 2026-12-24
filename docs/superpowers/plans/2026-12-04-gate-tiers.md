# Gate tiers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `npm run review` runs only the checks that a commit's changed areas need, and Vercel puts a push live only after CI's full gate passes on that push.

**Architecture:**
- A builtin-only `scripts/_lib/gate-plan.mjs` sorts the changed paths into areas and builds the chain for them.
- `review-gate.mjs run` computes the plan after taking the lock. It records the plan in the git dir, where `seal` and `gate-select` read it.
- The hook's `check` lets Python- and docs-only commits through. For any other commit, it checks that the sealed plan covered every staged area.
- For `app` changes, `scripts/_lib/gate-select.mjs` picks the tests through Vitest's Node API.
- CI keeps the full gate on every push to `main`. A new "Deploy Gate" job, which Vercel Deployment Checks requires, holds each production alias until CI passes. Gates pass in push order.

**Tech Stack:** Node 24 builtins (`fs`, `path.posix.matchesGlob`, `fetch`, git through `scripts/_lib/git-run.mjs`), Vitest 4.1.12's Node API (`createVitest` from `vitest/node`), GitHub Actions, the GitHub REST API, and Vercel Deployment Checks.

**Spec:** `docs/superpowers/specs/2026-12-04-gate-tiers-design.md`, owner-approved 2026-12-04 at 10:35 CT. Read it before any task. "Spec Design N" below means its section `### N.`.

**Worktree:** `F:\dev\strike-calculator\.worktrees\gate-tiers`, branch `feat/gate-tiers`; Phase 3 runs in `F:\dev\strike-calculator\.worktrees\gate-tiers-p3`, branch `feat/gate-tiers-phase3`. Each phase is pushed to `main` once its tasks pass review.

## Global Constraints

- **Builtin-only files** (Node builtins plus this repo's builtin `scripts/_lib` modules; never `node_modules`): `scripts/_lib/gate-plan.mjs`, `scripts/_lib/gate-stages.mjs`, `scripts/_lib/gate-changes.mjs`, `scripts/review-gate.mjs`, `scripts/_lib/review-gate.mjs`, `scripts/_lib/review-summary.mjs`, `scripts/review-summary.mjs`, `scripts/deploy-gate.mjs`, `scripts/_lib/deploy-gate.mjs`. Only `scripts/_lib/gate-select.mjs` and `scripts/gate-select.mjs` may import `vitest/node`, `picomatch` and `typescript` (for `hasRuntimeCode`).
- **Areas, first match wins:** `global`, `guarded`, `app`, `scripts`, `docs`, `python`, `none`. Anything else is unknown and gives the full plan.
  - The path lists are spec Design 1's table, verbatim, with two additions to `global`'s gate tooling: `scripts/gate-select.mjs`, and `gate-changes*` next to the other `_lib` prefixes.
  - One addition to `guarded`: `.github/workflows/ci.yml`, with a `RULES` row to `scripts/_lib/deploy-gate.test.mjs`. Since Task 0.1 that test reads `ci.yml` to pin the Deploy Gate job's `name:` and `if:` (controller ruling, Task 2.1 dispatch). The rest of `.github/**` stays `none`.
  - A gate-tooling `_lib` prefix such as `review-summary*` matches the first segment under `scripts/_lib/`, so it covers that module's fixture folder too (`scripts/_lib/review-summary-fixtures/pass.txt`).
- **Plan line:** `review-gate: plan <full | area+area+…>, <n> changed files since origin/main (merge-base <sha9>); --full runs everything`. With no merge-base (CI, `--full`, a git failure), the part after the comma is `<reason>; --full runs everything`, where `<reason>` is `CI`, `--full` or `git could not list the changes`.
- **Nothing-to-check line:** `review-gate: nothing to check for this plan; --full runs everything`
- **Seal refusal:** `review-gate seal failed: files changed during the run: <paths>; run npm run review again` (as built in Task 2.3: `main` prefixes every seal error with `review-gate seal failed:`, which review-summary's `SEAL_FAILED` matches)
- **Marker:** `{ tree, head, sealedAt, plan: { full: boolean, areas: string[] } }`.
  - `areas` lists only the plan's areas that need a seal: `global`, `guarded`, `app`, `scripts`. So a nothing-to-check run seals `{ full: false, areas: [] }`.
  - A marker with no `plan` reads as `{ full: true, areas: [] }`.
- **Caches:** `.cache/eslint/`, `.cache/tsc/{src,api,scripts}.tsbuildinfo` and `.cache/prettier/.prettier-cache`.
  - `.cache/` is gitignored.
  - A full plan caused by `--full`, CI, a git failure, or a `global` or unknown path deletes `.cache/` after taking the lock and before the chain starts (`shouldClearCaches`, Task 2.1). Those are the causes the spec's reason covers: dependency and config changes, which the cache keys miss. A plan made full in Phase 2 only by an `app` path keeps the caches.
- **Numbers:**
  - Graph-walk stop line: 60 s.
  - More than half of all test files selected: run every test, with the config's own coverage thresholds.
  - Deploy Gate: polls every 30 s, looks back 24 h, gives up after 40 min, and tries each request 3 times, 5 s apart.
  - `FLOORS` (50/50/60) and the folder and global floors keep their values.
- **Every commit in this plan changes gate tooling (`global`), so each one runs the full gate.**
  - Run it from PowerShell with an uppercase `F:\…` cwd.
  - One heavy command at a time per session.
  - Never `--no-verify`.
- **Pushes:** nothing here touches a Railway watch path, so a push may go during market hours. Before each push, check `git diff --name-only origin/main..HEAD`.
- **Commits:** `type(scope): Capitalized subject`. Stage by explicit path, chained as `git add … && git commit`.
- Steps marked **Owner** are the owner's. The session asks for them and waits.

## Deviations from the spec (builder calls; listed for the owner at hand-over)

1. **What the Deploy Gate waits on.** It waits on earlier CI *runs* on `main`: a lower `run_number`, not yet `completed`. It doesn't look up each earlier commit's Deploy Gate check run.
   - Why: a job's check run can't be relied on to exist before its `needs` finish, so a predecessor still in its app job would be invisible.
   - One list call per poll also keeps the job under the `GITHUB_TOKEN` limit of 1,000 requests an hour. Looking up each commit pushed in the last 24 h (about 60 a day) every 30 s would not.
   - The job's permissions become `contents: read` and `actions: read`. The spec says `checks: read`.
2. **CI's concurrency group gains the event name for non-PR runs.**
   - Today a manual `workflow_dispatch` on a `main` SHA shares that push's group (`ci.yml:16-18`) and cancels the push's run. That would leave the push's Deploy Gate failed.
   - With its own group, a dispatch no longer touches the push's run.
   - The Deploy Gate job runs on every run that isn't a pull request, and on any event other than `push` it fails at once (Task 0.1 review, controller ruling). CI's `push` trigger fires only on `main`, so the job needs no branch condition. With one, a dispatch on a branch whose tip is `main`'s SHA would leave a skipped check on that SHA (Task 0.1 re-review). A skipped job would still create a check run (run 47257581554's commit shows `E2E Tests | skipped`), and GitHub counts a skipped required check as passing. How Vercel reads one isn't documented, so a dispatch on a `main` SHA could otherwise release a held build. A failing check can only hold one; the remedy is a push or Force Promote. Dispatches on `main` are rare (none in the last 200 CI runs).
   - One case is left: a `[skip ci]` commit pushed with `GITHUB_TOKEN` gets no Deploy Gate at all (`ml-pipeline.yml` does that, and it is disabled today). Task 0.2 records it.
3. **A nothing-to-check plan seals without the lock.** The preliminary plan is computed before the lock; when it is nothing-to-check, it seals without waiting.
   - Every other plan is recomputed after the lock, as the spec says.
   - If the recomputed plan turns out to be nothing-to-check (another session committed the code changes during the wait), it takes the same path under the lock.
4. **A non-full plan's `seal` refuses only on a path that joined the changed set during the run *and* whose area is one of the plan's sealed areas.** A full plan seals as it does today.
   - A new docs or Python file needs no check.
   - A new file in an area the plan doesn't cover is already blocked by the hook's area check when it's staged.
   - A path that dropped out of the set needs nothing.
5. **`run` passes the plan to `seal` and `gate-select` in a file in the git dir,** `review-gate-plan.json`, written once the lock is held.
6. **The app tier's per-file floor check runs inside `gate-select`,** because that is where the coverage set is known. `check-coverage-floor.mjs` is unchanged; it still serves the full plan.
7. **One field carries the rule-selected tests.** `Plan.extraTests` holds:
   - the rule tests for the changed paths (the guarded ones in Phase 2, and the app ones from Phase 3);
   - the prefix `scripts/_lib/`, when `scripts` is in the plan.

   A non-app chain passes them to `vitest run`, and the app chain passes them to `gate-select`.
8. **`changedPaths` lives in its own module, `scripts/_lib/gate-changes.mjs`.** Then `gate-plan.mjs` stays pure (no `git-run.mjs`, so no `node:child_process`), and its test stays in the `main` Vitest project. Only the git test is a spawn test.
9. **The app tier's coverage run passes `allTestsRun = true`, with `coverage.include` narrowed to the coverage set.**
   - Then every changed file shows up in `lcov.info`, at 0% when no selected test loads it. That is what lets a missing file and an unreached file be told apart.
   - `run-all` passes `true` with the config's own coverage, turned on with `enabled: true`, so its aggregates are the full gate's.
   - Deleted files, the old side of a rename and types-only files stay out of the coverage set, since none of them gets a record the floor would judge.
10. **The app tier runs `gate-select` once per Vitest config** (Phase 3 revision, 2026-12-23). This is the default the scripts test split's spec set in its open question "Gate-tiers Phase 3".
    - The chain runs `node scripts/gate-select.mjs vitest`: the app config, with coverage on the changed set and the floor.
    - Then the existing `review-gate.mjs stage scripts-vitest` marker.
    - Then `node scripts/gate-select.mjs scripts-vitest`: the scripts config, with no coverage and no floor.
    - Two processes, one after the other. So the summary's zones stay vitest → coverage floor → scripts tests → seal, and the second Vite server starts after the first has closed.
    - Each run takes only its own stage's rule tests (`testsForStage`), so a `scripts/_lib` rule test never reaches the app config, where it would match no file.
    - An `app` plan's `vitest` field always names both stages, because what each walk selects is known only at run time.
    - When `scripts` is also in the plan, the scripts part is today's scripts segment over every scripts test, with no walk.
    - Why not one config for both: the scripts config stands alone (no plugins, no coverage; see its header), and Vitest walks one config's graph at a time.
    - Coverage stays app-only, as in the full gate. A scripts test that loads a changed file doesn't count toward that file's floor, so `no test reaches` reads the app run alone.
    - "More than half selected" is decided per config. When the app walk selects over half the app tests, every app test runs with the config's coverage, but the scripts run still makes its own choice. So spec Design 3's "run the full plan instead" now means each config's whole suite, not the whole plan. CI still runs everything on every push.

## Owner decisions after the plan review (2026-12-04, about 11:55 CT)

- **A. Block late re-runs.**
  - A re-run of an older CI run fails its Deploy Gate when a later `main` push's Deploy Gate has already passed. So a re-run can't put an older build live over a newer one.
  - To ship the older build in that case, push a change Vercel builds (a path outside `ignoreCommand`'s list; a docs-only push or an empty commit doesn't rebuild), or use Force Promote.
  - The second plan review found one case where no newer build is live, yet the re-run is still blocked: a flaky run, then a docs-only push Vercel never builds. The owner kept the rule as it is: the case is rare, and the remedy above covers it.
  - Task 0.1 builds it.
- **B. The audit gets its own CI job.**
  - `npm run audit` moves out of the `app` job into "Security Audit", which the Deploy Gate doesn't wait on.
  - A newly published advisory turns CI red but doesn't hold a code fix's deploy.
  - Task 0.1 builds it.

## Review Focus

1. **Awkward paths in the changed set:** a space, a non-ASCII name, a rename (both sides), a deletion (classified by its old path). Neither old path may reach the coverage set. → Tasks 2.2 and 3.2.
2. **No `origin/main`, a shallow clone, a detached HEAD, or any git error:** the full plan, never an empty one. → Task 2.2.
3. **A file another session creates during the run:** `seal` refuses it when its area is one of the plan's sealed areas (deviation 4). A new file in an area the plan doesn't cover is left to the hook's area check when it's staged. → Tasks 2.3 and 2.4.
4. **A GitHub API answer that is paged, malformed or an error:** the Deploy Gate fails and names it; it never passes. → Task 0.1.
5. **Backslash paths and a lowercase drive (`f:\`) reaching `classifyPath`, the coverage set or the rule-selected tests:** the same answer as forward slashes. A rule test is never dropped silently. → Tasks 2.1 and 3.2.

---

## Phase 0: Vercel waits for CI

Phase 0 ships first. It must be live, with the Vercel setting on, before Phase 3.

### Task 0.1: Deploy Gate logic and CI wiring

**Files:**
- Create: `scripts/_lib/deploy-gate.mjs`, `scripts/_lib/deploy-gate.test.mjs`, `scripts/deploy-gate.mjs`
- Modify: `.github/workflows/ci.yml`. Four places: the concurrency group (`:13-18`), the `app` filter (`:43-69`), the `app` job's `if` (`:225`), and a new job after `e2e`.
- Commit with it, since both are already reviewed and can share this gate: `docs/superpowers/specs/2026-12-04-gate-tiers-design.md`, `docs/superpowers/plans/2026-12-04-gate-tiers.md`

**Interfaces:**
- Produces:
  - Constants: `POLL_MS = 30_000`, `WAIT_CAP_MS = 2_400_000`, `LOOKBACK_MS = 86_400_000`.
  - `decideVerdict({ app, e2e, e2eFilter }: { app: string, e2e: string, e2eFilter: string }): { pass: boolean, reason: string }`.
    - `app` and `e2e` are GitHub job results: `success`, `failure`, `cancelled` or `skipped`.
    - `e2eFilter` is `'true'`, `'false'` or `''`.
  - `pendingPredecessors(runs: Array<{ id: number, run_number: number, status: string, event: string, head_sha: string }>, own: { id: number, runNumber: number })`. It returns the runs whose `event` is `push`, whose `id` isn't `own.id`, whose `run_number` is below `own.runNumber`, and whose `status` isn't `completed`.
  - `laterPassedGate(runs, own: { runNumber: number }, jobsByRun: Map<number, Array<{ name: string, conclusion: string | null }>>): { run_number: number, head_sha: string } | null`. It returns the earliest `push` run with a higher `run_number` whose "Deploy Gate" job concluded `success` (owner decision A).
  - `runDeployGate(env: NodeJS.ProcessEnv): Promise<0 | 1>`.
    - Reads `APP_RESULT`, `E2E_RESULT`, `E2E_FILTER`, `GITHUB_API_URL`, `GITHUB_REPOSITORY`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_EVENT_NAME` and `GITHUB_TOKEN`.
    - Checks the event first: on any event other than `push` it returns 1 before the verdict, with no API call, printing `deploy-gate: fail: this is a <event> run; only a push run's Deploy Gate can release a deployment (push again, or use Force Promote)`.
    - Prints `deploy-gate: …` lines.
    - **A re-run** (`GITHUB_RUN_ATTEMPT > 1`) makes one more check after the wait and before passing:
      - For each later `push` run in the list, `GET …/actions/runs/{id}/jobs?filter=all&per_page=100`, paged until `total_count` as the run list is. `filter=all` returns every attempt's jobs, each with its `run_attempt`. `filter=latest` returns only the newest attempt, so a later push whose gate passed on attempt 1 and was then re-run would drop out (checked live on run #2720: 7 jobs with `latest`, 14 with `all`). A later push whose gate passed on any attempt was allowed to go live.
      - If `laterPassedGate` finds one, return 1 with `deploy-gate: fail: a later push (CI run #<n>, <sha7>) already passed its Deploy Gate, so this older build must not go live over it; push a change Vercel builds, or use Force Promote`.
      - A first attempt never makes these calls: a later push's gate waits for this one, so it can't have passed first.
  - `scripts/deploy-gate.mjs` is `process.exitCode = await runDeployGate(process.env)` and nothing else.

- [ ] **Step 1: Write the failing tests** in `scripts/_lib/deploy-gate.test.mjs`.
  - Line 1 is `// @vitest-environment node`.
  - Stub `fetch` with `vi.stubGlobal`. Drive time with `vi.useFakeTimers()` and `vi.advanceTimersByTimeAsync`. No injected dependencies (R3).
  - `decideVerdict`, an `it.each` table. Each failing `reason` names the job and its result.

    | app | e2e | e2eFilter | pass |
    | --- | --- | --- | --- |
    | success | success | true | true |
    | success | skipped | false | true |
    | success | skipped | true | false (E2E should have run) |
    | success | failure | true | false |
    | success | cancelled | true | false |
    | failure | skipped | true | false |
    | cancelled | skipped | false | false |
    | skipped | skipped | false | false |
    | success | skipped | '' | false (no E2E filter output means the filter key changed; fail closed) |

  - `pendingPredecessors`:
    - Keeps a lower-numbered `push` run that is `in_progress`, `queued` or `waiting`.
    - Drops a `completed` run, its own id, a higher `run_number`, and `pull_request` and `workflow_dispatch` events.
  - `runDeployGate`:
    - **A failing verdict** returns 1 and prints `deploy-gate: fail: app job failure`, with no `fetch` call.
    - **A pass with no predecessors** returns 0.
      - Call 1 is `GET {GITHUB_API_URL}/repos/{repo}/actions/runs/{GITHUB_RUN_ID}`.
      - Call 2 is `GET …/actions/workflows/{workflow_id}/runs?branch=main&created=>={own created_at minus 24 h, ISO}&per_page=100`.
      - Both send `Authorization: Bearer <token>` and `Accept: application/vnd.github+json`.
      - Last line: `deploy-gate: pass (app success, e2e <result>)`.
    - **A predecessor `in_progress` that is `completed` on the third poll** returns 0 after 60 s of fake time. It prints `deploy-gate: waiting for CI run #<n> (<sha7>) of an earlier push` once, not on every poll.
    - **A predecessor that never completes** returns 1 at 40 min with `deploy-gate: fail: CI run #<n> (<sha7>) of an earlier push still running after 40 min`.
    - **`total_count` larger than the first page:** it fetches `&page=2` and finds a pending run there.
    - **HTTP 500 on all three tries** returns 1, naming the method, path and status.
      - A 500 followed by a 200 goes on.
      - Network errors, 5xx and 429 are retried; any other 4xx fails at once.
    - **A body with no `workflow_runs` array** returns 1 with `deploy-gate: fail: unexpected GitHub API answer for <path>`.
    - **No `GITHUB_TOKEN`** (and likewise each other required variable) returns 1, naming the variable.
    - **A re-run (`GITHUB_RUN_ATTEMPT=2`):**
      - A later push run whose "Deploy Gate" job concluded `success` → 1, with the re-run message naming its run number and sha.
      - A later run whose Deploy Gate failed, or that has no Deploy Gate job yet → 0.
    - **A first attempt (`GITHUB_RUN_ATTEMPT=1`)** with a later run in the list makes no `/jobs` call.
    - `laterPassedGate`, an `it.each` table: lower run numbers, `workflow_dispatch` events, and a "Deploy Gate" job concluded `failure` or `null` are ignored.
- [ ] **Step 2:** Run `npx vitest run scripts/_lib/deploy-gate.test.mjs`. Expected: it fails because the module is missing.
- [ ] **Step 3:** Implement `scripts/_lib/deploy-gate.mjs` and the CLI.
  - Order: verdict first. A failing verdict returns without calling the API.
  - Then read the run's own `workflow_id`, `run_number` and `created_at`.
  - Then poll the list until no predecessor is pending, or until the cap.
- [ ] **Step 4:** Run the test file again. Expected: PASS.
- [ ] **Step 5: `ci.yml`.**
  - **The concurrency `group`** becomes `${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || format('{0}-{1}', github.event_name, github.sha) }}`. Extend the comment above it: a dispatch on a `main` SHA must not cancel that push's run, Deploy Gate included (deviation 2).
  - **The `app` job's `if`** becomes `(github.event_name == 'push' && github.ref == 'refs/heads/main') || needs.changes.outputs.app == 'true'`. Add a comment: Vercel's build trigger can't be predicted from the changed paths (spec Facts, `f09b27450`), so every `main` push carries its own verdict.
  - **`npm run audit` moves out of the `app` job into a new job** (owner decision B):
    - `audit`, named "Security Audit": `needs: [changes]`, the same `if:` as `app`, `ubuntu-latest`, checkout, setup-node 24 with the npm cache, `npm ci`, `npm run audit`.
    - Move the AUD-H5 comment with it.
    - It is **not** in Deploy Gate's `needs`. A new advisory turns CI red but doesn't hold a deploy.
  - **The `app` filter gains the `guarded` files it doesn't list yet.** These matter for PRs only now: `ml/src/options_features/calendar.py`, `ml/src/setups_backtest/econ_calendar.csv`, `ml/tests/fixtures/takeit_parity_fixture.json`, `ml/data/takeit/**`, `nightly/Dockerfile`, `nightly/src/main.py`, `nightly/src/constants.py`, `docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md` and `.githooks/**`.
  - **The new job** is exactly this. Expressions reach the script only through `env:`, never inside `run:`.

    ```yaml
      deploy-gate:
        name: Deploy Gate
        needs: [changes, app, e2e]
        if: always() && github.event_name != 'pull_request'
        runs-on: ubuntu-latest
        timeout-minutes: 45
        permissions:
          contents: read
          actions: read
        steps:
          - uses: actions/checkout@v6
            with:
              fetch-depth: 1
          - uses: actions/setup-node@v6
            with:
              node-version: '24'
          - name: Verdict, after earlier pushes' CI
            env:
              APP_RESULT: ${{ needs.app.result }}
              E2E_RESULT: ${{ needs.e2e.result }}
              E2E_FILTER: ${{ needs.changes.outputs.e2e }}
              GITHUB_TOKEN: ${{ github.token }}
            run: node scripts/deploy-gate.mjs
    ```
- [ ] **Step 6: Check the workflow.**
  - Run `F:/dev/strike-calculator/ml/.venv/Scripts/python -c "import yaml; d=yaml.safe_load(open('.github/workflows/ci.yml')); j=d['jobs']['deploy-gate']; assert j['needs']==['changes','app','e2e'] and j['permissions']=={'contents':'read','actions':'read'}; assert 'audit' in d['jobs'] and not any('npm run audit' in s.get('run','') for s in d['jobs']['app']['steps']); print('ok')"`. The worktree has no venv of its own; the main checkout's has PyYAML 6.0.3. Expected: `ok`.
  - Invoke the `gha-security-review` skill on the diff and fix what it finds.
- [ ] **Step 7:** Run `npm run review`, then commit the six files: `feat(ci): Add the Deploy Gate job that holds Vercel until CI passes, in push order`.

### Task 0.2: Push, the Vercel setting, and the first-push check

**Files:** spec, "As built" (Edit only; this is a status edit). Local-only and not committed: `.claude/skills/vercel-deployment/SKILL.md` ("How a change reaches production" and "After a push: verify"), `.claude/skills/github/SKILL.md` section 1, and memories `feedback_local_vercel_deploys.md` and `project_gate_tiers.md`.

- [ ] **Step 1:** Push Phase 0. Watch the run with `gh run watch`. Expected: "Deploy Gate" succeeds on the pushed SHA, and the app job ran even if the push changed no app path.
- [ ] **Step 2 (Owner):** In the Vercel project: Settings → Build and Deployment → Deployment Checks → Add Checks → GitHub → "Deploy Gate". Confirm that automatic aliasing for production is on.
- [ ] **Step 3: The first push after the setting that Vercel builds,** an `app` push, or any push that changes a path outside `ignoreCommand`'s list. A docs-only push makes no deployment, so it leaves no alias to time. Record three times in the spec under "As built": the push, Deploy Gate passing, and the production alias moving. Get the deployment's times from the Vercel MCP `get_deployment`.
  - Expected: the alias moves only after Deploy Gate passes.
  - If it doesn't, stop and bring the times to the owner.
- [ ] **Step 4: Update the local skills and memories,** from "`git push` is the deploy" to "a push is live once Deploy Gate passes; crons run the previous deployment until then; Force Promote bypasses the check". The `CLAUDE.md` "Deployment" bullet saying the same goes into Task 1.1's commit.
  - Also say:
    - A late re-run of an older run fails its Deploy Gate when a later push already passed. The remedy is a push Vercel builds, or Force Promote.
    - A `workflow_dispatch` on a `main` SHA adds a failing "Deploy Gate" check beside the push's, by design, so it can't release a held build.
    - A `[skip ci]` commit pushed with `GITHUB_TOKEN` (`ml-pipeline.yml`, disabled today) gets no Deploy Gate. Note what Vercel did with each, if either has happened by then.

---

## Phase 1: Cached pre-steps

### Task 1.1: The three caches

**Files:**
- Modify: `package.json` (`type-check`, `review:steps`), `.gitignore`, `scripts/_lib/review-summary.mjs` (`PRETTIER_TIMING`, `:78`), `scripts/_lib/review-summary.test.mjs`, `CLAUDE.md` ("Deployment", from Task 0.2)
- Create: `scripts/_lib/review-summary-fixtures/pass-cached.txt`

**Interfaces:** none new. The `type-check` script's three `tsc` calls each gain `--incremental --tsBuildInfoFile .cache/tsc/<src|api|scripts>.tsbuildinfo`.

- [ ] **Step 1: Write the failing test.**
  - `pass-cached.txt` is `pass.txt` with every Prettier timing line in the warm form `<file> 0ms (unchanged) (cached)`. That is the line `legacy-cli.mjs:5873-5875` prints.
  - The test: summarizing it gives every stage `pass`. This one passes even with the old regex, because `parseReviewLog` marks every stage before the last one reached as `pass` (Task 1.1 report).
  - The failing test: a log cut off inside a warm Prettier stage. With the old regex it blames `type-check` and reports `prettier` as `not reached`; with the new one `prettier` is the stage reached.
- [ ] **Step 2:** Run `npx vitest run scripts/_lib/review-summary.test.mjs`. Expected: FAIL on the cut-off `(cached)` log only.
- [ ] **Step 3:** Set `PRETTIER_TIMING` to `/^\S+ \d+(?:\.\d+)?ms(?: \([a-z]+\))*$/`. In `review:steps`:
  - ESLint becomes `eslint . --cache --cache-strategy content --cache-location .cache/eslint/`.
  - Prettier becomes `prettier --write --cache --cache-location .cache/prettier/.prettier-cache "**/*.{ts,tsx,js,jsx,mjs,cjs}"`.
  - Add `.cache/` to `.gitignore` under the "TypeScript incremental build cache" lines.
- [ ] **Step 4:** Run the test again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review` twice. The second run's ESLint and Prettier lines should show cache hits: Prettier prints `(cached)`. Commit: `perf(gate): Cache tsc, ESLint and Prettier between gates`.

### Task 1.2: `--full`, and the cache clear

**Files:**
- Modify: `scripts/review-gate.mjs`, `scripts/_lib/review-gate.mjs`, `scripts/_lib/review-gate.cli.test.mjs`, `scripts/_lib/review-gate.fixtures.mjs` (add `CI` to `DROPPED_ENV`, `:39-43`, so a CI runner's `CI=true` doesn't turn every spawned gate into a full plan; a test that wants it passes it explicitly)

**Interfaces:**
- Produces, in `scripts/_lib/review-gate.mjs`:
  - `CACHE_DIR = '.cache'`.
  - `clearCaches(worktreeRoot: string): void`, a recursive, forced delete.
  - `wantsFull({ args, env }: { args: string[], env: NodeJS.ProcessEnv }): boolean`, which is `args` containing `--full`, or `env.CI === 'true'`.
- CLI:
  - `run` accepts `--full`; every other extra argument still exits 2.
  - `USAGE` becomes `usage: node scripts/review-gate.mjs <clear|seal|check|run [--full]>`.
  - With `wantsFull` true, `run` calls `clearCaches` after the lock and before `runGate`.

- [ ] **Step 1: Write the failing CLI tests.** Use a scratch repo whose `package.json` `review:steps` is a one-line `node -e` that prints `cache:yes` or `cache:no`, depending on whether `.cache/` exists.
  - `run --full` prints `cache:no` and exits 0.
  - `run` with `CI=true` prints `cache:no`.
  - Plain `run` prints `cache:yes`.
  - `run --bogus` and `clear --full` exit 2 and print the new `USAGE`.
- [ ] **Step 2:** Run `npx vitest run scripts/_lib/review-gate.cli.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review`, then commit: `feat(gate): Add npm run review -- --full and clear the caches on a full run`.

### Task 1.3: Measure

- [ ] On a quiet box after 15:00 CT:
  - Run `npm run review -- --full` (cold), then `npm run review` (warm). In Phase 1 both are still the full chain.
  - From each log, record the type-check, ESLint and Prettier times in the spec's "As built".
  - Use Edit. This rides in Task 2.1's commit.

---

## Phase 2: The plan, the hook, and the `python`, `docs`, `scripts` and `guarded` tiers

`app` still gives the full plan in this phase.

### Task 2.1: `gate-plan.mjs`, the pure part

**Files:**
- Create: `scripts/_lib/gate-plan.mjs`, `scripts/_lib/gate-plan.test.mjs` (the main project, `// @vitest-environment node`)

**Interfaces:**
- Produces:
  - `AREAS = ['global', 'guarded', 'app', 'scripts', 'docs', 'python', 'none']` (frozen), and `SEALED_AREAS = ['global', 'guarded', 'app', 'scripts']`.
  - `classifyPath(path: string): Area | 'unknown'`.
    - Turns `\` into `/` and drops a leading `./`.
    - Matches against spec Design 1's lists plus the two `global` additions (Global Constraints) with a dot-aware helper, `matchesPath(path, pattern)`. `path.posix.matchesGlob` alone skips dot segments: `uw-stream/.gitignore` doesn't match `uw-stream/**`, and `.claude/skills/x/SKILL.md` doesn't match `**/*.md` (probed on Node 24.22.1). The helper's rules:
      - `dir/**` is a prefix test.
      - `*.ext` "anywhere" is an extension test.
      - `**/<glob>` tests the last segment with `matchesGlob`.
      - A gate-tooling `_lib` prefix tests the first segment under `scripts/_lib/`.
      - Anything else uses `matchesGlob` on the whole path.
  - `RULES: ReadonlyArray<{ pattern: string, tests: string[], why: string }>`. This phase holds the `guarded` rows from the spec's last Facts table; Phase 3 adds the `app` rows.
  - `rulesFor(paths: string[]): string[]`. The test files named for those paths, sorted and unique.
  - `buildPlan({ paths, full, ci }: { paths: string[] | null, full: boolean, ci: boolean }): Plan`, where `Plan = { full: boolean, areas: string[], extraTests: string[], paths: string[], reason: string }`.
    - `paths === null` (git failed), `full`, `ci`, or any `global`, `unknown` or (this phase only) `app` path gives `full: true`.
    - `areas` lists every area present, in `AREAS` order.
    - `extraTests` is `rulesFor(paths)`, plus `'scripts/_lib/'` when `scripts` is in `areas`.
  - `stagesFor(plan: { full: boolean, areas: string[] }): string[]`, the stage ids from `STAGES` (in `scripts/_lib/gate-stages.mjs` since Task 2.5, which moved it out of `review-summary.mjs` to break an import cycle):
    - `full`, or `app` in `areas`: all eight.
    - `scripts`: `type-check`, `eslint`, `prettier`, `vitest`, `seal`.
    - `guarded` with no `scripts`: `vitest`, `seal`.
    - Only `docs`, `python` or `none`, or nothing: `seal`.
  - `isNothingToCheck(plan): boolean`, which is `stagesFor(plan)` equal to `['seal']`.
  - `shouldClearCaches(plan: Plan): boolean`. It is true for a full plan caused by `--full`, CI, a git failure (`paths === null`), or a `global` or `unknown` path. It is false for every other plan, including one that this phase makes full only because of an `app` path.
  - `chainFor(plan: Plan, scripts: Record<string, string>): string`. `scripts` is `package.json`'s `scripts`.
    - Full: `scripts['review:steps']`, verbatim.
    - Otherwise, joined with ` && `: `node scripts/review-gate.mjs clear`; then, with `scripts`, `npm run type-check:scripts` and the ESLint and Prettier segments copied verbatim from `review:steps`; then `vitest run <extraTests…>`; then `node scripts/review-gate.mjs seal`.
    - A missing segment throws `review:steps has no <eslint|prettier> step`.
    - A plan whose stages include `vitest` but whose `extraTests` is empty throws `a vitest stage with no tests would run the whole suite`. A bare `vitest run` runs all 961 files (spec Facts).
    - A nothing-to-check plan throws too: `run` never builds a chain for one.
  - `formatPlanLine(plan: Plan, { mergeBase }: { mergeBase: string | null }): string` and `NOTHING_TO_CHECK` (the exact lines in Global Constraints).
  - `parsePlanLine(line: string): { full: boolean, areas: string[] } | null`. It accepts the `npm : ` stderr prefix that `review-summary` allows elsewhere.

- [ ] **Step 1: Write the failing tests.**
  - **`classifyPath`, an `it.each` table** with at least two rows per area, including:
    - `e2e/tsconfig.json` → `global`, `scripts/_lib/gate-runner.mjs` → `global`, `.githooks/pre-commit` → `global`, `.githooks/pre-push` → `scripts`
    - `nightly/src/constants.py` → `guarded`, `docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md` → `guarded`
    - `src/x.md` → `app`, `scripts/feature_audit.py` → `python`, `scripts/_lib/fixture.json` → `scripts`, `scripts/data/foo.json` → `python`
    - `pine/x.pine` → `docs`, `.github/workflows/ci.yml` → `guarded`, `.github/dependabot.yml` → `none`, `LICENSE` → `unknown`
    - `src\\utils\\x.ts` → `app`, `./api/x.ts` → `app`
    - Dot segments: `uw-stream/.gitignore` → `python`, `sidecar/.env.example` → `python`, `ml/plots/periscope-eda/.gitkeep` → `python`, `.claude/skills/periscope/SKILL.md` → `docs`, `scripts/_lib/review-summary-fixtures/pass.txt` → `global`, `scripts/_lib/gate-changes.git.test.mjs` → `global`
  - **`buildPlan`:**
    - `[]` → `{ full: false, areas: [] }`.
    - `['README.md', 'ml/a.py']` → `docs` and `python`, not full.
    - `['scripts/a.mjs']` → `scripts`, with `extraTests` `['scripts/_lib/']`.
    - `['nightly/src/constants.py']` → `guarded`, with `extraTests` `['scripts/_lib/nightly-push-window.test.mjs']`.
    - `['api/x.ts']`, `['package.json']`, `['LICENSE']`, `null`, `full: true` and `ci: true` each → full.
  - **`stagesFor`:** the table from the Interfaces block.
  - **`shouldClearCaches`, an `it.each` table:** `full: true`, `ci: true`, `paths: null`, `['package.json']` and `['LICENSE']` → true; `['api/x.ts']` (full in this phase), `['scripts/a.mjs']` and `[]` → false.
  - **`chainFor`:**
    - Full → the real `package.json`'s `review:steps`, verbatim.
    - `scripts` → contains the real `review:steps` ESLint and Prettier segments character for character, and no `vite build`.
    - `guarded` only → exactly `node scripts/review-gate.mjs clear && vitest run scripts/_lib/nightly-push-window.test.mjs && node scripts/review-gate.mjs seal`.
    - A `scripts` object with no ESLint segment throws.
    - A hand-built `{ full: false, areas: ['guarded'], extraTests: [] }` throws the "whole suite" error.
    - A docs-only plan throws.
  - **`formatPlanLine` and `parsePlanLine` round-trip:**
    - `review-gate: plan scripts+docs, 3 changed files since origin/main (merge-base 66d0aaf68); --full runs everything` parses to `{ full: false, areas: ['scripts', 'docs'] }`.
    - `review-gate: plan full, CI; --full runs everything` parses to `{ full: true, … }`.
    - Any other line parses to `null`.
- [ ] **Step 2:** Run `npx vitest run scripts/_lib/gate-plan.test.mjs`. Expected: it fails because the module is missing.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review`, then commit `gate-plan.mjs`, its test and the spec's "As built" (Task 1.3): `feat(gate): Add the gate plan, areas and chains per area`.

### Task 2.2: `changedPaths`

**Files:**
- Create:
  - `scripts/_lib/gate-changes.mjs`, builtin-only. It imports `git` from `git-run.mjs`; keeping it out of `gate-plan.mjs` keeps that module pure (deviation 8).
  - `scripts/_lib/gate-changes.git.test.mjs`, a spawn test that builds repos with `scratch-git.fixtures.mjs` (`setupScratchGit`, `makeTempDir`, `git`).
- Modify: `vite.config.ts` (one `SPAWN_TEST_FILES` entry, in sorted position)

**Interfaces:**
- Produces `changedPaths({ base = 'origin/main' }?: { base?: string }): { paths: string[], mergeBase: string } | null`.
  - It returns `null` when there is no `base` ref or any git call fails.
  - Every call goes through `git()` from `git-run.mjs` with `process.env`, using `-z` and `--no-renames`.
  - `paths` is the sorted union of five listings:
    - `merge-base HEAD <base>`, then `diff --name-only <mergeBase>`
    - `diff --name-only HEAD`
    - `diff --cached --name-only`
    - `ls-files --others --exclude-standard`

- [ ] **Step 1: Write the failing tests.** In a scratch repo with `refs/remotes/origin/main` set by `update-ref`:
  - An unpushed committed file, a staged file, an unstaged edit and an untracked file are all listed; an ignored file is not.
  - A deletion is listed by its path. A rename lists both sides.
  - A file named `a b é.md` comes back verbatim.
  - The spec's case: a file restored to its `origin/main` content in an unpushed commit, then staged with new content, is listed, because of the HEAD diff.
  - No `origin/main` → `null`. A cwd that isn't a repo → `null`. A detached HEAD still works.
- [ ] **Step 2:** Run `npx vitest run scripts/_lib/gate-changes.git.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement. Add the file to `SPAWN_TEST_FILES`.
- [ ] **Step 4:** Run `npx vitest run scripts/_lib/gate-changes.git.test.mjs scripts/_lib/gate-plan.test.mjs scripts/_lib/spawn-test-group.test.mjs`. Expected: PASS, and `gate-plan.test.mjs` still in `main`.
- [ ] **Step 5:** Run `npm run review`, then commit: `feat(gate): List the changed paths since origin/main and HEAD`.

### Task 2.3: `run` builds the chain from the plan; `seal` records the plan

**Files:**
- Modify: `scripts/review-gate.mjs`, `scripts/_lib/review-gate.mjs`, `package.json`, `scripts/_lib/review-gate.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`, and `scripts/_lib/review-gate.fixtures.mjs`. Its shared `review()` helper seals with no plan record, so it must write a full plan record first. It has about 15 call sites in the review-gate tests and 22 in `scripts/_lib/spec-review-check.cli.test.mjs`.

**Interfaces:**
- Consumes: `changedPaths` (Task 2.2, `gate-changes.mjs`); `buildPlan`, `chainFor`, `formatPlanLine`, `isNothingToCheck`, `shouldClearCaches`, `NOTHING_TO_CHECK`, `SEALED_AREAS` and `classifyPath` (Task 2.1); `wantsFull` and `clearCaches` (Task 1.2).
- **Output streams:** the plan line, `NOTHING_TO_CHECK` and the sealed line go to stdout. The seal refusal and errors go to stderr. So the existing `expect(result.stderr).toBe('')` in "lets the chain seal" (`review-gate.cli.test.mjs:484`) still holds.
- Produces, in `scripts/_lib/review-gate.mjs`:
  - `PLAN_FILE = 'review-gate-plan.json'`.
  - `writePlanRecord(record: { plan: Plan }): void` and `readPlanRecord(): { plan: Plan } | null`. Both use the git dir, like the marker. `readPlanRecord` throws on a corrupt file.
  - **`seal()`:**
    - Reads the plan record. With none, it throws `no plan on record for this run; run npm run review`.
    - When `!plan.full`, it recomputes `changedPaths()`. A path that isn't in `plan.paths` and whose `classifyPath` area is in `plan.areas ∩ SEALED_AREAS` throws the seal refusal, naming only those paths. A `null` result throws `could not list the changed paths to check the plan; run npm run review again`.
    - The marker gets `plan: { full, areas: plan.areas ∩ SEALED_AREAS }`.
  - **`readMarker()`** returns `plan`. A marker without one reads as `{ full: true, areas: [] }`. A `plan` that isn't `{ full: boolean, areas: known-area string[] }` throws the existing "corrupt review marker" error.
- **CLI `run`:**
  1. Compute a preliminary plan.
     - If it is nothing-to-check: print the plan line and `NOTHING_TO_CHECK`, `writePlanRecord`, `seal()`, print the sealed line, exit 0. No lock.
  2. Otherwise:
     - Take the lock.
     - Recompute the plan and print its line.
     - If the recomputed plan is nothing-to-check, take step 1's path (record, seal, exit 0), then release the lock.
     - When `shouldClearCaches(plan)`, `clearCaches`. This replaces Task 1.2's `wantsFull` test; `wantsFull` now feeds `buildPlan`'s `full` and `ci`.
     - Delete `coverage/`.
     - `writePlanRecord`.
     - `runGate({ stepsCmd: chainFor(plan, scripts), … })`.
- **`package.json`:**
  - `"type-check:scripts": "tsc --noEmit -p tsconfig.scripts.json --incremental --tsBuildInfoFile .cache/tsc/scripts.tsbuildinfo"`.
  - The third call inside `type-check` becomes `npm run type-check:scripts`.

- [ ] **Step 1: Write the failing tests.**
  - **Lib (`review-gate.test.mjs`):**
    - After `writePlanRecord` for a `scripts` plan, `seal` writes `plan: { full: false, areas: ['scripts'] }`.
    - A new untracked `scripts/new.mjs` created after a `scripts` plan's record makes `seal` throw the exact refusal naming it, and no marker is written.
    - A new `docs/x.md` or `ml/x.py`, created likewise, seals.
    - The same new file with a full plan seals.
    - An edit to a path already in `plan.paths` seals.
    - No plan record → throws.
    - An old three-field marker reads as `plan.full === true`.
    - `plan: { full: 'yes' }` reads as corrupt.
  - **CLI (`review-gate.cli.test.mjs`):**
    - **A docs-only change** prints `review-gate: plan docs, 1 changed files since origin/main (merge-base …); --full runs everything` and `NOTHING_TO_CHECK`, exits 0, and the marker has `{ full: false, areas: [] }`.
    - **A `scripts/x.mjs` change with `--full`** runs the stub `review:steps` and prints `review-gate: plan full, --full; --full runs everything`.
    - **A leftover `coverage/` folder** is gone when the chain starts. The stub prints whether it exists.
    - **If `gate-lock.fixtures.mjs` has a lock holder:**
      - A file created while `run` waits shows up in the plan line's count.
      - A `scripts` change committed while `run` waits, which leaves only docs changed, ends in `NOTHING_TO_CHECK` with no chain run.
    - **Run in an environment with `CI=true`:** the tests above pass, because `DROPPED_ENV` drops it (Task 1.2).
    - **An `api/x.ts` change, with `refs/remotes/origin/main` set:** the plan is full (Phase 2), the caches are kept, and the stub prints `cache:yes`. Task 3.3 deletes this case, because an `app` plan then builds its own chain, which can't run in a scratch repo; the `shouldClearCaches` table keeps the rule.
  - **Existing tests this task changes:**
    - Task 1.2's "plain `run` prints `cache:yes`". A scratch repo with no `origin/main` now gets a full plan for a git failure, which clears the caches, so it prints `cache:no`. Change that expectation; the `api/x.ts` case above covers keeping the caches.
    - Every `review()` caller now seals against the full plan record the helper writes. That includes the 22 in `spec-review-check.cli.test.mjs`.
- [ ] **Step 2:** Run `review-gate.test.mjs`, `review-gate.cli.test.mjs` and `spec-review-check.cli.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same three files again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review` (still full, since this change is `global`), then commit: `feat(gate): Build the review chain from the gate plan and seal the plan`.

### Task 2.4: The hook's `check`

**Files:**
- Modify: `scripts/review-gate.mjs` (`check`), `scripts/_lib/review-gate.mjs`, both review-gate test files

**Interfaces:**
- Produces:
  - `needsMarker(staged: string[]): boolean`. It is false when every staged path classifies as `docs`, `python` or `none`, and also for an empty list.
  - `decidePlanCoverage({ staged, plan }: { staged: string[], plan: { full: boolean, areas: string[] } }): string | null`.
    - A `global` or `unknown` staged path needs `full`.
    - Any other sealed area needs to be in `plan.areas`.
    - The block reason names the area and the first path that needs it. It ends: ``Run `npm run review`, then commit again (`npm run review -- --full` if the plan still leaves the area out).``
- **`check`, in order:** `needsMarker`, then the marker (the existing no-marker block, with the same ending), then `decideCommit` (drift), then `decidePlanCoverage`.

- [ ] **Step 1: Write the failing tests.**
  - **`decidePlanCoverage`, an `it.each` table:**
    - A full plan covers `api/x.ts`.
    - A `scripts` seal with `api/x.ts` staged gives a reason naming `app` and `api/x.ts`.
    - A `guarded` seal covers `nightly/src/main.py`.
    - `LICENSE` with a non-full plan needs full.
    - `package.json` needs full.
  - **The hook, through `claudeCommit` in the CLI test:**
    - Allowed with no marker: a docs-only commit, an `ml/a.py` commit, a `.github/workflows/x.yml` commit.
    - Blocked with no marker: a `nightly/src/constants.py` commit, and a `README.md` + `api/x.ts` commit.
    - Blocked with the coverage reason: an `api/x.ts` commit after a scripts-only seal.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review`, then commit: `feat(gate): Let Python and docs commits through and check the sealed plan's areas`.

### Task 2.5: Skipped stages in the summary

**Files:**
- Modify: `scripts/_lib/review-summary.mjs`, `scripts/_lib/review-summary.test.mjs`, `scripts/review-summary.mjs` (its header comment), `scripts/_lib/gate-plan.mjs` and `scripts/_lib/gate-plan.test.mjs` (they take `STAGES` from the new module)
- Create: `scripts/_lib/gate-stages.mjs`, which imports nothing and holds `STAGES`. `review-summary.mjs` now imports `gate-plan.mjs`, which imported `STAGES` from `review-summary.mjs`, so a module of its own breaks the cycle (as built). It joins `GATE_LIB_PREFIXES`.
- Create, under `scripts/_lib/review-summary-fixtures/`: `pass-scripts-plan.txt`, `pass-guarded-plan.txt`, `pass-nothing-to-check.txt`, `fail-scripts-plan-eslint.txt`. Each is cut from a real run of the matching plan.

**Interfaces:**
- Consumes `parsePlanLine` and `stagesFor` (Task 2.1).
- A stage outside the plan gets `status: 'skipped (not in this plan)'`. This comes before any evidence or `reached` logic, so `:604` can't turn it into `pass`.
- `summarizeReviewLog`'s `ok` is true when every stage is `pass` or starts with `skipped`.
- `TYPECHECK_BANNER` becomes `/^> \S+ type-check(?::scripts)?$/`.

- [ ] **Step 1: Write the failing tests.**
  - `pass-scripts-plan.txt` → type-check, ESLint, Prettier, Vitest and seal `pass`; vite build, the build-output check and the coverage floor `skipped (not in this plan)`; `ok` true.
  - `pass-guarded-plan.txt` → only Vitest and seal pass.
  - `pass-nothing-to-check.txt` → seven skipped, seal `pass`, `ok` true, exit 0 through the CLI.
  - `fail-scripts-plan-eslint.txt` → ESLint `fail` with its detail lines; vite build `skipped`, not `not reached`.
  - The existing `pass.txt`, which has no plan line, gives the same output as before.
- [ ] **Step 2:** Run `npx vitest run scripts/_lib/review-summary.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review`, then commit: `feat(gate): Show the stages a plan leaves out as skipped in the review summary`.

### Task 2.6: Push and measure Phase 2

- [ ] Push Phase 2, then `git fetch`. Until `origin/main` holds Phase 2's commits, every probe's changed set includes the phase's own `global` files and prints `plan full`.
- [ ] On a quiet box, time three gates against the spec's targets. Check that each plan line names the expected area before you trust its time.
  - A one-line comment in a `scripts/_lib` module whose `classifyPath` is `scripts`: 4 min or less. Gate tooling such as `review-gate*` or `coverage-floor*` is `global`, so check the area first.
  - A `nightly/src/constants.py` comment change: under a minute.
  - A docs-only change: no gate.
- [ ] Revert each probe edit with Edit.
- [ ] Record the times in the spec's "As built" (Edit; this rides in Task 3.1's commit).

---

## Phase 3: The `app` tier

**Revised 2026-12-23** for the scripts test split (`docs/superpowers/specs/2026-12-05-scripts-test-split-design.md`), which landed after this plan was written. Today there are:

- two Vitest configs:
  - `vite.config.ts`: `TEST_INCLUDE` holds `src/` and `api/`; projects `spawn` and `main`; coverage.
  - `vitest.scripts.config.ts`: `SCRIPTS_TEST_INCLUDE` holds `scripts/_lib/`; projects `scripts-spawn` and `scripts-main`; no coverage block.
- two Vitest stages, `vitest` and `scripts-vitest` (`VITEST_STAGES` in `gate-stages.mjs`);
- nine `STAGES`.

That spec's open question "Gate-tiers Phase 3" set the default this revision builds: Phase 3 takes candidates from both configs and runs each group under its own config. Deviation 10 says how. The revision had a hostile plan review on 2026-12-23: its verdict was revise, and all 14 findings were settled in place.

**Precondition.** Phase 0 is live, and the owner confirmed on 2026-12-23 that the Vercel Deployment Check is on. The first held push's timing (Task 0.2, Step 3) was never recorded, so Task 3.4 checks that a Phase 3 push is held until CI passes.

**Running one scripts test:** `npm run test:scripts -- <file>`. `npx vitest run scripts/_lib/<file>` finds no test file under the app config and exits 1 (`vite.config.ts`, the `TEST_INCLUDE` comment).

### Task 3.0: Measure both graph walks

- [ ] On a quiet box (no gate holds the lock and no test run is going):
  - Add one comment line to `api/_lib/max-pain.ts`.
  - From PowerShell at `F:\…`, time each walk. Note its time and the number of files it lists.
    - The app config: `Measure-Command { npx vitest list --filesOnly --changed=HEAD }`
    - The scripts config: `Measure-Command { npx vitest list --filesOnly --changed=HEAD --config vitest.scripts.config.ts }`. A static import scan on 2026-12-23 found about 15 scripts tests that reach `max-pain.ts`. That is an upper bound and unverified.
  - Remove the line with Edit.
- [ ] If either walk took more than 60 s, stop and bring the numbers to the owner (spec Design 3). An `app` gate pays for both walks, one after the other.
- [ ] Otherwise record both times in the spec's "As built".

### Task 3.1: The `app` rules and the guard test

**Files:**
- Modify: `scripts/_lib/gate-plan.mjs` (`RULES` gains every `app` row of the spec's "Tests whose inputs are not imports" table), `scripts/_lib/gate-plan.test.mjs`

**Interfaces:**
- Produces `READS_ONLY_TEMP: readonly string[]`: the test files, in either config, that read only temp dirs. The guard skips them.
- Produces `READS_ONLY_COVERED: readonly string[]`: the test files that read only paths whose **area** already runs them. That means `scripts` paths for a scripts test, since that area runs every scripts test, or `global` paths, which give the full plan. An example is a scripts test that reads its own fixtures. The guard skips them too, and each entry carries a comment naming what it reads. The test is by area, not by folder: `scripts/README.md` is `docs`, so a scripts test that reads it isn't covered.
- **A test that reads a `docs` or `python` file** needs that file in `guarded` plus a `RULES` row. A row alone does nothing, because `isNothingToCheck` reads the areas, so a docs-only commit never runs it. `cron-monitor-coverage-2026-10-29.md` is the precedent.
  - One such reader is known: `private-content.hook.test.mjs` reads the "Push scan setup" lines of `scripts/README.md`.
  - So this task adds `scripts/README.md` to `guarded`, with a row to that test. An edit to that README then needs a seal, as for every file a JS test reads (owner decision 1, as spec Design 2 applies it to `guarded`).
- Also produces three catch-all rows:
  - Any `src/` or `api/` `.ts`, `.tsx` or `.mjs` file → `scripts/_lib/spawn-test-group.test.mjs`. A `scripts/_lib/` change needs no row: its area already runs every scripts test, this one included.
  - Any path `coverage.include` matches (`src/**/*.ts`, `src/**/*.tsx`, `api/**/*.ts`) → `scripts/_lib/coverage-thresholds.test.mjs`.
    - The Facts row ("adding, removing or renaming a covered file") can't be told apart from an edit by path alone, so every covered change runs it.
    - It is one fast file.
  - Any `TEST_INCLUDE` test file → `scripts/_lib/gate-plan.test.mjs`, the guard. Without this row, a commit that adds a test reading repo files, with no rule for it, never runs the guard locally; only CI would catch it. A new scripts test runs the guard through its own area.
- A rule test runs in the Vitest stage its folder gives (`vitestStageOf`). The `scripts/_lib/` ones go to `scripts-vitest`:
  - `spawn-test-group`, `coverage-thresholds`, `eslint-api-src-scope`, `eslint-api-guard`, `vercel-build-file-set`, `flow-data-backfill`, and the guard.
  - Until Task 3.3, an `app` path still makes the plan full. So these rows change only `rulesFor` and the `extraTests` of a full plan, which its chain doesn't read.

- [ ] **Step 1: Write the failing tests.**
  - **`rulesFor`:**
    - `vercel.json` → the 8 `api/__tests__` files the spec names.
    - `src/App.tsx` → the 6 App wiring and nav-anchor files.
    - `src/main.tsx` → `live-session-signal`, `owner-session-renewal` and `botid-protect-sync`.
    - `api/_lib/db-migrations.ts` → `flow-data-backfill` and `no-session-set`. The guard settles which of `flow-data-backfill` and `flow-data-backfill-pglite` reads it; pre-flight didn't.
    - `api/x.ts` → `no-session-set`, `botid-protect-sync`, `eslint-api-src-scope`, `eslint-api-guard`, `vercel-build-file-set`, `spawn-test-group` and `coverage-thresholds`.
    - `api/newdir/x.ts` → includes `coverage-thresholds`.
    - `api/__tests__/new-reader.test.ts` → includes `gate-plan.test.mjs` and `spawn-test-group`; `api/x.ts` (not a test file) → no `gate-plan.test.mjs`.
    - `scripts/_lib/x.mjs` → no `spawn-test-group` row.
    - Today's row `rulesFor(['api/x.ts', 'README.md'])` → `[]` changes to the `api/x.ts` list.
  - **Every test path in `RULES` exists on disk.**
  - **The guard:** walk every `TEST_INCLUDE` file **and** every `SCRIPTS_TEST_INCLUDE` file with `fs` (no glob library). Read both lists from their configs, as `scripts/_lib/spawn-test-group.test.mjs` does. Pre-flight on 2026-12-23 counted about 1,076 files (914 app, 162 scripts), and the plan review's heuristic flagged about 71 of them. Both counts are unverified.
    - A file is a reader when it has a repo-root anchor (`process.cwd()`, `import.meta.url`, `__dirname`, or a `ROOT` constant) together with any of these:
      - an import of `fs`, `node:fs` or `fs/promises`;
      - an import of `tinyglobby`, or a `globSync`/`fs.glob` call;
      - a `new ESLint(` with a `cwd`.

      The last two are how `coverage-thresholds` and `eslint-api-guard` read the repo. The plain-`fs` heuristic missed both (the plan review ran it over all 961 files then: 53 flagged, these two missed).
    - Every reader must be named in `RULES`, `READS_ONLY_TEMP` or `READS_ONLY_COVERED`. On a miss, the test lists the files. A scripts test that reads a file whose area is neither `scripts` nor `global` needs a `RULES` row, as `vercel-build-file-set` does for `src/`.
    - The heuristic must flag **every** test file the spec's Facts table names. The test lists them all and asserts each one is flagged.
- [ ] **Step 2:** Run `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Fill in `RULES`, `READS_ONLY_TEMP` and `READS_ONLY_COVERED` until the guard passes. Read each flagged file to decide which list it belongs in. Don't sharpen the heuristic just to drop a real reader.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review`, then commit with the "As built" lines from Tasks 2.6 and 3.0: `feat(gate): Map the tests whose inputs are not imports, with a guard`.

### Task 3.2: `gate-select`

**Files:**
- Create:
  - `scripts/_lib/gate-select.mjs` and `scripts/gate-select.mjs` (the CLI)
  - `scripts/_lib/gate-select.test.mjs` (pure; the `scripts-main` project)
  - `scripts/_lib/gate-select.cli.test.mjs` (spawn: it runs a nested Vitest; `scripts-spawn`)
  - A fixture project under `scripts/_lib/gate-select-fixtures/project/`, laid out like the repo:
    - `vitest.config.mjs`, the app-like config. It imports nothing: a plain `export default { test: { … } }`. It has:
      - `globals: true` and `include: ['tests/**/*.fixture-test.mjs']`;
      - `coverage.include`, `exclude` and threshold keys shaped like the repo's;
      - `coverage.reporter: ['lcovonly']`. Vitest's default reporters write no `lcov.info`; the repo gets one only from `vite.config.ts`'s `reporter` list, and the `run` override sets no reporter.
    - `vitest.scripts.config.ts`, the scripts-like config, under the file name the CLI uses for the scripts stage. It imports nothing either: `globals: true`, `include: ['scripts/**/*.fixture-test.mjs']`, and no coverage block.
    - Small modules `src/{a,b,d,e}.mjs`; `a`, `b` and `d` import `src/shared.mjs`.
    - One app-side test per module, `tests/{a,b,d,e}.fixture-test.mjs`, which uses the globals and imports only its module.
    - Two scripts-side tests: `scripts/a.fixture-test.mjs` imports `src/a.mjs`; `scripts/f.fixture-test.mjs` imports nothing from `src/`.
    - The repo's own includes never collect that name: `*.fixture-test.mjs` isn't `*.test.mjs`.
    - Each fixture test starts with `/* global describe, it, expect */`. `eslint .` applies `no-undef` to `.mjs` files under `scripts/`, and an import from `vitest` wouldn't resolve from the temp copy.
    - Nothing in it is untested, so a `run-all` over it passes its floors. A case that needs an untested file writes `src/c.mjs` into its own copy.
  - `scripts/_lib/gate-select-fixtures/drive.mjs`, a driver. It reads `{ root, config, coverage, changed, extraTests }` as JSON from `argv[2]`, calls `runGateSelect`, and exits with its result. It reads no plan record.
- Modify:
  - `scripts/_lib/coverage-floor.mjs` and its test (`diagnoseCoverage`)
  - `scripts/_lib/gate-plan.mjs`:
    - Export `vitestStageOf`, which is private today.
    - Add the two new test files to `READS_ONLY_COVERED` (Task 3.1), or the guard fails this task's own gate. Both read only `global` paths:
      - `gate-select.test.mjs` reads `vite.config.ts` and writes a temp types-only file;
      - `gate-select.cli.test.mjs` copies the fixture (`gate-select*`) from `import.meta.url`.
  - `vitest.scripts.config.ts`: the CLI test joins `SCRIPTS_SPAWN_TEST_FILES`
  - `vite.config.ts`, only if the threshold override works no other way (spec Design 3). It is `global`; `vitest.scripts.config.ts` is `scripts`.

  The spawn tests write nothing into the repo, so `.gitignore` doesn't change.

**Interfaces:**
- Consumes:
  - `evaluateLcov`, `parseLcov`, `checkFloors` and `formatViolation` from `coverage-floor.mjs`. It imports nothing itself, so it stays pure.
  - `vitestStageOf` from `gate-plan.mjs`, which is builtin-only.
  - In the CLI only, `readPlanRecord` (Task 2.3). The `_lib` module doesn't import `review-gate.mjs`, which reaches `node:child_process` through `git-run.mjs`, so `gate-select.test.mjs` stays in `scripts-main`.
  - `picomatch`, loaded through Vitest's own dependency tree: `createRequire` on `vitest/package.json`, as `coverage-thresholds.test.mjs` does. Then the match uses the copy Vitest's coverage uses. `picomatch` is not in `package.json`; it comes in only through Vitest's dependencies (4.0.7, hoisted).
- Produces:
  - `coverageSet(changed: string[], coverage: { include: string[], exclude: string[] }, root: string): string[]`.
    - It matches as coverage-v8 does: `picomatch.isMatch(path, include, { contains: true, dot: true, ignore: exclude })` (`coverage.DM_a_rWm.js:674`). `coverage-thresholds.test.mjs`'s `coveredFiles` is the repo's precedent. It returns repo-relative POSIX paths.
    - Absolute paths, backslashes and a lowercase drive are normalized first.
    - A path that no longer exists on disk is dropped. `changedPaths` lists a deletion by its old path and both sides of a rename, but coverage-v8 globs `include` on disk, so a deleted file never gets a record. Kept, it would read as `missing`, with the wrong cause. Renames happened in 2 commits on `main` since 11-04.
    - A file with no runtime code (`hasRuntimeCode` false) is dropped. A types-only module gets `LF:0`, which the full gate's `checkFloors` passes (its `found > 0` test, `coverage-floor.mjs`).
  - `hasRuntimeCode(text: string, fileName: string): boolean`. It is true when TypeScript's `transpileModule` output (comments removed, JSX preserved), minus `export {};` and whitespace, is non-empty. TypeScript drops type-only imports, exports, types and interfaces, so a types-only file comes out empty.
  - `decideSelection({ selected, total, coverageSet }: { selected: number, total: number, coverageSet: string[] }): 'none' | 'run' | 'run-all' | 'unreached'`.
    - `selected > total / 2` → `run-all`.
    - 0 selected with an empty coverage set → `none`.
    - 0 selected with a non-empty coverage set → `unreached`.
    - Anything else → `run`.
    - `total` is the number of that config's test files. The scripts stage always passes an empty coverage set, so it never gets `unreached`.
  - `matchExtraTests(candidates: string[], extraTests: string[]): { matched: string[], unmatched: string[] }`.
    - `candidates` are the repo-relative POSIX paths of every globbed spec (`globTestSpecifications()`, `moduleId` made relative).
    - An entry ending in `/` matches by prefix; any other entry must equal a candidate.
    - The match never uses the path string of `getModuleSpecifications(abs)`. On Windows that compares exact strings (`_isCachedTestFile`, `cli-api…js:10882-10883`), and a backslash path silently matches nothing.
  - `testsForStage(extraTests: string[], stage: 'vitest' | 'scripts-vitest'): string[]`: the entries whose `vitestStageOf` is `stage`. A `scripts/_lib/` rule test never reaches the app config, where `matchExtraTests` would call it `unmatched` and every `app` gate with a `.ts` change would fail.
  - `diagnoseCoverage(lcovText: string, set: string[], { root }: { root: string }): { missing: string[], unreached: string[] }`, in `coverage-floor.mjs`.
    - `missing`: no `SF:` record at all.
    - `unreached`: a record with `LF` above 0 and `LH:0`, which is what `allTestsRun = true` adds for a file no selected test loaded. `LF:0` counts as reached, as `checkFloors` treats it.
  - `runGateSelect({ root, config, coverage, changed, extraTests }: { root: string, config: string | null, coverage: boolean, changed: string[], extraTests: string[] }): Promise<0 | 1>`.
    - **`config`** is a config file relative to `root`, or `null` for Vitest's default lookup. That lookup finds `vite.config.ts` in the repo (`vitest.shard.config.ts` isn't a default name) and `vitest.config.mjs` in the fixture.
    - **`coverage`** is true for the app stage. Then everything below about the coverage set, the threshold override, `run-all`'s second instance and the floor applies.
    - When `coverage` is false (the scripts stage):
      - the coverage set is empty and `coverage` is `{ enabled: false }`;
      - no floor line is printed;
      - `run-all` runs every globbed spec on instance 1.
    - **Config.** `resolveConfig` (exported by `vitest/node`) gives the resolved `coverage.include`, `exclude` and threshold keys. Then compute the coverage set.
    - **Instance 1: the walk, and the usual run.** `createVitest('test', { root, config, watch: false, related: <absolute changed paths>, passWithNoTests: true, coverage })`.
      - For the app stage, `coverage` is `{ enabled: set.length > 0, include: set, thresholds: undefined, reportsDirectory: 'coverage' }`.
      - `createVitest`'s options are merged at `configResolved` with `deepMerge({}, configDefaults, viteConfigTest, options)` (`cli-api…js:14231`). `deepMerge` assigns an explicit `undefined` (`@vitest/utils/dist/helpers.js:317-337`), while `{}` would leave every key in place. That was checked by reading the code (pre-flight, 2026-12-23), not by running it. Spawn case (b) pins it. If the keys survive, set each key read from `resolveConfig` to 0 instead. A temp config that spreads `vite.config.ts`, as `vitest.shard.config.ts` does, is the fallback, with precedent.
      - Then: `getRelevantTestSpecifications()` for the graph part, and `globTestSpecifications()` plus `matchExtraTests` for the rule part. An `unmatched` entry returns 1 with `gate-select: rule test <path> matches no test file`. Then the union, then `decideSelection`.
    - **Before either run, `await vitest.standalone()` on the instance that runs.** `createVitest` doesn't set up the coverage provider, and `runFiles` only calls `this.coverageProvider?.…` (`cli-api…js:13637-13671`). `standalone()` sets it up (`initCoverageProvider`, `:13380`), cleans the report dir, and fires the reporters' `onInit`, which prints the `RUN v…` banner the summary reads (`:13563-13567`).
    - **`run`:** `standalone()`, then `runTestSpecifications(specs, true)` on instance 1, then `close()`. With `include` narrowed to the set, "all tests run" adds only the set's untested files, at 0% (deviation 9).
    - **`run-all` with coverage:**
      - `close()` instance 1. Create instance 2 with `coverage: { enabled: true }` and no other coverage override. The config never sets `enabled` (`vite.config.ts`, the coverage block; today's chain turns it on with `--coverage`), so without it there is no report at all.
      - Then `standalone()` and `runTestSpecifications(<every globbed spec>, true)`.
      - Then the floor check over the whole report: `evaluateLcov`, as `check-coverage-floor.mjs` does.
    - **The exit code** is 1 when any of these holds; a later step never lowers it:
      - any test module's state is `failed`. A module whose tests are all skipped on this platform reads `skipped`, which Vitest passes too;
      - `unhandledErrors` is non-empty;
      - `process.exitCode` is non-zero after the run. Vitest sets it, and doesn't throw, for failed tests (`TestRun.end`, `cli-api…js:12673`), unhandled errors (`:13981`) and threshold misses (`coverage.DM_a_rWm.js:879`, `:893`);
      - the floor fails.
    - **Prints:**
      - `gate-select: <n> of <total> test files selected (<g> by import graph, <r> by rule); coverage on <k> changed files`. For the scripts stage the part after the semicolon reads `no coverage`.
      - When `run-all`: `gate-select: more than half the test files are selected, so all of them run`
      - When `unreached` (decided before running): `no test reaches <file>; the full gate would fail it at 0%`, one line per file, and returns 1 without running.
      - When the run failed, there is no `diagnoseCoverage` and no floor line, as in the full chain's `vitest run --coverage && check-coverage-floor`.
        - Vitest writes no report after a failed test: `reportCoverage` returns early unless `reportOnFailure` is set (`cli-api…js:13983-13986`; off by default, and `vite.config.ts` doesn't set it).
        - Without this rule, every changed file would read `missing`, with the lowercase-drive cause.
      - After a run with coverage that passed, from `diagnoseCoverage`:
        - an `unreached` file gets the same `no test reaches` line;
        - `missing` files get `coverage floor: FAILED: <files> have no coverage in lcov.info. The known cause is a lowercase-drive cwd (f:\); run the gate from F:\`.
        - Either returns 1.
      - Otherwise, with coverage, the floor line is one of:
        - `coverage floor: OK (<k> changed files)`
        - `coverage floor: FAILED`, then one `formatViolation` line per file
        - `coverage floor: skipped (no changed coverage-included files)`
  - `scripts/gate-select.mjs <stage>`:
    - `<stage>` is `vitest` or `scripts-vitest`. Anything else exits 1 with `gate-select: unknown stage <arg>; expected vitest or scripts-vitest`.
    - It reads the plan record and, on win32, uppercases the cwd's drive letter.
    - `vitest` calls `runGateSelect({ root, config: null, coverage: true, changed: plan.paths, extraTests: testsForStage(plan.extraTests, 'vitest') })`.
    - `scripts-vitest` calls it with `config: 'vitest.scripts.config.ts'`, `coverage: false` and `testsForStage(plan.extraTests, 'scripts-vitest')`.
    - It sets `process.exitCode` to the larger of its return and whatever `process.exitCode` already holds.
    - It ends as Vitest's own CLI does (`ctx.exit()`, `cli-api…js:14032-14047`). After `close()`, it arms an unref'd timer of the config's `teardownTimeout` that calls `process.exit` with that code.
      - A clean run ends on its own, with its output flushed.
      - A handle a plugin or pool worker leaves open can't hold the chain until the 75-min hold cap.
      - The fixture configs have no plugins, so no spawn case shows this. Whether the real config leaves a handle open is unchecked.

- [ ] **Step 1: Write the failing pure tests.**
  - `coverageSet`:
    - With the repo's real lists, read from `vite.config.ts` as `coverage-thresholds.test.mjs` reads them: `api/_lib/max-pain.ts` → in; `src/App.tsx` → out; `api/__tests__/x.test.ts` → out.
    - `f:\\dev\\strike-calculator\\api\\_lib\\max-pain.ts` with `root` `F:\\dev\\strike-calculator` → `api/_lib/max-pain.ts`.
    - A changed path that doesn't exist (`api/_lib/does-not-exist.ts`) → out; a real types-only file under a temp root → out.
  - `decideSelection`: an `it.each` table over the four results.
  - `matchExtraTests`:
    - A prefix entry matches every candidate under it.
    - A file entry matches exactly.
    - A backslash or absolute entry never silently matches nothing: normalize it first, or report it as `unmatched`.
    - A missing file lands in `unmatched`.
  - `testsForStage`: `['api/__tests__/a.test.ts', 'scripts/_lib/b.test.mjs', 'scripts/_lib/']` gives the first entry for `vitest` and the other two for `scripts-vitest`.
  - `diagnoseCoverage`: an `SF:` record with `LF:5`, `LH:0` → `unreached`; `LF:0`, `LH:0` → neither; no record → `missing`; a covered record → neither.
  - `hasRuntimeCode`, an `it.each` table (probed on TypeScript 5.9.3): `import type` plus `export type` and `interface` → false; a value-style `import { B }` used only as a type → false; `export type { Foo } from` → false; `export const x = 1` → true; `export enum E { A }` → true; a `.tsx` component → true.
- [ ] **Step 2: Write the failing spawn tests.**
  - **Where they run.** Each case copies the fixture project into a fresh `mkdtemp` dir and works there, so its `coverage/` and any plan record stay out of the worktree. This matters: a full gate runs this test while the worktree's own plan record is live, and `seal` reads that record at the end.
    - Cases (a)–(e), (g)–(m), (o) and (p) spawn `drive.mjs` with `root` set to the copy. No plan record is involved. (a)–(m) use the app-like config (`config: null, coverage: true`).
    - Cases (f), (n), (q) and (r) go through the real CLI, `scripts/gate-select.mjs`, run in the copy after `setupScratchGit` turns it into a repo. They write the copy's own `review-gate-plan.json` with `writePlanRecord`, run from that cwd.
    - A copy outside the repo still works. Its configs import nothing, its tests use globals, and Vitest loads `@vitest/coverage-v8` with a bare `import()` from its own dist file (`coverage.CTzCuANN.js:11-14`). That resolves from the repo's `node_modules`, not from the root.
  - (a) Changing `src/a.mjs` selects `tests/a.fixture-test.mjs` and not `tests/b.fixture-test.mjs`. `lcov.info` has `src/a.mjs`, and the exit code is 0. The output has Vitest's `RUN v` banner and its `Test Files` totals line, which the summary reads.
  - (b) A changed file above `FLOORS` but below the fixture config's folder floor still exits 0. This pins the threshold override.
  - (c) The case writes an untested `src/c.mjs` into its copy and passes it as changed → exit 1 with `no test reaches src/c.mjs`, without running.
  - (d) A change to only `public/x.txt` prints `0 of`, prints the floor as skipped, and exits 0.
  - (e) A change to `src/shared.mjs` reaches 3 of 4 tests, so all 4 run. Exit 0, and `lcov.info` has an `SF:` record for each of `src/shared.mjs`, `a`, `b`, `d` and `e`.
  - (f) Windows only (`it.runIf(process.platform === 'win32')`), through the CLI's `vitest` stage with a lowercase-drive cwd:
    - (a)'s change gives (a)'s selection and `lcov.info`.
    - A change to only `tests/d.fixture-test.mjs` selects that file alone. The spec's Facts left "a changed test file selects itself" unverified with a lowercase cwd.
  - (g) A selected test that fails → exit 1, with Vitest's `FAIL` line and no `coverage floor:` line at all. No report is written after a failed test, so there is no `missing` line either.
  - (h) In `run-all`, a coverage aggregate below the fixture config's threshold → exit 1, and the output has Vitest's threshold line (`does not meet`), so the case can't pass on a missing report. The case lowers its copy's aggregate first, for example with an untested function in `src/b.mjs` and the `lines` threshold at 100.
  - (i) Only a rule selects a test: changed `src/e.mjs`, and `extraTests` names `tests/d.fixture-test.mjs`, which that change's graph doesn't reach. 2 of 4 run, and the output names `d.fixture-test.mjs`. It runs on win32 as well, where a backslash path would have dropped it.
  - (j) A tested `src/a.mjs` and an untested `src/c.mjs` (written into the copy) changed together → exit 1 with `no test reaches src/c.mjs`, not the lowercase-drive message.
  - (k) `extraTests` names a file that doesn't exist → exit 1 with `rule test … matches no test file`.
  - (l) A deletion: remove `src/e.mjs` and its test from the copy, and pass both old paths as changed → `0 of`, the floor skipped, exit 0. No `no coverage in lcov.info` line.
  - (m) A rename: move `src/e.mjs` to `src/e2.mjs` and update its test's import; changed is both sides plus the test → the test runs, `lcov.info` has `src/e2.mjs`, exit 0. No `missing` line for `src/e.mjs`.
  - (n) The CLI's plan record, `vitest` stage: with a record whose `plan.paths` is `['public/x.txt']`, it prints `0 of` and exits 0. With no record, it exits 1 with `gate-select: no plan on record for this run; run npm run review`.
  - (o) The scripts-like config (`config: 'vitest.scripts.config.ts', coverage: false`): changing `src/a.mjs` selects `scripts/a.fixture-test.mjs` alone, `1 of 2`. Exit 0, no `coverage/` dir in the copy, no `coverage floor:` line, and the count line ends `no coverage`.
  - (p) The scripts-like config with `src/c.mjs` written into the copy and changed (no scripts test reaches it) → `0 of 2`, exit 0, and no `no test reaches` line: the scripts stage never judges coverage.
  - (q) Through the CLI's `scripts-vitest` stage, with a record whose `plan.paths` is `['src/a.mjs']` and whose `extraTests` is `['api/__tests__/nope.test.ts', 'scripts/f.fixture-test.mjs']`. It runs `scripts/a.fixture-test.mjs` (graph) and `scripts/f.fixture-test.mjs` (rule) and exits 0. No `matches no test file` line, which shows the app-stage entry was left out.
  - (r) The CLI with stage `other` exits 1 with `gate-select: unknown stage other; expected vitest or scripts-vitest`.
- [ ] **Step 3:** Run both test files with `npm run test:scripts -- scripts/_lib/gate-select.test.mjs scripts/_lib/gate-select.cli.test.mjs`. Expected: FAIL.
- [ ] **Step 4:** Implement.
  - Verify each Vitest call against `node_modules/vitest/dist/chunks/cli-api.B0Pz1_R7.js` (pre-flight re-checked these lines on 2026-12-23):
    - `getRelevantTestSpecifications` `:11497`, `filterTestsBySource` `:11551`, `globTestSpecifications` `:13377`;
    - `runTestSpecifications` `:13608`, which passes `allTestsRun` through (`:13671`);
    - `createVitest` `:14275`, and the options merge at `configResolved` `:14231`;
    - `standalone` `:13563` and `initCoverageProvider` `:13380`.
  - Add the CLI test to `SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts`.
- [ ] **Step 5:** Run `npm run test:scripts -- scripts/_lib/gate-select.test.mjs scripts/_lib/gate-select.cli.test.mjs scripts/_lib/spawn-test-group.test.mjs scripts/_lib/coverage-floor.test.mjs`. Expected: PASS, with `gate-select.test.mjs` in `scripts-main`.
- [ ] **Step 6:** Run `npm run review`, then commit: `feat(gate): Select the tests an app change reaches through Vitest's Node API`.

### Task 3.3: Wire up the `app` tier

**Files:**
- Modify:
  - `scripts/_lib/gate-plan.mjs` and `scripts/_lib/gate-plan.test.mjs`
  - `scripts/_lib/review-summary.mjs` and `scripts/_lib/review-summary.test.mjs`
  - `scripts/_lib/review-gate.cli.test.mjs` and `scripts/_lib/review-gate.plan.cli.test.mjs` (the tests that flip, below)
- Create, under `scripts/_lib/review-summary-fixtures/`: `pass-app-plan.txt`, `pass-app-plan-floor-skipped.txt`, `fail-app-plan-unreached.txt`, `fail-app-plan-rule-unmatched.txt`, `fail-app-plan-scripts-test.txt`

**Interfaces:**
- **`buildPlan` and `runsEverything`:** `app` no longer forces the full plan or the whole chain. Both name it today.
- **An `app` plan's `vitest` field** is every `VITEST_STAGES` id, whatever its `extraTests` hold. Both stages run on every `app` plan, because what each walk selects is known only at run time. Its plan line reads `app [vitest+scripts-vitest]`, or with other areas, `app+docs [vitest+scripts-vitest]`.
- **`stagesFor`** an `app` plan gives all nine stages.
- **`TESTED_AREAS`** gains `app`, so `parsePlanLine` reads the brackets on a label with `app`. Any label that contains `app` and has no brackets is null (`app`, `guarded+app`, `app+scripts` and so on), not the pre-split old-log form: no gate ever printed one, since an `app` path made the plan full until now.
- **`chainFor` for a plan with `app`:**
  - `clear`, then `npm run type-check` (all three projects, not `type-check:scripts`), then the ESLint and Prettier segments.
  - `vite build`, then `node scripts/check-build-output.mjs`, copied from `review:steps`.
  - `node scripts/gate-select.mjs vitest`.
  - The scripts marker step (`SCRIPTS_MARKER_STEP`), then the scripts part, then `seal`.
  - The scripts part is `node scripts/gate-select.mjs scripts-vitest`. When the plan's areas include `scripts`, it is instead today's scripts segment with the plan's `scripts-vitest` tests, `scripts/_lib/` among them. Every scripts test runs then anyway, so a walk would buy nothing (deviation 10).
  - The per-stage `EMPTY_VITEST` check and the `STAGE_MISMATCH` check don't apply to an `app` plan: its `vitest` field is fixed, and `gate-select` may have no rule tests for a stage.
- `isNothingToCheck` and `shouldClearCaches` don't change. An `app` plan isn't full, so it keeps the caches.
- **`review-summary`:**
  - A `gate-select: <n> of <total>` line opens the `vitest` zone, as `VITEST_RUN` does. Zones only move forward, so the second one, after the scripts marker, stays in the scripts zone. Each becomes the note of its zone's Vitest stage.
  - `no test reaches …` and `gate-select: rule test … matches no test file` are failure details of the Vitest stage whose zone they are in. Without this, an `unreached` run, which prints no Vitest banner, would show as "not reached" with no reason.
  - `FLOOR_RESULT` also accepts `skipped`, which gives the floor stage `status: 'skipped (no changed coverage files)'`. A `coverage floor: FAILED: … have no coverage` line is a floor failure detail.
  - A Vitest stage that selected nothing prints no `RUN` banner and no totals. Once the chain has moved past it, it reads `pass`, with its count line as the note.

- [ ] **Step 1: Write the failing tests.**
  - `chainFor`:
    - An `app+docs` plan gives exactly the chain above, with no `vitest run` and no `check-coverage-floor`.
    - An `app+scripts` plan gives the same chain up to the marker, then the scripts segment with `scripts/_lib/`, then `seal`.
    - An `app+guarded` plan whose guarded rules name one `api/__tests__/` test and one `scripts/_lib/` test gives the `app+docs` chain: each `gate-select` step takes its own from the plan record.
  - `buildPlan(['api/x.ts'])` → not full; `areas` is `['app']`; `vitest` is `['vitest', 'scripts-vitest']`.
  - `formatPlanLine` and `parsePlanLine` round-trip `app [vitest+scripts-vitest]` and `app+docs [vitest+scripts-vitest]`. `review-gate: plan app, …` and `review-gate: plan guarded+app, …` with no brackets → null.
  - `stagesFor` an `app` plan → all nine.
  - The summary fixtures. They are made by hand in the shape of today's real logs, since no app chain has run yet; Task 3.4 checks them against the first real one.
    - `pass-app-plan.txt` → all nine `pass`, and each Vitest stage's note carries its `gate-select:` count line.
    - `pass-app-plan-floor-skipped.txt` → both Vitest stages `pass` with `0 of`, the floor skipped, and `ok` true.
    - `fail-app-plan-unreached.txt` → `vitest` `fail`, with the `no test reaches` line as its detail. The floor, the scripts tests and the seal read `not reached`.
    - `fail-app-plan-rule-unmatched.txt` → `vitest` `fail`, with the rule line as its detail.
    - `fail-app-plan-scripts-test.txt` → `vitest` and the floor `pass`; the scripts tests `fail`, with the `FAIL` line as the detail; the seal `not reached`.
  - **The tests that flip** (found in pre-flight, 2026-12-23):
    - `gate-plan.test.mjs`: the rows that expect an `app` path to give a full plan. Among them are the "sends %s to an area" brace-pattern rows that build a plan, `chainFor` verbatim for `api/x.ts`, and `stagesFor` for `app`.
    - `review-gate.cli.test.mjs`:
      - Delete Task 2.3's "an api/x.ts change is a full plan that keeps .cache for the chain" case. The `shouldClearCaches` table covers that rule, with `['api/x.ts']` → false.
      - The other `onlyAnApiFileChanged` cases expect `planLine('full', …)`. Move them to a path that is still full, and have them assert only the plan line and its reason.
      - After Phase 3, every cause of a full plan that is left (`--full`, CI, a git failure, `global`, `unknown`) clears `.cache/`, so `shouldClearCaches` equals `plan.full`. The `cache:yes` / `cacheKept: true` expectations of the moved rows go, the `CI=false`, `CI=1` and `npm_config_full=''` rows among them. From then on, only the unit table covers keeping the caches.
    - `review-gate.plan.cli.test.mjs`: the case where `api/y.ts` joins during the wait expects `planLine('full', 2, …)`. Move it to a path that is still full.
    - A CLI test in these files that needs a full chain uses a path that is still full (a `global` one) or `--full`. None may build a real `app` chain in a scratch repo: it would run `npm run type-check`, `vite build` and `gate-select` there. The one-line `review:steps` stubs from `writePackage` can't serve an `app` chain either: `segmentFor` throws `review:steps has no eslint step`.
- [ ] **Step 2:** Run the tests with `npm run test:scripts -- <files>`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests again. Expected: PASS.
- [ ] **Step 5:** Run `npm run review`, then commit: `feat(gate): Run only the reachable tests for src and api changes`.

### Task 3.4: Push and measure Phase 3

- [ ] Push Phase 3, then `git fetch`, for the same reason as Task 2.6. Watch the first CI run and its Deploy Gate.
- [ ] Check that Vercel held the production deployment until the Deploy Gate passed: the record Task 0.2, Step 3 never made.
  - Vercel builds a push when it changes a path outside `ignoreCommand`'s list. `vitest.scripts.config.ts` (Task 3.2) is one: `vercel.json`'s `ignoreCommand` excludes only `sidecar`, `ml`, `uw-stream`, `nightly`, `docs`, `scripts`, `pine`, `.claude` and `*.md` (checked 2026-12-23).
  - If Vercel skipped this push, check the first push it builds, and record that here.
- [ ] On a quiet box, time a typical `app` change: one `api/_lib` module plus its test. Target: 5 min or less, both walks included. Check that the plan line reads `plan app [vitest+scripts-vitest]`.
- [ ] Also time a change to only `src/App.tsx`, which has an empty coverage set.
- [ ] Check the first real `app` gate's summary against Task 3.3's hand-made fixtures. Where its log differs, cut the fixtures again from it.
- [ ] Revert the probe edits with Edit. Record both times in "As built" (Edit; this rides in Task 4.1's commit).

---

## Phase 4: The docs

### Task 4.1: Say how the tiered gate works

**Files:**
- Modify: `CLAUDE.md` ("The Loop" step 2, "Commit gate"), `docs/superpowers/specs/commit-gate-2026-10-28.md` ("No exemptions" becomes a pointer to this spec), `docs/superpowers/specs/gate-lock-2026-11-21.md` (where it describes the chain), `scripts/README.md` (the "Tooling and operations" `review-gate.mjs` entry, which still says `run` always runs the `review:steps` chain; controller ruling, Task 2.4)
- Local-only, not committed: `.claude/skills/test-master/SKILL.md` section 9; `.claude/agents/implementer.md`, `verifier.md` and `code-reviewer.md`; memory `project_gate_tiers.md`

- [ ] **Step 1: Make the edits.** They must say:
  - `npm run review` checks only the areas a change touches.
  - `npm run review -- --full` is the whole-repo health check. An agent that is asked for one runs that.
  - Python-, docs- and `.github`-only commits need no seal.
  - CI runs the full gate on every push to `main`, and Vercel waits for its Deploy Gate.
- [ ] **Step 2:** Commit: `docs(gate): Describe the tiered gate and npm run review -- --full`. Docs-only now needs no gate, because Phase 2 is live.
