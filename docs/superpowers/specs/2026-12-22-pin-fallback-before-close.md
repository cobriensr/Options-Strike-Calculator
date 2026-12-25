# Pin analysis: stop the snapshot fallback before the close

**Status:** APPROVED 2026-12-23 ~01:15 CT (dialog, "Approve"), with Q5's default.

- **Owner decision 2026-12-22 ~22:55 CT** (dialog, "Fix first, one re-run"). This spec takes over the re-run that `2026-12-22-pin-checkpoints-central-clock.md` called Phase 3. It runs once, as Phase 2 here, and carries both fixes.
- **Spec reviews:**
  - Review 1 (23:00 CT) returned `revise`. Its author findings are settled below, and its owner finding became Q4.
  - Review 2 (23:14 CT) returned `revise` with author findings only, all settled below.
- **Q4** was answered by the owner at 23:10 CT: 2:30 PM.
- **Q5** is a default that follows the owner's earlier "shared days" choices.

**Goal:** no pin figure that stands for a reading taken before the close is computed from a snapshot taken after it.

## Problem (verified 2026-12-22)

Evidence: `docs/tmp/pin-cascade-post-close-bias-2026-12-22.md` (verifier report, synthetic probes) and a UW probe the main session ran the same night.

- **Five outputs walk `SNAP_CASCADE = ("14:30", "14:00", "15:00", "15:15")`** in `ml/src/pin_analysis.py`:
  - `analyze_dte_comparison` (section 6);
  - `analyze_dte_regime` (section 7, and `_sklearn_regime_model` through its `results`);
  - `backtest_composite_strategy` (section 8);
  - Plot 3 (`pin_composite.png`) in `generate_plots`;
  - Plot 1 (`pin_settlement.png`) in `generate_plots`, but only for the 1DTE snapshot behind each day's confidence tier. Its 0DTE snapshot is already gated on 2:30 or 2:00 PM.
- **A day with no snapshot near 2:30 or 2:00 PM CT falls through to 3:00 or 3:15 PM CT.**
  - Backfilled days have one snapshot, stored as 3:10 PM CT. UW took it at about 3:13 PM CT, and its `price` is the 3:00 PM CT close.
  - The checkpoint spec also records 17 winter days that have only a 21:10Z (3:10 PM CT) snapshot.
  - Each of these days is scored on a post-close picture, while a live day is scored at 2:30 PM.
  - One mode alone can be affected: a day may have a 2:30 PM 0DTE snapshot but only post-close 1DTE rows.
  - The Neon query under Data dependencies counts these days in production.
- **The post-close price inflates accuracy.**
  - `compute_gamma_profile` weights `prox_centroid`, `charm_centroid` and `pos_gamma_above`/`below` by the snapshot's `price`. Priced at the close, `prox_centroid` lands on the strike nearest settlement.
  - In a null model where gamma carries no information, the average miss was 0.76 pts priced at the close and 7.75 pts priced at a 2:30 PM spot.
  - UW computes gamma at the snapshot's spot, so even the price-free outputs (peaks, `gamma_centroid`) are near-trivial at the close. The 12-22 run's section 2 shows this for `peak_gamma_strike`: a median miss of 2.4 pts at "Final snapshot" against 9.5 at T-30min. The Final row covered 19 more days, so the two figures are not exactly like for like.
  - Mixing the two kinds of day inflates what the five outputs report.
- **Smaller defects in the same file:**
  - Section 1 (`analyze_settlement_gravity`) prints no day count per checkpoint.
  - Section 2 (`analyze_time_improvement`) compares its first checkpoint with data against its last one over different sets of days in the "improves by X pts" takeaway.
  - Section 6 ranks the three modes on averages taken over different days. Its 12-22 `prox_centroid` row had n = 157 / 154 / 161.
  - Plot 2 (`pin_time_decay.png`) and Plot 3 (`pin_composite.png`) show no day count. Plot 3's write-up can't state its sample size: it sees only `pin_analysis` and `dataset`, and their `n_days` values count other day sets.
- **Not affected:**
  - `findings.json`. `pin_accuracy_by_method` reads the 2:30 PM snapshot only. A probe confirmed the findings are identical under D1.
  - Sections 1–5, which never read `SNAP_CASCADE`.

