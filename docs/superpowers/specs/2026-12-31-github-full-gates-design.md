# Run full gates on GitHub's machines

**Goal:** `npm run review -- --github` runs a branch's full gate on GitHub's Windows machines instead of the owner's PC, and a pass counts like a local one.

**Status:** APPROVED by the owner on 2026-12-31. The trial (Phase 1) is done: the full gate passes on GitHub's Windows machines in about 9 minutes. Phases 2 to 6 are being built since 2027-01-01, when the app lane reached `main` (`239fcacac`).

## Why

- **CPU.** The owner works on the PC while about a dozen sessions run. A full gate took a median of 27 min on 2026-12-30 (37 gates) and 14 min on 12-31 (33 gates), and it is the heaviest thing a session starts.
- **Waiting.** One gate runs at a time, so the short ones queue behind the full ones. On 12-31, 32 ordinary gates ran for 1.7 hours in total and waited 16.7 hours.

**What changed since this was set aside.** The owner put GitHub gates off on 2026-12-30 (`2026-12-30-gate-reach-and-branch-gates-design.md`, "Approaches"). Branch gates have since cut full gates to about one per branch, but the PC is still at its limit. On 2026-12-31 the owner asked what it takes to move them.

**How many can move.** Since branch gates went live (07:11 CT on 12-31), 9 full gates passed by 19:46 CT. By the rules below, 6 could have run on GitHub: about 2 hours of a 12.5 hour stretch, at a median of 20 min each. The other 3 were on a branch that changes the gate's own machinery.

**Two other changes aim at the same two problems,** so these numbers may shrink by themselves. One runs every local gate at a lower CPU priority (`70e0ca8f8`, live since 2026-12-31). The other lets an app gate of a few tests run beside a full one (`239fcacac`, live since 2027-01-01). Neither takes the full gate's work off the PC.

Source for the numbers: `gate-runs.jsonl` and `gate-full-seals.jsonl` in the git common dir, read 2026-12-31 21:16 CT.

## Facts (read 2026-12-31, at `f10a6c91f`)

**The gate**

- `workingTree` (`scripts/_lib/review-gate.mjs`) gives the tree a gate seals. It includes untracked files that aren't ignored.
- The commit hook compares the staged files with the sealed tree. The push check compares the pushed files with a tree in the record of full gates. Both compare content, not commit ids, so the tree doesn't have to come from a local run.
- `addFullSeal` rewrites the record with no lock of its own. That is safe today only because its one writer holds the gate lock.
- A full gate is also the only gate that runs every step on Windows. A root config can break on Windows alone: a lowercase drive letter once gave 0% coverage here, and several scripts tests have cases that run only on Windows. The steps run under Git Bash (`chainShell` in `scripts/_lib/chain-shell.mjs`).
- The PC checks files out with `core.autocrlf=input`. With `false`, 455 files that `.gitattributes` doesn't name by extension, most of them `.mjs`, come out with Windows line endings, and Prettier rejects them.

**CI (`.github/workflows/ci.yml`)**

- It runs the same steps, split over jobs, on **Linux**, and on each push to `main`. In the last three passing runs those jobs were done in about 6 min. `ci-split.test.mjs` keeps them equal to `review:steps`.
- A push to `main` starts 12 jobs or more at once, CodeQL's 3 included. Vercel waits for its Deploy Gate.
- Its `push` trigger names only the branch `main`, so a pushed tag doesn't start it.

**GitHub** (docs.github.com, read 2026-12-31)

- Standard runners are "free and unlimited on public repositories", Linux and Windows, each with 4 CPUs and 16 GB.
- The limit is 20 jobs at once on the Free plan and 40 on Pro. Which one the owner has is unchecked. Here, jobs have waited up to 93 s when four pushes overlapped.
- A run uses the workflow file of the commit it runs on. So a workflow that starts on a pushed tag works before it is on `main`.

**Vercel** builds a preview for a pushed branch: the repo's Dependabot branches have them. Its docs describe builds for branches only, not for tags.

## Approaches

