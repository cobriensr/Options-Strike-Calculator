# Remove raw Unusual Whales data from the public repo's tree

Status: approved by the owner, 2026-12-23, after two adversarial reviews. Owner decisions below are settled. History rewriting is out of scope.

## Goal

Take every tracked file that holds raw Unusual Whales (UW) readings out of the public repo's current tree, keep the owner's local copies, and stop such files from being committed again.

## Why

The repo (github.com/cobriensr/Options-Strike-Calculator) is public. The data-licensing rule in CLAUDE.md says UW and GEXBot data, and values computed from it, must not be served publicly. A read-only survey on 2026-12-23 found raw UW rows tracked since 2026-04/05: net-flow and spot-Greek tables, per-fire tables, per-contract daily parquets, per-contract burst charts, and a test fixture built from real fires. The survey report is local only, at `docs/tmp/uw-exposure-survey-2026-12-23.md` in the main folder (ignored; it quotes no values).

## Owner decisions (2026-12-23)

1. **Remove from the tree now; decide about history later.** Removed files stay readable in old commits until the owner decides on a rewrite or on making the repo private. This spec does not touch history.
2. **Untrack all of `docs/tmp/`** (171 tracked files), not only its raw CSVs. The folder is ignored by design (`.gitignore`, `docs/tmp/`); these files were force-added. Prose mentions of them in specs will stop resolving on GitHub; accepted.
3. **The Take-It parity fixture gets synthetic rows**, scored by the owner's real local model bundle. The test stays local-only, as today.
4. **The push scan refuses a newly added file that an ignore rule matches**, plus narrow ignore rules for the raw output paths.
5. **Row-level files built from UW data come out too**, not only files with raw readings: one row per fire, per trade or per contract, when the rows were built from UW data (fires, flow, UW quotes, UW futures bars). This is the 2026-10-28 spec's own test ("row-level"). Summaries and aggregates stay.
6. **Widened on 2026-12-24.** The removal set also takes row-level files from Databento (the four `ml/experiments/futures-setups-2026-05-15/*/trades.parquet` trade logs and ten Databento one-mark-per-day charts), which overrides the keep-if-non-UW rule for row 8, and two dense per-fire scatters (`payoff_eda_takeit_vs_peak.png` and `lottery-net-flow-eda/exit_simulation_distribution.png`). Seven charts with one mark per day of a UW-derived daily reading stay for now; they are decided with the Tier B aggregates.

These amend two earlier rules:

- `docs/superpowers/specs/2026-10-28-nightly-pipeline-automation-design.md`, owner answer 4 ("UW-derived files already tracked stay"). This spec reverses it for the files in the removal set.
- CLAUDE.md, Architecture, `ml/`: "plots/ is tracked in git: do NOT gitignore it". It gains a narrow exception for the raw per-row outputs named in `.gitignore`.

## Non-goals

- Rewriting git history, force-pushing, or changing the repo's visibility.
- Aggregates computed from UW data (Tier B in the survey): win rates and other statistics in about 100 specs, `api/_lib/lottery-weights-seed.ts`, `api/_lib/lottery-ticker-stats-seed.ts`, `ml/output/lottery_score_weights.json`, `src/data/flow-regime-baseline.json`, the summary CSVs in `ml/plots/` (`eod-flow-baselines`, `eod-flow-decomp`, `eod-flow-premium-threshold`, `eod-flow-singles-only`, `eod-flow-stability`, the `summary`/`path_summary` files in `eod-flow-forward-returns`, the five summaries in `outlier-discovery`), the 17 carousel PNGs in `PLOT_GROUPS`, and the charts that the Phase 2 chart sweep keeps. A later spec may take these up.
- Code comments that cite a `docs/tmp/` file by path (about 25 files, including `api/_lib/lottery-finder.ts`, `api/_lib/secret-compare.ts`, `api/_lib/silent-boom*.ts`, `api/_lib/db-migrations.ts` and `uw-stream/src/config.py`). They stay as they are, on purpose: editing them would trigger owner reads and the uw-stream push window for a comment.
- `docs/unusual-whales-openapi.yaml` and `uw-stream/tests/fixtures/flow_alerts_sample.json`. See Open questions.
- Uploading the removed files to R2.