## Decisions

- **D1. `SNAP_CASCADE` becomes `("14:30", "14:00")`.**
  - **Day set for sections 6, 7, 8 and Plot 3.** All four use one set: the days in both the 0DTE and the 1DTE data that have a snapshot within reach of 2:30 or 2:00 PM CT in both modes.
    - Section 6 ranks all three modes over this one set (Q5).
    - Its combined mode needs no separate test. On a day in the set, the combined rows include that snapshot.
  - **Plot 1.** Its 1DTE tier lookup needs only the 1DTE snapshot. Without one, the day's tier is MEDIUM, the existing default for "no 1DTE data".
  - **Left-out line.** Sections 6, 7 and 8 each print one line:
    `N days left out: no 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE (<dates>)`
    - The dates are listed in order, at most 10, then `+K more`.
    - N counts the days in both modes that the set excludes.
    - A left-out date appears nowhere else in that section's output.
  - **`SNAPSHOT_TIMES`** is derived, so 15:15 drops out of it. 15:00 stays through `CHECKPOINTS`.
- **D2. Section 1** prints the number of days behind each checkpoint's figures.
- **D3. Section 2's "improves by X pts" takeaway** compares T-4hr with T-30min over the days that have both, and says how many days that is (owner, Q4).
  - The endpoints are fixed by label, not "the first and last checkpoint with data".
  - When no day has both, the takeaway prints `No day has both a T-4hr and a T-30min reading` and no figure.
  - The rest of section 2's table, the Final row included, is unchanged.
- **D4. Day counts on the charts.**
  - Plot 2 annotates each point with its day count, next to its average distance.
  - Plot 3 annotates each bar with its day count, next to its hit rate.
  - The prompt text in `api/_lib/plot-analysis-prompts.ts` follows:
    - `SRC_PIN_TIME_DECAY`, which quotes the annotation code;
    - the `pin_time_decay` description ("annotated with its average distance value");
    - `SRC_PIN_COMPOSITE` and the `pin_composite` description, for the bar annotation.
  - In `api/__tests__/plot-analysis-prompts.test.ts`, the reword-table row that pins "the chart prints no day count per checkpoint" changes.
  - Add a sync-log entry.
- **D5. Write-up guidance for the new rule,** in `api/_lib/plot-analysis-prompts.ts`:
  - The `pin_composite` guidance items (4) and (5) say a day also needs a 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE.
  - The `pin_settlement` description says MEDIUM covers every day with "no 1DTE snapshot at 2:30 or 2:00 PM CT".
  - Two rows of the test's T5 reword table change with them: the `pin_composite` item (4) row, and "MEDIUM tier holds every day with no 1DTE snapshot", whose `next` is `MEDIUM (orange, <= 20 pts, and every day with no 1DTE snapshot)`.
- **Not changed:**
  - `CHECKPOINTS`.
  - Section 2's "Final snapshot" (3:00 PM CT) row and Plot 2's last point. On a backfilled day they still read the 3:10 PM snapshot. Both are closing-time readings on every day; see Q2.
  - Section 5 (`analyze_per_day_detail`). It reads 3:00 PM first ("Use final snapshot") and 2:30 PM only when there is none, and its header doesn't say so. See Q2.
  - `findings.json`.

## Phases

### Phase 1a: the module and its tests (ml only)

- **Files:**
  - `ml/src/pin_analysis.py`
  - `ml/tests/test_pin.py`
  - `ml/tests/test_pin_loading.py`
  - `ml/tests/pin_fixtures.py`, for the comments on `AFTER_CLOSE` and `LATE_ONLY`
- **Tests that change on purpose:**
  - the `SNAP_CASCADE` equality assertion;
  - the standard-time and daylight-time cut tests, which expect the 21:05Z and 20:05Z snapshots to be kept through the 15:15 target;
  - the stray tests aimed at "15:15". Re-aim each at a time the module still looks up, or retire it and state why.
