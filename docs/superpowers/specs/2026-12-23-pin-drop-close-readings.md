# Pin analysis: drop the readings at the close, and test the pin against the price

**Goal:** stop the pin analysis from scoring any predictor on a snapshot taken at the 3:00 PM CT close, and make it say whether its best anchor beats the 2:30 PM CT SPX price alone. Every pin figure the owner reads then comes from a time the owner could still trade, set against the simplest alternative.

**Status:** APPROVED by the owner 2026-12-23 ~18:00 CT ("Approve (Recommended)"), with the Phase 2 re-run go, Q4 and Q6 answered below. Two adversarial reviews (spec-reviewer, opus) ran before approval. Follows up Q2 of `2026-12-22-pin-fallback-before-close.md`.

**Phase 1 LIVE 2026-12-24** (pushed `77908f857..5246e39bd` at ~16:36 CT; CI and Vercel green). **Phase 2 RUN 2026-12-24 15:5x–17:02 CT** (see "As run"). The follow-up for the section 8 composite mismatch is a separate spec.

## Owner decisions

- **2026-12-23 ~17:20 CT, on the fallback spec's Q2:** "Drop them (Recommended)".
  - The three outputs named were section 2's Final row, Plot 2's last point and section 5's 3:00 PM read. D1 also drops section 1's Final table (one row per predictor, 7 rows), which reads the same snapshot.
  - Section 5 reads 2:30 PM, else 2:00 PM, and says so. The write-up guidance changes to match.
  - It all ships with the next pin re-run.
- **2026-12-23 ~16:35 CT, on the afternoon write-ups:** "Keep, queue notes". Three guidance notes (D5) ride with that re-run, as does the Plot 2 label fix (D4).
- **2026-12-23 ~17:40 CT, on a side agent's note that gamma may not beat the price:** "Add to the close spec (Recommended)". Section 4's takeaway tests its best predictor against the 2:30 PM price, and the price row and a paired test are stored so write-ups can quote them (D7).
- **2026-12-23 ~23:08 CT and 2026-12-24 ~13:27 CT:** the owner approved the Task 1 and Task 2 `pin_analysis.py` diffs (Q6).
- **2026-12-24 ~16:00 CT, on Q2 after Phase 1 slipped past 15:30 CT:** "always run it sooner than later please if possible". Phase 2 ran the same day, inside the window.
- **2026-12-24 ~17:45 CT, on the write-ups and the section 8 composite mismatch:** "Keep, spec the fix (Recommended)". Today's three write-ups stay live; a new spec gives both composites one rule and tightens the guidance, re-run at the next owner-approved run.

## Background

**Where the close is read today** (`ml/src/pin_analysis.py`):

- `CHECKPOINTS` ends with `"Final snapshot": "15:00"`.
- Exactly three loops read `CHECKPOINTS`:
  - section 1 (`analyze_settlement_gravity`), with one predictor table per checkpoint;
  - section 2 (`analyze_time_improvement`), with one row per checkpoint;
  - Plot 2 (`pin_time_decay.png`, the `cp_labels` loop in `generate_plots`).
- Section 5 (`analyze_per_day_detail`) takes the last 10 dates. It reads `find_nearest_snapshot(day_data, "15:00")` first and `"14:30"` only when there is none, and skips a date with neither. Its header ("Per-day settlement attractors for the last 10 trading days") names no time.
- `SNAPSHOT_TIMES` is built from `CHECKPOINTS` and `SNAP_CASCADE`, and `load_strike_data` keeps only the snapshots nearest those times. A test fails on any quoted `"HH:MM"` in the file that is not in `SNAPSHOT_TIMES`. `"15:00"` is quoted only in `CHECKPOINTS` and section 5.
- `_nearest_timestamp` floors each timestamp to its minute. A snapshot from 15 minutes before a target to the end of the 15th minute after it is within reach.

**Why the close says nothing useful.** The fallback spec's Background covers this:

- At the close UW computes gamma around the closing price.
- `compute_gamma_profile` weights the centroids by the snapshot's `price`.
- In a null model where gamma carries no information, the average miss was 0.76 pts priced at the close and 7.75 pts at 2:30 PM. That spec doesn't record the null model's days, so these figures don't compare with the table below.

The 12-23 05:09 CT run log (`docs/tmp/pin-plot-run-2026-12-23.out.log`) shows it:

| Output                            | Final (3:00 PM CT)            | T-30min (2:30 PM CT)          |
| --------------------------------- | ----------------------------- | ----------------------------- |
| Section 1, prox-weighted centroid | avg 3.5, ±10 95%, 172 days    | avg 10.1, ±10 64%, 143 days   |
| Section 2, peak gamma strike      | median 1.7, ±10 98%, 172 days | median 9.4, ±10 52%, 143 days |
| Plot 2                            | 3.5 (n=172)                   | 10.1 (n=143)                  |

Section 5's 12-21 row read the 3:00 PM snapshot. It put the +γ peak at 7350 against a 7348.5 settle, 1.5 pts.

**The extra days.** The Final row counts 29 more days than T-30min.

- These are days with a snapshot within reach of 3:00 PM but none within reach of 2:30 PM.
- The fallback spec traces such days to backfills that store one snapshot, at 3:10 PM CT. UW took it at about 3:13 PM and priced it at the close.
- The 32 summer days refilled on 12-23 (`72149f35f`) hold the same kind of snapshot.
  - The P3.5 "Done" note in `docs/superpowers/plans/2026-11-05-summer-gap-phase3-retrofits.md` records them at 15:10 CT.
  - A read-only query at 17:22 CT on 12-23 found exactly one SPX 0DTE snapshot on each of the 32 dates, all at 15:10 CT, with 68–81 rows each.
- 15:10 CT is within reach of 3:00 PM and 40 minutes from 2:30 PM. Today such a day joins section 1's Final table, section 2's Final row and Plot 2's Final point, plus section 5 when it is among the last 10 dates.

**The pin against the price.** Section 4 (`analyze_all_predictors`) reads each day's 2:30 PM snapshot, else 2:00 PM. It prints a `Snapshot price (baseline)` row: the miss of the SPX price in that snapshot. On 12-23, over the 143 days every row shares:

| 2:30 PM anchor                               | Avg  | Median | ±10 | ±20 |
| -------------------------------------------- | ---- | ------ | --- | --- |
| Prox-weighted centroid                       | 10.1 | 7.3    | 64% | 85% |
| Charm-weighted centroid (section 4's "Best") | 10.1 | 6.9    | 64% | 86% |
| Snapshot price alone                         | 10.2 | 7.2    | 62% | 85% |

- The `_BASELINE` comment says the price row "is never a candidate for 'Best' or the takeaway". So the takeaway ("Use it as the primary BWB sweet-spot anchor") never asks whether the winner beats the price, though the file's docstring poses that question.
- The baseline isn't stored, so no write-up can see it. The pin_settlement guidance says as much: "nothing stored says how often the price at the snapshot alone lands that close".
- No paired test has compared the two. The prox weight, |gamma| / distance², pulls the centroid toward the price.

## Decisions

- **D1. `CHECKPOINTS` loses `"Final snapshot"`.**
  - The four left are 11:00, 13:00, 14:00 and 14:30 CT, with their labels unchanged.
  - `SNAPSHOT_TIMES` follows from its definition, so 15:00 is no longer loaded. Dropping it changes no other lookup's result.
  - Section 1's Final table, section 2's Final row and Plot 2's last point go with it.
  - Section 2's takeaway already compares T-4hr with T-30min over shared days (fallback spec Q4). It is unchanged.
  - A day whose every snapshot is out of reach of 11:00, 13:00, 14:00 and 14:30 CT then appears in no chart and no rate. It still counts in `pin_analysis.n_days`, which `main()` sets to every 0DTE date, and the write-ups read that slice (`api/ml/analyze-plots.ts`). `PIN_DAY_COUNTS_NOTE` already tells them that count differs from each chart's, and the fallback spec's Q1 kept `n_days` as it is. The printed output also counts such a day: the main day count, section 1's "Analyzing N", section 4's cache line and sections 6 to 8's left-out lines. The 32 refilled days are such days. They landed after the 05:09 CT run, so the re-run raises `n_days` from 184 to about 218, while each chart's n stays near 145.
- **D2. Section 5 reads each day through `_snapshot_before_close`** (2:30 PM CT, else 2:00 PM CT), the read sections 6 to 8 use.
  - It takes the last 10 dates that have such a snapshot and a non-empty gamma profile. Any other date is passed over, so the table holds 10 rows when 10 such dates exist.
  - Its header names the read time and says the dates are the last 10 with a reading.
  - Its columns don't change.
- **D3. Not changed:**
  - `SNAP_CASCADE`, the reach rule, and the stored `pin_accuracy_by_method` (2:30 PM CT alone);
  - sections 3 and 6 to 8 and the key findings, apart from the anchor lines D7d changes; Plots 1 and 3; and section 2's title.
  - Their numbers move only by the days the re-run adds. Section 4 changes only as D7a says, and `findings.json` gains only D7b's two keys.
- **D4. Plot 2's day-count labels clear the line.**
  - Each point's `"{val:.1f} (n={n_days})"` label sits where neither segment meeting at that point crosses it, inside the axes on all four sides.
  - On the 12-23 chart the line crossed "15.6 (n=143)" at T-2hr and "3.5 (n=172)" at Final. D1 removes the second.
  - The implementer picks the placement rule. It must hold for a falling line and for a V, a line that rises at one checkpoint.
- **D5. Write-up guidance** (`api/_lib/plot-analysis-prompts.ts`):
  - **The `SRC_PIN_TIME_DECAY` excerpt** copies the new `CHECKPOINTS` and D4's label lines.
  - **The `pin_time_decay` description** says 4 checkpoints, ending at T-30min (2:30 PM CT), and that the chart has no reading at the close.
  - **Item (2) of the `pin_time_decay` guidance** talks about the final snapshot today. It becomes the T-30min point, the last before the close. That point is the stored `prox_centroid` `avg_distance` over the same days: the Plot 2 loop and the `pin_accuracy_by_method` builder both read `find_nearest_snapshot(day_data, "14:30")`, skip a day with no snapshot or an empty profile, and round to one decimal. The guidance may say so.
  - **A new pin note, `PIN_READING_NOTE`.** It goes right after `PIN_DAY_COUNTS_NOTE` in all three pin guidances: before `PIN_OI_PREDICTORS_NOTE` in pin_settlement and pin_composite, and last in pin_time_decay. The tests that pin each guidance's ending follow it. The note says:
    - (a) Give a share of days ("most days", "2 in 3 days") only from a rate the chart draws or labels, a count of the chart's own points, or a stored rate. Never infer one from an average.
    - (b) The pin charts' HIGH / MEDIUM / LOW tiers come from 0DTE–1DTE disagreement, and MEDIUM also holds every day with no 1DTE snapshot at 2:30 or 2:00 PM CT. They are not the shared rules' HIGH / MODERATE sizing tiers. The legend's per-tier counts may be quoted, but nothing drawn or stored gives an accuracy per tier, so don't build a sizing rule on them.
  - **(c) A shared rule.** It goes in `<analysis_framework>`'s opening paragraph, so all three sections inherit it. A write-up never mentions or quotes the analysis guidance or these rules. It states the fact the guidance gives. Citing `<source_code>`, `<feature_context>` and the underlying data stays allowed, as the shared rules ask. (Q1.)
  - **The file's header** gets a "Last synced" bullet for 2026-12-23. Its comment that "the final snapshot (3:00 PM CT) stays a closing-time reading on Plot 2 (Q2)" is replaced.
- **D6. Goldens.**
  - Each task that changes printed output, findings or plot data recaptures `ml/tests/fixtures/pin_analysis_golden.json` with `ml/tests/capture_pin_goldens.py` at its commit.
  - `test_pin_golden.py`'s docstring records the commit and what moved.
  - Diff old against new goldens. Anything that moved outside the expected list is a defect to explain before commit. The expected lists:
    - Task 1: section 1's Final table, section 2's Final row, section 5's header and rows, and Plot 2's data. The goldens record no annotations.
    - Task 2: section 4's lines after "Best over", the key findings' RECOMMENDATION block, sections 7 and 8's takeaways, and the two new findings keys.
- **D7. The pin against the price.**
  - **D7a. Section 4.** Right after "Best over the N shared days", section 4 prints a paired comparison of that best predictor against the snapshot-price baseline over the same shared days.
    - **The per-day difference** d = the best predictor's miss − the price's miss, in points. Section 4 prints:
      - the mean of d and its 95% percentile bootstrap interval: 10,000 resamples of days with a fixed seed, days taken as independent (Q5);
      - the Hodges–Lehmann estimate of d, the median of the pairwise Walsh averages, which points the way the signed-rank test leans;
      - the two-sided Wilcoxon signed-rank p (`scipy.stats.wilcoxon`, default `zero_method`), plus the count of days with d = 0, which that test drops.
    - **The within-10 days** for each, and the exact McNemar p over the days where only one of the two was within 10 (`scipy.stats.binomtest` on the discordant counts, p = 0.5).
    - **A verdict, decided on the unrounded values:**
      - `beats`: Wilcoxon p < 0.05, Hodges–Lehmann < 0 and the interval's upper end < 0. The takeaway keeps "Use it as the primary BWB sweet-spot anchor".
      - `worse`: p < 0.05, Hodges–Lehmann > 0 and the interval's lower end > 0. It misses by more than the price alone.
      - `mixed`: p < 0.05 but the interval doesn't agree. The takeaway says the predictor was closer on most days, or farther on most days, while the average gap isn't clear of zero or points the other way. Example: d = −1 on 90 days and +20 on 10 gives p ≈ 2.5e-9 with a mean of +1.1.
      - `no_better`: p ≥ 0.05. It is no better than the 2:30 PM price on these days, and the takeaway says centering on the price alone does as well here.
      - `untested`: fewer than 2 days, or every d = 0. Neither test is called: `wilcoxon` raises on one day and warns on all zeros. The takeaway says the days are too few, or don't differ, to compare.
    - **No discordant day** (both within 10 on exactly the same days): McNemar isn't called, since `binomtest(0, 0)` raises. It prints "no discordant days", and the verdict is unaffected.
    - **Each takeaway prints both means, n, p and the verdict.** For `beats`, it adds that "Best" was picked as the lowest of 10 averages over these same days, so its p overstates the evidence.
  - **D7b. Stored.** `pin_analysis` gains two keys, built in the `pin_accuracy_by_method` loop over the same days and the same 2:30 PM snapshot:
    - `snapshot_price_baseline`, with `avg_distance`, `median_distance`, `within_10`, `within_20` and `n_days`, rounded as `pin_accuracy_by_method` rounds;
    - `prox_centroid_vs_snapshot_price`, D7a's test for the centroid Plots 1 to 3 draw: `n_days`, `mean_diff`, `ci95` ([low, high]), `hl_estimate`, `wilcoxon_p`, `tied_days`, `within_10_days` (`prox_centroid`, `snapshot_price`), `mcnemar_p` and `verdict`. The prox centroid was chosen before any of this data was seen, so its p carries no pick-the-winner bias.
    - **Rounding:** differences and the interval to 2 decimals; p values to 4 significant figures; `null` for a test D7a doesn't call. The `verdict` comes from the unrounded values, so a write-up reads it instead of re-deriving it from a rounded p.
    - **A day with no snapshot price** (`price` NaN) is left out of both keys. `compute_gamma_profile` still gives such a day a centroid, so both keys' `n_days` can be lower than `pin_accuracy_by_method.prox_centroid.n_days`. The run prints that gap when it isn't zero.
  - **D7c. Guidance.** These sentences close `PIN_READING_NOTE` (D5), so they sit where that note sits in each pin guidance. They say:
    - the two keys exist;
    - any claim that the centroid is the best anchor, or any advice to center on it, is set against `prox_centroid_vs_snapshot_price`, and quotes its `verdict` and p;
    - unless the verdict is `beats`, the write-up says the centroid did no better than the 2:30 PM price on these days, or says what `mixed` or `worse` found.
    - pin_settlement item (1)'s "nothing stored says how often the price at the snapshot alone lands that close" becomes a pointer to `snapshot_price_baseline`. That covers the stored rates' days, not the chart's.
  - **D7d. The other anchor lines follow D7b's verdict.** Three more printed lines name the 0DTE prox-centroid as the anchor today:
    - `key_findings`'s "RECOMMENDATION: Best BWB anchor … Compute the proximity-weighted gamma centroid at 2:30 PM CT";
    - section 7's takeaway (`analyze_dte_regime`) and section 8's (`backtest_composite_strategy`), which both say "Stick with 0 DTE prox-centroid as the primary BWB anchor".

    These keep that wording only when `prox_centroid_vs_snapshot_price.verdict` is `beats`. Otherwise each says the 0DTE prox-centroid did no better than the 2:30 PM price on these days, or states the `mixed` or `worse` finding, and keeps its own comparison (0DTE vs 1DTE, composite vs always-0DTE) as it is. The verdict is computed once, before section 1 prints, and handed to them.

  - **Why paired, why Wilcoxon gates, and why the interval must agree.** The two anchors are read off the same snapshot each day, so their misses move together. Misses are heavy-tailed: one 77-pt day sits in the 12-23 run. So a rank test sets significance, and the Hodges–Lehmann estimate gives its direction. A trader pays the average miss, though, so `beats` also needs the mean's interval below zero.

## Phases

### Phase 1: code, guidance and tests, one push

One coupled change. Task 1's change to `CHECKPOINTS` fails `api/__tests__/plot-analysis-prompts.test.ts` unless the excerpt changes in the same commit: `scripts/_lib/gate-plan.mjs` guards `ml/src/pin_analysis.py` with that test (`CENTRAL_CHECKPOINTS`, `DRAWN_LABEL_LINES`). So every task deploys Vercel, and the three push together after Task 3. One implementer at a time.

| Task | Decisions                             | Files                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | D1, D2, D4, D6, plus the excerpt sync | `ml/src/pin_analysis.py`, `ml/tests/test_pin.py`, `ml/tests/test_pin_loading.py`, `ml/tests/test_pin_golden.py`, `ml/tests/fixtures/pin_analysis_golden.json` (`ml/tests/pin_fixtures.py` if a fixture names the Final checkpoint), `api/_lib/plot-analysis-prompts.ts` (the `SRC_PIN_TIME_DECAY` excerpt only), `api/__tests__/plot-analysis-prompts.test.ts` (`CENTRAL_CHECKPOINTS`, `DRAWN_LABEL_LINES`) |
| 2    | D7a, D7b, D7d, D6                     | `ml/src/pin_analysis.py`, `ml/tests/test_pin.py`, `ml/tests/test_pin_golden.py`, `ml/tests/fixtures/pin_analysis_golden.json`                                                                                                                                                                                                                                                                               |
| 3    | D5, D7c                               | `api/_lib/plot-analysis-prompts.ts`, `api/__tests__/plot-analysis-prompts.test.ts`                                                                                                                                                                                                                                                                                                                          |

Task 1 is over the 5-file guideline. Its files can't be split without leaving a commit that fails the gate.

**Tests** (each fails before its change):

- **Task 1:**
  - `CHECKPOINTS` has four entries ending at T-30min, and `SNAPSHOT_TIMES` has no 15:00.
  - Section 5 reads the 2:30 PM row on a day with 2:30 and 3:00 PM snapshots, and the 2:00 PM row on a day with 2:00 and 3:00 PM.
  - Section 5 passes over a day with only a 3:10 PM snapshot and still prints 10 rows when 10 other dates qualify.
  - A Plot 2 test draws a falling line (25.8, 15.6, 11.9, 10.1) and a V (20, 12, 18, 10) under Agg, in DejaVu Sans as `TestPlot2KeepsItsLabelsInsideTheFrame` does. That's the font the Linux CI runner draws in; Windows draws in Arial, about 25% narrower (2770470f2). For each label it checks two things: the label's window extent doesn't cross either segment meeting at its point, and it lies inside the axes on all four sides.
- **Task 2:**
  - A table of made-up day sets, one per verdict, each pinning D7a's printed figures and takeaway wording and D7b's keys and values, with the seed fixed:
    - `beats`, `worse` and `no_better`;
    - `mixed`, using the −1 × 90 / +20 × 10 example;
    - `untested`, one set of 1 day and one where every d = 0.
  - A set with some d = 0 counts those days in `tied_days`.
  - A set with no discordant day prints "no discordant days" and stores `mcnemar_p` as `null`.
  - A day with no snapshot price is left out of both keys.
  - The key findings and sections 7 and 8 keep their anchor wording under `beats`, and change under `no_better`.
- **Task 3:**
  - The T5-style rows cover the reworded `pin_time_decay` description, item (2) and pin_settlement item (1).
  - One assertion per note: (a), (b), (c) and D7c.
  - The ending tests follow `PIN_READING_NOTE`.

**Gate and review:**

- Every task runs `npm run review` and `cd ml && make review`. The first skips Python, so pytest and ruff otherwise run only in CI's ML Quality Gate.
- Review tier:
  - Full for Tasks 1 and 3, which touch `api/`.
  - Task 2 touches only `ml/`, which CLAUDE.md puts in tier none. It gets a Full review anyway, as new statistics code.
  - If the owner makes D7 an owner read (Q6), Tasks 1 and 2 move to Strict, and their `pin_analysis.py` diff goes to the owner before the push.
- Neither file is a `nightly` watch path (`nightly/README.md`).

### Phase 2: the re-run (needs Phase 1 live and Vercel Ready)

**Approving this spec is the owner's go for this re-run.** It includes the 32 refilled summer days. D1 leaves them out of every chart and rate, and they count only in `n_days` and the printed day counts.

**Window: 2026-12-24, 15:30–17:45 CT** (Q2). 12-24 is a half day, closing at 12:00 CT.

- `ml/src/pin_0dte_cache.py`'s `fill` refuses UW calls from 08:30 to 15:00 CT, with no half-day exception.
- `fetch-outcomes` writes 12-24's `outcomes` row at about 15:25 CT.
- Neon sleeps from 18:00 CT.
- 12-24 is in the run. It has an 11:00 CT snapshot and none at 2:30 or 2:00 PM, so it joins section 1's T-4hr table, section 2's T-4hr row and Plot 2's T-4hr point, and nothing else (Q4).

Steps follow the fallback spec's Phase 2 and its As-run note. The record goes in this spec's As-run note and in the SDD ledger, `.superpowers/sdd/2026-12-23-pin-drop-close-readings/progress.md` in the worktree that runs it.

1. **Read-only count query.** For each date with an `outcomes` row and SPX 0DTE rows in `strike_exposures`, check whether any snapshot's `date_trunc('minute', …)` is within 15 minutes of 11:00, 13:00, 14:00 and 14:30 CT. Two expected results:
   - the per-checkpoint day counts equal section 2's n for each row in step 3, give or take days whose profile is empty;
   - all 32 refilled dates have none.
2. **OI cache fill.** It fetches only dates missing from `ml/data/pin_0dte`.
3. **Run `pin_analysis.py`.** It writes `ml/findings.json`, the 3 PNGs and the `ml_findings` row. Check:
   - section 2's last row is T-30min, and Plot 2 has 4 points;
   - section 5's header names 2:30 PM CT;
   - section 4 prints D7a's comparison;
   - `findings.json` holds D7b's two keys. Their `n_days` equals `pin_accuracy_by_method.prox_centroid.n_days`, less the no-price days the run prints.
   - The key findings and sections 7 and 8 match D7b's verdict.
4. **Look at Plot 2.** No label is crossed. Commit and push the findings and PNGs, then upload the PNGs, checked as in the fallback run.
5. **Re-run the three pin write-ups** (pin_settlement, pin_time_decay, pin_composite; 3 Anthropic calls). Run the check script with the earlier A–E flags plus (a), (b), (c) and D7c, and read every flagged sentence.
6. **Record** the as-run note and the ledger entry.

### As built (2026-12-24)

Corrections to the text above, settled in the task and final reviews:

- **D7a, `untested`:** "`wilcoxon` raises on one day" is false for scipy 1.17.1: it returns p = 1.0 on one day and on all zeros (with a RuntimeWarning on all zeros). `untested` is still decided before either test is called, so the verdict is unchanged. The exact two-sided minimum p is 2/2^n, so n ≤ 5 can never reach p < 0.05.
- **D7a, `mixed`:** the takeaway reads its lean from the Hodges–Lehmann estimate rounded to 2 decimals: "typically closer than", "typically farther than" or "level with … on the typical day", with the estimate in brackets. It never says "most days", which a Hodges–Lehmann figure doesn't count.
- **D7c, bullet 3:** `PIN_READING_NOTE` gives each verdict (`beats`, `no_better`, `worse`, `mixed`, `untested`) its own statement. That refines "unless the verdict is `beats`, the write-up says the centroid did no better" without reversing it: no verdict but `beats` lets a write-up call the centroid better.
- **Beyond D7c (final review):** the note says `prox_centroid_vs_snapshot_price` tests the prox centroid alone. A claim that another `pin_accuracy_by_method` entry is the best anchor sets its rates beside `snapshot_price_baseline`'s, each with its own `n_days`, says no stored test compares the two, and never takes the prox verdict for it. The note also gives the sign convention (centroid miss minus price miss; below 0 means the centroid was closer), says `within_10_days` holds day counts, and quotes `wilcoxon_p` only when the test ran.

### As run (2026-12-24)

- **Step 1 (count query, ~15:50 CT):** 218 dates with an `outcomes` row and SPX 0DTE rows. Checkpoint days: T-4hr 145, T-2hr 144, T-1hr 144, T-30min 144. 71 dates have no checkpoint reading, including all 32 refilled summer dates (07-23 to 09-04, one 15:10 CT snapshot each). 12-24 has T-4hr only.
- **Step 2 (cache fill, 15:57 CT):** 33 fetched (12-23 and the 32 summer dates), 184 cached; 218 files.
- **Step 3 (`pin_analysis --plot`, 15:58–16:01 CT):** exit 0 in 176 s, peak 1.3 GB. Ran from the Phase 1 code before the push, which still waited on a gate: the run reads only `ml/`, which was final. Every check passed:
  - section 2's n is 145/144/144/144, the step 1 counts exactly;
  - section 5 names 2:30 PM CT;
  - section 4 compares Charm-wt Centroid (best over 144 shared days) with the price: mean −0.09, interval −0.23 to +0.03, Hodges–Lehmann −0.04, Wilcoxon p = 0.3684, `no_better`;
  - both D7b keys are stored with `n_days` 144 (no day lacked a price). `prox_centroid_vs_snapshot_price`: mean −0.09, interval [−0.18, −0.02], Hodges–Lehmann −0.04, p = 0.1311, within ±10 on 91 vs 89 days, McNemar p = 0.5, `no_better`;
  - the RECOMMENDATION block and sections 7 and 8 say the prox centroid "did no better than the 2:30 PM CT price".
  - The prox interval sits near zero (upper end −0.02) while the rank test says `no_better`. Q5 says to revisit block resampling in that case; that goes to the follow-up spec.
- **Step 4 (16:02–16:37 CT):** Plot 2 has 4 points (25.7, 15.7, 11.9, 10.1) and no crossed label. Findings and PNGs went out in the Phase 1 push (`3b0eda440`). The upload matched on the first read-back at the origin and through `/api/ml/plot-image`.
- **Step 5 (16:46–17:02 CT):** all three write-ups re-ran. `pin_settlement` failed once on malformed model JSON and passed on a single retry. All 64 flagged sentences were read:
  - `pin_settlement` passes;
  - `pin_time_decay` passes. It calls the last 1.8-pt step "real" with no test behind it, and it advises removing centroid-beats-price wording from the live analyze prompt;
  - `pin_composite` has three minor slips: a share of days switched to 1DTE guessed from equal bar heights (rule (a)), the Hodges–Lehmann figure described as a difference of medians, and "keep anchoring on the centroid" where `pin_settlement` says anchor on the price.
- **Found (verified, pre-existing):** section 8 prints a "Composite (conc-gated)" row that never switches: `best_thresh` stays 0.0 because no sweep row beats always-0DTE, so it reads 10.2 / 64%. Plot 3's "Composite (conc-gated)" bar hard-codes `conc < 0.65`, switches on about 92% of days and reads 10.4 / 62%. The owner chose a follow-up spec.

## Data dependencies

- **Read:** `strike_exposures` and `outcomes` (Neon, read-only), and the `ml/data/pin_0dte` cache.
- **Written in Phase 2:** the `ml_findings` `pin_analysis` row, by `save_section_findings` as every run does; `ml/findings.json` and `ml/plots/pin_*.png` in git; the plot images through the existing upload; and the three `pin_*` write-up rows.
- Only the pin code, the prompt file and its test read `pin_analysis` findings (search: `pin_accuracy_by_method` over `api`, `src`, `ml/src`, `scripts`, `sidecar`, `nightly`), so the two new keys break no reader.
- No migration, env var or new API. `scipy` is already in `ml/requirements.txt`.

## Open questions (defaults in bold)

- **Q1.** Does rule (c) go in the shared rules (every plot, from each one's next re-run) or only in the pin guidances? **Shared rules.** A write-up that names its own instructions reads oddly on any plot.
- **Q2.** When does Phase 2 run? **2026-12-24, 15:30–17:45 CT,** if Phase 1 is live by then. Otherwise Monday 2026-12-28, 15:30–17:45 CT, since `fetch-outcomes` writes that day's row at about 15:25 CT.
- **Q3.** Should section 2 print a line saying the close isn't read? **No.** The spec and the guidance record it, and section 5's header names its read time.
- **Q4.** On a half day the 11:00 CT reading is 1 hour before the 12:00 close, but it is plotted as T-4hr. This predates this spec: the 12-23 log shows one T-4hr-only day, probably 11-27, and 12-24 adds a second. Should half days be kept out of T-4hr? **Leave them in:** two days in about 145, and the T-4hr row's n prints. **Owner, 2026-12-23: "Keep them in (Recommended)".**
- **Q5.** Should D7a's bootstrap resample blocks of days, to keep regime runs together? **No:** each day's two misses are paired on the same snapshot, so the pairing carries most of the shared regime. Revisit if the interval sits near zero.
- **Q6 (owner).** Does D7 count as an owner read? CLAUDE.md defines trade math by what code does ("a number the owner trades on"), and D7a and D7d decide whether the study tells the owner to center a butterfly on the centroid or on the price. **Yes: Strict review for Tasks 1 and 2, and the owner sees the `pin_analysis.py` diff before the push.** **Owner, 2026-12-23: "Yes, show me the diff (Recommended)".**
