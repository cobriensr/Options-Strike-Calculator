# Pin anchor by time of day: test the 40% switch and the centroid against the price before 2:30 PM CT

**Status: NOT BUILT (2026-12-25 ~21:00 CT).** A read-only probe settled the question first; see "Outcome" at the end. The design below was never corrected after its second adversarial review, which returned REVISE. It is kept only as the record of what was asked, and must not be built as written.

**Original status:** DRAFT 2026-12-25, revised ~20:30 CT after the first adversarial review. The owner asked "can we ask for a morning test?" and chose "Spec it, hold BWB (Recommended)". The BWB 0DTE-only change waited for this result on the worktree branch `fix/pin-checkpoints-central`.

**Goal:** run section 8's switch test and D7's centroid-against-price test at 9:00, 10:00 and 11:00 AM and 1:00 PM CT. The held BWB anchor change then rests on evidence from the hours when a BWB is placed.

## Why

- **The held change rests on afternoon readings only.** The BWB anchor change drops the 40% switch to the 1DTE centroid, based on section 8 of the 2026-12-25 run (spec `2026-12-24-pin-composite-one-rule.md`, "As run"): an average miss of 10.3 pts with the switch against 10.2 for always-0DTE, over 125 days.
  - Those days were read at 2:30 PM CT, or at 2:00 PM CT when no 2:30 snapshot existed (`SNAP_CASCADE` in `ml/src/pin_analysis.py`).
  - The change is two commits, "Anchor the BWB sweet spot on the 0DTE centroid alone" and "Read the BWB anchor's 0DTE book with getStrikeExposures…", held for the owner's read.
- **The live anchor reads the latest snapshot.** `/api/bwb-anchor` calls `getStrikeExposures(date)`, which reads the day's latest snapshot. So a BWB placed at 10:00 AM is anchored on the 10:00 AM book, and no test covers that hour.
- **Earlier readings miss by much more.** In the 12-25 run (section 1, prox-weighted centroid), the 11:00 AM CT reading missed by 25.7 pts on average (median 16.3, 145 days), and the 1:00 PM CT reading by 15.7 (144 days). So a rule has room to matter in the morning even though it did not matter at 2:30.
- **Nothing before 11:00 AM CT is measured.** `CHECKPOINTS` holds 11:00, 13:00, 14:00 and 14:30. `load_strike_data` keeps only the snapshots nearest `SNAPSHOT_TIMES`: it streams every run from Neon and cuts each day in memory (`_read_snapshots`), so adding times needs no cache fill.

## Design

- **D1. A new section.** "9. ANCHOR TESTS BY TIME OF DAY" is a new function, `backtest_anchor_by_time(strike_data: StrikeDataByMode) -> None`.
  - `main()` calls it after section 8 (`backtest_composite_strategy`) and before the plots.
  - It prints only (D9).
- **D2. The times.** `ANCHOR_TEST_TIMES = ("09:00", "10:00", "11:00", "13:00")`, on the Central clock.
  - `SNAPSHOT_TIMES` adds these to its union, so it becomes ("09:00", "10:00", "11:00", "13:00", "14:00", "14:30").
  - Each lookup is `find_nearest_snapshot(day, T)`, with no cascade: 15-minute tolerance, on the day's own date.
- **D3. The days at each time.** Each time has its own two day sets and its own counts. Times are compared with each other only as context.
  - **Half days are left out at every time.** On 2026-11-27 and 2026-12-24 the close was 12:00 CT, so 11:00 AM there sits one hour before settlement, as 2:00 PM does on a full day. The two are named in a new constant, `EARLY_CLOSE_DAYS`: a copy of the 2026 dates of `EARLY_CLOSE_DATES` in `src/data/marketHours.ts`. A test reads that file and fails when the two differ, as `test_early_close_map_matches_the_app_calendar` does for `spread_regime/extract.py`. The pin data runs from 2026-02-11, so no earlier date matters. Section 9 prints how many half days it left out.
  - **Test (b)'s days** (D6) need only the 0DTE book. A day counts when its 0DTE snapshot at T exists and its `compute_gamma_profile` is non-empty.
  - **Test (a)'s days** also need a 1DTE snapshot at T with a non-empty profile. A day missing only the 1DTE side still counts for test (b). This is the `shared_dte_days` rule with T in place of the cascade.
  - **Left out.** A day that is not a half day and is missing from a set is counted and printed through `left_out_line`.
  - `left_out_line` gains a keyword, `when: str = "2:30 or 2:00 PM CT"`, which goes into its text: "no {when} snapshot in both 0DTE and 1DTE". With the default it prints today's line, so sections 6 to 8 print what they print now. Test (b)'s left-out line reads "no {T} snapshot in 0DTE".