- **New tests:**
  - A day with only a 3:10 PM CT snapshot leaves sections 6, 7 and 8 and Plot 3, and the left-out line names it.
  - A day with a 2:00 PM snapshot and no 2:30 PM one is still scored, at 2:00 PM.
  - A day with a 2:30 PM 0DTE snapshot whose 1DTE rows are post-close only:
    - leaves all three modes of section 6, and sections 7 and 8, and Plot 3;
    - gets MEDIUM on Plot 1.
  - Twelve left-out days print 10 dates, then `+2 more`.
  - Section 2 compares T-4hr with T-30min over the same days, and prints the no-shared-day line when there are none.
  - Plots 2 and 3 carry day counts. The golden recorder captures plot data only, so these need their own assertions.
- **Commit:**
  - One commit holds the module and its tests, with no golden change.
  - `test_pin_golden.py` is expected to fail at this commit, and only on the changes Phase 1b lists.
  - The gate treats `ml/**` as seal-only, so the commit can land with that file failing.

### Phase 1b: re-capture the goldens

- **Procedure:** run `capture_pin_goldens.py` from the 1a commit, then diff the result against the committed goldens.
- **Expected changes.** Probe figures are from review 2's runs on the golden data. They were taken before Q5, so section 6's figures will move further.
  - **Sections 6, 7 and 8 and Plot 3.** Every figure may move: day counts, averages, winners, regime splits, the CV takeaway, tiers, baselines and bars. Examples:
    - The `AFTER_CLOSE` day (3:15 PM step) and the `LATE_ONLY` day 2026-03-04 (3:08 and 3:12 PM CT, through the 15:00 step) leave all four.
    - Section 7's "out of 13" becomes "out of 11", and "Net gamma negative: 1 DTE won 6/13" becomes "4/11". The CV takeaway turns from "does not beat baseline" to "+20% over baseline".
    - Section 8's "0/13" becomes "0/11". Its baselines move from 13.9/14.5 to 13.3/14.6, its HIGH tier from n=2 to 1, and its LOW tier from 6 to 5.
    - Plot 3's bars move from 13.88/14.45/14.45 to 13.29/14.65/14.65.
  - **Section 1** gains its day-count lines (D2).
  - **Section 2's takeaway** becomes the T-4hr vs T-30min figure over shared days: 2.31 pts over 12 days.
- **Stop rule:** stop the phase on any other change to:
  - sections 1–5;
  - the findings;
  - the data of Plot 1 or Plot 2.
- **Test that inverts:** `test_the_after_close_day_reaches_sections_7_and_8`. The day now appears in sections 7 and 8 only on the left-out line.
- **Provenance:** it names the 1a commit and is repointed on any rebase, as in the checkpoint spec.
- **Review:** 1a and 1b together, Light tier (ml only).

### Phase 1c: the write-up guidance (api)

- **Files:** `api/_lib/plot-analysis-prompts.ts` and `api/__tests__/plot-analysis-prompts.test.ts` (D4 and D5).
- **Review:** Full tier.
- **Push:** 1a–1c push together.
  - The prompt change deploys Vercel.
  - No Railway watch path changes. `pin_analysis.py` is not a nightly watch path.
- **As built (2026-12-23):**
  - 1a: `1a192cc53`. 1b: `842019f58`. A fix round on Plot 2's labels and section 6's read times: `3bf37ecc1`, goldens re-captured in `dc6400508`.
  - 1c: `9aa6233e8`, with its review fix `82c716aa3` (the pin_composite write-up points at the `n=` on the bars).
  - Provenance re-pointed after the rebase in `71f26563e`. All of it pushed together, ending at `71f26563e`.
  - CI's ML Quality Gate then failed on a Plot 2 end label. Fixed in `2770470f2` and `0b1d5df77`, before the re-run (Phase 2's "As run").

### Phase 2: the re-run (the checkpoint spec's Phase 3)

- **Preconditions:**
  - Phase 1 is on `origin/main`.
  - Vercel shows the deployment of Phase 1's last commit as Ready, so the write-ups read the new guidance.
