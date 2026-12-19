# flow_reliability Intervals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Claude write-up of `flow_reliability.png` quotes each source's Wilson 95% interval, the count of correct calls that would earn its star, and the whole percent its bar prints from the findings data instead of working them out, and that one write-up is re-run.

**Architecture:** `eda.save_findings` already stores `correct`, `total` and `rate` per source as `eda.flow_reliability`. It gains `wilson_95` (through the helper that builds a `flow_by_vix` bar), `printed_pct` (the chart's own whole percent) and two star thresholds from a new helper in `ml/src/utils/__init__.py`. The findings are regenerated before the prompt change deploys. `/api/ml/analyze-plots` already sends `eda` with this plot, and already re-runs one named plot (`{"plots": [...]}`, shipped 1d240b388). Only the prompt block's wording changes on the api side.

**Tech Stack:** Python 3.14 in the ml venv (statsmodels 0.14.6 `proportion_confint`), pytest; TypeScript, Vitest.

**Spec:** this document. Owner request 2026-12-18 ~16:50 CT: "yes, write the plan for the flow_reliability intervals" (item 2 of the remaining list: store a Wilson interval with each `flow_reliability` count, point the prompt at it, re-run that one write-up).

## Context (why)

The flow_reliability write-up from the 2026-12-18 05:15 CT run (`ml_plot_analyses`, `plot_name = 'flow_reliability'`) gets four figures by working them out itself:

| It says                                                                             | Right figure (statsmodels, Wilson)                                                                                                             |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| a Wilson CI clears 50% at n = 22 with "15 or more correct calls out of 22" (68–69%) | 16 of 22: 15/22 gives [0.473, 0.836], 16/22 gives [0.518, 0.868]                                                                               |
| the "Wilson CI half-width at 64% and n = 22 is roughly ±21 percentage points"       | not symmetric: 14/22 gives [0.430, 0.803], 20.7 points below and 16.6 above. ±21 is about the exact (Clopper–Pearson) interval, [0.407, 0.828] |
| Market Tide's interval "spans approximately [0.43, 0.80]"                           | right                                                                                                                                          |
| SPY ETF Tide "registers 54.5% (12 of 22), just above the 55% green-bar threshold"   | 54.5% is below 55; the bar is green because the chart colors by the whole percent it prints (55%)                                              |

The data the write-up is sent (`getPlotFindings` in `api/ml/analyze-plots.ts`, sections `eda` and `dataset`) holds each source's `correct`, `total` and `rate` and nothing else, and the image prints only the whole percent, n and a star. The same pattern fixed the flow_by_vix write-up on 2026-12-18 (`docs/superpowers/specs/2026-12-18-flow-by-vix-bar-data.md`).

Who reads `eda.flow_reliability` (search: `grep -rn flow_reliability` over `api/`, `src/`, `ml/src/`, excluding tests):

- `api/ml/analyze-plots.ts`: its `sectionMap` (inside `getPlotFindings`) sends `eda` to ten plots: correlations, timeline, flow_reliability, dark_pool_vs_range, range_by_regime, gex_vs_range, day_of_week, prev_day_transition, cone_consumption and flow_by_vix. The nope plots get `nope_eda`, not `eda`. (`PLOT_REFERENCES.findingsKeys` in `api/_lib/plot-analysis-context.ts` is imported only by its own test.)
- `api/ml/plots.ts`: hands the whole `ml_findings` row to the carousel, where `FindingsSummary.tsx` reads only `dataset` and `health`.

The analyze prompt does not query `ml_findings` (`api/__tests__/analyze-context.test.ts`, "does not query ml_findings"). New keys therefore reach the ten write-ups above and the public carousel payload, which is public under the carousel exception (CLAUDE.md, data-licensing rule), as `eda.flow_by_vix` already is.

Production state: `day_labels` has had no new `settlement_direction` since 2026-04-20, so the 22 labeled days and every count below are the ones the 2026-12-18 15:37 CT regeneration stored.

## Decisions

1. **Stored shape.** Each source in `eda.flow_reliability` keeps its key and its three numbers and gains four:
   `{"correct": 14, "total": 22, "rate": 0.636, "wilson_95": [0.43, 0.803], "printed_pct": 64, "star_at_or_above": 16, "star_at_or_below": 6}`.
   - `correct`, `total`, `rate` and `wilson_95` come from the existing `_saved_flow_bar(correct, total)` in `ml/src/eda.py` (renamed `_saved_flow_rate`, docstring covering both sections), so the two sections round the same way. `flow_by_vix`'s stored shape does not change: the other three keys are added in the flow_reliability loop only.
   - `printed_pct` is `round(correct / total * 100)`, the same expression `plot_flow_reliability` prints and colors by (`round(acc * 100)` with `acc = correct / total`). It is computed from the counts, never from the stored 3-place `rate`: at 55 of 101 the chart prints 54 (gray) while `round(0.545 * 100)` gives 55 (green).
   - `star_at_or_above` is the fewest correct calls out of `total` whose Wilson 95% interval lies wholly above 0.50; `star_at_or_below` is the most whose interval lies wholly below 0.50. A source gets its star exactly when `correct >= star_at_or_above` or `correct <= star_at_or_below`. The helper returns `None` when no count qualifies (only at a total of 3 or less), which `save_findings` can never store, because `flow_hits` drops a source under 5 scored days.
2. **One star rule.** A new helper, `wilson_star_bounds(total: int) -> tuple[int | None, int | None]`, in `ml/src/utils/__init__.py` beside `flow_hits`, finds both thresholds with the same unrounded test `plot_flow_reliability` uses for its star (`lo > 0.50`, `hi < 0.50`, from `proportion_confint(k, total, method="wilson")`). It returns Python `int`s. The chart keeps its own star and color code; a new test pins that the chart's `*` and printed percent agree with the stored figures.
3. **The prompt points at the data.** In the flow_reliability block of `api/_lib/plot-analysis-prompts.ts`:
   - the guidance tells Claude to take each source's correct count, scored days, interval and printed percent from `eda.flow_reliability`, using a bar label only to find its bar; that `rate` and `wilson_95` are fractions, so `[0.43, 0.803]` reads as 43% to 80%; to quote both ends of the stored interval and never a ± half-width, because a Wilson interval is not symmetric around the rate; that the stored interval is a Wilson interval, and any other interval it quotes must name its method; to quote `star_at_or_above` / `star_at_or_below` (out of the source's total) whenever it says how many correct calls a star would take, and never to work one out; that a threshold holds only at the source's current total, so it must not be turned into a number of further correct days (14 of 22 against 16 is not "2 more": 16 of 24 still has no star, [0.467, 0.820]); and that a bar's color follows `printed_pct`, with an example that names no source (the source names and counts change at the next regeneration): a source at 12 of 22 (rate 0.545) prints 55% and is green, and one at 10 of 22 (rate 0.455) prints 45% and is gray;
   - the description and `SRC_FLOW_RELIABILITY` say the colors compare the whole percent printed on the bar, still "point estimate alone" as opposed to the interval; `SRC_FLOW_RELIABILITY` also lists the stored keys. The new description sentence goes before or after the sentence an existing test pins, not inside it.