1. **A workflow of its own, on Windows, for a snapshot of the working tree. Picked.** The gate sends the tree it would have sealed, waits, and seals it on a pass. It runs the same steps on the same system as the PC, and CI and the deploy path aren't touched.
2. **Start the existing CI by hand on a snapshot.** Less to write, and the first draft of this spec. But it tests on Linux, so a config change that breaks only on Windows would pass and then fail in every session. It would also start jobs nobody needs, and its Deploy Gate fails on purpose outside a push to `main`.
3. **Push the branch after committing, and only record the pass.** Only committed work goes out. But the commit hook still needs a local gate first, so the PC runs a branch gate (6 to 13 min so far) in place of each full one. That saves about half.
4. **A cloud Claude session per gate.** It counts toward the plan's usage limits, runs Linux, and has no documented way for a local script to wait for its result.
5. **A self-hosted runner.** It would be this PC again, or a second machine to buy and keep.

## Design

### The workflow

`.github/workflows/full-gate.yml`. It starts only on a pushed tag that matches `full-gate/**`, can only read the repo, and uses no secrets. Every job runs on `windows-latest`, under `shell: bash` (Git Bash, as the local chain uses), and sets `core.autocrlf` to `input` before the checkout.

| Job         | Steps of `review:steps`                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `checks`    | type-check, ESLint, Prettier (`--check`), tooling syntax (Python 3.14), build, build output                                         |
| `app-tests` | the app's Vitest run, 4 shards                                                                                                      |
| `scripts`   | the scripts tests, 3 shards, with `TEMP` and `TMP` set to `${{ runner.temp }}`                                                      |
| `verdict`   | checks that all 4 shards' results arrived, as CI does, merges them, then checks the coverage limits and floor. Needs the other jobs |

A new block in `ci-split.test.mjs` holds these jobs to `review:steps`, as it does for CI, so neither can lose a step unnoticed.

### The command

`npm run review -- --github`, in a worktree, in place of `npm run review -- --full`. The flag means a full plan. `planFlags` also reads `npm_config_github`, because `npm run review --github`, without the `--`, arrives that way, as `--full` does.

It takes the worktree pipe, so no second gate starts in that worktree, and then a lock of its own: **one GitHub gate at a time.** One gate (9 jobs, 8 of them at once) beside a push to `main` (12 or more) is already about 20 jobs, and a deploy shouldn't wait for a gate. It never takes the gate lock, so local gates run beside it, and it holds the small lane only while it formats.

1. **Format** with the chain's own `prettier --write` step, because the workflow only checks. It holds the small lane meanwhile, which `sync-deps.mjs` needs before it replaces `node_modules`. It clears `.cache/` first when a full plan would (`shouldClearCaches`).
2. **Make the snapshot:** the tree from `workingTree`, in one new commit whose parent is the merge-base with `origin/main` and whose message is always `Gate snapshot`. So only the end state goes out, not the branch's commits or their messages. The commit never lands on a branch.
3. **Check that snapshot, and refuse** with the reason and what to do instead, when:
   - HEAD is on `main` or detached. The main checkout can hold other sessions' work, and a snapshot would publish it.
   - The snapshot holds a path that isn't in the index, which is an untracked file. It lists them: stage the ones that belong to the change, and move or ignore the rest. So nothing goes public by accident.
   - A path that differs between the merge-base and the snapshot is on the local-only list (below).
   - The push scan isn't set up in this clone, by the same tests `.githooks/pre-commit` makes. There it only warns. Here the scan is the only check before the content is public.
   - Git can't answer one of these questions.
   - `gh` is missing or not logged in, or the snapshot has no `full-gate.yml` (rebase onto `origin/main`).

   These read the snapshot itself, after the last wait and the formatting, so an edit made meanwhile can't slip past them. The same checks also run on the working tree before the wait for the lock, only to fail early.

