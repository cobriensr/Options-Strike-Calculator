# Pull the ML outputs built on the hindsight review grade

**Date:** 2026-12-04 · **Owner decision:** "pull" (2026-12-04, 20:36 CT), choosing between relabeling and pulling.
**Parent:** plan `docs/superpowers/plans/2026-11-27-ml-morning-features.md`, Task 15 (re-run and replace the public ML outputs).

## Goal

Stop every public ML output (carousel PNGs, the plot analyses' context, the ML Insights summary card) from showing a number derived from the review grade. The grade carries hindsight, so these outputs overstate how well a morning call does.

## Why

- `day_labels.recommended_structure`, `structure_correct` and `confidence` come from **review**-mode analyses (`api/_lib/build-features-labels.ts:58-64`). The review prompt asks for the optimal trade "with perfect hindsight". On 8 of 52 graded days the grade names a different structure from the day's first entry call, and 7 of those 8 are graded correct. 22 of the 52 entry calls came after 10:00 CT. Evidence: `docs/tmp/ml-morning-rerun-2026-12-04.md`, section 1b.
- No label exists after 2026-04-20, so every grade-based output is frozen.
- The backtest is circular. It trades `recommended_structure` and wins when `structure_correct` says so (`ml/src/backtest.py:142,155`). Every strategy in it, including "always CCS", takes its win/loss from that same grade. That's why the "Claude Analysis" curve shows +$5,400 at a 93% win rate over 42 trades.

## Non-goals

- How to grade calls from now on (owner options A/B′/C). That's a separate decision. If A (a price-based breach grade) is chosen, the pulled charts can return on that grade as new work.
- `phase2_early.py`, `health.py`, `milestone_check.py` and `explore.py`, which also read `day_labels`. The morning model can't train (22 labeled days < 25) and belongs to the grading decision. The others count labels or are ad hoc.
- Outcome columns from `day_labels` that carry no judgment: `range_category` and `settlement_direction`. They stay, as does `flow_reliability`, which scores flow against `settlement_direction`.
- Carousel cards that are analyzed but not shown (`flow_q1..q5`, the `nope_*` cards: not in `PLOT_GROUPS`). Unchanged.
- `phase2_early` stays in `make all`. Once 25 graded days exist, it writes a `phase2` section to the findings row (`phase2_early.py:988`). That would happen only if reviews resume (option B′/C). It belongs to the grading decision and goes to the owner with it.

## What changes

"Grade" below means any of `recommended_structure`, `structure_correct` and `label_confidence` / `day_labels.confidence`.

### Phase 1: ml/ (Python; the main session reads the diff)

This phase touches about 10 files, past the soft 5-file rule. It's atomic: the deleted charts, their tests, the retired module, its Makefile target and the README describing them have to change together, or ruff, pytest or the docs break in between.

**Leave every load query's SQL text unchanged**, even where a column is no longer read. The guarded runner (Phase 3) caches query results by normalized SQL text, so a changed query misses the cache and reads fresh data, which would change every PNG.

1. **Delete six charts** from `ml/src/visualize.py`, along with any helper only they use, and their calls in `main()`:
   - `plot_structure_by_vix`
   - `plot_rolling_accuracy`
   - `plot_structure_confidence`
   - `plot_failure_heatmap`
   - `plot_confidence_over_time`
   - `plot_feature_importance_comparison`

   The last one's left panel ranks features against `structure_correct`, and its right panel reads phase2_early experiments, which train on the same grade.
2. **Strip the grade from five charts** in `visualize.py`; each keeps the rest of its content:
   - `plot_gex_vs_range`: drop the "by Structure Correctness" panel and keep the charm-pattern panel as one plot.
   - `plot_timeline`: drop the grade-colored bars (red = miss), the structure labels, the MISS markers, the failure shading and the footer's "n/m correct". Color a bar orange (EXTREME) when `day_range_pts` ≥ 100, the same cut `api/_lib/build-features-labels.ts:90-97` uses. Don't use `range_category`: it is NULL on every day after 2026-04-20 because it lives only on `day_labels`.
   - `plot_dark_pool_vs_range`: drop the "by Correctness" panel and keep the S/R-ratio panel.
   - `plot_cone_consumption`: drop the accuracy panel and the grade split of the histogram. The histogram covers every day with `opening_range_pct_consumed`, not only graded days. Retitle it to the distribution. *(My call: the chart's question, "does entering late hurt accuracy?", has no honest answer without a grade; the distribution itself is still informative.)*
   - `plot_prev_day_transition`: drop the correct/wrong markers and the failure highlights. Keep both scatters.
3. **Retire the backtest**:
   - `git rm ml/src/backtest.py ml/tests/test_backtest.py`;
   - remove the `backtest` target and its uses in `ml/Makefile` (`all`, `full`, `.PHONY`).

   *(My call: no part of it survives without the grade. A price-based backtest would be a new module, and git keeps this one.)*
4. **`ml/src/eda.py`**: remove every grade-based analysis and finding:
   - `confidence_calibration()`;
   - the grade parts of `structure_analysis()` and `key_findings()`;
   - the `structure_correct` target in `feature_importance()`. Its range ranking keeps running on the days with `range_category`, built from `df[df["range_category"].notna()]` rather than the graded frame;
   - in `charm_analysis()`, the accuracy-by-pattern lines and the `-> {top_struct}` print (`eda.py:621-640`);
   - the IV-crush-vs-correct test in `iv_pcr_analysis()`;
   - in `save_findings()`: `eda.structure_accuracy`, `eda.confidence_calibration`, `eda.majority_baseline`, `eda.top_correctness_predictors` and its `_note`, and `dataset.overall_accuracy`.

   `eda.top_range_predictors` stays, as does `dataset.labeled_days`, now counted as days with a `day_labels` row: `range_category` not null. Delete any function left with no work.
5. **`ml/src/clustering.py`**:
   - drop `recommended_structure` from both chi-square loops (the printed one, about line 652, and the saved one, about line 1103), so the saved `clustering.chi_squared` no longer carries it;
   - drop the per-cluster "Structure" and "Correct" profile lines and the "Structure correctness by cluster" block.
6. **`ml/README.md`**: remove or correct what describes the backtest, the pulled charts and the confidence calibration (about lines 19, 31, 36, 69, 238 and 274–305).
7. **Tests** (`ml/tests/test_visualize.py`, `test_eda.py`, `test_clustering.py`, or whichever files cover these functions):
   - assert that no grade-derived key or column survives in each stripped chart and each findings writer. For example, `save_findings` writes no `structure_accuracy` and no `dataset.overall_accuracy`;
   - assert that `plot_timeline` colors a bar EXTREME when `day_range_pts` ≥ 100 and `range_category` is NULL.
8. **Artifacts** (the main session, after the implementer's commit): re-run `eda`, `clustering` and `visualize` through the guarded runner. It stops every write to production, allows only read-only SQL, and serves the 12-04 query cache.
   - The runner, `run_guarded.py`, and its cache, `cache/*.pkl`, are copied to the main checkout's `docs/tmp/ml-rerun/`. That folder is gitignored, so they survive this session. The recipe is in `docs/tmp/ml-morning-rerun-2026-12-04.md`, "How it was run".
   - On the cache, only the 5 stripped charts' PNGs should change.
   - Then commit:
     - those PNGs;
     - `git rm` of the 8 pulled PNGs (the 6 visualize charts plus `backtest_equity.png` and `pnl_distribution.png`);
     - `ml/findings.json`, with the `backtest` section and its `pipeline_sections` entry removed by hand. `save_section_findings` edits the file in place and never removes a section.

Gate: `npm run review:ml` (ruff plus coverage, as CI runs it), not just pytest: ruff catches leftover imports such as `STRUCTURE_COLORS`.

### Phase 2: api/ and src/ (code-reviewer)

About 14 files: 4 api modules, 2 components and their tests. They go in one gate and one review, with one commit for `api/` and one for `src/`, each pairing modules with their tests. The two sides share no files.

9. **`api/ml/analyze-plots.ts`**: drop the 8 pulled names from `sectionMap`. That also removes the last reader of the `backtest` findings section.
10. **`api/_lib/plot-analysis-context.ts`**, **`plot-analysis-calibration.ts`** and **`plot-analysis-prompts.ts`**:
    - drop the 8 pulled plots' entries, descriptions and `SRC_*` source blocks;
    - rewrite the 5 stripped charts' descriptions **and their `SRC_*` blocks** to match the new code. The blocks are `SRC_GEX_VS_RANGE`, `SRC_TIMELINE`, `SRC_DARK_POOL_VS_RANGE`, `SRC_CONE_CONSUMPTION` and `SRC_PREV_DAY_TRANSITION`, about lines 252-301 and 381-436. The file's DRIFT RISK note asks for this. Afterwards, no description or block mentions correct/incorrect, misses or accuracy;
    - rewrite the shared preamble that every call gets:
      - remove the `gamma_asymmetry r=-0.997` example (about line 854);
      - remove "tracks structure correctness" and "Overall accuracy: ~92% across 36 labeled days" (about lines 870-871). In their place, state that the review grades are not used because they carry hindsight;
      - fix the stale day counts ("39+ trading days", "n=36");
      - drop "majority class (52.8%)" from the baselines (about line 884);
    - update the `clusters_pca` guidance that sends Claude to the timeline's failure days (about line 1023);
    - fix any count or list that names the pulled plots.
11. **`src/components/MLInsights/PlotCarousel.tsx`**: drop the 8 names from `PLOT_GROUPS`. The Performance group then empties and disappears, leaving 6 groups and 17 cards. Update the "25 now" comment.
12. **`src/components/MLInsights/FindingsSummary.tsx`**: remove the Accuracy tile, which shows `eda/dataset.overall_accuracy`, and fix the grid column count.
13. **Tests** for each of the above, as each requires: `api/__tests__/analyze-plots.test.ts`, `plot-analysis-context.test.ts`, `plot-analysis-calibration.test.ts`, `plot-analysis-prompts.test.ts`, `plots.test.ts`, `src/__tests__/components/PlotCarousel.test.tsx`, `MLInsights.test.tsx` and `src/__tests__/hooks/useMLInsights.test.ts`. Also add one test that the assembled plot-analysis system prompt (the text analyze-plots sends as `system`) contains none of `structure_correct`, `recommended_structure`, `label_confidence`, `structure correctness`, `Overall accuracy` and `majority class`.

**Order.** The api side works with either findings shape, so Phases 1 and 2 can be pushed in either order. The Phase 3 `analyze-plots` run must wait until Phase 2 is live in production. Run it earlier and the old prompt writes the ~92% figure and the Correct/Incorrect descriptions into 27 public analyses.

### Phase 3: refresh production (main session, after Phase 2 is live; one owner OK for the plan as a whole)

14. **`ml_findings`**:
    - write the `eda`, `dataset`, `clustering`, `plots` and `nope_eda` sections. `nope_eda` was regenerated in 7b0e5fb6b and its upsert was held; without it, the new NOPE images would be analyzed against April's section;
    - delete the top-level keys `backtest` and `phase2`, plus the six dead keys: `structure_accuracy`, `confidence_calibration`, `flow_reliability`, `majority_baseline`, `top_correctness_predictors` and `top_range_predictors`;
    - drop `backtest` and `phase2` from `pipeline_sections`;
    - show the before and after.
15. **Blob `ml-plots/latest/`**:
    - **Upload exactly these 27 PNGs.** Blob still holds the 2026-04-16 versions.
      - 11 from visualize: `correlations`, `range_by_regime`, `flow_reliability`, `flow_by_vix`, `gex_vs_range`, `timeline`, `day_of_week`, `stationarity`, `dark_pool_vs_range`, `cone_consumption`, `prev_day_transition`;
      - 3 clustering: `clusters_pca`, `clusters_heatmap`, `cluster_transitions`;
      - 3 pin: `pin_settlement`, `pin_time_decay`, `pin_composite`;
      - 5 flow: `flow_q1` to `flow_q5`;
      - 5 NOPE: `nope_cumdelta_vs_move`, `nope_direction_by_sign`, `nope_flips_vs_range`, `nope_magnitude_vs_move`, `nope_mt_agreement`.

      `ml/plots/` holds 75 other PNGs (research, not carousel); they are not uploaded.
    - **Delete 16:** the 8 pulled, `phase2_shap.png` and the 7 `trace_*`. Their rows were purged by an earlier migration, but `analyze-plots` analyzes every PNG under `latest/`, so it would write the rows again.
16. **`ml_plot_analyses`**: delete the rows for the 8 pulled plots and `phase2_shap`.
17. **`analyze-plots`**: run it once (27 plots, about $2–5).

## Acceptance

- `grep -n "structure_correct\|recommended_structure\|label_confidence" ml/src/visualize.py ml/src/eda.py ml/src/clustering.py` returns only unchanged load-query lines, plus comment lines the diff explains.
- `make -n -C ml all` lists no backtest step. Use the dry run: run for real, `make all` writes every section to the production findings row through the repo-root `.env`.
- `ml/plots/` has none of the 8 pulled PNGs, and the committed `ml/findings.json` has no `backtest` section and no grade-based key.
- After the refresh, checked in the database and Blob:
  - `ml_plot_analyses` has 27 rows;
  - the findings row has no `backtest`, `structure_accuracy` or `overall_accuracy` anywhere;
  - the carousel shows 17 cards in 6 groups, with no Performance group;
  - the summary card has no Accuracy tile.

  `/api/ml/plots` sends `s-maxage=3600, stale-while-revalidate=86400`, so the public page can show the old row for up to about 25 hours.
- Phase 1: `npm run review:ml` green. Phase 2: `npm run review` green and a code-reviewer pass.
