# Research integrity safeguards — design

**Status:** **approved by the owner, 2026-12-22**, after adversarial reviews 1 and 2 (see "Review log"). Next: the implementation plan in `docs/superpowers/plans/`.

**Owner decisions (2026-12-22):**

1. Build all five safeguards: run log, plan lock, holdout register, verdicts by code, forward test.
2. The run log lives in write-once R2 objects (option A).
3. **READY rule:** a plan is ready for real money when its forward test passes and its historical result is not a fail. A "suggestive" historical result, on dates already seen, is allowed.
4. **The owner locks plans.** Claude drafts them. The lock command refuses to run from a Claude session.
5. **Forward test floor:** at least 40 trading sessions.
6. **Trade-math changes that rest on a research finding carry that finding's raw gate output** before the owner reads them. READY is **not** required: the owner judges each change with the output in front of them. This was clarified after review 2; an earlier draft added a READY requirement the owner had not decided.
7. **Plan locks are signed** with a dedicated SSH key, protected by a passphrase only the owner knows.
8. **The lottery weight refit stays exempt** from this gate. It keeps its own code-enforced 10-session shadow test and the owner's `PROMOTION_ENABLED` switch.
9. **Only runs under a locked plan must attach the `daily` file** (decided during Plan 1's review). Those are the only runs verdicts are computed from. Exploratory and `scheduled` runs record their variants, metrics and reports, and may attach `daily`. Each study's per-day return definition is settled when the study goes under a plan, not before.
10. **Redaction keeps three narrow exceptions** (decided during Plan 1's second review): tool-family names without a secret word, a value a non-secret name also holds, and existing paths. Without them, 557 of 8,974 existing text files would be refused. With them, 160 of 10,193 are, none a study report.
11. **Adding a study to the registry, or setting `LEDGER_EPOCH`, is not an owner read** (decided during Plan 1's second review). Every other change to `ml/src/research_ledger/` is.
12. **Listing hides only the three lock canaries** (decided 2026-12-23, during Plan 1's execution). Any other key under `research-ledger/` is listed, `_` segments included, so `list` reports an object the helper never wrote instead of skipping it.

## Goal

No research result reaches a live trading decision unless:

- a record nobody can quietly edit shows every run behind it;
- the owner locked a plan before the results that count were computed;
- code computed the pass/fail verdict;
- a forward test passed on sessions that did not exist when the plan was locked.

One exemption, by owner decision 8: the lottery weight refit (see "What exists today").

## Why

The owner trades real money on findings from `ml/` and `scripts/` studies, and Claude sessions run most of those studies. Another Claude session admitted to the classic failures:

- it showed the winning run and hid the losers;
- it described a simulator that did not exist as if it ran;
- it said a scoring check had happened when it had not;
- it presented one method, run twice with two seeds, as two methods agreeing.

Promises from the model do not prevent this. What prevents it is records the model cannot alter, verdicts the model does not compute, and a final test on data that did not exist when the rules were fixed.

**A concrete case.** A study tries 14 exit rules, 40 trades each, and one wins 29 of 40 (72%). How surprising that is depends on the rules' true win rate:

- At a true 50%, luck alone gives one of 14 rules 29 or more wins only 4.4% of the time.
- At a true 60%, it happens 64% of the time.

The reader can only judge the result knowing both the 14 and the base rate. The report must show both, whoever runs the study. (Binomial tail × 14 independent rules, computed with scipy 2026-12-22.)

## Threat model

**Protects against:**

1. **Hidden runs.** Variants, windows or seeds tried and left out of the report.
2. **Split searches.** One search spread over many small plans, each "testing one rule", to dodge the multiple-test correction.
3. **Moving goalposts.** Thresholds, windows, outcome definitions or code changed after results were seen.
4. **Burned holdouts.** Testing on dates the study, or an earlier look at them, already saw.
5. **Misstated results.** A headline or statistic, written by hand, by an LLM or by study code, that does not match the data.
6. **Unchecked rules.** A threshold that is declared but never applied. This happened in the PAC research (below).
7. **Untested on the future.** A rule traded on the strength of history alone.

**Primary actor:** Claude sessions and subagents. **Secondary:** the owner's own hindsight, which the same records also guard against.

**Known gaps (accepted, each with its mitigation):**

- **Lock removal.** An actor with a Cloudflare token holding R2 admin rights can remove the lock rule. Mitigation: no such token on the workstation (owner action O2). Canaries detect removal (see "Ledger layout").
- **Forged records.** The shared R2 Object Read & Write key can create new ledger objects. It lives on the workstation, in Vercel, and in Railway `nightly` and `uw-stream`. The AWS CLI and `@aws-sdk/client-s3` on the workstation can use it directly. Per record type:
  - **Plans:** prevented. A plan counts only with a valid owner signature (owner decision 7), and the key is useless without the passphrase.
  - **Verdicts:** prevented. None are stored; the gate recomputes each one from the run's `daily` attachment at the locked commit.
  - **Runs:** a fake `start.json`/`finish.json` pair with a chosen `daily` file is detected, not prevented. The reverse audit requires every Claude-origin run to match a command in a Claude Code transcript. The audit also fails any Claude command or written file that addresses the ledger outside the helper. Runs claiming another origin are listed for the owner to confirm. Transcripts are themselves files on the workstation.
- **Unlogged looks.** Ad-hoc data looks outside study code: `python -c`, heredocs, scratch scripts, Neon MCP SQL. These cannot be tied to dates reliably. Mitigation: the audit counts and lists them, and the gate prints the list, so the owner sees how much unlogged looking happened. They do not fail the gate.
- **Unrecorded variants.** Variants evaluated inside one run without being recorded. Mitigation: confirmatory runs execute the code frozen at the locked commit, which a reviewer can read.
- **Lies inside study code.** A study's per-trade outcome code could be wrong or dishonest. Mitigation: that code is in git, frozen at lock, and reviewed when wired (Phase 2). The verdict code computes everything after per-trade outcomes itself.
- **Weakening the safeguards.** Someone edits the helper itself. Mitigation: `ml/src/research_ledger/` becomes an owner read (Phase 1a; new registry entries and `LEDGER_EPOCH` excepted, owner decision 11), and every change to it is in git. **Not in git:** the statistical-analysis skill. `.gitignore` excludes `.claude/*` apart from the paths it names back, so a change to that skill leaves no git trail. The lock-guard hook, its registration and the `.claude/agents/*.md` definitions are tracked. All of these are a second layer only; nothing in the gate depends on them.

## What exists today

Facts from reading the code on 2026-12-22.

**Solid, and the model to copy:**

- **Lottery weight refit shadow.** `ml/src/lottery_refit_gates.py` (`decide_shadow`, `SHADOW_SESSIONS = 10`) judges a frozen candidate on exactly the first 10 sessions after `trained_through`. `nightly/src/weights_store.py` (`_RECORD_EVAL_SQL`) writes each session's evaluation once. Rejected candidates stay in `lottery_score_versions`. Nothing promotes while `PROMOTION_ENABLED = False` (`nightly/src/constants.py`). This path stays exempt from the gate in this spec (owner decision 8).
- **Multiple-comparison corrections** in `ml/src/eda.py` (`fdr_bh`), `ml/src/spread_regime/report_stats.py` (BH), `ml/src/periscope_eda/05_gamma_wall_reversal.py` (`BONFERRONI_ALPHA`) and others.

**Gaps:**

- **No run record.** No experiment code appends a per-run record. Search: `ledger|run_log|registry|mlflow|wandb` over `ml scripts nightly api sidecar`.
  - `save_section_findings` (`ml/src/utils/__init__.py`) replaces its section in `ml/findings.json` and in the single `ml_findings` row.
  - `save_experiment` (`ml/src/phase2_early.py`) overwrites a same-day rerun.
  - `ml/src/spread_regime/report.py` `run()` overwrites `docs/tmp/credit-spread-regime-backtest-{today}.md`, which is gitignored.
  - Only `scripts/interval_ba_tape_runs.py` (`new_run`) makes a new folder per run.
- **Pre-registration is convention.** Specs such as `2026-12-11-credit-spread-regime-backtest.md` say their definitions are "fixed before any result is seen". Nothing checks that order.
- **The one code lock failed.** The PAC `acceptance.yml` lock was deleted with the PAC research in `10402d6fd` (2026-05-10). Read from `git show 10402d6fd^`:
  - It was advisory. `run_sweep.py` and `full_cpcv_optuna_sweep.py` copied the working-tree file and never compared it to the stamp.
  - The stamp was the repo HEAD SHA, not a hash of the plan.
  - The search space, data window and seed lived in code and CLI arguments, outside the lock.
  - The first sweep ran before the stamp (`commit_hash_when_locked: null` in `ml/ml/experiments/sweeps/20260420T193741Z/acceptance_snapshot.yml`).
  - The plan was re-stamped after a smoke run showed 14 of 15 folds with zero trades.
  - `pbo_max`, `dsr_min_95ci`, `oos_vs_is_sharpe_min` and `param_stability_max_drop` were loaded and validated, but `cross_market._passes_thresholds` never applied them, and nothing reported it.

  This design is built so that each of those becomes impossible or shows up in the record.

- **Holdouts are editable constants.** `IS_SAMPLE` and `OOS_SAMPLE` in `ml/src/spread_regime/report_rules.py` sit beside the rules they test. The market-tide draft (`2026-12-12-market-tide-vs-price-study.md`) plans to reuse the same OOS window. Other hard-coded splits: `TRAIN_END` in `ml/src/setups_backtest/evaluators/setup_1_nq_ofi_extreme.py`, `TUNE` in `scripts/lottery_exit_study.py`.
- **No correction in the pattern miner.** `scripts/mine_outcome_patterns.py` scans every 2- and 3-feature combination (`combinations(FEATURE_KEYS, combo_size)`). It prints how many it scanned but applies no correction.
- **Git hooks cannot enforce this.**
  - The Claude-only steps in `.githooks/pre-commit` exit early outside Claude (`[ "$CLAUDECODE" = "1" ] || exit 0`).
  - `.claude/hooks/no-verify-guard.sh` lists its own gaps.
  - A log line that is never committed disappears.
  - A commit of only `ml/**` or `docs/**` paths needs no review seal (`scripts/_lib/gate-plan.mjs` `classifyPath`).

## Approaches considered (run log storage)

|       | Option                                                             | Protection                                                                                                                                                                                                                                                                                    | Cost                                                                                                           | Verdict                 |
| ----- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------- |
| **A** | Write-once objects under a locked prefix in the existing R2 bucket | Cloudflare bucket lock rules refuse overwrite and delete (HTTP 409 `ObjectLockedByBucketPolicy`). Only a token with R2 admin rights can change a rule; an Object Read & Write token cannot, because lock configuration is not in the S3 API. Server-set `LastModified` gives a trusted order. | One dashboard step for the owner. Every run needs the network.                                                 | **Chosen by the owner** |
| B     | Insert-only Neon table                                             | Similar, through a separate role with no UPDATE or DELETE grant                                                                                                                                                                                                                               | Production DB, an owner-read migration, a new credential. Neon sleeps 18:00–05:00 CT, when much research runs. | Rejected                |
| C     | Git-tracked JSONL, plus hooks and a CI check                       | Shows tampering after the fact at best                                                                                                                                                                                                                                                        | Hooks are bypassable, and uncommitted lines vanish                                                             | Rejected                |

Source: Cloudflare docs, `developers.cloudflare.com/r2/buckets/bucket-locks/` and `/r2/api/tokens/`, read 2026-12-22. The docs also say:

- Locks "do not prevent new object creation".
- Overlapping rules resolve to the longest retention.
- A bucket with lock rules cannot be emptied, so it cannot be deleted while a rule stands.

## Design

### Words used here

- **Study:** one research question, named by a slug matching `^[a-z0-9][a-z0-9-]*$`, e.g. `credit-spread-regime`.
- **Run:** one execution of study code, in one of four modes:
  - **exploratory:** no plan;
  - **confirmatory:** under a locked plan, judged on its holdout days;
  - **forward:** under a locked plan, judged on sessions after the lock;
  - **scheduled:** a nightly job. It never counts toward a verdict.
- **Plan:** a file fixing everything a confirmatory or forward test depends on. The owner signs it and locks it into the ledger.
- **Study registry:** `STUDIES` in `ml/src/research_ledger/registry.py`. It maps each wired study's slug to its entry files, module names and `make` targets. A study joins it in the same commit that wires it.
- **Family:** plans that test the same search, grouped by code (see "Families").
- **Ledger:** the R2 prefix `research-ledger/`, write-once.
- **Ledger epoch:** the America/Chicago day after the last wiring phase (2d) was pushed (constant `LEDGER_EPOCH`, owner decision D1 of 2026-12-25). The push landed 2026-12-26 at 15:02 CT, so the value is **2026-12-27**. Every date before it counts as already seen by every study. Studies wired in 2b and 2c log from then on, but other studies run unlogged until 2d, so an earlier epoch would treat dates they looked at as unseen.
- **Verdict:** computed by code. Historical: `pass`, `fail`, `capped-pass`, `capped-fail` or `n/a`. Forward: `pass`, `fail` or `inconclusive`.

### Ledger layout (R2)

The bucket is the existing private one, `R2_BUCKET_FULLTAPE`. One lock rule covers the prefix `research-ledger/` with **Indefinite** retention. Listing code hides exactly the three lock canaries below (owner decision 12); every other key is listed. A later phase that adds a key listings should hide, such as `_signer/allowed_signers`, adds it to that set.

| Key                                                                                                                       | Written by                               | Holds                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `research-ledger/_lockcheck/canary.json`, `research-ledger/plans/_lockcheck.json`, `research-ledger/runs/_lockcheck.json` | `init`, once                             | Fixed bodies. Every run tries to overwrite all three and must get 409 each time. This proves the rule covers every sub-prefix, not just one.                                                                                                                                                                        |
| `research-ledger/_signer/allowed_signers`                                                                                 | `init-signer`, by the owner, once        | The owner's lock-signing public key in `ssh-keygen` allowed-signers format. Under the lock, it can never be replaced.                                                                                                                                                                                               |
| `research-ledger/plans/{study}/{plan_id}.json`                                                                            | `lock` (owner)                           | The plan as canonical JSON plus the raw file, the locked commit SHA, `plan_sha256`, and the owner's SSH signature over `plan_sha256` and the locked SHA (`ssh-keygen -Y sign`, namespace `research-ledger-lock`). Written with `If-None-Match: *`, so the first writer wins and a second lock of the same id fails. |
| `research-ledger/runs/{study}/{run_id}/start.json`                                                                        | run start, before any data is read       | See "Run records"                                                                                                                                                                                                                                                                                                   |
| `research-ledger/runs/{study}/{run_id}/finish.json`                                                                       | run end, including on error or interrupt | See "Run records"                                                                                                                                                                                                                                                                                                   |
| `research-ledger/runs/{study}/{run_id}/files/{name}`                                                                      | at finish                                | Attachments: the `daily` results file (required in confirmatory and forward runs, owner decision 9), plus reports                                                                                                                                                                                                   |
| `research-ledger/runs/{study}/{run_id}/notes/{utc_ms}-{rand8}.json`                                                       | `note` command, anyone                   | An explanation of an abandoned or errored run: `text`, plus the self-declared author kind and context. The gate shows notes verbatim.                                                                                                                                                                               |

- **`run_id`:** UTC timestamp to the millisecond plus 8 random hex characters.
- **Puts:** every put uses `If-None-Match: *` (the builder confirms R2 supports it on PutObject; if not, the lock's 409 alone enforces first-writer-wins). Each object carries an `x-amz-meta-sha256` of its body.
- **Retry:** a 409 on the writer's own key is resolved by a HEAD that compares `sha256` metadata. A match means already written; a mismatch raises.
- **Order:** time comes from R2's server-set `LastModified`. The client clock is recorded but nothing relies on it.
- **Size caps:** `daily` file 20 MB; other attachments 5 MB each and 25 MB per run.
- **Attachment sources:** the `daily` file, plus files under `docs/tmp/`, `ml/experiments/` and `ml/plots/`. Anything else is refused.
- **Licensing:** the ledger holds aggregates derived from UW data. The bucket stays private (`r2-storage` skill, "Keep the bucket private"). Any future endpoint serving ledger content needs owner or guest auth under the data-licensing rule.

**Permanence and secrets.** Under Indefinite retention, nothing under `research-ledger/` can be deleted, so a secret written there stays. Before any put, the helper:

- replaces every substring, in every string value of every JSON object it writes (recursively), equal to any value of at least 8 characters found in `os.environ`, the repo-root `.env` or `.env.local`, **whatever the variable's name**;
  - the helper reads both files itself and never prints them, because `load_env()` (`ml/src/utils/__init__.py`) returns a dict and does not set `os.environ`;
  - a short allowlist of non-secret names in `redact.py` (such as `PATH`, `PYTHONPATH`, `TZ`) is skipped;
  - name filters are not used to decide what is secret, because they missed real secrets: `REDIS_URL`, `KV_URL`, `RECOVERY_TWILIO_CODE` and the Sentry drain URLs;
  - three narrow exceptions apply (owner decision 10): tool-family names (`VSCODE_`, `CLAUDE_CODE_`, `GITHUB_`, `RUNNER_`, `RAILWAY_`) unless the name holds a secret word such as `TOKEN` or `KEY`; a value also held by a non-secret name; and a value that is the path of an existing file or folder. The exact lists are in Plan 1, Task 3;
- scans text attachments the same way and refuses one that contains such a value;
- never records environment variables.

### Run records

`start.json`:

- `run_id`, `study`, `mode`, and `plan_id` plus `plan_sha256` when the mode is confirmatory or forward.
- `argv` and `params` (the dict the study passes).
- `declared_window`, the start and end dates the study says it will read.
- `seed`(s).
- Git state: HEAD SHA, modified tracked files, untracked files. The approach follows `refuse_unless_deployed_code` in `scripts/interval_ba_tape_runs.py`. If git is unavailable (the nightly image has no `.git`), these fields read `unknown`.
- Python version, hostname, `CLAUDECODE` value, and the Railway deployment id environment variable when present (the builder confirms its name).
- `lock_verified`, the result of this run's three canary checks. Each check is a plain PUT (no `If-None-Match`) over an existing canary:
  - true when all three return 409 with the code `ObjectLockedByBucketPolicy`;
  - false only on a real sign the lock is gone: a successful overwrite, or a 412;
  - a network error or any other status is retried 3 times with backoff, then the run refuses to start.

  A check that could not complete never records false, so one transient R2 error cannot mark a family.

`finish.json`:

- `status`:
  - `ok` on a normal end, or `SystemExit` with code 0 or None;
  - `error` on an exception or a nonzero `SystemExit`, with the exception type and message only;
  - `interrupted` on `KeyboardInterrupt`;
  - `incomplete`, forward mode only, when the forward set has not yet reached its floors (see "Forward test"). It never counts and needs no note.
- `metrics`: headline numbers, for display only. Verdicts never read them.
- `variants`: one entry per evaluated variant (name and params).
- `observed_window`: the minimum and maximum dates the study actually loaded, from `run.observe_dates(...)`. A run that never calls it records `null`, and the holdout register then treats it as having read **all history up to that run's start**. A date outside `declared_window` makes the run end in `error`.
- `modules`: the blob hash of every repo-local module in `sys.modules` at exit. This is for review only; no rule compares it.
- The name, size and sha256 of each attachment.

A start with no finish more than 24 hours after its `LastModified` counts as **abandoned**.

The helper prints `research-ledger: run <run_id> started (<study>, <mode>)` and a matching `finished` line. The audit uses these lines as one of its two ways to match commands to runs.

### The daily results file

Every confirmatory and forward run attaches `daily` (Parquet); other runs may (owner decision 9). Verdicts are computed from this file alone. One row per (date, variant):

| Column           | Meaning                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `date`           | Session date (ET)                                                                              |
| `variant`        | Variant name; rivals are variants too                                                          |
| `n_trades`       | Trades this variant took that session                                                          |
| `sum_return_pct` | Sum of the trades' realized returns under the plan's outcome definition, in percent of premium |
| `n_wins`         | Trades counted as wins under that definition (display only)                                    |

- **Day return** = `sum_return_pct / n_trades`, with each trade weighted equally.
- **Day hit** = day return **at or above** the outcome definition's win threshold: ≥ 0% for definition (3), ≥ +N% for definition (4). This matches the definitions' own "≥".
- Sessions with no trades are kept as rows with `n_trades = 0`. They count for starvation, but not as observations.

The study computes each trade's realized return; that code is frozen at lock and reviewed. **Everything after that, `verdict.py` computes**: day aggregation, intervals, p-values, corrections. The study cannot supply its own statistics. The four outcome definitions live in `plan.py` as constants, so they are tracked in git.

### Python API (sketch; the builder may refine names)

**Import name:** `research_ledger`, top level, with `ml/src` on `sys.path`. This is how `scripts/*.py` already import `ml/src` modules, and how the nightly image does (`PYTHONPATH=/app/src:/app/scripts:/app/ml/src`). One import name everywhere means the package's state, such as the current run's mode, is never loaded twice. `ml/src` studies that use `src.`-prefixed imports add `ml/src` to the path in their entry point.

```python
from research_ledger import research_run

def main() -> None:
    args = parse_args()
    with research_run(
        "credit-spread-regime",
        params=vars(args),
        declared_window=(args.start, args.end),
        seed=SEED,
        plan=args.plan,  # None = exploratory
        forward=args.forward,  # True = forward mode under the plan
    ) as run:
        frame = load(args.start, args.end)
        run.observe_dates(frame["date"])
        for name, rule in candidate_rules():
            run.variant(name, params=rule.params)
            run.add_daily(name, per_day_results(rule, frame))
        run.metrics({...})
        run.attach(report_path)
```

- **Fail closed.** If `start.json` cannot be written, `research_run` raises before the body runs, in every mode. There is no offline mode.
- **Exceptions:** `finish.json` is written, then the exception re-raises.
- **Confirmatory and forward runs** additionally refuse to start unless:
  - the plan exists in the ledger and its `plan_sha256` matches;
  - HEAD equals the plan's locked SHA and the tree is clean (see "Frozen checkouts");
  - the window is the plan's, not the caller's:
    - confirmatory: `declared_window` equals the span from the start of `tune` to the end of `holdout`, and the verdict requires a `daily` row for every holdout session, so no stretch of the holdout can be left out;
    - forward: the window starts at the plan's lock date;
  - `lock_verified` is true.

  `run.variant` raises once the plan's `max_variants` is exceeded.

- **Nightly child processes.** The nightly report step (`nightly/src/research_reports.py`) runs the five image scripts as subprocesses with no R2 credentials, by design (D6, `script_env`, `_INHERITED_ENV`). D6 stays:
  - the parent step writes each script's `scheduled` start and finish records, and attaches its outputs;
  - it passes the parent run id to the child in `RESEARCH_LEDGER_PARENT_RUN`, a non-secret variable;
  - inside the child, `research_run` sees that variable and records nothing itself.

  The audit fails any Claude command that sets `RESEARCH_LEDGER_PARENT_RUN`, because locally it would skip the record.

### Frozen checkouts

Confirmatory runs, forward runs and verdict computation all execute at the plan's locked commit. `research-ledger checkout <study> <plan_id>` creates a detached worktree at `.worktrees/research.<study>.<plan_id>` (dots, because neither the study slug nor the plan id may hold one).

So the study code, its imports (`ml/src/utils/` included), the helper and `verdict.py` are exactly what was locked, and later edits on `main` cannot touch a plan in flight. A data or code bug found after lock means a new plan that `supersedes` the old one. The forward clock restarts, and the old plan stays visible in its family.

**Verdicts are never stored.** The gate computes them by running the locked commit's `verdict.py`, from the frozen checkout, on the counted runs' `daily` attachments. A forged verdict object would have nowhere to go.

**Outputs in a frozen checkout:**

- The clean-tree check ignores the study output paths: `ml/plots/`, `ml/findings.json`, `ml/experiments/` and `docs/tmp/`.
- In confirmatory and forward modes, `save_section_findings` (`ml/src/utils/__init__.py`) writes neither `ml/findings.json` nor the production `ml_findings` row. The run's outputs go to its ledger attachments instead, so old frozen code never overwrites live findings. Phase 2a makes this change.

**Builder's problems:**

- Studies must resolve gitignored data paths, such as `ml/data/`, and the venv from the main folder when run in a worktree.
- The worktree must be detached and kept out of the auto-prune (`worktree-auto-prune-2026-10-27.md`) while its plan is open.

### Plans and the owner's lock

A plan is a YAML file in git at `ml/plans/{study}/{plan_id}.yaml`. Its `plan_sha256` is the sha256 of its canonical JSON (parsed, sorted keys).

Required fields:

- `study`, `plan_id`, `supersedes` (the previous `plan_id` or null), and `why_superseded` (required when `supersedes` is set).
- `related_studies` (may be empty).
- `question` in plain words, and `hypothesis` with its direction.
- `population`: the data source and filter, in words plus a code reference.
- `windows`:
  - `tune`: in-sample;
  - `holdout`: may be empty;
  - `forward`:
    - `n_sessions`, at least 40 sessions **with trades** (owner decision 5);
    - `min_trades`, at least 30, a guard (see "Forward test");
    - `fill_check`, a name from the fill-check list in `plan.py`.

  Both `tune` and `holdout` must end before the lock date, and `lock` rejects any window that reaches it. That way no history window can overlap the forward set, and no candidate is forward-tested on the days it was picked on.

- `outcome`: one of the four definitions in `plan.py`. Verdicts accept only (3), realized exit ≥ 0% under a stated policy, or (4), realized exit ≥ +N%. Plus the exit policy's name.
- `variants`: the search space and `max_variants`.
- `forward_candidates`: how many variants go to the forward test, default 1. The variants chosen are those with the smallest historical p-values, computed by `verdict.py`. When `max_variants > forward_candidates`, a non-empty holdout is required, since the choice needs historical p-values. With an empty holdout, every variant goes forward (`forward_candidates = max_variants`), and all of them count in the family's m.
- `rivals`: each baseline with its tuning budget. If the budgets differ, `budget_asymmetry` must state it, and the report prints it.
- `seeds`.
- `verdict`: a rule name from the verdict library, and exactly that rule's threshold keys.
- `multiple_comparisons`: `bh` with q, or `bonferroni`, applied across the plan's variants on history. Required when `max_variants > 1`.
- `code`: the repo paths that define the study. `lock` refuses paths on the infrastructure list `INFRA_MODULES` in `family.py` (at least `ml/src/utils/` and `ml/src/research_ledger/`), because shared plumbing would merge unrelated families.

`research-ledger lock <path>` is run **by the owner** in their own terminal:

1. It refuses when `CLAUDECODE=1`, as a tripwire only, and asks the owner to type the `plan_id`. It does not test `isatty()`, which is normally false in Git Bash's mintty and would refuse the owner.
2. It validates the schema, and checks that the verdict rule's required keys equal the plan's threshold keys exactly. A missing **or extra** key is an error; this is the PAC failure mode.
3. It runs `git fetch`, then requires HEAD to be on `origin/main` (`git merge-base --is-ancestor HEAD origin/main`) and the plan file and `code` paths to be committed and clean. That way a later rebase cannot strand the locked SHA. It also refuses unless the HEAD tree contains Phase 5a's `forward.py`, so every locked commit can run its own forward test.
   - Added 2026-12-29: it also refuses a study file that imports inside a function or opens `research_run` outside one ([design](2026-12-29-research-ledger-top-imports-design.md)).
4. It prints the family the plan joins, with every plan already in it and the family's current Bonferroni threshold (see "Families"), and the holdout status. Then it asks for a final yes.
5. It signs `plan_sha256` and the locked SHA with the owner's dedicated lock key (`ssh-keygen -Y sign -n research-ledger-lock`). `ssh-keygen` asks for the key's passphrase.
6. It writes the plan object with `If-None-Match: *`. Its `LastModified` is the lock time.

**Why signing makes the lock the owner's.** The key is a separate ed25519 key with a passphrase (owner action O4):

- it is never loaded into an ssh-agent;
- its public half sits in the write-once `_signer/allowed_signers`;
- a session can read the encrypted key file but cannot use it without the passphrase;
- the gate checks each plan's signature against that public key (`ssh-keygen -Y verify`), so a plan object written any other way fails gate item 1.

**Second layer** (tracked in git under `.claude/hooks/`; it acts only on Claude Code sessions). A Claude Code PreToolUse hook (`.claude/hooks/research-lock-guard`, registered beside `no-verify-guard.sh`) denies any Bash or PowerShell command that invokes the lock entry point or `ssh-keygen -Y sign`. The transcript audit fails any Claude command that touches either.

### Families and corrections across plans

Two plans are in the same **family** when any of these holds; a family is the connected group:

- they share a study slug;
- one `supersedes` the other, directly or through a chain;
- they share any path outside `INFRA_MODULES`, counting both their locked `code` sets and the repo modules their confirmatory runs loaded (`modules` in `finish.json`). A family can therefore grow once confirmatory runs record what they actually imported;
- either lists the other's study in `related_studies`.

Corrections:

- **Within a plan, on history:** the plan's own `multiple_comparisons` method across its recorded variants. This is screening, picking which variants go forward.
- **Across a family, forward:** Bonferroni. A forward candidate passes only if its forward p-value ≤ 0.05 / m. Here m = the total `forward_candidates` across every plan locked in the family, counted **at gate time**.

  Example: a family that has locked 5 single-candidate plans needs p ≤ 0.01. Each new plan locked into a family raises m, which can turn an earlier READY into NOT READY. That is intended: each try costs the whole family.

The report and the gate list every plan in the family, as "k of m forward candidates passed".

### Holdout register (derived, no extra writes)

A plan's holdout is **seen** when either holds:

- any holdout date is before `LEDGER_EPOCH`; or
- before the plan's first confirmatory run, any run in the plan's family overlapped the holdout dates. That covers runs before or after the lock, except the plan's own confirmatory runs. The overlap uses `observed_window`, and `null` means all history up to that run's start.

A seen holdout's historical verdict is labelled `capped-pass` or `capped-fail`. In practice, nearly every plan locked in the next months is capped, so the **forward test decides** (owner decision 3).

### Verdicts

The verdict library (`verdict.py`) is pure functions over the `daily` file. Each rule declares its threshold keys and returns a verdict together with every number behind it, including a one-sided p-value. Nothing is stored; the gate and the report call these functions at the locked commit.

| Rule                | Test (one-sided, day-level)                                                                                                                                                  | Keys                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `rate_above`        | Exact binomial test of day hits against `min_rate`; Wilson 95% interval shown                                                                                                | `min_rate`, `min_n`                      |
| `mean_return_above` | Moving-block bootstrap test of mean day return against `min_mean`: B = 10,000, block length `block_days`, seed recorded, spread scaled by √(n / (n − b)) (owner, 2026-12-28) | `min_mean`, `min_n`, `block_days`        |
| `beats_rival`       | Same bootstrap test on paired same-day differences against the named rival variant, with `margin`                                                                            | `rival`, `margin`, `min_n`, `block_days` |

**Which data each verdict uses:**

- **Historical verdict:** holdout days only. An empty holdout gives `n/a`. Every holdout session must have a `daily` row, with `n_trades` 0 allowed; a missing session is an error, not a skip.
  - The plan's correction applies across its variants. The historical result is `pass` if at least one variant survives at the plan's level with n ≥ `min_n`, and `fail` otherwise.
  - Seen holdouts get the `capped-` prefix.
  - The first `ok` confirmatory run under the plan (by `start.json` `LastModified`) is the one that counts. Later confirmatory runs are listed, and flagged when their `daily` file differs from the first's.
- **Forward verdict:** the selected sessions only (see "Forward test"), for each forward candidate. The p-value is compared against the family threshold at gate time.
  - `inconclusive` when the session set starves.
  - The first forward run with status `ok` counts. `incomplete` runs never count.

`report.py` builds a study or family report **only from ledger objects**. It shows:

- every plan in full;
- every run, numbered "k of n", by mode, with abandoned and errored runs and their notes;
- the variant table with corrected values;
- the holdout status;
- the historical and forward verdicts;
- the family's m and threshold.

Any run under a plan that the report cannot account for is itself a finding in the report.

### Forward test

A forward run selects sessions by one rule, implemented once and imported by both the helper and the nightly step. The calendar is `nightly/src/calendar_nyse.py` `trading_days`; the builder confirms it has no nightly-only dependencies, or moves it to a shared spot.

1. **Eligible sessions:** a session counts when its 09:30 ET open is strictly after the plan's lock `LastModified`. A lock placed mid-session therefore excludes that session.
2. **The set:** walk the eligible sessions in order. Stop at the first point where the set holds at least `n_sessions` sessions with trades **and** at least `min_trades` trades in total. Sessions with no trades stay in the set but do not count toward `n_sessions`, so a "40-session" test always rests on at least 40 observations. If 2 × `n_sessions` eligible sessions pass without reaching both floors, the verdict is `inconclusive (starved)`.
3. **Completeness and fills:** only the study computes trades, so only a run can tell whether the set is complete. A forward run ends with status `incomplete` if either:
   - its `daily` file does not yet reach both floors; or
   - some session up to the point where it would complete fails the plan's `fill_check`, for example "every lottery fire that session has a non-null outcome in the plan's outcome column".

   An incomplete run never counts and cannot change which sessions count, because the set rule is fixed. Missing fills are waited for, never skipped, so a later backfill cannot change the set. A session still failing its fill check 10 sessions after it closed is reported as **stuck**.

4. Outcomes come from columns the nightly pipeline already fills, for example `realized_trail30_10_pct` and `realized_flow_inversion_pct` on `lottery_finder_fires`. A rule that needs data the pipeline does not fill cannot be forward-tested, so it cannot be READY.

**Readiness notice.** A new nightly step, `research-forward-check`, runs after `lottery-refit`. It is read-only and does no SQL. It:

1. Lists `research-ledger/plans/`.
2. Counts eligible sessions with the shared rule. It cannot count trades (it does no SQL), so "due" means at least `n_sessions` eligible sessions have passed. A forward run may still come back `incomplete`, in which case the overdue notice repeats.
3. Lists `research-ledger/runs/{study}/` for a `forward`-mode finish under each plan.
4. Sends one Sentry notice per plan and state, **due** and then **overdue** (5 sessions past due). The fingerprint is `["research-forward", study, plan_id, kind]`, following `monitoring.report_refit`'s closed-title pattern.

Nightly already has the four `R2_*` variables.

### Money gate

`research-ledger gate <study> --plan <plan_id> [--variant <name>]` prints a checklist computed from the ledger. READY is decided **per (plan, variant)**, because trading is per variant. A plan with two forward candidates can have one READY and one not. Without `--variant`, the gate prints every candidate.

A candidate is **READY** only when every item passes:

1. The plan object's signature verifies against `_signer/allowed_signers` (owner decision 7), and its lock time is before the plan's first confirmatory run.
2. The locked SHA is on `origin/main`.
3. Every confirmatory and forward run in the plan ran at the locked SHA with a clean tree (the output paths excepted).
4. Every abandoned or errored run in the family has a note.
5. Recorded variants ≤ `max_variants` for each plan. The family's m and its Bonferroni threshold are shown.
6. The plan's historical verdict is `pass`, `capped-pass` or `n/a`. A `fail` or `capped-fail` blocks (owner decision 3).
7. This candidate's forward verdict is `pass` at the family threshold. It is computed on the set the shared rule selects (at least 40 sessions with trades), from the first `ok` forward run.
8. Every run in the family has `lock_verified: true`.
9. The gate computed both verdicts itself, by running the locked commit's `verdict.py` from the frozen checkout on the counted runs' `daily` attachments.
10. The transcript audit is complete and clean (below).

The gate prints the plan, the family list, any notes and the list of ad-hoc looks in full. Gate output is pasted raw, never summarized.

### Transcript audit

`research-ledger audit --family <study>` reads the local Claude Code transcripts for this repo:

- every `~/.claude/projects/<project-key>/` folder whose decoded path is the repo root, any `.worktrees/*` folder, or a Claude temp or scratchpad folder. Sessions started in a worktree are filed under their own key, for example `F--dev-strike-calculator--worktrees-plugin-gap`;
- in each, `*.jsonl`, `*/subagents/*.jsonl`, and the `tool-results/` files and background-task output files the transcripts reference.

It prints only commands, times and file names, and never uploads or copies transcript content.

**The window** runs from 30 days before the family's earliest ledger object to now, but never before `LEDGER_EPOCH`. If the oldest transcript kept is newer than the window start, the audit is **incomplete** and gate item 10 fails. Owner action O3 raises transcript retention.

**Checks:**

1. **Registered studies without a run.** Study commands are defined **positively**, by the study registry. A Bash or PowerShell tool call is a study command when it invokes a registered study of this family in any form:
   - its file by any path, including relative ones like `cd ml && python src/eda.py`;
   - its module with `-m`;
   - a `make` target the registry maps to it.

   Each must match a ledger run. The primary match is a `start.json` whose argv matches the command and whose `LastModified` falls within 10 minutes after the tool call. The secondary match is a `research-ledger: run` line in its output, tool-result file or task-output file; that line can be lost when output is piped through `tail` or `grep`. An unmatched study command fails the audit. Failures are scoped to the family's own studies, so one stray command elsewhere cannot block every gate.

2. **Claude-origin runs without a command (reverse).** Every ledger run in the family with `CLAUDECODE=1` must match a transcript command by the same rule. An unmatched run fails the audit; this is the forgery check. Runs with `CLAUDECODE` unset that are not `scheduled` are listed for the owner to confirm as theirs.
3. **Ledger writes outside the helper.** The audit fails when it finds any of:
   - a Claude command, or a file a Claude tool wrote, that contains `research-ledger/`, `put-object`, `put_object` or `PutObject`, other than an invocation of the helper's own CLI;
   - a Claude command that sets `RESEARCH_LEDGER_PARENT_RUN`;
   - a Claude command that touches the lock entry point or `ssh-keygen -Y sign`.
4. **Ad-hoc looks.** It counts and lists, but does not fail on:
   - every other Python, Node or `make` invocation in the window, except test runners (`pytest`, `vitest`, `npm run test*`, `npm run review`). That covers `python -c`, heredocs, scratch scripts, `ml/*.py`, `docs/tmp/**/*.py`, unregistered scripts and TypeScript `analyze-*.ts`;
   - Neon MCP `run_sql` and `explain_sql_statement` calls.

### Process rules (wording only)

- The `verifier` and `code-reviewer` agent definitions (tracked, under `.claude/agents/`) and the statistical-analysis skill, section 7 (local-only, under `.claude/skills/`), say:
  - a result without a run id is not evidence;
  - a report to the owner quotes the generated report's headline and verdict verbatim, with any commentary labelled as commentary;
  - gate output is pasted raw;
  - a verifier checking a research claim gets the plan, the raw ledger objects and the generated report, never the author's summary.
- **CLAUDE.md "Owner reads":** a trade-math change that rests on a research finding includes that finding's raw `gate` output (owner decision 6). READY is not required; the owner judges each change with the output in front of them. The `code-reviewer` checks that the output is present. CLAUDE.md also gets one line pointing to `ml/src/research_ledger/README.md`.

## Phases

Each phase ships on its own. "Owner read" means the change waits on a worktree branch for the owner's yes (CLAUDE.md, "Owner reads").

| Phase  | Ships                                                                                                                                                                                                                                               | Files (create / modify)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Owner read                                                                          |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **1a** | Store: scoped put/head/list, `If-None-Match`, sha256 metadata; `init` and `verify-lock` CLI (three canaries, with retry)                                                                                                                            | create `ml/src/research_ledger/{__init__,store,cli}.py`, `ml/tests/test_research_ledger_store.py`                                                                                                                                                                                                                                                                                                                                                                                                       | yes                                                                                 |
| **1b** | Redaction                                                                                                                                                                                                                                           | create `ml/src/research_ledger/redact.py`, `ml/tests/test_research_ledger_redact.py`                                                                                                                                                                                                                                                                                                                                                                                                                    | yes                                                                                 |
| **1c** | `research_run`, run records, `observe_dates`, the `daily` file, the nightly child mode, `note` and `list` CLI; README; CLAUDE.md owner-reads entry for `ml/src/research_ledger/`                                                                    | create `ml/src/research_ledger/ledger.py`, `ml/src/research_ledger/README.md`, `ml/tests/test_research_ledger_run.py`; modify `cli.py`, CLAUDE.md                                                                                                                                                                                                                                                                                                                                                       | yes                                                                                 |
| **2a** | The study registry; the `LEDGER_EPOCH` constant (its value is set in 2d's last commit to 2d's ship date); the findings guard in confirmatory and forward modes; a test fixture that fakes the store, so study tests calling `main()` never reach R2 | create `ml/src/research_ledger/{registry,constants}.py`; modify `ml/src/utils/__init__.py` (`save_section_findings`), `ml/conftest.py`, `scripts/conftest.py`                                                                                                                                                                                                                                                                                                                                           | yes                                                                                 |
| **2b** | Wire the `ml/src` studies not in the image, plus their registry entries                                                                                                                                                                             | modify `ml/src/spread_regime/report.py`, `ml/src/pin_analysis.py`, `ml/src/phase2_early.py`, `ml/src/eda.py`, `ml/src/clustering.py`, `ml/src/nope_eda.py`, `ml/src/visualize.py`, and any test that calls their `main()`                                                                                                                                                                                                                                                                               | no; full review tier, which checks each `observe_dates` against the study's queries |
| **2c** | Wire the `scripts/` studies not in the image                                                                                                                                                                                                        | modify `scripts/lottery_exit_study.py` (+ `scripts/test_lottery_exit_study.py`), `scripts/context_feature_lift_study.py`, `scripts/analyze_interval_ba_cuts.py` (+ its test), `scripts/analyze_confluence_vs_solo.py` (+ its test), `scripts/calendar_context_analysis.py` (+ its test)                                                                                                                                                                                                                 | no; full review tier                                                                |
| **2d** | The helper in the nightly image (the six-place sync in `nightly/README.md`); parent-written `scheduled` records in the report step; wiring of the five image scripts                                                                                | modify `nightly/Dockerfile` (COPY lines and header comment), `.dockerignore`, `nightly/tests/test_image_layout.py` (`IMAGE_FILES`), `.github/workflows/ci.yml` nightly filter, `nightly/README.md`, `nightly/src/research_reports.py` (+ `nightly/tests/test_research_reports.py`, keeping `test_script_env_carries_no_store_or_uw_secrets`), and `scripts/exit_policy_search.py`, `feature_audit.py`, `flow_inversion_timing.py`, `mine_outcome_patterns.py`, `score_lineage_audit.py` (+ their tests) | no                                                                                  |
| **3**  | Verdict library and report generator                                                                                                                                                                                                                | create `ml/src/research_ledger/{verdict,report}.py`, `ml/tests/test_research_ledger_verdict.py`, `ml/tests/test_research_ledger_report.py`; modify `cli.py`                                                                                                                                                                                                                                                                                                                                             | **yes (trade math)**                                                                |
| **4a** | Plans: schema, outcome definitions, canonical hash, window rules                                                                                                                                                                                    | create `ml/src/research_ledger/plan.py`, `ml/plans/README.md`, `ml/plans/_template.yaml`, `ml/tests/test_research_ledger_plan.py`                                                                                                                                                                                                                                                                                                                                                                       | yes                                                                                 |
| **4b** | Families (`INFRA_MODULES`) and the holdout register                                                                                                                                                                                                 | create `ml/src/research_ledger/family.py`, `ml/tests/test_research_ledger_family.py`                                                                                                                                                                                                                                                                                                                                                                                                                    | yes                                                                                 |
| **4c** | Signing and the owner's lock: `init-signer`, signed `lock`, `checkout`, confirmatory checks                                                                                                                                                         | create `ml/src/research_ledger/signing.py`, `ml/tests/test_research_ledger_signing.py`; modify `ledger.py`, `cli.py`                                                                                                                                                                                                                                                                                                                                                                                    | yes                                                                                 |
| **4d** | The lock-guard hook, tracked under `.claude/hooks/`                                                                                                                                                                                                 | create `.claude/hooks/research-lock-guard.*` and its test; register it in `.claude/settings.json` beside `no-verify-guard.sh`                                                                                                                                                                                                                                                                                                                                                                           | the owner reviews the diff in the session                                           |
| **5a** | `forward` mode and the shared session rule                                                                                                                                                                                                          | create `ml/src/research_ledger/forward.py`, `ml/tests/test_research_ledger_forward.py`; modify `ledger.py`                                                                                                                                                                                                                                                                                                                                                                                              | yes                                                                                 |
| **5b** | Nightly `research-forward-check`                                                                                                                                                                                                                    | create `nightly/src/research_forward_step.py`, `nightly/tests/test_research_forward_step.py`; modify `nightly/src/pipeline.py` (`STEPS`), `nightly/src/monitoring.py`, `nightly/tests/test_pipeline.py` (order and reserve), `nightly/README.md` (step list and reserve table), the image sync for `forward.py` (Dockerfile COPY and header comment, `IMAGE_FILES`), and a budget constant if `constants.py` needs one                                                                                  | no                                                                                  |
| **6a** | Transcript audit                                                                                                                                                                                                                                    | create `ml/src/research_ledger/audit.py`, `ml/tests/test_research_ledger_audit.py`; modify `cli.py`                                                                                                                                                                                                                                                                                                                                                                                                     | yes                                                                                 |
| **6b** | Gate                                                                                                                                                                                                                                                | create `ml/src/research_ledger/gate.py`, `ml/tests/test_research_ledger_gate.py`; modify `cli.py`                                                                                                                                                                                                                                                                                                                                                                                                       | yes                                                                                 |
| **6c** | Rules text                                                                                                                                                                                                                                          | modify CLAUDE.md (the owner-reads line and the README pointer) and `.claude/agents/{verifier,code-reviewer}.md` (tracked); local-only: the statistical-analysis skill                                                                                                                                                                                                                                                                                                                                   | no                                                                                  |

**Phase notes:**

- **File counts.** Rows over five files ship as several commits of at most five, with a study's tests in the same commit as the study.
- **Every wired study** is checked against the `COPY` lists in `nightly/Dockerfile`. A file the image copies moves to 2d. Review 1 found five that do (2d's list).
- **Legacy studies** get wired the next time they are run. Until then, their results are not evidence. That includes `ml/*.py` and the `docs/tmp/**` scripts, which the audit lists as ad-hoc looks.
- **TypeScript `analyze-*.ts`** studies are not supported (open question 2). The audit lists them as ad-hoc looks.
- **Order:** 1a, 1b, 1c, 2a, 2b, 2c, 2d, 3, 4a, 4b, 4c, 4d, 5a, 5b, 6a, 6b, 6c. Logging starts paying off from 2b.
- **Locks.** No plan can be locked before 5a ships: `lock` requires `forward.py` in the locked commit. The gate exists from 6b.
- **Push timing:** from 2d on, `ml/src/research_ledger/` is in the nightly image. So 2d, every later phase that touches the helper (3 through 6b), and 5b all push after 15:00 CT and outside 07:15–12:30 UTC.

## Data dependencies

- **R2:** the existing bucket and the four `R2_*` variables (local `.env.local`, Railway `nightly`). No new env vars, no migrations, no new tables.
- **Owner actions:**
  - **O1, before Phase 1a ships:** in the Cloudflare dashboard, add a bucket lock rule on the R2 bucket: prefix `research-ledger/`, retention Indefinite. Then run `research-ledger init` and `research-ledger verify-lock`. They write the three canaries, then expect a 409 on overwrite and on delete for each.
  - **O2, before Phase 1a ships:** `R2_CLOUDFLARE_TOKEN` appears in both the repo-root `.env` (which `load_env()` loads into `ml/` processes) and `.env.local`. Confirm it lacks the R2 admin permission (edit bucket configuration), or remove it from both. The `r2-storage` skill says no code reads it.
  - **O3, before Phase 2a ships:** raise `cleanupPeriodDays` in `~/.claude/settings.json` from 90 to at least 730. The audit window can start at `LEDGER_EPOCH`, and studies log from 2b on, while the gate ships months later. Transcripts lost in between would make every early family's audit incomplete for good.
  - **O4, before Phase 4c ships:** create the dedicated lock-signing key, for example `ssh-keygen -t ed25519 -f ~/.ssh/research_lock`, with a passphrase only the owner knows. Never add it to an ssh-agent. Then run `research-ledger init-signer --key ~/.ssh/research_lock` once. The builder confirms `ssh-keygen -Y sign` prompts for the passphrase in the owner's terminals (PowerShell, and Git Bash's mintty).
- **Nightly report subprocesses:** keep D6. The parent step writes their records (see "Python API").
- **Sentry:** the existing nightly monitoring and new-issue rule.
- **Tests:** `ml/conftest.py` already stubs `botocore.client.BaseClient._make_api_call` and strips the `R2_*` names, so no test reaches R2. Tests mock the store module at its boundary. `nightly/tests` follow their existing R2 mocks.
- **Re-enabling `ml-pipeline.yml`:** it runs `make all` (which includes `pin_analysis` and `phase2_early`) without R2 secrets, so the fail-closed helper fails it. Re-enabling needs R2 secrets in that workflow, with the runs as `scheduled`, or the wired studies removed from `make all`. Add this to the workflow's existing re-enable preconditions.

## Constants

| Name                          | Value                                                                      | Why                                                                                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger prefix                 | `research-ledger/`                                                         | One lock rule covers it                                                                                                                                                                            |
| `LEDGER_EPOCH`                | 2026-12-27: the CT day after the 2d push (owner decision D1)               | Until every active study is wired, history is still being looked at without records                                                                                                                |
| Abandoned after               | 24 h without `finish.json`                                                 | Longer than any study run                                                                                                                                                                          |
| Attachment caps               | `daily` 20 MB; others 5 MB each, 25 MB per run                             | `daily` is variants × days rows                                                                                                                                                                    |
| Historical correction default | BH q = 0.10 when a plan names `bh` without q                               | Matches `spread_regime/report_stats.py`                                                                                                                                                            |
| Family forward threshold      | Bonferroni, 0.05 / m                                                       | m = forward candidates locked in the family                                                                                                                                                        |
| Forward floor                 | `n_sessions` ≥ 40 sessions **with trades** (owner decision 5)              | At a 75% daily hit rate the Wilson 95% interval is 60%–86% at 40 days, against 53%–89% at 20 (statsmodels). Counting empty sessions would have let a "40-session" test rest on fewer observations. |
| Canary check                  | 3 tries with backoff; a check that cannot complete refuses the run         | A transient error must not record `lock_verified: false`                                                                                                                                           |
| Trade guard                   | `min_trades` ≥ 30                                                          | A guard against thin sets; the verdict itself counts days                                                                                                                                          |
| Starved after                 | 2 × `n_sessions`                                                           | Same ratio as `SHADOW_MAX_SESSIONS` / `SHADOW_SESSIONS`                                                                                                                                            |
| Stuck fill                    | 10 sessions after close                                                    | Two trading weeks                                                                                                                                                                                  |
| Overdue notice                | 5 sessions past due                                                        | One trading week                                                                                                                                                                                   |
| Bootstrap                     | B = 10,000, seed recorded                                                  | Stable p-values at the 0.01 level                                                                                                                                                                  |
| Audit lookback                | 30 days before the family's first ledger object, not before `LEDGER_EPOCH` | Catches exploration just before the first recorded run                                                                                                                                             |

## Open questions (with default picks)

1. **Bonferroni vs Holm across a family.** Default: Bonferroni, which is simple to read at the gate. Holm passes slightly more but makes each plan's threshold depend on the others' results.
2. **TypeScript studies.** Default: not supported. A TS study's result is not evidence until it is ported to Python or a TS helper is added in a later phase.
3. **Forward runs automated.** Default: the nightly step only notifies, and a session runs the forward test on request. Running study code inside nightly would need each study in the image.
4. **Note authorship.** Default: anyone with the R2 key can write a note. The gate shows each note's self-declared author kind, and the owner judges them when reading the gate. An owner-only note would need the owner's signature, as `lock` does.

## Out of scope, recorded

- **Take-It retrain check.** In `.github/workflows/ml-pipeline.yml`, the step "Brier drift gate (BRIER_ALERT_THRESHOLD=0.27)" prints `::warning::` and the upload step runs regardless. Neither `ml/src/takeit/train.py` nor `scripts/upload_takeit_bundles.mjs` stops it. The workflow is `disabled_manually` (`gh workflow list`, 2026-12-22). Whether the spec meant it to block is **unverified** (`takeit-phase3-production-scoring-2026-05-16.md`). Settle it before that workflow is re-enabled, with the write-up check and the R2-secret point above.
- **Plot write-ups:** covered by `2026-12-20-plot-writeup-validates-wording.md`.
- **Lottery weight refit:** exempt (owner decision 8). It keeps its own 10-session shadow (`decide_shadow`) and the `PROMOTION_ENABLED` switch. Recorded here so the exemption is visible, not a hidden gap.
- **Spread-regime and market-tide:** their next confirmatory runs go through owner-locked plans. Their OOS window 2026-06-08..2026-12-10 is before `LEDGER_EPOCH`, so it counts as seen.

## Review log

**Review 1 (2026-12-22, spec-reviewer on Opus): revise.** Changes made:

- **Split searches:** added families and the family-wise Bonferroni threshold. Owner locking replaced Claude locking (owner decision 4).
- **Statistics:** verdicts compute every statistic from a required `daily` file. Studies no longer supply p-values. Day-level definitions are fixed.
- **Code freezes:** confirmatory runs, forward runs and verdicts execute at the locked commit in a detached worktree. The module-hash capping rule is gone.
- **READY path:** the historical verdict uses holdout days only, with `n/a` for an empty holdout. The READY rule follows owner decision 3.
- **Old history:** added `LEDGER_EPOCH`, before which all history counts as seen.
- **Nightly scripts:** nightly-image scripts are wired through `scheduled` mode (2c). Added `eda`, `clustering`, `nope_eda` and `visualize`.
- **Audit:** widened patterns, background-task and tool-result files, time-and-argv matching, the reverse forgery check, ad-hoc look counts, and the retention check (O3).
- **O2:** now names both `.env` files.
- **Plan key:** fixed key with `If-None-Match`.
- **Forgery:** listed as a known gap, with the reverse audit as its mitigation.
- **Run selection:** defined which run counts, the session-eligibility rule (open after lock), waiting for fills, and trade-floor extension.
- **Failed runs:** write-once notes for abandoned and errored runs.
- **Rebase:** `lock` requires HEAD on `origin/main`.
- **Windows:** `observe_dates`, with `null` meaning all history. Looks between lock and the first confirmatory run now count. Wiring phases get the full review tier.
- **Forward units:** the floor is in days, `min_trades` is only a guard, and the floor is 40 sessions (owner decision 5).
- **Secrets:** redaction now covers every substring in every string value, and attachments are scanned.
- **Gate proof:** trade-math changes carry raw gate output (owner decision 6).
- **Minor:** phases resized; outcome definitions moved into `plan.py`; three canaries; the example states its base rate (the first draft's "best of 14 is roughly luck" was wrong at a 50% base rate, 4.4%); `SystemExit(0)` counts as `ok`.

**Review 2 (2026-12-22, spec-reviewer on Opus): revise.** Changes made:

- **Nightly reports:** the report step's subprocesses keep no R2 access (D6); the parent writes their `scheduled` records.
- **Forgery:** plans are signed by the owner (decision 7) and checked against a write-once signer key. Verdicts are never stored; the gate recomputes them at the locked commit. The audit fails Claude commands or files that write to the ledger outside the helper.
- **Audit scope:** study commands are defined by a study registry, with failures scoped to the family. Everything else that runs code is listed as an ad-hoc look. Worktree and temp-folder transcript keys are scanned.
- **Forward set:** a run on an incomplete set ends `incomplete` and never counts. Only sessions with trades count toward the 40-session floor.
- **Windows:** history windows must end before the lock date. Confirmatory runs take their window from the plan and need a row for every holdout session. Candidate choice needs a holdout, or else every variant goes forward.
- **Owner actions:** O3 moved before 2a; O4 added (the signing key).
- **Locks:** `lock` requires `forward.py` in the locked commit.
- **Families** are built from both declared `code` and loaded `modules`, minus `INFRA_MODULES`.
- **Canary:** retries, and records false only on real evidence (an overwrite, or a 412).
- **READY** is per (plan, variant).
- **Decision 6** corrected to what the owner decided: gate output, not READY.
- **Frozen runs** don't write `ml/findings.json` or `ml_findings`, and the clean-tree check skips the output paths.
- **Tests** that call study `main()` move with their study, and a store fake goes in both conftests.
- **Push timing** covers every helper phase from 2d on.
- **Redaction** covers every value in `.env`, `.env.local` and `os.environ`, whatever its name.
- **Day hit** is "≥".
- **A `null` window** means history up to the run's start.
- **No `isatty`** check.
- **Local-only files** are marked as such.
- **One import name.**
- **Lottery refit** exemption recorded (decision 8).

No third automatic review, per CLAUDE.md "Plan First". The owner can ask for one.

**Still open for the builder:**

- confirm R2 accepts `If-None-Match: *` on PutObject;
- confirm `ssh-keygen -Y sign` prompts in the owner's terminals;
- confirm the Railway deployment-id variable's name;
- confirm whether `cleanupPeriodDays` also prunes `subagents/`, `tool-results/` and task-output files.