## Anti-goals

- Losing the owner's local copies of any removed file.
- Breaking CI, `npm run review`, the ML carousel, any Railway service, or anyone's ability to push.
- Editing `.dockerignore`: it is a nightly watch path and would redeploy nightly.
- Changing scoring code (`api/_lib/takeit-*`, `ml/src/takeit/` other than the fixture generator).

## Facts this design rests on (checked 2026-12-23)

- **The carousel does not read git.** `api/ml/plots.ts` reads the `ml_plot_analyses` table; `api/ml/plot-image.ts` reads Vercel Blob `ml-plots/latest/<name>.png` and rejects names that fail `/^[\w-]+$/`. `PLOT_GROUPS` in `PlotCarousel.tsx` names 17 top-level plots. Nothing under an `ml/plots/` subfolder is served.
- **Readers of the removal set** (searched with `git grep` over `*.py *.ts *.mjs *.yml Makefile *.toml`):
  - `scripts/test_eod_flow.py`, `test_chains_columns_match_a_tracked_legacy_by_day_file`, reads the schema of `scripts/eod-flow-analysis/output/by-day/2026-04-13-chains.parquet` (constant `TRACKED_BY_DAY`). CI runs it in the `ml` and `nightly` jobs; `.github/workflows/ci.yml` lists that parquet in a path filter. This is the only test that needs a removed file. Other tests in the same file already assert that the built schema equals `CHAINS_SCHEMA`.
  - Manual or runtime readers that keep working on the owner's machine once the local copies are restored: `ml/src/whale_plots.py`, `scripts/_eod_flow.py` (rollup), `scripts/eod-flow-analysis/analyze.py`, the `rollup`, `nightly-resume` and `plots` Makefile targets, `nightly/src/seed_research.py` (a one-off upload tool; its test uses `tmp_path`), `scripts/backfill-lottery-fires.mjs`, the p26–p31 scripts under `docs/tmp/options-flow-analysis/scripts/`, and the two `ml/experiments` scripts.
  - Nothing in `npm run review` reads any of them.