4. **Order.** The findings are regenerated (Task 2) before the prompt change deploys (Task 3), so the live prompt never points at keys that are not stored yet; until then, the old prompt ignores the extra keys. The re-run uses the existing body `{"plots": ["flow_reliability"]}`. No endpoint change.
5. **Not in scope:** the chart image (unchanged, so no re-plot); `flow_by_vix`; the loose "validates" wording in other plots' write-ups.

## Open questions (default picks)

- **Store the star thresholds and printed percent, or only the interval?** Default: store them. The interval alone does not stop the "15 of 22" slip, which is a threshold the model worked out, nor the "54.5% just above 55%" slip; a sentence forbidding them without the figures leaves the model working them out again.

## Global Constraints

- Python runs with the main checkout's venv: `F:/dev/strike-calculator/ml/.venv/Scripts/python.exe`. The worktree has no venv of its own.
- The worktree (`.worktrees/flow-reliability-ci`, branch `fix/flow-reliability-ci`) has no `node_modules`: run `npm ci` there once before Task 1's gate.
- `npm run review` is the gate for each code task; one heavy command at a time.
- No test touches a real database or Blob store (`ml/tests/test_no_database_guard.py`; the api suite's setup guards).
- Task 1 is ml-only (review tier None, but it gets the plan's task review); Task 3 is Full tier. Nothing here is an owner read: the write-up prompt is not the analyze prompt, and no number the owner trades on changes.
- The chart must not change: every existing test in `ml/tests/test_visualize.py` passes unedited. The agreement checks are a new test.
- Neon sleeps 18:00–05:00 CT: Tasks 2 and 4 run only 05:05–17:45 CT, from scratch scripts in the main checkout's `docs/tmp/` gated to absolute windows (2026-12-19, 2026-12-20 and 2026-12-21, 05:05–17:45 CT, i.e. 11:05–23:45 UTC); outside them they exit with code 2.

## Review Focus

- A source exactly at a threshold (16 of 22 starred, 15 of 22 not; 6 of 22 starred, 7 not): expect the stored thresholds and the chart's `*` to agree. Task 1 pins it in the helper's table and in the new chart-agreement test's 22-day frame.
- A write-up that turns a threshold into "N more correct days": expect the guidance to forbid it. Task 3 pins the wording; Task 4 checks the text.
- A count where the 3-place `rate` rounds differently from the counts (55 of 101): expect `printed_pct` 54, as the chart prints, not 55. Task 1 pins it.
- A source called right or wrong on every day (10 of 10, 0 of 10): expect `wilson_95` `[0.722, 1.0]` and `[0.0, 0.278]`, thresholds 9 and 1, and no error at the interval's edge. Task 1 pins it.
- A total of 3 (no count can earn a star) and of 4 (only 4 of 4 and 0 of 4 can): expect `(None, None)` and `(4, 0)` from the helper. Task 1 pins it in the helper's table; `save_findings` never meets these totals.
- The saved JSON: expect plain ints and floats, no numpy type and no NaN (`json.dumps(..., allow_nan=False)` without `default`). Task 1 pins it.

---

### Task 1: Store each source's Wilson interval, printed percent and star thresholds

**Files:**

- Modify: `ml/src/utils/__init__.py` (new `wilson_star_bounds`, in the "Flow Direction" section beside `flow_hits`)
- Modify: `ml/src/eda.py` (`_saved_flow_bar` → `_saved_flow_rate`; `save_findings`' flow_reliability loop)
- Test: `ml/tests/test_utils.py`, `ml/tests/test_eda.py`, `ml/tests/test_visualize.py`

**Interfaces:**

- Produces: `wilson_star_bounds(total: int) -> tuple[int | None, int | None]`; `eda.flow_reliability[label]` keys `correct`, `total`, `rate`, `wilson_95`, `printed_pct`, `star_at_or_above`, `star_at_or_below`.

- [ ] **Step 1: Write the failing helper tests** in `ml/tests/test_utils.py`:
  - `test_wilson_star_bounds_table`: `wilson_star_bounds(n)` equals `(None, None)` at 3, `(4, 0)` at 4, `(5, 0)` at 5, `(8, 1)` at 9, `(9, 1)` at 10, `(7, 1)` at 8, `(14, 4)` at 18, `(16, 6)` at 22; both members are `int` (`type(x) is int`) where not `None`.
  - `test_wilson_star_bounds_match_the_chart_star_rule`: for every `n` in 1..120 and every `k` in 0..n, `(above is not None and k >= above) or (below is not None and k <= below)` equals `lo > 0.5 or hi < 0.5` for `lo, hi = proportion_confint(k, n, method="wilson")`.
- [ ] **Step 2: Run them and see them fail** (`ImportError`): `F:/dev/strike-calculator/ml/.venv/Scripts/python.exe -m pytest ml/tests/test_utils.py -k wilson_star -q` from the worktree root.
- [ ] **Step 3: Implement `wilson_star_bounds`**: scan `k` upward for the first whose lower bound is above 0.5 and downward for the first whose upper bound is below 0.5; return `None` for a side with none.
- [ ] **Step 4: Write the failing saved-shape tests** in `ml/tests/test_eda.py`. Four existing whole-dict assertions on `eda.flow_reliability` change, and these are the only existing assertions this task edits:
  - `test_a_put_heavy_day_is_a_right_down_call_in_the_saved_counts` (10/10): `{"correct": 10, "total": 10, "rate": 1.0, "wilson_95": [0.722, 1.0], "printed_pct": 100, "star_at_or_above": 9, "star_at_or_below": 1}` per label;
  - `test_a_call_heavy_day_that_settled_down_is_a_wrong_call` (0/10): `{"correct": 0, "total": 10, "rate": 0.0, "wilson_95": [0.0, 0.278], "printed_pct": 0, "star_at_or_above": 9, "star_at_or_below": 1}`;
  - `test_no_difference_or_a_missing_value_leaves_the_denominator` (6/8): `{"correct": 6, "total": 8, "rate": 0.75, "wilson_95": [0.409, 0.929], "printed_pct": 75, "star_at_or_above": 7, "star_at_or_below": 1}`;
  - `test_the_minimum_of_five_counts_scored_days`, five-scored case (5/5): `{"correct": 5, "total": 5, "rate": 1.0, "wilson_95": [0.566, 1.0], "printed_pct": 100, "star_at_or_above": 5, "star_at_or_below": 0}` (the four-scored case still stores no source);
  - add `test_printed_pct_comes_from_the_counts_not_the_rounded_rate`: a frame with 55 correct of 101 scored days gives `rate` 0.545 and `printed_pct` 54;
  - add `test_saved_flow_reliability_is_plain_json`: `json.dumps(saved_sections["eda"]["flow_reliability"], allow_nan=False)` does not raise.
- [ ] **Step 5: Write the failing chart-agreement test** in `ml/tests/test_visualize.py`, `test_the_chart_stars_and_percents_match_the_saved_figures` (a new test; the existing `test_the_chart_and_the_saved_flow_reliability_agree` stays as it is): on `_mixed_chance_df()`, for each label, the chart's bar text starts with `f" {printed_pct}% (n={total})"` and ends with `*` exactly when the saved `correct >= star_at_or_above` or `correct <= star_at_or_below`; assert at least one starred and one unstarred source occur (SPX Net Flow 5/50 is starred; QQQ Net Flow 21/50 and SPY Net Flow 30/50 are not). Run the same checks on a 22-day frame that sits on the thresholds, `_flow_with_hits({"spx": 16, "qqq": 15, "spy": 6, "mt": 7, "spy_etf": 10}, days=22)`: SPX Net Flow 16/22 and SPY Net Flow 6/22 are starred, QQQ Net Flow 15/22 and Market Tide 7/22 are not, and SPY ETF Tide 10/22 has `rate` 0.455 and `printed_pct` 45, as the chart prints.
- [ ] **Step 6: Implement** the rename and the `save_findings` change: `flow_rel[label] = {**_saved_flow_rate(correct, total), "printed_pct": round(correct / total * 100), "star_at_or_above": above, "star_at_or_below": below}` with `above, below = wilson_star_bounds(total)`.
- [ ] **Step 7: Run the ml suite** (`ml/.venv/Scripts/python.exe -m pytest ml/tests -q`) and `npm run review`; both pass.
- [ ] **Step 8: Commit**: `feat(ml): Store each flow source's Wilson interval, printed percent and star thresholds`.

### Task 2: Regenerate the findings (main session, before Task 3 deploys)

Runs in a Neon window (Global Constraints) once Task 1 is committed in the worktree.

- [ ] **Step 1: Back up the `ml_findings` row** to `docs/tmp/ml_findings-backup-<date>.json` (copy of `docs/tmp/backup-ml-findings-2026-12-18.mjs`).
- [ ] **Step 2: Regenerate the findings** from the worktree (copy of `docs/tmp/run-eda-from-worktree-2026-12-18.py` with `ML_DIR` pointing at this worktree). It writes the worktree's `ml/findings.json` and the `ml_findings` row.
- [ ] **Step 3: Check the regenerated `eda.flow_reliability`** against this table:

  | Source       | correct/total | rate  | wilson_95      | printed_pct | star_at_or_above / below |
  | ------------ | ------------- | ----- | -------------- | ----------- | ------------------------ |
  | Market Tide  | 14/22         | 0.636 | [0.43, 0.803]  | 64          | 16 / 6                   |
  | SPX Net Flow | 9/22          | 0.409 | [0.233, 0.613] | 41          | 16 / 6                   |
  | SPY Net Flow | 11/22         | 0.5   | [0.307, 0.693] | 50          | 16 / 6                   |
  | QQQ Net Flow | 11/22         | 0.5   | [0.307, 0.693] | 50          | 16 / 6                   |
  | SPY ETF Tide | 12/22         | 0.545 | [0.347, 0.731] | 55          | 16 / 6                   |
  | QQQ ETF Tide | 11/22         | 0.5   | [0.307, 0.693] | 50          | 16 / 6                   |
  | 0DTE Index   | 7/18          | 0.389 | [0.203, 0.614] | 39          | 14 / 4                   |

  Every other `eda` value (`flow_by_vix`, `top_range_predictors`) must equal the backup's; in `dataset`, only the date range and day total may move. On any mismatch, stop: commit nothing, run nothing more, and report to the owner with the backup's path, so the owner can choose whether to restore it.

- [ ] **Step 4: Commit** the worktree's `ml/findings.json` (`chore(ml): Regenerate the findings with the flow_reliability intervals`) and **push** Task 1 and this commit together (`ml/`-only: Vercel skips it, and neither file is a nightly watch path).

### Task 3: Point the flow_reliability write-up at the stored figures

**Files:**

- Modify: `api/_lib/plot-analysis-prompts.ts` (`SRC_FLOW_RELIABILITY`; the `flow_reliability` `plotRefBlock` description and guidance; a "Last synced" line in the DRIFT RISK comment for this block, as the flow_by_vix change added one)
- Test: `api/__tests__/plot-analysis-prompts.test.ts`

**Interfaces:**

- Consumes: the stored keys from Task 1, by name.

- [ ] **Step 1: Write the failing tests** in the flow_reliability section of `plot-analysis-prompts.test.ts`:
  - the guidance names `eda.flow_reliability` and each of `wilson_95`, `printed_pct`, `star_at_or_above` and `star_at_or_below`;
  - the guidance says `rate` and `wilson_95` are fractions, with the example `[0.43, 0.803]` reading as 43% to 80%;
  - the guidance says the stored interval is a Wilson interval, that any other interval must name its method, and that an interval is quoted by both ends, not as ± (match on "±" appearing only in that prohibition);
  - the guidance says not to work out a star threshold, and that a threshold holds only at the current total, so it is not a number of further correct days;
  - the guidance holds the unnamed worked examples (12 of 22, rate 0.545, prints 55%, green; 10 of 22, rate 0.455, prints 45%, gray), and the color sentence names no source;
  - the description and `SRC_FLOW_RELIABILITY` say the colors compare the whole percent printed on the bar;
  - `SRC_FLOW_RELIABILITY` names the stored keys.
- [ ] **Step 2: Run them and see them fail**: `npx vitest run api/__tests__/plot-analysis-prompts.test.ts`.
- [ ] **Step 3: Edit the block** per Decision 3. Every existing flow_reliability test in the file passes unedited (the legend and footer lines in `SRC_FLOW_RELIABILITY`, "point estimate", the Rule 8 and 9:00 sentences).
- [ ] **Step 4: Run the file's tests, then `npm run review`**; both pass.
- [ ] **Step 5: Commit**: `feat(api): Point the flow_reliability write-up at its stored intervals`.

### Task 4: Re-run the one write-up and check it (main session)

Runs in a Neon window, after Task 3 is pushed and Vercel has deployed it.

- [ ] **Step 1: Re-run the write-up**: a copy of `docs/tmp/rerun-flow-by-vix-2026-12-18.mjs` posting `{"plots": ["flow_reliability"]}`; it succeeds only on `analyzed === 1` with no `failed` and no `error`.
- [ ] **Step 2: Read the new write-up** (`ml_plot_analyses`, `plot_name = 'flow_reliability'`) and check:
  - any count it gives for a star is the stored one (16 or 6 of 22; 14 or 4 of 18), "15 of 22" appears nowhere as clearing chance, and no threshold is turned into a number of further correct days ("2 more");
  - every interval it quotes for a source matches that source's stored `wilson_95` at both ends: as fractions to 2 or 3 places, or as whole percents equal to each end × 100 rounded (`[0.43, 0.803]` as "43% to 80%"); no interval is given as ±;
  - SPY ETF Tide is not called above 55%; if its color comes up, it is because the bar prints 55%;
  - no source is called significant or validated;
  - no flow_reliability figure is taken from `eda.flow_by_vix`, which is in the same payload.

  If a check fails, quote the sentence to the owner; no second re-run without the owner's go.

- [ ] **Step 3: Report to the owner**, mentioning the carousel cache (`public, s-maxage=3600, stale-while-revalidate=86400` in `api/ml/plots.ts`: the first view after the hour can still serve the old write-up while it refreshes) and the new public keys (carousel exception).