- **D4. Anchors, as the BWB box shows them.** This is the default in Q6. At T, each day gives four anchors:
  - the 0DTE prox centroid;
  - the 1DTE prox centroid;
  - the composite: the 1DTE centroid when the 0DTE snapshot's `gamma_concentration` is below `COMPOSITE_CONC_THRESHOLD` (0.40), else the 0DTE centroid. This is section 8's rule, unchanged;
  - the SPX price in the 0DTE snapshot.

  The three centroids are rounded to the nearest 5 pts, as `/api/bwb-anchor` rounds its anchor. The price is not rounded. A miss is |anchor − settlement| in points. Section 8's figures are on unrounded centroids, so section 9 says so in its header.
- **D5. Printed for each time.**
  - A header line: "{T} CT: {n_b} days with a 0 DTE snapshot, {n_a} also with a 1 DTE snapshot".
  - The left-out lines (D3), then the half-day count.
  - **Test (b)'s block, on the n_b days.**
    - For the 0DTE centroid and for the price: the average and median miss, and the ±10 and ±20 rates.
    - The `compare_to_price` result, with the raw and Holm p (D7).
    - **The price's reliability.** Before commit `1ba018685` (2026-11-07), `strike_exposures.price` was each row's own price and could be stale; from then on it is spot.
      - A line "0 DTE vs 1 DTE snapshot price gap", over the n_a days: median, p90 and max of |0DTE price − 1DTE price|. A stale price shows up as a gap.
      - A context line: test (b)'s n, the two average misses and the mean difference, over the days from 2026-11-09 on (the first session after that commit). This line is not tested and is not part of D7's family.
  - **Test (a)'s block, on the n_a days.**
    - For always-0DTE, always-1DTE and the composite: the average and median miss, and the ±10 and ±20 rates.
    - "Composite switched to 1 DTE on k of n_a days; the switch moved the anchor on m". A switch moves the anchor when the rounded 1DTE and 0DTE centroids differ.
    - The 0DTE-to-1DTE centroid gap, unrounded, as median / p90 / max (`_gap_line`).
    - The `compare_to_price` result over the m days (D6), with the raw and Holm p.
- **D6. Two paired tests at each time.** Both run through `compare_to_price`. Its bootstrap interval, Wilcoxon, McNemar and verdict rules stay unchanged.
  - **(a) The switch.**
    - The composite's misses go in the `anchor_miss` slot, and always-0DTE's in the `price_miss` slot. It prints as "composite vs always 0 DTE", never "price".
    - It runs on the m days the switch moved the anchor, and only those. Every other day has a difference of exactly 0, and `compare_to_price` passes zeros to `wilcoxon` with scipy's default handling.
    - With the zeros removed first, `wilcoxon`'s `method="auto"` can use the exact distribution when m is small. The build checks which method scipy 1.17.1 picks for m ≤ 50 with no zero differences, and says so in its report. The spec does not depend on the answer.
    - Its mean and Hodges-Lehmann estimate have the same sign as they would over all n_a days, because the other days add 0.
  - **(b) The anchor.** The rounded 0DTE prox centroid against the snapshot price, over the n_b days: D7 of the composite spec, at T.
- **D7. Many tests at once.** Four times and two tests make a fixed family of 8.
  - Each test prints its raw Wilcoxon p and its Holm-adjusted p across all 8 (`statsmodels.stats.multitest.multipletests(method="holm")`).
  - A test that is untested (too few days, or `compare_to_price` returns `untested`) enters the family with p = 1. So the family is always 8, and a test with no data never makes another look stronger.
  - `compare_to_price`'s own verdict stays on the raw p and prints as it does today. D8 reads the Holm p.
- **D8. The reading, fixed before the run.** It is written here and committed before the run, so the result cannot move the bar.
  - **The switch helps at T** when test (a) at T would get the verdict `beats` with its Holm p in place of the raw p. That takes all three of:
    - Holm p below 0.05;
    - a Hodges-Lehmann estimate below 0;
    - the bootstrap interval's upper end below 0.

    The upper end below 0 means the composite's average miss over the m days is lower than always-0DTE's.
  - **If the switch helps at one or more times:** bring the owner the option to keep the switch at the times where it helped. The BWB change is reworked only on the owner's choice.
  - **If it helps at no time:** the held BWB 0DTE-only change goes to the owner's read unchanged.
  - **Test (b) is reported, not acted on.** Suppose at some T it would get `beats` for the price, with the Holm p in place of the raw p: that is, the price misses less than the centroid. Then flag it to the owner as a separate question: what should the anchor box show at that hour? This spec changes nothing for it.
  - **Too few days.** A test is untested when its day set is below 20, or, for test (a), when m is below 10. It prints "too few days", enters D7 with p = 1, and counts as no evidence that the switch helps.