4. **Push it** as the tag `full-gate/<first 12 of the tree>-<time>`, with no local tag. The hooks run as on any push. The push scan reads all new content, so a private path or transcript id stops it here.
5. **Wait:** find the run by the snapshot's commit id, then ask every 30 seconds, for at most 45 minutes.
6. **Judge** the run, which must be `full-gate.yml`'s, on that commit. It waits for every job to end, so one run shows every failure. The first row that fits counts:

   | What GitHub reports                                                                                                                                                        | Outcome    |
   | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
   | A job failed in one of the steps taken from `review:steps`                                                                                                                 | Failed     |
   | Every job in the table ended in `success`                                                                                                                                  | Passed     |
   | Anything else: a job cancelled, timed out, skipped or missing, a failure in another step such as the checkout or `npm ci`, the 45 minutes ran out, or GitHub didn't answer | No verdict |

   "Passed" also needs every step taken from `review:steps` to have ended in `success`, in each job that holds it. GitHub leaves a job in `success` when one of its steps was skipped, so the jobs alone would pass a check that never ran. A skipped or missing step with every job in `success` is "No verdict".

   A run with a job the gate doesn't know, or with two jobs of one name, is "No verdict" even beside a failed step, because its names can't be trusted then.

   The job and step names come from the workflow file, and a test reads them there. "Every shard's blob arrived" is not one of the steps taken from `review:steps`: a blob that didn't arrive is "No verdict".

7. **Passed:** seal the snapshot's tree and put it on the record, with the run's id. An edit made while it ran isn't in that tree, so the commit hook blocks it, as it does today.
8. **Failed:** drop this worktree's older seal, as a local gate does, print the failed steps with the end of their logs, and exit 1.
9. **No verdict:** keep the older seal, say "no verdict" and why, name the local command, and exit 1. It never starts a local full gate by itself, because that is the load the owner wants gone.
10. **Clean up:** cancel what is left of the run, then delete the tag. A killed session can't do that. So each GitHub gate, once it holds the lock, first cancels any unfinished run of `full-gate.yml` and deletes every `full-gate/` tag: with one gate at a time, whatever is left belongs to nobody.

It adds its line to `gate-runs.jsonl` with a `github` field (run id, start, end, and when it got and gave back the GitHub lock), so the two kinds can be compared. Its `holds` lists only the lane it formatted in.

**The record's second writer.** A GitHub gate can finish while a local one holds the gate lock. So `addFullSeal` changes from rewriting the file to appending one line, as `appendGateRun` does, and readers use the last 100. A worktree still on the old code can rewrite the file and lose a line added at that moment. That costs one repeated gate, and it ends as worktrees rebase.

**The messages.** `branchHint`, `branchReminder`, `notOnRecord` and the push check's refusal all tell a session to run `npm run review -- --full`. They keep that, and each gets the same fixed sentence after it: on a branch, `npm run review -- --github` can run it on GitHub instead, never for a security fix, and `CLAUDE.md` says when. They don't work out whether it is allowed: the command does that, and no code can recognise a security fix.

### What stays on the PC

| Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Why                                                                   | Enforced by             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ----------------------- |
| The gate's own machinery: the `scripts/` files and `.githooks/pre-commit` in `AREA_PATTERNS.global`, except `gate-plan*.test.mjs`, and `gate-plan.mjs` wherever the list isn't built from it (the bullet below); the `scripts` block of `package.json`; and, in `.github/workflows/`, every file but `ci.yml`, plus that one's `on:` block, because a pushed tag runs the workflows it carries                                                                                                                                                                                                                                                                                                                                       | A local full gate is also the live test of that code and of the chain | The command refuses     |
| Files that check a login, token or secret, or keep one out of logs or records: `api/auth/`; `schwab.ts`, `schwab-fetch.ts`, `auth-*.ts`, `guest-auth.ts`, `secret-*.ts`, `request-scope.ts`, `cron-helpers.ts`, `cron-instrumentation.ts`, `redact-*.ts`, `logger.ts` and `sentry.ts` in `api/_lib/`; `api/ml/analyze-plots.ts`; `api/push/notify.ts`; `src/utils/auth.ts`; `schwab-local.mjs`, `backfill-cli.mjs`, `db-host.ts` and `tastytrade-probe.ts` in `scripts/_lib/`; `envfiles.py` and `redact.py` in `ml/src/research_ledger/`; `auth.py`, `health.py` and `takeit_server.py` in `sidecar/src/`; `auth.py`, `health.py` and `logger_setup.py` in `uw-stream/src/`; `sentry_setup.py` in both; `nightly/src/monitoring.py` | The snapshot is public before the owner has read the change           | The command refuses     |
| Any other change that fixes a security hole                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The same                                                              | A rule in `CLAUDE.md`   |
| Ordinary, branch and small-lane gates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Most take 3 min or less here                                          | They don't use the flag |