- **Window:** 05:00–08:15 CT or 15:15–17:45 CT. The cache fill makes UW calls, so it never runs 08:30–15:00 CT.
- **Steps:**
  1. **Count.** Run the Neon query under Data dependencies.
  2. **Cache.** Run the pin cache fill, as in the checkpoint spec's Phase 3 step 1.
  3. **Clock-fix-only run.**
     - Run `pin_analysis --plot` from a detached worktree at the last `main` commit before Phase 1a. Use a copy of `docs/tmp/run-pin-capped-2026-12-22.ps1` that logs to its own `docs/tmp` file.
     - Its PNGs stay in that worktree, and are never uploaded or committed.
     - It upserts the `pin_analysis` row of `ml_findings`. That row is identical to step 4's (the findings read only 2:30 PM, which D1 doesn't touch, over the same days), and step 4 overwrites it minutes later.
     - It is a measurement for the table, not a second re-run.
  4. **The run.** Run `pin_analysis --plot` on `main`, through a copy of the same script.
  5. **Check.** Compare the query's count with the left-out lines (Data dependencies).
  6. **Table.** Build the before/after table below.
  7. **Publish.** Then, as in the checkpoint spec's Phase 3 steps 4–6:
     - upload the three PNGs and run the SHA-256 checks;
     - commit `ml/findings.json` and the PNGs, and push;
     - re-run the three pin write-ups and read every flagged sentence.
  8. **Record.** Add an "As run" note here and in the checkpoint spec, then ping the owner. Another re-run needs a fresh owner go.
- **The table has three columns:**
  - **Before:** the 12-22 run. Printed figures come from `docs/tmp/pin-plot-run-2026-12-22.out.log` (183 days, through 12-21). Stored values come from `ml/findings.json`@6624a4b40. Plot 1's tier counts and Plot 3's bars are read off the PNGs committed in 948c50ddd.
  - **Clock fix:** step 3.
  - **Clock fix + D1:** step 4.
- **What moved each figure:**
  - Before → clock fix: the Central-clock fix, plus the days added since 12-21, listed by date.
  - Clock fix → clock fix + D1: D1–D3 only, on the same days.
- **The rows:**
  - The checkpoint spec's Phase 3 table:
    - section 1's methods at each checkpoint;
    - section 4's rows;
    - the time-decay averages;
    - the n at each checkpoint.
      Each shows Avg, ±10 and n.
  - Section 2's takeaway.
  - The day count and left-out count for sections 6, 7 and 8.
  - Section 6's `prox_centroid` average and n per mode.
  - Section 7's win split.
  - Section 8's baselines and composite (12-22: composite 10.4 vs always-0DTE 12.6).
  - Plot 3's three bars.
  - Plot 1's HIGH / MEDIUM / LOW counts.
- **Approvals.** The owner's approval of this spec is the go for these steps as written, and for nothing beyond them. That covers:
  - the `ml_findings` upserts in steps 3 and 4;
  - the overwrite of the three public `ml-plots/latest/pin_*.png`;
  - the commit and push;
  - the write-up re-run (Anthropic calls, three rows in `ml_plot_analyses`).

- **As run (2026-12-23, 05:02–05:25 CT):**
  - **CI fix first.** Phase 1's push (71f26563e) failed CI's ML Quality Gate. Plot 2's left end label overhung the frame by 3.9 px in DejaVu Sans, the font Linux falls back to when Arial is missing. Fixed in 2770470f2 (`ax.margins(x=0.12)`, the test pinned to DejaVu Sans, prompt quotes updated) and 0b1d5df77 (the test asserts the font). Both pushed, CI green, Vercel Ready on 2770470f2.
  - **Steps 1–2.** The count query found 176 days in both modes. 52 are left out; 31 of them have only post-close snapshots, and none lacks a snapshot dated D. The cache fill fetched 12-22.
  - **Steps 3–4.** Both runs exited 0 on 184 days, 2026-02-11 to 2026-12-22. `findings.json` came out identical in the two.
  - **Step 5.** The check passed: all three left-out lines print 52 with the query's first 10 dates.
  - **Step 7.** Published in 7f35a9eb1. The three charts match by SHA-256 at the origin and through `/api/ml/plot-image`. The write-ups re-ran 3 of 3, and the check flagged 42 sentences, all read.
  - **Table:** `docs/tmp/pin-phase2-table-2026-12-23.md`.
  - **Headline.** On the 124 days, scored at 2:30 PM like a live day, no concentration threshold beats always-0DTE (10.1 pts). The 12-22 run's +2.1 pt composite edge (10.4 vs 12.6) is gone, and 1DTE averages 10.3.
  - **Plot 2.** The line crosses two of the longer labels ("15.6 (n=143)" and "3.5 (n=172)"); both stay legible. It was published as drawn; the layout fix rides with the next approved re-run.