- **Already ignored but tracked:** `git ls-files -ci --exclude-standard` lists 211 files: `docs/tmp` 171, `scripts/eod-flow-analysis` 23, `ml/experiments` 16, `data` 1. They were added with `git add -f` or before their rule. `.gitignore` itself still tells people to force-add (the comments under `**/*.parquet`, `docs/tmp/` and `data/`).
- **Git cannot re-include a file whose parent folder is excluded.** `!docs/tmp/keep.md` after `docs/tmp/` leaves the file ignored (the reviewer probed it). Opting one file in under a folder rule needs the rule rewritten as `dir/*` plus `!dir/file`, or the file moved.
- **The main folder would lose its copies.** `.claude/hooks/main-ff-after-push.sh` updates the main checkout with `git merge --ff-only origin/main`, which deletes files the pushed commits remove. It skips when the main folder has uncommitted changes to tracked files, which is common (other sessions edit there); a later push by any session then does the fast-forward.
- **The push scan runs from a temporary copy** of `origin/main`'s `scripts/_lib/` (`.githooks/private-content-push.sh` runs `node "$scan_dir/scripts/_lib/private-content.mjs" --push`). It has no `node_modules`: it can use Node built-ins, git, and the modules that `SCAN_FILES` in `.githooks/private-content-push.sh` copies (today `private-content.mjs` and `git-run.mjs`); a new module must be added to `SCAN_FILES`, and `private-content.hook.test.mjs` fails if it isn't. Push mode scans only commits that no `origin` ref can reach (`pushedCommits`), and reads merges through a remerge diff (`PUSH_NAME_ARGS`). It has no bypass flag, and Claude never pushes with `--no-verify`, so a scan that refuses every push locks every session out until the owner pushes by hand.
- **No Railway redeploy.** No path in the removal set, and none of the files this spec edits, is under the nightly, uw-stream or sidecar watch paths (`nightly/README.md` lists nightly's). A change to `.gitignore`, `Makefile` or `.github/workflows/ci.yml` makes Vercel build (`vercel.json` `ignoreCommand` skips only the listed folders and `*.md`); that is harmless.
- **The Take-It parity fixture** `ml/tests/fixtures/takeit_parity_fixture.json` is read only by `api/__tests__/takeit-score.parity.test.ts`, which skips (`missingArtifact()`) unless the gitignored bundle `ml/data/takeit/{lottery,silentboom}_classifier.json` exists. The bundle exists only in the main folder, not in this worktree. Its generator, `ml/src/takeit/generate_parity_fixture.py`, samples 50 real rows per alert type from a training parquet built from the production database, and scores them with the trained objects in `{alert}_classifier.joblib` (`model.predict_proba`, then `calibrator.transform`). `train.py` still writes that joblib; commit `2ad68d2a6` only stopped uploading it. The fixture is a guarded file in `scripts/_lib/gate-plan.mjs`.

## The removal set

| #   | Path                                                                                                                                                                                                                                       | Files | Already ignored by                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- | --------------------------------------- |
| 1   | `docs/tmp/**` (every tracked file)                                                                                                                                                                                                         | 171   | `docs/tmp/`                             |
| 2   | `ml/plots/eod-flow-bursts/**` (candidates, summary CSVs, per-contract PNGs)                                                                                                                                                                | 981   | none                                    |
| 3   | `ml/plots/eod-flow-forward-returns/**/candidates_with_returns.csv`                                                                                                                                                                         | 16    | none                                    |
| 4   | `ml/plots/outlier-discovery/outliers_with_outcomes.csv`                                                                                                                                                                                    | 1     | none                                    |
| 5   | `ml/exports/gamma_wall_events.csv`                                                                                                                                                                                                         | 1     | none                                    |
| 6   | `scripts/eod-flow-analysis/output/by-day/*-chains.parquet`, `scripts/eod-flow-analysis/output/cumulative-rollup.json`, `scripts/eod-flow-analysis/output/cumulative-headlines.txt`                                                         | 25    | `**/*.parquet` for the 23 parquets only |
| 7   | `ml/experiments/lottery-net-flow-eda/features.parquet`, `ml/experiments/lottery-otm-flow-eda/otm_flow.parquet`, `ml/experiments/lottery-otm-flow-eda/high_peak_filtered.csv`, `ml/experiments/multileg-assembler-validation/sample_50.tsv` | 4     | `**/*.parquet` for the 2 parquets only  |

| 8 | Row-level outcome files in `ml/experiments` (owner decision 5). Known per-fire rows: `lottery-dir-delta-eda/exit_simulation_dirdelta_results.parquet`, `lottery-net-flow-eda/exit_simulation_results.parquet`, `lottery-otm-flow-eda/exit_simulation_otm_results.parquet`, `lottery-otm-flow-eda/tiered_exit_results.csv`. Candidates the implementer classifies by source: the four `futures-setups-2026-05-15/*/trades.parquet`, `nq-flow-leadership/backtest_trades.parquet`, `nq-flow-leadership/correlations.parquet` | 4 known, up to 6 more | `**/*.parquet` for the parquets |
| 9 | `ml/plots/whale-detection/**`: charts of individual whale prints by day, strike, time, side and premium (the second review opened four of them) | 14 | none |

Rows 1–7 hold 1,199 files (the reviewer recounted with `git ls-files`); row 8 adds 4 to 10, row 9 adds 14, and the chart sweep may add more. The implementer recounts at build time and reports any difference. Row 6's rollup and headlines list contracts by ticker, strike, premium and ask %; the 2026-10-28 spec already classed them as row-level.

**Classifying row 8's candidates.** For each candidate, open the script that wrote it and name its data source in the report.

- It goes if it is row-level and built from UW data, which includes futures bars from `uw-stream`.
- It stays if it is a summary, or if it was built from a non-UW source (Databento, CME or Schwab). A non-UW row-level file is listed in the report as an open item for the owner; it is not removed.
- The `results.json`, `backtest_summary.json` and other JSON summaries in those folders stay: they are aggregates.

**The chart sweep.** The survey classed about 200 subfolder PNGs by file name only. In Phase 2, open each tracked PNG under an `ml/plots/` subfolder, and each top-level `ml/plots/` PNG not in `PLOT_GROUPS`, whose name or folder suggests per-day, per-trade or per-contract content: a date, a strike, a ticker with a time, or words like footprint, timeline or level map.

- A chart that shows individual prints, fires or contracts with their readings goes, under the row-level rule, with an anchored ignore rule.
- A chart of distributions, rates or curves stays.
- The report lists every chart opened, with a one-line reason.

## Phases and order

Each phase is its own commit (or commits), passes `npm run review`, gets its review tier and is pushed before the next starts, except Phase 4, which waits for the owner's read on its own branch. Order: guard, then removal, then docs, then the fixture.

- The guard goes first, so that no window exists in which a rebase can quietly re-add a `docs/tmp` file. Example: a session keeps its copy on a modify/delete conflict.
- Phases 1–3 run in `.worktrees/remove-raw-uw-data`. Phase 4 runs on its own branch and worktree, cut from `origin/main` after Phase 3 lands, so holding it for the owner blocks nothing.
- Phases 2 and 3 edit more than five files (soft rule; acknowledged). Phase 2's edits are mechanical; Phase 3 is one kind of change across a fixed list.

### Phase 1: the push scan refuses ignored files (rule C)

Code: `scripts/_lib/private-content.mjs` (push mode) and its tests; `.githooks/private-content-push.sh` only if it must pass something new. Read `docs/superpowers/specs/2026-12-20-publish-claude-tooling-design.md` (the push scan's spec) first.

- **Rule C, two checks:**
  - per commit: a file added in a pushed commit (status A, and the target of a rename or copy) that the tip's ignore rules match is refused;
  - net change: a file in the pushed tip that the remote's old tip lacks (for a new branch, its merge base with `origin/main`) and that the tip's rules match is refused. This catches a merge that keeps a file the other side deleted, which the per-commit check cannot see: the branch's own commit shows the file as modified, and the merge shows no change.
  - A file added and then deleted inside one push is still refused, because the commit that adds it is published.
  - Plan ruling, 2026-12-23: the net check's base is the merge base of the pushed tip and the remote's old tip, not the old tip itself. On a fast-forward the two are the same. When the remote has moved on, the old tip would count files the remote deleted after the branch was cut as "added", and a reset to it would undo the remote's newer work.
- **Which rules count:** the `.gitignore` files in the pushed tip commit. Not the pusher's working tree, `.git/info/exclude`, a global excludes file or `core.ignorecase`. Matching is case-sensitive, as on Linux, so the result is the same on every machine.
- **Method, implementer's choice, within these limits:**
  - only Node built-ins, git and modules listed in `SCAN_FILES`, because the scan runs without `node_modules`;
  - the real clone's ignore-related config (`core.excludesFile`, `core.ignorecase`, `.git/info/exclude`) must not affect the result. The overrides the scanner already passes (`core.quotePath`, `log.showRoot`) stay;
  - one way that keeps git's own semantics: `git check-ignore --no-index` in a temporary repository the code creates, holding the tip's `.gitignore` files, with that repository's own config set to case-sensitive and no excludes file. A JavaScript re-implementation of gitignore matching is the riskier path; if the implementer takes it, the tests below must all pass against it;
  - the result must follow git's own semantics for negation, anchoring, `**`, folder rules and nested `.gitignore` files.
- **The refusal message** names the file and the matching pattern, then gives the remedies in this order:
  1. If the file should stay private (the usual case), drop it from the unpushed commits: for example `git reset --soft` to the remote tip, `git rm --cached` the file, and commit again. A later commit that deletes it is not enough, because the commit that adds it would still be published.
  2. If it really belongs in the repo, under a file-pattern rule (such as `**/*.parquet`), add a `!` rule for the file in the same push.
  3. Under a folder rule (such as `docs/tmp/`), git cannot re-include a file inside an excluded folder: move the file out, or rewrite the rule as `dir/*` plus `!dir/file`.
- Modified files are not checked, so the tracked-but-ignored files that stay (Phase 2, step 3's list) can still change.
- As built, 2026-12-24 (Phase 1 reviews), all in `scripts/_lib/private-content.mjs` and `ignored-adds.mjs`:
  - The per-commit check skips a path that the push's base already holds. The base is the same one the net check uses. So a tracked file deleted and added back in one push passes, as a modification would; Phase 2 relies on this when a review round puts one file of the removal set back. A name that git hands back as invalid UTF-8 (holding U+FFFD) is never skipped.
  - Three more cases fail closed rather than answer, because NTFS would read one folder's rules for another:
    - two `.gitignore` files whose paths differ only in letter case;
    - a pushed path's folder that matches a rule file's folder only in letter case;
    - a top-level name that starts with `:` is asked as `./<name>`, so git does not read it as pathspec magic.
  - The remedy's reset id comes from `netBase`; `resetBase` is gone.
  - The dry run over the 4,031 `origin/main` commits since 2026-09-01 found exactly the 8 expected `docs/tmp` files (7 in 7141d1ab7, 1 in e520f8261) and nothing else.
- **Tests first (TDD):**
  - an added ignored file is refused; an added file that no rule matches passes; a modified ignored file passes;
  - a rename into an ignored path is refused;
  - a merge that resolves a modify/delete conflict by keeping an ignored file is refused (net-change check);
  - a file added and then deleted inside one push is refused;
  - a `!` rule in the same push lets a file under a file-pattern rule through;
  - a `!` rule under a folder rule does not, and the message gives the folder remedy;
  - a `dir/*` plus `!dir/file` rewrite lets the file through;
  - nested `.gitignore` files apply;
  - a working tree whose `.gitignore` differs from the tip's does not change the result;
  - a path that differs from a rule only in case is not matched.
- **Rewrite the `.gitignore` comments that tell people to force-add** (under `**/*.parquet`, `docs/tmp/` and `data/`). Say instead how to opt a file in under rule C, with the folder-rule caveat. Drop the stale "147 already-tracked files" sentence.
- **Dry run before the push.** Push mode skips commits that `origin` already has, so it cannot be dry-run over `origin/main`. Export the rule C check and run it directly over `sha^..sha` for every `origin/main` commit since 2026-09-01. Expect refusals only for commits that force-added an ignored file (the second review counted 8 such `docs/tmp` files), and no others. Report every refusal. The refusal paths are covered by the tests' scratch repositories, so no scratch branch is needed. Rule C takes effect only once this phase is on `origin/main`, because the scan runs as `origin/main` holds it.

### Phase 2: untrack the removal set

1. **Keep a durable copy first.** In the main folder, write `ml/data/raw-uw-removal-2026-12-23.tar` (`ml/data/` is ignored and already holds local data) from `B`, the `origin/main` commit the removal commit sits on. It holds exactly the removal set's files. Write the file list beside it as `ml/data/raw-uw-removal-2026-12-23.txt`, one path per line, taken from `git ls-tree -r --name-only B` filtered to the removal set.
   - The list runs to about 1,200 paths, past Windows' 32,767-character command line. Pass it by file (`git rm --pathspec-from-file`, `tar -T`) or use folder pathspecs where a whole folder goes (`docs/tmp`, `ml/plots/eod-flow-bursts`, `ml/plots/whale-detection`, `ml/exports`, `scripts/eod-flow-analysis/output`).
   - Each restored file must hash, as git would store it, to its blob in `B`. The implementer picks a method that holds under this clone's line-ending settings and shows the check.
   - If the removal commit is rebased before the push, `B` moves: rebuild the tar and the list.
2. `git rm -r --cached` every path on the list. The worktree keeps its copies on disk.
3. **Add ignore rules** so a re-run of a generator cannot re-add the files. Anchored and narrow, each with a one-line comment naming this spec:
   - `/ml/plots/eod-flow-bursts/`
   - `/ml/plots/eod-flow-forward-returns/**/candidates_with_returns.csv`
   - `/ml/plots/outlier-discovery/outliers_with_outcomes.csv`
   - `/ml/exports/`
   - `/scripts/eod-flow-analysis/output/`
   - `/ml/experiments/lottery-otm-flow-eda/high_peak_filtered.csv`
   - `/ml/experiments/multileg-assembler-validation/sample_50.tsv`
   - `/ml/experiments/lottery-otm-flow-eda/tiered_exit_results.csv`
   - `/ml/plots/whale-detection/`
   - one anchored rule per folder or file that the chart sweep removes
   - `!` + the schema fixture's path from step 4, which `**/*.parquet` would otherwise ignore

   Row 8's parquets are already matched by `**/*.parquet`. After the commit, `git ls-files -ci --exclude-standard` must list exactly these, and the implementer reports the list:
   - the four `ml/experiments/phase2_early_*_v2.json` files;
   - `ml/experiments/sweeps/20260420T194521Z/acceptance_snapshot.yml`;
   - `data/vix_family_daily.parquet`;
   - any row-8 candidate that the classification kept.

4. `scripts/test_eod_flow.py`: `test_chains_columns_match_a_tracked_legacy_by_day_file` is the only test that ties `CHAINS_SCHEMA` to the schema of the real seeded days; the nightly rollup's strict `pl.concat` over the seeded R2 days depends on it. Keep that tie without the data: before the removal, write a zero-row parquet that carries only the 2026-04-13 file's schema (column names and types, no rows), commit it under a test-fixtures path (default `scripts/fixtures/legacy-chains-schema.parquet`) with its `!` rule, and point `TRACKED_BY_DAY` (renamed to say what it is) at it. Fix the module docstring that mentions the tracked by-day file.
5. `.github/workflows/ci.yml`: remove the path-filter entry for `2026-04-13-chains.parquet` and fix the comment that explains it. Plan ruling, 2026-12-23: replace the entry with the schema fixture's path, so that a change to the fixture alone still runs the jobs whose test reads it.
6. **Text that becomes wrong:**
   - **CLAUDE.md:** "plots/ is tracked in git: do NOT gitignore it" now says the folder stays tracked apart from the raw per-row outputs that `.gitignore` names. Same change in `ml/README.md` and `.claude/agents/ml-pipeline-analyst.md`. `.codex/agents/ml-pipeline-analyst.toml` is ignored and lives only in the main folder: edit it there by hand, outside the commit.
   - **`Makefile`:** the header calls the tracked by-day parquets frozen history, and the `clean` target's echo mentions tracked by-day files.
   - **`.gitignore`, the "Lottery Finder backtest (docs/tmp/options-flow-analysis/)" block:** it calls those outputs tracked and load-bearing.
   - **`scripts/eod-flow-analysis/README.md`, "Local runs":** it describes files under `output/` that git tracks.
   - **`docs/INDEX.md`:** two links point to `tmp/README.md`, which this phase untracks. Keep the sentence and drop the link.
   - **The 2026-10-28 nightly automation spec, owner answer 4:** add a dated line saying it is superseded on 2026-12-23 by this spec for the paths in the removal set.

- As built, 2026-12-24 (Phase 2): a second reader of the removal set turned up, `ml/tests/test_whale_plots.py`, which read row 9 (`ml/plots/whale-detection`) as well as `test_eod_flow.py` reading the by-day schema; Task 5 fixed it. 1,240 files are untracked. After the rebase, the removal commit's base `B` is `50cd67428`; the tar was built from `8b8159117`, and all 1,240 paths have the same mode and blob at both, so the tar is unchanged. 27 anchored ignore rules were added. The 7 tracked-but-ignored files that stay: the four `ml/experiments/phase2_early_*_v2.json`, `ml/experiments/sweeps/20260420T194521Z/acceptance_snapshot.yml`, `data/vix_family_daily.parquet` and `ml/experiments/nq-flow-leadership/correlations.parquet`.
- As built, 2026-12-24 (Phase 2 landed): pushed as `ed3555d1c..087bcbe59`. A last rebase moved `B` to `8891b6c40`; all 1,240 paths keep the same mode and blob there, so the tar is unchanged. The main folder fast-forwarded, and the tar restored 1,240 of 1,240 files there, each blob-equal to `B`; `git status` stayed clean.
- Correction, 2026-12-24, to "The carousel does not read git" above: `api/ml/plot-image.ts` serves any top-level name present in Blob `ml-plots/latest/`, not only the `PLOT_GROUPS` names, because it has no allow-list. One chart in the removal set, `flow_q5_premium_vs_return`, was there, put by a manual carousel refresh on 2026-12-14. **Owner answer (2026-12-24): delete now, allow-list later.** The Blob object is deleted (the URL returns 404). Its `ml_plot_analyses` row goes after 05:00 CT on 2026-12-25. Then a separate reviewed spec limits `plot-image` and `plots` to an allowed set of names, so a restored ignored chart can't be uploaded and served again.

**Landing Phase 2 (the main folder's copies).**

1. Before the push, in the main folder: `git status --porcelain -- <paths on the list>` must be empty. If not, another session has edits there: stop and ask the owner.
2. Push. Then read `.claude/main-ff.log`.
3. **If the main folder fast-forwarded:** extract the tar at the repo root. Check every restored file's blob hash (`git hash-object`) against `git ls-tree -r B`, and the count against the list. The files are ignored now, so `git status` stays clean.
4. **If it did not** (the hook skips while the main folder has uncommitted tracked changes, which is common): the next push by any session fast-forwards the main folder and deletes the working copies. The tar under `ml/data/` keeps every file. **Owner answer (2026-12-23):** nothing automatic; the tar is the copy, and the owner asks for a restore when a file is needed. The tar stays until the owner deletes it.
5. Report the restore count and any mismatch. Nothing is deleted from the worktree, and the tar is never deleted by an agent.

Other sessions' worktrees lose their copies when they rebase onto the new `main`. They held them only as tracked files; the main folder keeps the owner's copies.

This worktree keeps the removal set on disk as ignored files, so the automatic pruner (`checkSettled` in `scripts/prune-worktrees.mjs`) will refuse it. After the last phase lands, ask the owner before removing it.

### Phase 3: raw readings in docs

- **Scope, fixed:**
  - `.claude/skills/periscope/SKILL.md`;
  - the files in the survey's Tier A top-15 list and the runners-up it names;
  - every tracked `.md` file in the repo (not only under `docs/`: also `ml/findings`, `ml/reports`, `ml/experiments` and READMEs) whose text matches the patterns below. The implementer runs the search at the start, saves the command and the hit list to a scratch file and reports both.
- **Patterns** (case-insensitive, used together; tune and say how):
  - OCC-style option symbols, such as `SPXW` followed by six digits, `C` or `P`, and eight digits;
  - a strike with `C`/`P` next to a time or a dollar size;
  - `net flow`, `ncp`, `npp`, `premium`, `gamma`, `charm`, `vanna` or `GEX` next to a dollar amount or a signed number with `K`/`M`/`B`;
  - `Periscope` next to a per-strike value.
- **Raw readings** are named contracts with their tape stats, net-flow values on named days, Periscope per-strike readings and cone bounds read off a UW chart. Aggregates (Tier B) stay.
- **Same rules as commit `233aae0a7`:**
  - round made-up values that are not roundings of the real ones;
  - arithmetic inside the doc stays true;
  - SPX prices, strikes, dates and design constants stay.
- **The disclaimer line, by file:**
  - if every figure in the file is now made up: "Figures in this document are illustrative, not real market readings.";
  - if the file keeps real aggregates (for example SKILL.md's dated cone-breach statistic): "Raw market readings in this document are illustrative; aggregate statistics are real." The line goes under the H1.
- The report lists every file changed and every hit read and left alone, with the reason (aggregate, made up already, not UW).

### Phase 4: synthetic rows in the Take-It parity fixture

**Owner read** (CLAUDE.md, trade math: `takeit/` under `ml/src/`). On its own branch, held until the owner says yes.

- **Where it runs.** Copy the main folder's `ml/data/takeit/` into the Phase 4 worktree (an ignored folder, so nothing is committed), or run from the main folder. The generator's `DATA_DIR` is relative, so run it from the folder that holds the bundle. Use the main folder's `ml/.venv` Python, since the worktree has none.
- Rewrite `ml/src/takeit/generate_parity_fixture.py` to build synthetic rows instead of sampling real ones. Keep the fixture's path, file name and JSON shape, so `scripts/_lib/gate-plan.mjs` and `ci.yml` need no change. The generator stops reading the training parquet.
- **Expected values** come from the trained objects in the joblib: `model.predict_proba`, then `calibrator.transform`. Not from the JSON bundle, which is what the TypeScript scorer reads, because then the test would check the JSON against itself.
- **The rows:**
  - use exactly the bundle's `feature_cols`, with no key missing (an absent key turns into null silently in `featuresFromRow`);
  - take the one-hot groups from the bundle's `categorical_cols` plus `ticker_bucket`, not from a fixed list:
    - at most one active column per categorical group, with at least one row per group where all are zero (what a NULL category gives, and what the live scorer sees);
    - exactly one active `ticker_bucket_*` column per row, because a row with none rebuilds as `OTHER=1` and fails the round trip;
  - copy the real missing-value patterns: the correlated null groups in lottery, and the strike-GEX columns that are mostly null. Derive the groups once from the current fixture (which columns are null together, and how often; no values) and hard-code them in the generator, since it no longer reads the training parquet. Add nulls to silent-boom, which has none today, so its missing-value branches are tested;
  - put feature values near the model's split thresholds, to test `<` against `<=` and float32 rounding;
  - for the calibrator, generate a large candidate pool, score it, and keep rows whose `prob_raw` lands near a spread of isotonic knots (both ends, and evenly across the range; the bundles hold 174 knots for lottery and 54 for silent-boom), plus rows outside the knot range (the clip region), since the knots act on `prob_raw`, not on features. If the pool yields no clip-region row, widen the feature ranges; if it still yields none, say so in the report;
  - be deterministic (a fixed seed). At least 50 rows per alert type; more if the knot spread needs them (the test reads `n_rows` from the fixture).
- **The test must run, not skip.** Run `api/__tests__/takeit-score.parity.test.ts` where the bundle exists and report the count of tests that passed. A skipped run does not count.
- Fix the parity test's docstring ("50 real production feature rows") and the generator's docstring.
- Add a dated line to `docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md`, Resolved Decisions item 5: superseded by synthetic rows.

## Review tiers

- Phase 1: Full.
- Phase 2: Full (`.gitignore`, `ci.yml`, `Makefile`, a Python test).
- Phase 3: None by the CLAUDE.md tiers. The main session still checks each changed file for leftover readings before the push.
- Phase 4: Strict, owner read.

## Open questions (defaults in force unless the owner says otherwise)

1. `uw-stream/tests/fixtures/flow_alerts_sample.json` may be a UW docs sample or a captured frame. Default: leave it; any change under `uw-stream/` redeploys it and needs the 16:00–16:45 CT push window.
2. `docs/unusual-whales-openapi.yaml` is UW's own API description. Default: leave it.
3. History: rewrite, make private, or leave. Default: leave until the owner decides. The tar and `B` are the restore sources until then.
4. Tier B aggregates: default, a separate spec later.
5. **Settled 2026-12-23:** if the main folder misses the fast-forward at landing, the tar is the only copy until the owner asks for a restore (Landing Phase 2, step 4).