- **D9. Nothing stored.**
  - No new findings key, plot or write-up change.
  - The run still rewrites `ml/findings.json` and the `ml_findings` `pin_analysis` row, as every run does (`save_section_findings`). Both must change only `generated_at`.

## Phases

1. **Code**, on `feat/pin-anchor-by-time`.
   - `ml/src/pin_analysis.py`: D1 to D9.
   - **New tests in `ml/tests/test_pin.py`**, all on synthetic `StrikeData`. They show that:
     - a day with 0DTE snapshots at 9:00 and 11:00 but not 10:00 is left out at 10:00 and only there;
     - a day with a 0DTE snapshot at T but no 1DTE one counts for test (b) and not for test (a);
     - a half day is left out at every time;
     - the centroids are rounded to 5 pts and the price is not;
     - the composite equals always-0DTE on a high-concentration day and switches on a low one. k counts the switches, and m counts only those that moved the rounded anchor;
     - test (a) receives the m days and no zero differences;
     - an untested test enters the Holm family as p = 1, and the Holm values match `multipletests` on a fixed set of 8 p values;
     - a set below 20, or m below 10, prints "too few days" and counts as untested;
     - `left_out_line` with no `when` prints today's text;
     - `EARLY_CLOSE_DAYS` matches `src/data/marketHours.ts`.
   - **Tests that change:**
     - `ml/tests/test_pin_loading.py::test_no_lookup_time_is_at_or_after_the_close` asserts `SNAPSHOT_TIMES == ("11:00", "13:00", "14:00", "14:30")`. It changes to the six times in D2, and keeps its "no time at or after the close" check.
     - `ml/tests/test_pin_golden.py`'s docstring gets a sentence on this change.
   - **Goldens.** `fixtures/pin_analysis_golden.json` holds `main()`'s stdout, so re-capture it with `ml/tests/capture_pin_goldens.py`. Against the old goldens, only section 9's new lines may move. Sections 1 to 8, the findings and every plot stay the same.
   - Review tier: Q1.
2. **Run**, from 05:00 CT Sat 12-26 and within 05:00–18:00 CT, because it reads Neon.
   - Confirm first that the latest `strike_exposures` date is 2026-12-24. 12-25 was a market holiday.
   - Run `pin_analysis` without `--plot`, through the env runner, from the `feat/pin-anchor-by-time` worktree.
   - Checks:
     - sections 1 to 8 print the same as `docs/tmp/pin-run-2026-12-25.out.log`, apart from timing lines;
     - `findings.json` changes only `generated_at`;
     - section 9 prints every time with its counts.
   - The run needs no push. The code is pushed after its review (Q1), whenever that lands. `ml/src/pin_analysis.py` is not a `nightly` watch path.
3. **Report.** Send the owner the table, then D8's reading applied, then the BWB decision. The decision is the owner's.

## Landing order

Three branches touch `ml/src/pin_analysis.py`.

- **`fix/pin-checkpoints-central`** (the held BWB change). Its commit "Anchor the BWB sweet spot on the 0DTE centroid alone" rewrites the comment above `COMPOSITE_CONC_THRESHOLD`. Section 9's code does not change that comment, but it sits nearby. Whichever branch lands second rebases. Expect at most a comment-only conflict.
- **`feat/research-ledger-run-log`** (held). Its pin-analysis wiring (Task 8 part 2) changes `pin_analysis.py` by +207/−56 lines, `test_pin.py` by +59 and `test_pin_loading.py` by +292. It also waits on the owner's 12-25 decision D1 ("fix pin first"): pin-analysis must record its scored candidates as variants. Section 9 adds 8 scored tests, so under the owner's D2 of 12-25 they join that variant list. See Q7 for the order.
- **`feat/pin-anchor-by-time`** (this one).

## Data

- **Read:** `strike_exposures` (SPX, 0DTE and 1DTE rows) and `outcomes`, from Neon, read-only, 05:00–18:00 CT only.
- **Snapshots at 9:00 and 10:00** exist only on days that `fetch-strike-exposure` captured live at those times. Backfilled days have none, such as those the summer refill stored as a single snapshot at about 3:10 PM CT. The day count at each time is unknown until the run (unverified), and the printout gives it.
- **Written:** `ml/findings.json` and the `ml_findings` row, with the same values as before, plus the run log under `docs/tmp/`.