### Phase 3: the `strike_exposures` summer refill

- **Approval:** the owner approved it 2026-12-22 22:40 CT.
- **Code:** live on `main` (commits 4f845b098..689cd11f0, pushed through 5532b1cf8).
- **When:** after Phase 2, in a 05:00–08:15 CT window.
- **Order:** one day first, then a hand-check of 2 rows, then the other 31 days.
- A pin re-run that includes the refilled days needs a separate owner go.
- **As run (2026-12-23, 05:28–05:36 CT):** 07-23 first: 242 rows, then a 2-row hand-check. Then the other 31 days: stored equals the dry run's kept on every day, 7,723 rows in all, 0 failed. Detail: the plan's P3.5 "Done" note.

## Data dependencies

**The count query.** Read-only Neon, run after 05:00 CT and before Phase 2's run. It mirrors `load_strike_data` and `_nearest_timestamp`.

- **Rows:** `strike_exposures se JOIN outcomes o ON o.date = se.date`, with `se.ticker = 'SPX'`.
  - 0DTE: `se.expiry = se.date`.
  - 1DTE: `se.expiry > se.date AND se.expiry <= se.date + INTERVAL '3 days'`.
- **The day set:** dates present in both modes.
- **Within reach:** a mode has a snapshot within reach on day D when one of its timestamps meets this test, for 14:30 or 14:00:

  ```sql
  abs(extract(epoch from date_trunc('minute', se.timestamp)
      - ((se.date + time '14:30') at time zone 'America/Chicago'))) / 60 <= 15
  ```

  The test targets day D's own Central clock, so a stray snapshot from another session never matches, as in the module.

- **It reports:**
  - The left-out days: days in the set where either mode has no snapshot within reach. This must equal N on the left-out lines.
  - Of those, the post-close days: days where every snapshot of the lacking mode, among those whose America/Chicago date is D, falls after 15:00 CT. Strays from other dates are ignored.
  - Days where the lacking mode has no snapshot dated D at all. Report them separately.
- **The check:** if the query's left-out count differs from the left-out lines that Phase 2 step 4 prints, stop and find out why before anything is uploaded.

No migration, env var or new API.

## Open questions (defaults in bold)

- **Q1.** `findings.json`'s top-level `n_days` counts every loaded day, including the days that `pin_accuracy_by_method` skips. **Leave it: each method carries its own `n_days`.**
- **Q2.** The closing-time readings that stay are near-trivial for every predictor, not only the price-weighted ones, because UW's gamma at the close is centred on the close. They are:
  - section 2's "Final snapshot" row;
  - Plot 2's last point;
  - section 5's per-day table, which reads 3:00 PM first.

  **Out of scope here. Record it as a follow-up for the owner.**

  - **Taken up (2026-12-23):** the owner approved `2026-12-23-pin-drop-close-readings.md`. It drops the 3:00 PM "Final snapshot" checkpoint, which removes section 2's row and Plot 2's last point, and section 5 now reads 2:30 PM, else 2:00 PM. Its Phase 1 went live on 2026-12-24 (pushed through `5246e39bd`).

- **Q3.** Sections 6 and 8 might add the price-free `gamma_centroid` and `pos_peak_strike` to the comparison. **No: section 6 already prints both.**
- **Q4 (owner, answered 2026-12-22 23:10 CT).** Section 2's takeaway compares T-4hr with T-30min (2:30 PM), the last checkpoint before the close.
- **Q5.** Section 6 ranks its three modes over one shared set of days, not each mode's own days. **Yes.** It follows the owner's choices for section 4 ("Rank on shared days") and section 2 (Q4, same days). Today section 6's `prox_centroid` row averages over 157, 154 and 161 days.