- The list is a file of its own, `scripts/_lib/full-gate-paths.mjs`, and the command is `scripts/_lib/full-gate-github.mjs`. The `full-gate` prefix already makes both part of the gate's machinery, so a branch that changes either is refused. The branch runs its own copy of the check, though, so any code the check runs on can be edited to let itself past: those two, and also `full-gate-snapshot.mjs`, `gate-changes.mjs`, `git-run.mjs`, `pushed-paths.mjs`, `gate-plan.mjs` and `review-gate.mjs` in `scripts/_lib/`, and `scripts/review-gate.mjs`. Loading the list from `origin/main` wouldn't close that, since the code that loads it is the branch's too. So the review of a change to any of them looks for it.
- `gate-plan.mjs` can move because most edits to it add a path or a test rule, which its own tests cover, and those tests can move with it. Every other `gate-plan*` file stays, a new module included. A change to `gate-plan.mjs` stays where the list is built from it, because a branch could otherwise take a file off the list it is judged by: everything from the top of the file to the end of the `global` area (its imports and `GATE_LIB_PREFIXES` with it), and `LIB_DIR` to the end of `matchesPath`. A part that can't be cut out counts as changed.
- The second row takes shared modules that keep a secret out of logs or records. A private redact inside a single script (`scripts/_probe-stocks-*.ts` and the like) stays off it.
- The third row can't be checked by code, and an implementer may not know that its change is a security fix. So an implementer uses `--github` only when its brief says so, and the main session decides.

### What becomes public

The repo is public. A snapshot can be read by anyone who finds its tag or its commit id, and GitHub's docs say that removed commits can stay reachable by id. Treat it as public for good. Today the same code goes public when it lands on `main`. What is new:

- it goes out before the last review round, and, for trade math, migrations and the research ledger's code, before the owner's yes. Nothing deploys from it;
- work that is later changed or dropped stays readable.

## Phases

1. **Trial. Nothing lands on `main`.** Write `full-gate.yml`, push one snapshot of `main` plus that file as a tag, and write the answers into this spec:
   - Do all steps pass on `windows-latest`?
   - How long from push to verdict, and which job is slowest? Installing packages has no cache to use, so time that too.
   - Does Vercel or CodeQL start anything for the tag?
   - Does any job of a push to `main` wait while a gate runs? If no push overlaps, start a second snapshot beside the first and read the queue times.

   **What each answer leads to:**
   - A step that can't pass without changing what it checks: stop, and go back to the owner.
   - More than 20 min to a verdict with no queue: split the slowest job. The scripts tests can be sharded as the app's are, and `checks` can become two jobs. Still more than 20 min: stop, and go back to the owner.
   - Vercel builds the tag: stop, and go back to the owner. CodeQL scans it: count its jobs with the gate's.
   - A push's jobs wait more than 2 min because of a gate: use fewer, longer jobs. If that isn't enough, stop, and go back to the owner.

   **The answers (2026-12-31, two runs):**

   | Run                               | Result                        | Push to verdict | Slowest job              |
   | --------------------------------- | ----------------------------- | --------------- | ------------------------ |
   | `trial-1`, scripts tests in 1 job | 1 test of 11,936 failed       | 18.4 min        | scripts tests, 16.2 min  |
   | `trial-2`, scripts tests in 3     | everything passed, all 9 jobs | 9.1 min         | scripts shard 2, 7.5 min |
   - **Every step passes.** The one failure was about the runner, not the code. Its `TEMP` is a short 8.3 path (`RUNNER~1`), TypeScript resolves `typeRoots` files to the long one, and a test in `vercel-build-file-set.test.mjs` compares the two. A short `TEMP` breaks the same test on the PC. `${{ runner.temp }}` is a long path.
   - **The same setting came with a speedup:** `private-content.hook.test.mjs` went from 540 to 276 s and `review-gate.plan.cli.test.mjs` from 331 to 178 s. The sharding changed in the same run, so how much each did is unknown.
   - **`npm ci` takes 58 to 107 s** in every job, with no cache.
   - **Vercel and CodeQL started nothing** for either tag.
   - **Pushes to `main` overlapped both runs.** Their jobs waited at most 40 s, usually a few seconds.
   - The trial's file runs each check step after an earlier one failed, and `verdict` after another job failed. Phase 2 drops the second. It keeps the first, but only when the setup before it worked: a check step runs only if `npm ci` passed, and the tooling syntax check only if Python was installed too. Otherwise a broken install would fail every check, and the outcome table would read "Failed" where it should read "No verdict".