## Open questions (defaults in bold)

- **Q1 (owner). The review tier for the code.** **Strict review, and the owner reads the `pin_analysis.py` diff before the run**, as for D7 (2026-12-23). The alternative is a Full review with no owner read, since it is a study, not trade math.
- **Q2 (owner). The bar's correction.** **Holm across the family of 8.** The alternative is the raw p for each test.
- **Q3 (owner). The times.** **9:00, 10:00 and 11:00 AM and 1:00 PM CT.** Adding 9:30 would make the family 10.
- **Q4. A 2:30 PM row in section 9?** **No.** Section 8 already covers it, with the cascade.
- **Q5. The minimums.** **20 days in a set, and m of at least 10 for test (a).**
- **Q6 (owner). How big a win has to be.** **Score the centroids rounded to 5 pts, as the BWB box shows them.** A switch that does not move the strike then counts as no change, and drops out of test (a). The alternative keeps the centroids unrounded, as section 8 did, and asks for a Hodges-Lehmann estimate at least 1 pt below 0 on top of D8. Under the alternative, test (a) runs on the k switched days instead of the m.
- **Q7 (owner). The research ledger.** **Run section 9 before the ledger's pin wiring lands, unlogged, and land this branch first.**
  - The ledger's `LEDGER_EPOCH` moves to the CT day after the ledger branch's real push (owner D1, 12-25), so a run before then falls before the epoch.
  - This spec, committed with D8 before the run, is the record of the bar.
  - The ledger branch then rebases over section 9, and its fix wave records the 8 tests as variants.
  - The alternative waits for the ledger branch, so this run is logged. That holds the BWB decision until then.

## Not in this spec

- What the BWB anchor box shows. That is the owner's call after the result.
- The ledger's variant records for section 9. They belong to the ledger branch's fix wave (Q7).
- Storing the results, or drawing a chart.

## Outcome (2026-12-25)

- **The second review's main point.** The prox centroid weights each strike by |gamma| / max(|strike − price|, 1)² (`compute_gamma_profile`), so both centroids sit within a fraction of a point of the price. The switch can move the 5-pt BWB strike only when the two centroids fall either side of a rounding line, so test (a) could have too few days at every hour.
- **The owner chose "Probe first (Recommended)".** A one-off read-only script (`docs/tmp/pin-probe/probe_anchor_moves.py`, untracked) counted, at each hour, the days the switch fired (k) and the days it moved the anchor rounded to 5 pts, half up (m). It never read settlement. The rule was fixed before it ran: m of at least 10 at any of the four hours means build section 9; otherwise the BWB diff goes to the owner's read.
- **Run.** 20:36 and 20:40 CT, on the owner's "run now", outside the overnight Neon window. Logs: `docs/tmp/pin-probe-anchor-moves-2026-12-25{,b}.out.log` in the main checkout. Its 2:30 PM check row matched section 8 of the 12-25 run exactly (switched on 29 of 125 days; centroid gap 0.4 / 1.9 / 9.3).

  | CT | k (switched) | m (moved the strike) | m, both prices within 0.5 pt | m from 2026-11-09 |
  |---|---|---|---|---|
  | 09:00 | 113 of 115 | 6 | 2 | 1 |
  | 10:00 | 110 of 116 | 16 | 8 | 2 |
  | 11:00 | 107 of 119 | 12 | 7 | 2 |
  | 13:00 | 81 of 123 | 6 | 1 | 0 |
  | 14:30 (check) | 29 of 125 | 2 | 0 | 0 |

- **Reading.**
  - The rule as fixed said "build" (m = 16 at 10:00).
  - About half the moved days carry a stale price: the 0DTE and 1DTE snapshots' prices differ by a whole 5 to 25 pts. Every such day is before 2026-11-09, the era before commit `1ba018685` stored spot.
  - With matching prices, no hour reaches 10.
  - Before 1 PM the 40% rule fires on about 95% of days.
  - A real move shifts the anchor by one strike. Example: 2026-06-02 at 10:00, centroids 7610.9 and 7615.9, so strikes 7610 and 7615.
- **Owner decisions.**
  - "Data errors → BWB diff (Recommended)": the stale-price days count as bad data, so section 9 is not built.
  - Then "Approve and push (Recommended)" for the BWB 0DTE-only change.