2. **The workflow lands on `main`,** with its block in `scripts/_lib/ci-split.test.mjs`, and as a `guarded` file in `gate-plan.mjs` whose rule runs that test. Until Phase 4 nothing uses it. The step conditions are new since the trial, so on the first real run check that all six steps of `checks` ran.
3. **Two writers and a given tree:** `scripts/_lib/full-gate-record.mjs` (append, and the run id) and `scripts/_lib/review-gate.mjs` (seal a given tree), with their tests.
4. **The command:** the new `full-gate-github.mjs` and `full-gate-paths.mjs`, `scripts/review-gate.mjs`, and the new flag in `planFlags` (`scripts/_lib/review-gate.mjs`), with their tests. The flag comes with the command because without it `npm run review --github` would start a local full gate.
   - `gh` is mocked at the module boundary. The tests cover each refusal, a file whose deletion is staged and that was made again, an untracked file and a listed file that appear after the first check, each row of the outcome table, a failed run and one without a verdict with an older seal present, an edit made during the run, a run that isn't ours, and both ways of typing the flag.
   - One test holds the list to the code: every file in `api/` and the three services that uses `secretEquals`, `bearerMatches`, `bearer_ok`, `token_ok`, `timingSafeEqual` or `compare_digest` is on it.
5. **The messages and the instructions:** the sentence in `gate-plan.mjs`, `full-gate-record.mjs` and `full-gate-push.mjs`, with their tests, then `CLAUDE.md` ("Commit gate"), `.claude/agents/implementer.md` and `scripts/README.md`.
6. **Measure,** in the follow-up list, after the first 5 GitHub passes: how many gates moved, how long they took, and the misses. A miss is a local gate, or CI on `main`, that fails on files a GitHub pass had covered. One miss turns the instruction off until it is explained. Five is enough to see whether it works in daily use.

- Phases 2 to 5 change the gate itself, so their full gates run on the PC. Phases 2 and 3 go out in one push, because each push needs a full gate and neither does anything before Phase 4.
- Phase 5 comes after the app lane's own docs change, which edits the same lines of `CLAUDE.md` and `scripts/README.md`.

**To undo:** revert the Phase 5 commit, then the commit that added the command. A clean `git revert` needs no full gate. The workflow can stay: nothing else pushes its tag.

## Questions for the owner

**Answered 2026-12-31:**

1. **May unfinished work be public a little earlier?** Yes, all of it, with trade math, database migrations and the research ledger's code included. The files in the table stay on the PC.
2. **Start now?** Yes: the trial first, and its answers to the owner before anything else is built.

3. **Should every change to server code stay on the PC?** No. `api/`, `sidecar/`, `uw-stream/` and `nightly/` may go, apart from the files in the table. For a security fix outside those files, the rule in `CLAUDE.md` is what keeps it here.
4. **Build Phases 2 to 6 once the app lane is on `main`?** Yes, and use GitHub for every full gate that may move, not only when the PC's queue is busy.
